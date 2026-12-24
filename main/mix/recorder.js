'use strict';
// which setsu mix devices the recorder records, and a switch per device. a mix is a mic in windows
// ("Microphone (Stream Mix (Setsu Mix))") and records as a microphone source, a source is a speaker
// ("Speakers (Music (Setsu Mix))") and records as a loopback. the track gets the endpoint's name,
// so the player finds its colour again (looks.js)
//
// setsu only, it goes through main/clipdip.js like the recorder settings do

const looks = require('./looks');

// "OpenWave" is what the devices were called before the rename, the user's recorder config still
// has some under it
const ENDPOINT = /\(([^()]+) \((?:Setsu Mix|OpenWave)\)\)\s*$/;
const innerName = (friendly) => ENDPOINT.exec(friendly || '')?.[1]?.toLowerCase() ?? null;

// what it records without a config
const DEFAULTS = [{ kind: 'system_loopback' }, { kind: 'microphone' }];

async function list(clipdip) {
  const [{ config }, listed] = await Promise.all([clipdip.getConfig(), clipdip.listAudioDevices()]);
  const sources = config?.audio?.sources ?? [];
  const endpoints = listed?.ok ? listed.devices : [];
  return {
    // false when the recorder exe is missing, the switches would do nothing then
    recorder: Boolean(listed?.ok),
    devices: looks.devices().map((d) => {
      const kind = d.direction === 'output' ? 'microphone' : 'system_loopback';
      const flow = kind === 'microphone' ? 'Capture' : 'Render';
      const name = d.name.toLowerCase();
      const endpoint = endpoints.find((e) => e.flow === flow && innerName(e.friendly_name) === name);
      const recorded = sources.some((s) => s.kind === kind && ((endpoint && s.device_id === endpoint.id) || innerName(s.device_name) === name));
      return { id: d.id, name: d.name, kind, color: d.color, available: Boolean(endpoint), recorded };
    }),
  };
}

async function set(clipdip, id, on) {
  const device = looks.devices().find((d) => d.id === id);
  if (!device) return { ok: false, error: 'unknown_device' };
  const kind = device.direction === 'output' ? 'microphone' : 'system_loopback';
  const flow = kind === 'microphone' ? 'Capture' : 'Render';
  const name = device.name.toLowerCase();
  const [{ config }, listed] = await Promise.all([clipdip.getConfig(), clipdip.listAudioDevices()]);
  const endpoint = (listed?.ok ? listed.devices : []).find((e) => e.flow === flow && innerName(e.friendly_name) === name);
  // no config yet means the recorder records its defaults, keep them when adding
  const sources = config?.audio?.sources ?? DEFAULTS;
  const mine = (s) => s.kind === kind && ((endpoint && s.device_id === endpoint.id) || innerName(s.device_name) === name);
  let next;
  if (on) {
    if (sources.some(mine)) return { ok: true };
    // the pin needs the endpoint id, the name alone makes the recorder take the default device
    if (!endpoint) return { ok: false, error: 'not_available' };
    // no fallback: a mix that is gone should record silence, not some other device
    next = [...sources, { kind, device_id: endpoint.id, device_name: endpoint.friendly_name }];
  } else {
    next = sources.filter((s) => !mine(s));
    if (next.length === sources.length) return { ok: true };
  }
  await clipdip.setConfig({ audio: { sources: next } });
  return { ok: true };
}

// our devices as the recorder wants them, in the order asked for
function pins(ids, endpoints) {
  const ours = looks.devices();
  return ids.map((id) => ours.find((d) => d.id === id)).filter(Boolean).map((d) => {
    const kind = d.direction === 'output' ? 'microphone' : 'system_loopback';
    const flow = kind === 'microphone' ? 'Capture' : 'Render';
    const name = d.name.toLowerCase();
    const endpoint = endpoints.find((e) => e.flow === flow && innerName(e.friendly_name) === name);
    return { d, kind, endpoint, is: (s) => s.kind === kind && ((endpoint && s.device_id === endpoint.id) || innerName(s.device_name) === name) };
  });
}

// after the setup: what is recorded now, next to what could be. an entry without a name follows windows'
// default device, and that is only System from then on, without the game or the music
async function plan(clipdip, ids) {
  const [{ config }, listed] = await Promise.all([clipdip.getConfig(), clipdip.listAudioDevices()]);
  if (!listed?.ok) return { ok: false };
  const all = pins(looks.devices().map((d) => d.id), listed.devices);
  const now = (config?.audio?.sources ?? DEFAULTS).map((s) => {
    const mine = all.find((p) => p.is(s))?.d;
    return { kind: s.kind, id: mine?.id ?? null, color: mine?.color ?? null, name: mine?.name ?? s.device_name ?? listed.devices.find((e) => e.id === s.device_id)?.friendly_name ?? null };
  });
  return { ok: true, now, next: pins(ids, listed.devices).map(({ d, kind, endpoint }) => ({ kind, id: d.id, color: d.color, name: d.name, available: Boolean(endpoint) })) };
}

// all or nothing, one that windows does not have yet would be missing in clips without a word
async function replace(clipdip, ids) {
  const [{ config }, listed] = await Promise.all([clipdip.getConfig(), clipdip.listAudioDevices()]);
  const next = pins(ids, listed?.ok ? listed.devices : []);
  if (!next.length || next.length !== ids.length || next.some((p) => !p.endpoint)) return { ok: false, error: 'not_available' };
  // one that is recorded already keeps its fallbacks
  const sources = next.map(({ kind, endpoint, is }) => (config?.audio?.sources ?? []).find(is) ?? { kind, device_id: endpoint.id, device_name: endpoint.friendly_name });
  await clipdip.setConfig({ audio: { sources } });
  return { ok: true };
}

module.exports = { list, set, plan, replace, innerName };
