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
  const sources = config?.audio?.sources ?? [{ kind: 'system_loopback' }, { kind: 'microphone' }];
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

// after the setup. the recorder follows windows' default speaker, that is only System from then on, and
// the game, the voices and the music would be missing in clips. a list somebody picked stays as it is
async function start(clipdip, ids) {
  const [{ config }, listed] = await Promise.all([clipdip.getConfig(), clipdip.listAudioDevices()]);
  const sources = config?.audio?.sources ?? [{ kind: 'system_loopback' }, { kind: 'microphone' }];
  if (!listed?.ok || sources.some((s) => s.device_id || s.device_name) || !sources.some((s) => s.kind === 'system_loopback')) return { ok: false };
  const more = looks
    .devices()
    .filter((d) => ids.includes(d.id) && d.direction !== 'output')
    .map((d) => listed.devices.find((e) => e.flow === 'Render' && innerName(e.friendly_name) === d.name.toLowerCase()))
    .filter(Boolean)
    .map((e) => ({ kind: 'system_loopback', device_id: e.id, device_name: e.friendly_name }));
  if (more.length) await clipdip.setConfig({ audio: { sources: [...sources, ...more] } });
  return { ok: true };
}

module.exports = { list, set, start, innerName };
