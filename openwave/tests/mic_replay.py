"""Compare a trusted local WL3 preset against timed microphone replays. No device I/O."""
import argparse
from datetime import datetime
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import numpy as np
import psutil
import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
RATE = 48000


def render(command, folder, packet=None, load=0):
    env = os.environ.copy()
    env.pop("OW_REALTIME_REPLAY", None)
    if packet:
        env.update(OW_REALTIME_REPLAY="1", OW_REPLAY_PACKET=str(packet))
    folder.mkdir()
    workers = []
    try:
        # Each synthetic load process also expires if the harness exits unexpectedly.
        for _ in range(load):
            workers.append(subprocess.Popen([
                sys.executable, "-c",
                "import time\nend=time.monotonic()+80\nwhile time.monotonic()<end: sum(range(15000))"
            ], creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)))
        start = time.monotonic()
        psutil.cpu_percent()
        result = subprocess.run([*command, str(folder)], env=env, timeout=110,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        elapsed = time.monotonic() - start
        utilization = psutil.cpu_percent()
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.terminate()
            worker.wait()
    log = result.stdout.decode(errors="replace")
    (folder / "render.log").write_text(log, encoding="utf-8")
    if result.returncode:
        raise RuntimeError(log)
    if not packet:
        return
    delay, missed, overrun = map(int, re.search(
        r"latency=(\d+) misses=(\d+) overruns=(\d+)", log).groups())
    return dict(packet_frames=packet, latency_frames=delay, latency_ms=delay / 48,
                misses=missed, overruns=overrun, load_workers=load,
                elapsed_seconds=round(elapsed, 3), system_cpu_percent=utilization)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("settings", type=Path)
    parser.add_argument("strip")
    parser.add_argument("wav", type=Path)
    parser.add_argument("--packets", type=int, nargs="+", default=[480, 960])
    parser.add_argument("--load-workers", type=int, default=0,
                        help="Optional CPU stress workers, disabled by default")
    args = parser.parse_args()
    if not 0 <= args.load_workers <= max(0, (os.cpu_count() or 1) - 2):
        parser.error("Leave at least two logical processors available.")
    if any(n < 48 or n > 1920 for n in args.packets):
        parser.error("Choose packet sizes between 48 and 1920 frames.")
    info = sf.info(args.wav)
    if info.samplerate != RATE or info.channels not in (1, 2) or not 1 <= info.frames <= RATE * 59:
        parser.error("Use a mono or stereo 48 kHz WAV up to 59 seconds long.")
    x, _ = sf.read(args.wav, dtype="float32", always_2d=True)
    if not np.isfinite(x).all() or np.max(np.abs(x)) < 1e-4:
        parser.error("Supply finite, audible input.")
    if x.shape[1] == 1:
        x = x.repeat(2, axis=1)
    run = ROOT / "target" / "mic-checks" / datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    run.mkdir(parents=True)
    print(run, flush=True)
    source = run / "input.f32"
    np.pad(x, ((RATE, 0), (0, 0))).astype("<f4").tofile(source)
    cmd = [str(ROOT / "target/release/openwave.exe"), "--render-wl3",
           str(args.settings.resolve()), args.strip, str(source)]
    offline = run / "reference"
    render(cmd, offline)
    last = max(offline.glob("stage-*.f32"), key=lambda f: int(f.stem.split("-")[1]))
    ref = np.fromfile(last, "<f4").reshape(-1, 2)
    if len(ref) != len(x) + RATE or np.max(np.abs(ref)) < 1e-4:
        raise ValueError("Reference output is silent or incomplete")
    reports = []
    for index, packet in enumerate(args.packets):
        folder = run / f"trial-{index}"
        metrics = render(cmd, folder, packet, args.load_workers)
        out = np.fromfile(folder / "realtime.f32", "<f4").reshape(-1, 2)
        delay = metrics["latency_frames"]
        aligned = out[delay:delay + len(ref)]
        if len(aligned) != len(ref) or not np.isfinite(aligned).all():
            raise ValueError("Invalid live output")
        error = np.abs(aligned - ref).max(axis=1)
        metrics.update(peak_error=float(error.max()), errors_over_001=int((error > .001).sum()))
        # Apply the same listening gain to both files, preserving relative levels.
        gain = .8 / max(.8, float(np.max(np.abs(ref))), float(np.max(np.abs(aligned))))
        for name, signal in [("reference", ref), ("replay", aligned)]:
            sf.write(folder / f"{name}.wav", signal[RATE:] * gain, RATE, subtype="PCM_24")
        reports.append(metrics)
        print(metrics, flush=True)
        (run / "report.json").write_text(json.dumps(reports, indent=2))
    return int(any(r["misses"] or r["overruns"] or r["errors_over_001"] for r in reports))


if __name__ == "__main__":
    sys.exit(main())
