import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BRANDS, MICS, searchMics, suggestMics, micFor, micOf } from '../../src/renderer/mix/micLibrary.ts';
import { edge, parseNumber, qAt, response, toFreq, toX, PRESETS } from '../../src/renderer/mix/eq.ts';

const pub = new URL('../../src/renderer/public/mics/', import.meta.url);

test('the drawn curve is the one the engine runs', () => {
  const b = (shape, freq_hz, gain_db, q = 0.707) => ({ enabled: true, shape, freq_hz, gain_db, q });
  const bands = [
    b('LowShelf', 31, -12), b('Bell', 62.7, 2.1), b('Bell', 121.5, 4.43), b('Bell', 288.5, 2.9), b('Bell', 500, -3),
    b('Bell', 1000, -2), b('Bell', 2000, 0), b('Bell', 3121.1, 3.08), b('Bell', 5513.9, -3.35, 1.03), b('HighShelf', 17941.2, 5.22, 0.3),
  ];
  // same table as matches_the_measured_pro_q_curve in openwave/src/builtin_dsp.rs
  const want = { 120: 6.18, 200: 4.9, 500: -0.77, 1000: -1.93, 3000: 0.69, 6000: -0.63, 12000: 1.32, 16000: 2.13, 20000: 2.68 };
  const got = response(bands, Object.keys(want).map(Number));
  Object.values(want).forEach((db, i) => assert.ok(Math.abs(got[i] - db) < 0.12, `${Object.keys(want)[i]} Hz: ${got[i]}`));
  assert.ok(response([b('LowCut', 80, 0)], [20])[0] < -20);
  assert.ok(Math.abs(response(PRESETS[0][1], [1000])[0]) < 0.1);
  assert.ok(Math.abs(toFreq(toX(440)) - 440) < 1e-6);
});

test('the width handles sit where a bell has half its gain', () => {
  for (const [freq_hz, gain_db, q] of [[1000, 12, 1], [300, -6, 0.5], [2000, 4, 6]]) {
    for (const side of [-1, 1]) {
      const at = edge(q, side) * freq_hz;
      const [got] = response([{ enabled: true, shape: 'Bell', freq_hz, gain_db, q }], [at]);
      assert.ok(Math.abs(got - gain_db / 2) < 0.15, `${gain_db} dB q ${q} has ${got} at ${at}`);
      assert.ok(Math.abs(qAt(edge(q, side), side) - q) < 1e-9);
    }
  }
});

test('numbers can be typed the way people write them', () => {
  const typed = { '1.2k': 1200, '1,2 kHz': 1200, '250 Hz': 250, '+3 dB': 3, '-4,5': -4.5, '.7': 0.7, ' 80': 80 };
  for (const [text, want] of Object.entries(typed)) assert.ok(Math.abs(parseNumber(text) - want) < 1e-9, text);
  assert.equal(parseNumber('loud'), null);
});

test('every picture exists and its look fits the engine', () => {
  const ids = new Set();
  for (const mic of MICS) {
    assert.ok(!ids.has(mic.id));
    ids.add(mic.id);
    // set_look in openwave/src/headless.rs
    assert.match('mic-lib-' + mic.id, /^[A-Za-z0-9-]{1,32}$/);
    for (const file of ['.avif', '-light.webp']) assert.ok(fs.existsSync(new URL((mic.brand ? 'brands/' : '') + mic.id + file, pub)), mic.id + file);
  }
  assert.equal(fs.readdirSync(new URL('shells/', pub)).length, 630);
});

test('a mic is found by its name, a guess needs the whole name', () => {
  const first = (q) => searchMics(q)[0]?.id;
  assert.equal(first('sm7b'), 'shure-sm7b');
  assert.equal(first('Wave:3'), 'elgato-wave-3-mk2');
  assert.equal(first('hyper x quadcast'), 'hyperx-quadcast');
  assert.equal(first('bm800'), 'shape-condenser');
  assert.equal(first('nova wireless pro'), 'arctis-nova-pro-wireless');
  assert.equal(first('toaster'), undefined);
  assert.equal(searchMics('').length, MICS.length);
  for (const brand of BRANDS) assert.ok(searchMics(brand).filter((m) => m.brand === brand).length === MICS.filter((m) => m.brand === brand).length, brand);
  const names = {
    'Microphone (HyperX QuadCast S)': 'hyperx-quadcast-s', 'Blue Yeti Nano': 'blue-yeti-nano', 'Microphone (Razer Seiren Mini)': 'shape-compact-usb',
    'Headset Microphone (Arctis Nova 7)': 'arctis-nova-7', 'Shure MV7': 'shure-mv7-plus',
  };
  for (const [device, id] of Object.entries(names)) assert.equal(micFor(device)?.id, id, device);
  for (const plain of ['Wave Link Mic In 1', 'Microphone (Realtek Audio)', 'Elgato Wave:XLR', 'Webcam', 'Headset Microphone (USB Audio Device)']) assert.equal(micFor(plain), undefined, plain);
});

test('the row of pictures starts with the right one', () => {
  const ids = (device, headset) => suggestMics(device, headset).map((m) => m.id);
  assert.equal(micFor('Headphones (G733 Gaming Headset)')?.id, ids('Headphones (G733 Gaming Headset)', true)[0]);
  assert.equal(ids('Microphone (HyperX QuadCast S)', false)[0], micFor('Microphone (HyperX QuadCast S)').id);
  for (const [device, headset] of [['Realtek Audio', true], ['USB Microphone', false], ['Focusrite USB Audio', false]]) {
    const row = suggestMics(device, headset);
    assert.equal(new Set(row).size, 6, device);
    assert.ok(row.every((m) => (m.kind === 'headset') === headset), device);
  }
});

test('a look saved before the new pictures still has one', () => {
  const old = { 'lib-shure-mv7': 'shure-mv7-plus', 'lib-quadcast-s': 'hyperx-quadcast-s', 'lib-bm-800': 'shape-condenser', dynamic: 'shape-broadcast', headset: 'headset', 'lib-razer-seiren-x': 'razer-seiren-x' };
  for (const [look, id] of Object.entries(old)) assert.equal(micOf(look).id, id, look);
  assert.equal(micOf('lib-from-the-future').id, 'shape-broadcast');
});
