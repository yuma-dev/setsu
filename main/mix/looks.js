'use strict';
// setsu mix colours by windows device name, for the clip player's track colours. the recorder names
// a track after its endpoint ("Speakers (Music (Setsu Mix))"), so a track recorded from a mix
// device starts in the colour the user gave that source or mix instead of this install's random
// palette. colours live in the engine config (config.json `looks`), the mix
// page writes every default there once (src/renderer/mix/engine.ts keepDefaults)

const fs = require('fs');
const { engineFile } = require('./paths.cjs');

// the bus devices are keyed by their deck ids in `looks`
const BUS_IDS = { monitor: 'com.elgato.mix.local', stream: 'com.elgato.mix.stream' };
const HEX = /^#[0-9a-f]{6}$/i;

let cache = { mtimeMs: -1, devices: [] };

/**
 * every virtual device with the id its look is stored under. direction "output" is a mix (a mic in
 * windows), "input" is a source (a speaker in windows)
 * @returns {{ id: string, name: string, direction: string, color: string | null }[]}
 */
function devices() {
  const file = engineFile('config.json');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return [];
  }
  if (stat.mtimeMs === cache.mtimeMs) return cache.devices;
  const list = [];
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const looks = config.looks || {};
    for (const device of config.virtual_mixer?.devices || []) {
      const id = BUS_IDS[device.bus] || device.spec?.id;
      const color = looks[id]?.color;
      if (!id || !device.spec?.name) continue;
      list.push({ id, name: device.spec.name, direction: device.spec.direction, color: HEX.test(color || '') ? color.toLowerCase() : null });
    }
  } catch {
    return cache.devices;
  }
  cache = { mtimeMs: stat.mtimeMs, devices: list };
  return list;
}

// clips from before eval.28 have the mixes under these names
const OLD_NAMES = { 'my mix': ['personal mix', 'headphones mix'], 'mic fx': ['microphone fx'] };

/** { "music": "#57d6ad", "mic fx": "#ffc64f", ... }, empty when mix was never set up */
function colorsByDevice() {
  const colors = {};
  for (const d of devices()) {
    for (const old of d.color ? OLD_NAMES[d.name.toLowerCase()] ?? [] : []) colors[old] = d.color;
  }
  for (const d of devices()) if (d.color) colors[d.name.toLowerCase()] = d.color;
  return colors;
}

// track name to device: player-legacy/audio-tracks-manager.js mixColorOf
module.exports = { devices, colorsByDevice };
