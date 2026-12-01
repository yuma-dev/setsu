#!/usr/bin/env node
// builds the loops for settings > recorder > video "clip quality" from lossless captures. each preset
// loop is the recorder's own output, untouched: AV1 NVENC p4 low latency with the matched CQ and the
// auto cap at 1080p60, warmed up 4 s before the scene so rate control is mid-stream like a real
// replay buffer, then stream-copied from the keyframe at 4 s (a 2 s GOP lands one there). the
// original is SVT-AV1 crf 20, ~98.7 VMAF against the lossless source, above Maximum (~98).
// full 1920x1080 frames; the close-up view is a zoom in QualityCompare.tsx (FOCUS there).
// usage: node scripts/build-quality-compare.mjs <rocket-league.mkv> <league.mkv>
// sources are 1080p window captures at any frame rate (see the gfxcapture bat in the Dec 2026
// notes); they get resampled to 60 like the recorder's default. needs an RTX 40+ for av1_nvenc.
// rerun after changing presets in config.rs / encoder.rs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpegPath as ffmpeg } from '../main/ffmpeg-binaries.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'assets', 'quality-compare');
const sources = process.argv.slice(2, 4);
if (sources.length !== 2 || !sources.every((s) => fs.existsSync(s))) {
  throw Error('Usage: node scripts/build-quality-compare.mjs <rocket-league.mkv> <league.mkv>');
}

// H.264-scale preset qp, same as videoQuality.ts
const PRESETS = [
  { id: 'space', qp: 31 },
  { id: 'balanced', qp: 29 },
  { id: 'high', qp: 27 },
  { id: 'max', qp: 23 },
];
// encoder.rs av1_cq_for and config.rs max_bps_for_quality, at 1080p60 (0.5625x) for AV1 (0.75x)
const av1Cq = (q) => Math.min(51, Math.max(1, Math.floor((q * 63 - 326) / 40)));
const capRef = (q) => (q >= 30 ? 40e6 : q >= 28 ? 50e6 : q >= 25 ? 65e6 : q >= 21 ? 110e6 : 150e6);
const cap = (q) => Math.round(capRef(q) * 0.5625 * 0.75);

// picked from the Dec 2026 captures by measuring where Space saver loses the most detail (luma
// difference against the source per 240x135 tile, 2.5 s windows), among windows with at most
// median camera motion and no flash, then checked by eye: the car on grass with a steady follow
// cam, and a turret fight with the camera parked. ids name the files QualityCompare.tsx imports
const SCENES = [
  { id: 'rl', src: sources[0], start: 111.5 },
  { id: 'lol', src: sources[1], start: 131.5 },
];
const LEN = 2.5;
const FRAMES = LEN * 60;
// a multiple of the 2 s GOP, so the scene starts on a keyframe and the preset loops copy cleanly
const WARM = 4;
// crf 30 was measured too: ~96.8 against lossless, below Maximum, so the original looked worse than
// a preset. crf 20 costs ~10 MB a loop, crf 8 (~99.5) ~33 MB
const ORIGINAL = ['-c:v', 'libsvtav1', '-preset', '4', '-crf', '20', '-pix_fmt', 'yuv420p', '-threads', '4', '-movflags', '+faststart', '-an'];

function run(args) {
  const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: 'inherit',
    env: { ...process.env, SVT_LOG: '1' },
  });
  if (r.status !== 0) throw Error(`ffmpeg failed: ${args.join(' ')}`);
}

fs.mkdirSync(out, { recursive: true });
for (const f of fs.readdirSync(out)) if (f.endsWith('.mp4')) fs.rmSync(path.join(out, f));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-compare-'));
try {
  for (const s of SCENES) {
    const from = String(s.start - WARM);
    // one 60 fps lossless window per scene that the original and every preset read, so they all
    // hold the same frames. resampling each from the source separately put League's variable rate
    // capture one frame apart
    const win = path.join(tmp, `${s.id}-window.mkv`);
    run(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-ss', from, '-i', s.src, '-t', String(WARM + LEN + 0.5), '-an', '-vf', 'fps=60', '-c:v', 'hevc_nvenc', '-preset', 'p1', '-tune', 'lossless', win]);
    run(['-i', win, '-ss', String(WARM), '-frames:v', String(FRAMES), ...ORIGINAL, path.join(out, `${s.id}-original.mp4`)]);
    for (const p of PRESETS) {
      const enc = path.join(tmp, `${s.id}-${p.id}.mp4`);
      const c = cap(p.qp);
      run([
        '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', '-i', win, '-an',
        '-c:v', 'av1_nvenc', '-preset', 'p4', '-tune', 'll', '-bf', '0', '-g', '120',
        '-rc', 'vbr', '-cq', String(av1Cq(p.qp)), '-b:v', '0', '-maxrate', String(c), '-bufsize', String(c), enc,
      ]);
      run(['-ss', String(WARM), '-i', enc, '-frames:v', String(FRAMES), '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', path.join(out, `${s.id}-${p.id}.mp4`)]);
      console.log(`${s.id} ${p.id}: AV1 CQ ${av1Cq(p.qp)}, cap ${(c / 1e6).toFixed(1)} Mbps`);
    }
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
for (const f of fs.readdirSync(out)) console.log(f, `${(fs.statSync(path.join(out, f)).size / 1e6).toFixed(2)} MB`);
