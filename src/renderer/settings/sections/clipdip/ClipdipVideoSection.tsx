import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Clock, Disc, Gauge, HardDrive, Monitor, SlidersHorizontal, type LucideIcon } from "lucide-react";
import { SetRow } from "../../rows";
import Toggle from "../../../ui/Toggle";
import Slider from "../../../ui/Slider";
import Select from "../../../ui/Select";
import { useClipdip } from "./ClipdipContext";
import { QualityCompare } from "./QualityCompare";
import type { ClipdipConfig } from "../../../../types/clips";
import {
  QUALITY_PRESETS,
  RECORDING_PRESETS,
  fpsChoices,
  LENGTH_CHOICES,
  DEFAULT_QP,
  DEFAULT_RECORDING_QP,
  capScale,
  estimate,
  fmtLength,
  fmtRange,
  fpsSizeFactor,
  type Codec,
  type PresetId,
} from "./videoQuality";
import "./video.css";

type RateControl = { mode: "constant_qp"; qp: number } | { mode: "vbr"; avg_bps: number };
type RecordingQuality = { mode: "match_clips" } | { mode: "constant_qp"; qp: number };
type Shape = { width: number; height: number; fps: number; codec: Codec; audioTracks: number; audioBps: number };

function sizeShape(config: ClipdipConfig | null | undefined, monitors: { index: number; width: number; height: number }[]): Shape {
  const video = config?.video;
  const mon = monitors.find((m) => m.index === (video?.output_index ?? 0));
  // same track count as the recorder's mux: per-process sources aren't separate tracks
  const sources = (config?.audio?.sources ?? []).filter((s) => s.kind !== "process_loopback").length;
  const mix = config?.audio?.include_mix !== false && sources >= 2 ? 1 : 0;
  return {
    width: mon?.width ?? 1920,
    height: mon?.height ?? 1080,
    fps: Number(video?.fps ?? 60),
    // prefer_av1 shows AV1; Advanced says how H.264 cards differ
    codec: video?.codec === "force_h264" ? "h264" : "av1",
    audioTracks: sources + mix,
    audioBps: Number(config?.output?.audio_bitrate_bps ?? 192_000),
  };
}

function sizeVs60(fps: number): string {
  const f = fpsSizeFactor(fps);
  if (f < 0.7) return "About half the size of 60 fps.";
  if (f < 1.1) return "About the same size as 60 fps.";
  return `About ${f.toFixed(1)}x the size of 60 fps.`;
}

/** a titled card with an icon, the page's building block */
function VCard({
  icon: Icon,
  title,
  sub,
  aside,
  wide,
  children,
}: {
  icon: LucideIcon;
  title: string;
  sub?: ReactNode;
  aside?: ReactNode;
  /** spans both columns of the grid */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <section className={`vcard${wide ? " wide" : ""}`}>
      <header className="vcard-head">
        <span className="vcard-icon">
          <Icon size={15} />
        </span>
        <div className="vcard-text">
          <h3 className="set-group-title vcard-title">{title}</h3>
          {sub ? <p>{sub}</p> : null}
        </div>
        {aside ? <div className="vcard-aside">{aside}</div> : null}
      </header>
      {children}
    </section>
  );
}

/**
 * snap-point picker: big value, small word under it. the last chip is Custom: clicking it turns
 * the chip into a number field in place, Enter or leaving it applies (clamped), Escape backs out.
 * a value off the list shows itself on that chip
 */
function Choices({
  items,
  value,
  onPick,
  disabled,
  label,
  custom,
}: {
  items: { value: number; big: string; small?: string }[];
  value: number;
  onPick: (v: number) => void;
  disabled?: boolean;
  label: string;
  custom: { min: number; max: number; unit: string; format: (v: number) => string };
}) {
  const known = items.some((i) => i.value === value);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const n = Math.round(Number(draft));
    setDraft(null);
    if (draft !== null && draft.trim() !== "" && Number.isFinite(n)) {
      onPick(Math.min(custom.max, Math.max(custom.min, n)));
    }
  };
  return (
    <div className="vopt-row" role="radiogroup" aria-label={label}>
      {items.map((i) => (
        <button
          key={i.value}
          type="button"
          role="radio"
          aria-checked={i.value === value}
          className={`vopt${i.value === value ? " on" : ""}`}
          disabled={disabled}
          onClick={() => onPick(i.value)}
        >
          <b>{i.big}</b>
          {i.small ? <span>{i.small}</span> : null}
        </button>
      ))}
      {draft !== null ? (
        <label className="vopt custom on editing">
          <input
            type="number"
            autoFocus
            min={custom.min}
            max={custom.max}
            value={draft}
            aria-label={`${label}, ${custom.min} to ${custom.max} ${custom.unit}`}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") setDraft(null);
            }}
          />
          <span>
            {custom.min} to {custom.max} {custom.unit}
          </span>
        </label>
      ) : (
        <button
          type="button"
          role="radio"
          aria-checked={!known}
          className={`vopt custom${known ? "" : " on"}`}
          disabled={disabled}
          onClick={() => setDraft(known ? "" : String(value))}
        >
          <b>{known ? "Custom" : custom.format(value)}</b>
          <span>{known ? "Type a value" : "Custom"}</span>
        </button>
      )}
    </div>
  );
}

export default function ClipdipVideoSection() {
  const { config, patch, monitors, ensureMonitors } = useClipdip();
  useEffect(() => ensureMonitors(), [ensureMonitors]);

  const loading = !config;
  const video = config?.video;
  const rateControl = (video?.rate_control as unknown as RateControl | undefined) ?? { mode: "constant_qp", qp: DEFAULT_QP };
  const recQuality = (video?.recording_quality as unknown as RecordingQuality | undefined) ?? {
    mode: "constant_qp",
    qp: DEFAULT_RECORDING_QP,
  };
  const replay = Number(config?.replay_seconds ?? 60);
  const fps = Number(video?.fps ?? 60);

  const selected = rateControl.mode === "constant_qp" ? (QUALITY_PRESETS.find((p) => p.qp === rateControl.qp) ?? null) : null;
  const recPresetIdx =
    recQuality.mode === "match_clips" ? 0 : RECORDING_PRESETS.findIndex((p) => p.qp === recQuality.qp);

  // hovering a tile previews it in the picture; leaving waits a beat so moving between tiles doesn't flicker
  const [advOpen, setAdvOpen] = useState(false);
  const [hovered, setHovered] = useState<PresetId | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const enter = (id: PresetId) => {
    clearTimeout(leaveTimer.current);
    setHovered(id);
  };
  const leave = () => {
    clearTimeout(leaveTimer.current);
    leaveTimer.current = setTimeout(() => setHovered(null), 200);
  };

  const shape = sizeShape(config, monitors);
  const screenHz = monitors.find((m) => m.index === (video?.output_index ?? 0))?.refresh_hz ?? null;
  const capRef = video?.quality_cap_bps ?? undefined;
  const capMode = capRef === undefined ? "auto" : capRef === 0 ? "off" : "custom";
  // the limit is stored as a 1440p60 H.264 reference; the slider shows real Mbps for this setup
  const capFactor = capScale(shape.width, shape.height, shape.fps) * (shape.codec === "av1" ? 0.75 : 1);
  const current = estimate({
    ...shape,
    qp: rateControl.mode === "constant_qp" ? rateControl.qp : DEFAULT_QP,
    vbrBps: rateControl.mode === "vbr" ? rateControl.avg_bps : null,
    capRef,
  });

  const perClip = Object.fromEntries(
    QUALITY_PRESETS.map((p) => {
      const e = estimate({ ...shape, qp: p.qp, vbrBps: null, capRef });
      return [p.id, fmtRange((e.calm * replay) / 60, (e.busy * replay) / 60)];
    }),
  ) as Record<PresetId, string>;

  const pickPreset = (id: PresetId) => {
    const p = QUALITY_PRESETS.find((x) => x.id === id);
    if (p) patch({ video: { rate_control: { mode: "constant_qp", qp: p.qp } } });
  };

  const monitorOptions = monitors.length
    ? monitors.map((m) => ({
        value: String(m.index),
        label: `Screen ${m.index + 1}${m.is_primary ? " (main)" : ""}`,
        hint: `${m.width} × ${m.height}`,
      }))
    : [0, 1, 2].map((i) => ({ value: String(i), label: `Screen ${i + 1}` }));

  const recordKey = config?.hotkey?.toggle_recording;
  const recPreset = recPresetIdx === -1 ? null : RECORDING_PRESETS[recPresetIdx];
  const custom = rateControl.mode !== "constant_qp" || !selected;

  return (
    <div className="span-2 vset">
      <QualityCompare
        preview={hovered ?? selected?.id ?? "high"}
        selected={selected?.id ?? null}
        hovering={hovered !== null}
        perClip={perClip}
        onPick={pickPreset}
      >
            <div className="vq-tiles" onPointerLeave={leave}>
              {QUALITY_PRESETS.map((p) => {
                const on = selected?.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`vq-tile${on ? " on" : ""}`}
                    disabled={loading}
                    aria-pressed={on}
                    onPointerEnter={() => enter(p.id)}
                    onFocus={() => enter(p.id)}
                    onClick={() => pickPreset(p.id)}
                  >
                    <span className="vq-tile-top">
                      <b>{p.label}</b>
                      {p.recommended ? <em>Recommended</em> : null}
                      {on ? (
                        <span className="vq-tile-check">
                          <Check size={12} strokeWidth={3} />
                        </span>
                      ) : null}
                    </span>
                    <span className="vq-tile-desc">{p.desc}</span>
                    <span className="vq-tile-size">
                      <HardDrive size={12} /> {perClip[p.id]} per {fmtLength(replay)} clip
                    </span>
                  </button>
                );
              })}
            </div>
            {custom ? (
              <p className="vcard-note">
                {rateControl.mode === "vbr" ? "Fixed bitrate set under Advanced." : `Custom quality ${rateControl.qp} set under Advanced.`}
              </p>
            ) : null}
      </QualityCompare>

      <div className="vset-grid">
          <VCard icon={Gauge} title="Smoothness">
            <Choices
              label="Frame rate"
              value={fps}
              disabled={loading}
              onPick={(v) => patch({ video: { fps: v } })}
              items={fpsChoices(screenHz).map((c) => ({ value: c.fps, big: `${c.fps}`, small: c.word }))}
              custom={{ min: 10, max: Math.max(240, screenHz ?? 0), unit: "fps", format: (v) => `${v} fps` }}
            />
            {fps !== 60 ? <p className="vcard-note">{sizeVs60(fps)}</p> : null}
          </VCard>

          <VCard icon={Clock} title="Clip length">
            <Choices
              label="Clip length"
              value={replay}
              disabled={loading}
              onPick={(v) => patch({ replay_seconds: v })}
              items={LENGTH_CHOICES.map((s) => ({ value: s, big: fmtLength(s) }))}
              custom={{ min: 10, max: 300, unit: "s", format: fmtLength }}
            />
          </VCard>

          <VCard icon={Monitor} title="What gets recorded">
            <SetRow title="Screen">
              <Select
                value={String(video?.output_index ?? 0)}
                disabled={loading}
                onChange={(v) => patch({ video: { output_index: Number(v) } })}
                options={monitorOptions}
                width={200}
                aria-label="Screen"
              />
            </SetRow>
            <SetRow title="Show the mouse cursor">
              <Toggle
                checked={video?.include_cursor !== false}
                disabled={loading}
                onChange={(v) => patch({ video: { include_cursor: v } })}
                aria-label="Show the mouse cursor"
              />
            </SetRow>
          </VCard>

          <VCard
            icon={Disc}
            title="Manual recordings"
            aside={recordKey ? <kbd className="vkbd">{recordKey}</kbd> : null}
          >
            <div className="vq-seg wide" role="radiogroup" aria-label="Recording quality">
              {RECORDING_PRESETS.map((p, i) => (
                <button
                  key={p.label}
                  type="button"
                  role="radio"
                  aria-checked={i === recPresetIdx}
                  className={i === recPresetIdx ? "on" : ""}
                  disabled={loading || rateControl.mode !== "constant_qp"}
                  onClick={() =>
                    patch({
                      video: { recording_quality: p.qp === null ? { mode: "match_clips" } : { mode: "constant_qp", qp: p.qp } },
                    })
                  }
                >
                  {p.label}
                </button>
              ))}
            </div>
            <p className="vcard-note">
              {rateControl.mode !== "constant_qp"
                ? "Only works with the quality presets above, not with a fixed bitrate."
                : recPreset
                  ? recPreset.desc
                  : `A custom recording quality (${(recQuality as { qp: number }).qp}) is set under Advanced.`}
            </p>
          </VCard>

          <VCard
            icon={SlidersHorizontal}
            title="Advanced"
            wide
            aside={
              <button type="button" className="vq-link" aria-expanded={advOpen} onClick={() => setAdvOpen(!advOpen)}>
                {advOpen ? "Hide" : "Show"}
                <ChevronDown size={14} className={advOpen ? "flip" : ""} />
              </button>
            }
          >
            {advOpen ? (
              <div className="vadv">
              <SetRow
                title="Video format"
                description="AV1 is about 25% smaller but needs an RTX 40 or newer. Older cards use H.264."
              >
                <Select
                  value={String(video?.codec ?? "prefer_av1")}
                  disabled={loading}
                  onChange={(v) => patch({ video: { codec: v as "prefer_av1" | "force_h264" | "force_av1" } })}
                  options={[
                    { value: "prefer_av1", label: "AV1 when possible", hint: "Recommended" },
                    { value: "force_h264", label: "Always H.264", hint: "Plays on anything" },
                    { value: "force_av1", label: "Always AV1", hint: "Fails on older cards" },
                  ]}
                  width={200}
                  aria-label="Video format"
                />
              </SetRow>

              {rateControl.mode === "constant_qp" ? (
                <SetRow
                  title="Bitrate limit"
                  description={
                    capMode === "off"
                      ? "No ceiling. Very busy scenes can get huge."
                      : capMode === "auto"
                        ? `Safety ceiling for extreme scenes, ${Math.round(current.capBps / 1e6)} Mbps here.`
                        : `Busier scenes get softer instead of bigger.${
                            shape.codec === "av1" && video?.codec !== "force_av1" ? " H.264 cards get a third more." : ""
                          }`
                  }
                >
                  {capMode === "custom" ? (
                    <Slider
                      value={Math.round(((capRef ?? 0) * capFactor) / 1e6)}
                      min={5}
                      max={150}
                      step={1}
                      disabled={loading}
                      onCommit={(mbps) => patch({ video: { quality_cap_bps: Math.round((mbps * 1e6) / capFactor) } })}
                      format={(v) => `${v} Mbps`}
                      aria-label="Bitrate limit"
                    />
                  ) : null}
                  <Select
                    value={capMode}
                    disabled={loading}
                    onChange={(v) =>
                      patch({
                        video: {
                          // null removes the key, which is what auto means
                          quality_cap_bps: v === "auto" ? null : v === "off" ? 0 : Math.round((current.capBps || 40_000_000) / capFactor),
                        },
                      })
                    }
                    options={[
                      { value: "auto", label: "Automatic", hint: "Recommended" },
                      { value: "custom", label: "Custom" },
                      { value: "off", label: "Off" },
                    ]}
                    width={130}
                    aria-label="Bitrate limit mode"
                  />
                </SetRow>
              ) : null}

              <SetRow
                title="How quality is kept"
                description={
                  rateControl.mode === "constant_qp"
                    ? "Same look in every scene, busy ones take more space."
                    : "Steady file size, busy scenes get softer."
                }
              >
                <Select
                  value={rateControl.mode}
                  disabled={loading}
                  onChange={(mode) =>
                    patch({
                      video: {
                        rate_control:
                          mode === "constant_qp"
                            ? { mode: "constant_qp", qp: DEFAULT_QP }
                            : { mode: "vbr", avg_bps: Number(video?.bitrate_bps ?? 30_000_000) },
                      },
                    })
                  }
                  options={[
                    { value: "constant_qp", label: "Constant quality", hint: "Recommended" },
                    { value: "vbr", label: "Fixed bitrate" },
                  ]}
                  width={200}
                  aria-label="How quality is kept"
                />
              </SetRow>

              {rateControl.mode === "constant_qp" ? (
                <SetRow
                  title="Exact quality"
                  description="Lower is sharper and bigger. Presets: 31, 29, 27, 23."
                >
                  <Slider
                    value={rateControl.qp}
                    min={15}
                    max={40}
                    step={1}
                    disabled={loading}
                    onCommit={(qp) => patch({ video: { rate_control: { mode: "constant_qp", qp } } })}
                    format={(v) => String(v)}
                    aria-label="Exact quality"
                  />
                </SetRow>
              ) : (
                <SetRow title="Bitrate" description="25 Mbps suits 1080p at 60 fps.">
                  <Slider
                    value={rateControl.avg_bps}
                    min={5_000_000}
                    max={80_000_000}
                    step={500_000}
                    disabled={loading}
                    onCommit={(avg_bps) => patch({ video: { rate_control: { mode: "vbr", avg_bps }, bitrate_bps: avg_bps } })}
                    format={(v) => `${(v / 1_000_000).toFixed(1)} Mbps`}
                    aria-label="Bitrate"
                  />
                </SetRow>
              )}

              {rateControl.mode === "constant_qp" && recQuality.mode === "constant_qp" ? (
                <SetRow
                  title="Exact recording quality"
                  description="Same scale, for manual recordings."
                >
                  <Slider
                    value={recQuality.qp}
                    min={12}
                    max={40}
                    step={1}
                    disabled={loading}
                    onCommit={(qp) => patch({ video: { recording_quality: { mode: "constant_qp", qp } } })}
                    format={(v) => String(v)}
                    aria-label="Exact recording quality"
                  />
                </SetRow>
              ) : null}

              <SetRow
                title="Full picture every"
                description="Shorter makes jumping through clips snappier, files a bit bigger."
              >
                <Slider
                  value={Number(video?.gop_seconds ?? 2)}
                  min={0.5}
                  max={5}
                  step={0.5}
                  disabled={loading}
                  onCommit={(v) => patch({ video: { gop_seconds: v } })}
                  format={(v) => `${v.toFixed(1)} s`}
                  aria-label="Full picture every"
                />
              </SetRow>

              <SetRow
                title="Capture method"
                description="Try the older method only if recordings come out black."
              >
                <Select
                  value={String(video?.capture_backend ?? "auto")}
                  disabled={loading}
                  onChange={(v) => patch({ video: { capture_backend: v as "auto" | "wgc" | "dxgi" } })}
                  options={[
                    { value: "auto", label: "Automatic", hint: "Recommended" },
                    { value: "wgc", label: "Windows Graphics Capture", hint: "Sees fullscreen games" },
                    { value: "dxgi", label: "Desktop Duplication", hint: "Older method" },
                  ]}
                  width={230}
                  aria-label="Capture method"
                />
              </SetRow>
              </div>
            ) : null}
          </VCard>
      </div>
      <MemoryLimitNote replaySeconds={replay} />
    </div>
  );
}

// the live buffer still knows when memory, not the clip length, limits what it holds
function MemoryLimitNote({ replaySeconds }: { replaySeconds: number }) {
  const { live, running } = useClipdip();
  const stats = live?.buffer_stats;
  if (!running || !stats?.measuring || !stats.memory_limited) return null;
  return (
    <p className="vcard-warn">
      Not enough memory for {fmtLength(replaySeconds)} clips at this quality: right now they hold about{" "}
      {Math.round(stats.buffered_secs)} s. Pick a lower quality or a shorter clip length.
    </p>
  );
}
