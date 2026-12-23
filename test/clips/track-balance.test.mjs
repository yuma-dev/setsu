import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { roleOf, balance } = createRequire(import.meta.url)('../../main/track-balance.js')
const LIMITS = { rate: 10, maxBoostDb: 6, peakDb: -2 }
const TARGET = -27

// share: how much of the minute it is heard
const track = (ordinal, role, lufs, share = 1, peak = lufs + 12) => ({
  ordinal, role, lufs, peak, rms: Array.from({ length: 600 }, (_, i) => (i % 100 < share * 100 ? lufs + 1 : -90)),
})
const levels = (tracks, limits = LIMITS) => {
  const gains = balance(tracks, TARGET, limits)
  return tracks.map((t) => t.lufs + 20 * Math.log10(gains[t.ordinal]))
}

test('a track is known by its name', () => {
  const names = {
    'Microphone (Microphone FX (Setsu Mix))': 'voice',
    'Microphone (Mic FX (Setsu Mix))': 'voice',
    'Microphone (Voice Chat Nomalized (Setsu Mix))': 'voice',
    'Voice Chat (Elgato Virtual Audio)': 'voice',
    'Microphone (HyperX QuadCast S)': 'voice',
    'Mikrofon (Realtek(R) Audio)': 'voice',
    Discord: 'voice',
    'Speakers (Music (Setsu Mix))': 'music',
    Spotify: 'music',
    'Speakers (System (Setsu Mix))': 'game',
    'Speakers (Realtek(R) Audio)': 'game',
    // windows calls every mix a microphone
    'Microphone (TV ONLY (Setsu Mix))': 'game',
    SoundHandler: null,
    'Track 2': null,
    '': null,
  }
  for (const [name, role] of Object.entries(names)) assert.equal(roleOf(name), role, name)
})

// RocketLeague 22.14.25 22.12.2026: the game went to 200% and the mic to 25%
test('a quiet game stays under the voices and full scale music goes under both', () => {
  const [music, game, mic, chat] = levels([track(0, 'music', -13.1), track(1, 'game', -39.3), track(2, 'voice', -18.7, 0.32), track(3, 'voice', -28.5, 0.23)])
  assert.ok(Math.abs(mic - chat) < 0.1)
  assert.ok(mic - game >= 10 && mic - game <= 16.1, `${mic} ${game}`)
  assert.ok(mic - music >= 14, `${mic} ${music}`)
  assert.ok(Math.abs(mic - TARGET) < 3.1)
})

test('a game that already sits right is not touched on its own', () => {
  const [game, mic] = levels([track(0, 'game', -39), track(1, 'voice', -27, 0.4)])
  assert.ok(Math.abs(game + 39 - (mic + 27)) < 0.1)
})

test('a voice at its limit takes the others with it instead of drowning', () => {
  const [mic, chat] = levels([track(0, 'voice', -36, 0.3), track(1, 'voice', -28, 0.3)])
  assert.ok(Math.abs(mic + 30) < 0.1, `${mic}`)
  assert.ok(Math.abs(chat - mic) < 0.1)
})

test('without a voice the game goes to the target, a noisy mic does not count as one', () => {
  const [game, mic] = levels([track(0, 'game', -30), track(1, 'voice', -52)])
  assert.ok(Math.abs(game - TARGET) < 0.6, `${game}`)
  assert.ok(mic < -45)
})

test('a clip that is quiet on purpose is not raised, one with a quiet voice is', () => {
  assert.ok(levels([track(0, 'game', -45), track(1, 'music', -55)], { ...LIMITS, quiet: true })[0] <= -45)
  assert.ok(levels([track(0, 'game', -52), track(1, 'voice', -38, 0.3)], { ...LIMITS, quiet: true })[1] > -33)
})

test('names that say nothing leave it to the clip gain', () => {
  assert.equal(balance([track(0, null, -20), track(1, null, -30)], TARGET, LIMITS), null)
  assert.equal(balance([], TARGET, LIMITS), null)
})
