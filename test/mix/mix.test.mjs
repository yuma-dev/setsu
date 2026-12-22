import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MICS, searchMics, micFor } from '../../src/renderer/mix/micLibrary.ts';
import { response, toFreq, toX, PRESETS } from '../../src/renderer/mix/eq.ts';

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

test('every picture exists and its look fits the engine', () => {
  const ids = new Set();
  for (const mic of MICS) {
    assert.ok(!ids.has(mic.id));
    ids.add(mic.id);
    const icon = 'mic-' + (mic.group === 'simple' ? mic.id : 'lib-' + mic.id);
    // set_look in openwave/src/headless.rs
    assert.match(icon, /^[A-Za-z0-9-]{1,32}$/);
    if (mic.group !== 'simple') assert.ok(fs.existsSync(new URL(mic.id + '.webp', pub)), mic.id);
  }
  assert.equal(fs.readdirSync(new URL('shells/', pub)).length, 420);
});

test('a mic is found by its name, a guess needs the whole name', () => {
  assert.equal(searchMics('sm7b')[0].id, 'shure-sm7b');
  assert.equal(searchMics('Wave:3')[0].id, 'shape-flat-grille');
  assert.equal(searchMics('').length, MICS.length);
  assert.equal(micFor('Microphone (HyperX QuadCast S)')?.id, 'quadcast-s');
  assert.equal(micFor('Blue Yeti Nano')?.id, 'shape-compact-usb');
  for (const plain of ['Wave Link Mic In 1', 'Microphone (Realtek Audio)', 'Elgato Wave:XLR', 'Webcam']) assert.equal(micFor(plain), undefined, plain);
});
