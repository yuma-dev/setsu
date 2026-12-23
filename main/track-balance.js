'use strict';
// one gain per audio track so a clip is easy to listen to: voices equally loud and in front, the
// game under them, music under that. every track at the same loudness (what this replaced) put a
// quiet game up to 200% and hid the voices in it: a game plays all the time, a voice a third of it.
//
// the distances: listeners want speech at least 10 LU over music, more over ambience (Torcoli et
// al. 2019, JAES 67), and 100 clips balanced by hand here had both voices within 2 dB and the game
// 8 to 16 dB under them. inside that range a track keeps the level it was recorded at

// how far under the voices a track may sit, near and far end
const UNDER_VOICE = { game: [10, 16], music: [14, 22] };
// a clip with a few words in it is about the game, it comes closer
const UNDER_RARE_VOICE = { game: [6, 12], music: [10, 18] };
const RARE = 0.03;
const OFTEN = 0.15;
// nobody talks: the game leads
const MUSIC_UNDER_GAME = [8, 16];
// under this it is a mic picking up the room
const VOICE_LUFS = -43;
const VOICE_SECONDS = 1.5;
// a voice at its boost limit pulls the rest down with it, this much at most
const PULL_DB = 4;
// clips from the first days of setsu mix have music at full scale, its slider was not in them yet
const MAX_CUT_DB = 30;
const MAX_SHIFT_DB = 3;

// windows names the endpoint in its own language
const MIC = /\b(mic|mics|micro|microphone|mikro|mikrofon|microfono|micr\u00f3fono|microfone|headset)\b|\u043c\u0438\u043a\u0440\u043e\u0444\u043e\u043d|\u9ea6\u514b\u98ce|\u30de\u30a4\u30af/i;
const VOICE = /\b(voice|chat|discord|teamspeak|ts3|mumble|vesktop|zoom|teams|skype|guilded)\b/i;
const MUSIC = /\b(music|musik|musique|m\u00fasica|spotify|tidal|deezer|cider|foobar2000|itunes)\b/i;
const VIRTUAL = /\((?:setsu mix|openwave|elgato virtual audio|elgato wave[^)]*|vb-audio[^)]*)\)/i;

/** what a track is, from its name. null when the name says nothing ("Track 2")
 * @returns {'voice'|'music'|'game'|null} */
function roleOf(name) {
  const text = String(name || '').trim();
  if (!text || /^(track|audio)?\s*\d*$/i.test(text) || /^soundhandler$/i.test(text)) return null;
  // "Microphone (Music (Setsu Mix))": a mix is a mic to windows, only the inner name counts
  const label = VIRTUAL.test(text) ? text.replace(VIRTUAL, '').replace(/^[^(]*\(/, '').replace(/[()]/g, ' ').trim() : text;
  if (MUSIC.test(label)) return 'music';
  if (VOICE.test(label) || MIC.test(label)) return 'voice';
  return 'game';
}

const power = (db) => Math.pow(10, db / 10);
const db = (p) => 10 * Math.log10(p);

function gatedLevel(powers) {
  const loud = powers.filter((p) => p > 1e-7);
  if (!loud.length) return NaN;
  const gate = loud.reduce((a, b) => a + b, 0) / loud.length / 10;
  const kept = loud.filter((p) => p > gate);
  return db(kept.reduce((a, b) => a + b, 0) / kept.length);
}

/**
 * @param {{ ordinal: number, role: 'voice'|'music'|'game'|null, lufs: number, peak: number|null, rms: number[] }[]} tracks audible ones that get matched
 * @param {number} target LUFS the clip should land at
 * @param {{ rate: number, maxBoostDb: number, peakDb: number, quiet?: boolean }} limits quiet: far under the rest of the library, without a voice in it nothing goes up
 * @returns {Record<number, number> | null} ordinal to linear gain, null when the names do not say what is what
 */
function balance(tracks, target, { rate, maxBoostDb, peakDb, quiet }) {
  if (!tracks.length || tracks.every((t) => !t.role)) return null;
  const spoken = (t) => t.rms.filter((x) => x > t.lufs - 10).length;
  const voices = tracks.filter((t) => t.role === 'voice' && t.lufs > VOICE_LUFS && spoken(t) >= VOICE_SECONDS * rate);
  const boost = quiet && !voices.length ? 0 : maxBoostDb;
  const top = (t) => Math.min(boost, Number.isFinite(t.peak) ? Math.max(0, peakDb - t.peak) : boost);
  const music = tracks.filter((t) => t.role === 'music');
  const rest = tracks.filter((t) => t.role !== 'music' && !voices.includes(t));
  const games = rest.filter((t) => t.role !== 'voice');
  const gain = new Map();
  const into = (t, level, [near, far]) => {
    const want = Math.max(level - far, Math.min(level - near, t.lufs));
    gain.set(t, want - t.lufs);
  };

  let leads = voices;
  if (voices.length) {
    const reach = voices.map((t) => Math.min(target, t.lufs + top(t)));
    const best = Math.max(...reach);
    const level = Math.max(best - PULL_DB, Math.min(...reach));
    for (const t of voices) gain.set(t, level - t.lufs);
    const windows = Math.max(...voices.map((t) => t.rms.length));
    let talk = 0;
    for (let i = 0; i < windows; i++) if (voices.some((t) => t.rms[i] > t.lufs - 10)) talk += 1;
    const often = Math.max(0, Math.min(1, (talk / windows - RARE) / (OFTEN - RARE)));
    const range = (role) => UNDER_RARE_VOICE[role].map((v, i) => v + (UNDER_VOICE[role][i] - v) * often);
    for (const t of games) into(t, level, range('game'));
    for (const t of music) into(t, level, range('music'));
  } else if (games.length) {
    // tracks that play together add up
    const each = target - db(games.length);
    for (const t of games) gain.set(t, each - t.lufs);
    const level = Math.max(...games.map((t) => Math.min(each, t.lufs + top(t))));
    for (const t of music) into(t, level, MUSIC_UNDER_GAME);
    leads = games;
  } else {
    for (const t of music) gain.set(t, target - db(music.length) - t.lufs);
    leads = music;
  }
  // a mic with only noise on it stays where it is
  for (const t of rest) if (!gain.has(t)) gain.set(t, 0);

  const clamp = (t, g) => Math.max(-MAX_CUT_DB, Math.min(top(t), g));
  for (const [t, g] of gain) gain.set(t, clamp(t, g));

  // all of it together to the target, as far as the leading tracks can go
  const windows = Math.max(...tracks.map((t) => t.rms.length));
  const sum = new Array(windows).fill(0);
  for (const t of tracks) t.rms.forEach((x, i) => { sum[i] += power(x + gain.get(t)); });
  const room = Math.min(...leads.map((t) => top(t) - gain.get(t)));
  const shift = Math.max(-MAX_SHIFT_DB, Math.min(MAX_SHIFT_DB, Math.max(0, room), target - (gatedLevel(sum) - 1)));
  const out = {};
  for (const [t, g] of gain) out[t.ordinal] = Math.pow(10, (Number.isFinite(shift) ? clamp(t, g + shift) : g) / 20);
  return out;
}

module.exports = { roleOf, balance };
