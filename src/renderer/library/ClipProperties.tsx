import { useEffect, useState, type ReactNode } from "react";
import { Copy, ExternalLink, FileVideo, FolderOpen } from "lucide-react";
import Modal from "../ui/Modal";
import { useToast } from "../ui/Toast";
import { formatBytes, formatDuration } from "../storage/jobs";
import { pairsFor } from "../storage/overlaps";
import { loadGameIcon } from "./gameIcon";
import type { LocalClip } from "./types";
import type { ClipProperties as Props, VolumeDetail } from "../../types/clips";

interface Extra {
  trim: { start: number; end: number } | null;
  speed: number;
  volume: VolumeDetail | null;
  layers: number;
  game: string | null;
  people: string[];
}

const CODECS: Record<string, string> = {
  h264: "H.264",
  hevc: "HEVC (H.265)",
  av1: "AV1",
  vp9: "VP9",
  aac: "AAC",
  opus: "Opus",
  mp3: "MP3",
};

const codec = (c: string | null) => (c ? (CODECS[c] ?? c.toUpperCase()) : "-");

function rate(bps: number | null | undefined): string {
  if (!bps || !Number.isFinite(bps)) return "-";
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1e3)} kbps`;
}

const when = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "-";

function channels(n: number | null, layout: string | null): string {
  if (layout) return layout;
  if (n === 1) return "mono";
  if (n === 2) return "stereo";
  return n ? `${n} ch` : "-";
}

function volumeText(v: VolumeDetail | null): string {
  if (!v) return "-";
  const loud = Number.isFinite(v.lufs) ? `, measured ${v.lufs!.toFixed(1)} LUFS` : "";
  if (v.source === "custom") return `${Math.round(v.volume * 100)}%${loud}`;
  if (v.source === "normalized" && Number.isFinite(v.gainDb)) {
    return `Matched, ${v.gainDb! >= 0 ? "+" : ""}${v.gainDb!.toFixed(1)} dB${loud}`;
  }
  return `100%${loud}`;
}

function Row({ label, children, title }: { label: string; children: ReactNode; title?: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd title={title}>{children}</dd>
    </>
  );
}

interface ClipPropertiesProps {
  open: boolean;
  /** kept after close so the panel doesn't empty out during the exit animation */
  clip: LocalClip | null;
  thumbnail: string | null;
  onClose: () => void;
}

/** in-app stand-in for Explorer's properties dialog, plus what Explorer can't know (trim, game, people) */
export default function ClipProperties({ open, clip, thumbnail, onClose }: ClipPropertiesProps) {
  const toast = useToast();
  const [props, setProps] = useState<Props | null>(null);
  const [failed, setFailed] = useState(false);
  const [extra, setExtra] = useState<Extra | null>(null);
  const name = clip?.originalName ?? null;

  // refetched on every open, the same clip reopened may have been trimmed or retagged since
  useEffect(() => {
    if (!name || !open) return;
    setProps(null);
    setFailed(false);
    setExtra(null);
    let alive = true;
    // the moov read lands in a few ms, the ffprobe pass (cold first spawn can take a second or
    // more) only adds bitrates and layouts on top
    let detailed = false;
    let read = false;
    window.clips
      .getClipProperties(name)
      .then((p) => {
        read = true;
        if (!alive || detailed) return;
        setProps(p);
        setFailed(false);
      })
      .catch(() => undefined);
    window.clips
      .getClipProperties(name, true)
      .then((p) => {
        detailed = true;
        if (alive) setProps(p);
      })
      // a broken ffprobe with a readable file still shows what the moov read found
      .catch(() => alive && !read && setFailed(true));
    void Promise.all([
      window.clips.getTrim(name).catch(() => null),
      window.clips.getSpeed(name).catch(() => 1),
      window.clips.getVolumeDetail(name).catch(() => null),
      window.clips.getLayers(name).catch(() => ({ items: [] })),
      loadGameIcon(name).catch(() => null),
      window.clips.getClipParticipants([name]).catch(() => null),
    ]).then(([trim, speed, volume, layers, icon, part]) => {
      if (!alive) return;
      const ids = new Set(part?.byClip?.[name] ?? []);
      setExtra({
        trim: trim && Number.isFinite(trim.start) && Number.isFinite(trim.end) ? trim : null,
        speed: Number(speed) || 1,
        volume,
        layers: Array.isArray(layers?.items) ? layers.items.length : 0,
        game: icon?.game?.name ?? icon?.title ?? null,
        people: (part?.people ?? []).filter((p) => ids.has(p.id)).map((p) => p.nick || p.global_name || p.username),
      });
    });
    return () => {
      alive = false;
    };
  }, [name, open]);

  const overlap = name ? pairsFor(name)[0] : undefined;
  const v = props?.video;

  const copyPath = () => {
    if (!props) return;
    void navigator.clipboard.writeText(props.path).then(
      () => toast.show("Path copied", "success"),
      () => toast.show("Couldn't copy the path", "error"),
    );
  };

  return (
    <Modal
      open={open && clip !== null}
      onClose={onClose}
      width={640}
      title={
        <>
          <FileVideo size={16} />
          <span>Properties</span>
        </>
      }
    >
      {clip ? (
        <div className="clip-props">
          <div className="clip-props-hero">
            {thumbnail ? <img src={`file://${thumbnail}`} alt="" draggable={false} /> : <span className="clip-props-thumb-empty" />}
            <div className="clip-props-title">
              <strong title={clip.customName}>{clip.customName}</strong>
              <span title={props?.fileName}>{props?.fileName ?? clip.originalName.replace(/^.*\//, "")}</span>
              <span className="clip-props-path" title={props?.folder}>
                {props?.folder ?? "..."}
              </span>
              <div className="clip-props-chips">
                {extra?.game ? <span>{extra.game}</span> : null}
                {clip.isFavorite ? <span>Favorite</span> : null}
                {clip.isNewSinceLastSession ? <span>New</span> : null}
                {extra?.trim ? <span>Trimmed</span> : null}
                {overlap ? <span>Overlaps another save</span> : null}
              </div>
            </div>
          </div>

          {failed ? <p className="clip-props-error">Couldn't read this file. It may have been moved or deleted.</p> : null}

          {/* paired sections keep the panel inside a 1080p window without a scroll */}
          <div className="clip-props-pair">
          <section>
            <h4>File</h4>
            <dl>
              <Row label="Size" title={props ? `${props.size.toLocaleString()} bytes` : undefined}>
                {props ? formatBytes(props.size) : "..."}
              </Row>
              <Row label="Recorded">{props ? when(props.recordedAt ?? clip.createdAt) : "..."}</Row>
              <Row label="File created">{props ? when(props.createdAt) : "..."}</Row>
              <Row label="Modified">{props ? when(props.modifiedAt) : "..."}</Row>
            </dl>
          </section>

          <section>
            <h4>Video</h4>
            <dl>
              <Row label="Length">{props ? formatDuration(props.duration) : "..."}</Row>
              <Row label="Resolution">{v?.width && v?.height ? `${v.width} x ${v.height}` : props ? "-" : "..."}</Row>
              <Row label="Frame rate">{v?.fps ? `${Math.round(v.fps * 100) / 100} fps` : props ? "-" : "..."}</Row>
              <Row label="Codec">{v ? codec(v.codec) : props ? "-" : "..."}</Row>
              <Row label="Video bitrate">{v ? rate(v.bitRate) : props ? "-" : "..."}</Row>
              <Row label="Total bitrate">{props ? rate(props.bitRate) : "..."}</Row>
              {v?.pixFmt ? <Row label="Pixel format">{v.pixFmt}</Row> : null}
            </dl>
          </section>
          </div>

          <section className="clip-props-audio">
            <h4>{props ? `Audio, ${props.audio.length} track${props.audio.length === 1 ? "" : "s"}` : "Audio"}</h4>
            {props && props.audio.length > 0 ? (
              <dl>
                {props.audio.map((a, i) => (
                  <Row key={i} label={a.name}>
                    {[codec(a.codec), channels(a.channels, a.layout), a.sampleRate ? `${a.sampleRate / 1000} kHz` : null, a.bitRate ? rate(a.bitRate) : null]
                      .filter(Boolean)
                      .join(", ")}
                  </Row>
                ))}
              </dl>
            ) : (
              <p className="clip-props-none">{props ? "No audio" : "..."}</p>
            )}
          </section>

          <div className="clip-props-pair">
          <section>
            <h4>Edits</h4>
            <dl>
              <Row label="Trim">
                {extra
                  ? extra.trim
                    ? `${formatDuration(extra.trim.start)} to ${formatDuration(extra.trim.end)}, keeps ${formatDuration(extra.trim.end - extra.trim.start)}`
                    : "None"
                  : "..."}
              </Row>
              <Row label="Speed">{extra ? `${extra.speed}x` : "..."}</Row>
              <Row label="Volume">{extra ? volumeText(extra.volume) : "..."}</Row>
              <Row label="Layers">{extra ? (extra.layers ? String(extra.layers) : "None") : "..."}</Row>
            </dl>
          </section>

          <section>
            <h4>Library</h4>
            <dl>
              <Row label="Game">{extra ? (extra.game ?? "None") : "..."}</Row>
              <Row label="Tags">{clip.tags.length ? clip.tags.join(", ") : "None"}</Row>
              <Row label="People">{extra ? (extra.people.length ? extra.people.join(", ") : "None") : "..."}</Row>
              <Row label="Status">{clip.isNewSinceLastSession ? "New, not opened yet" : "Watched"}</Row>
              {overlap ? (
                <Row label="Overlap">
                  {`Shares ${formatDuration(overlap.overlap)} with ${(overlap.earlier === clip.originalName ? overlap.later : overlap.earlier).replace(/^.*\//, "")}`}
                </Row>
              ) : null}
            </dl>
          </section>
          </div>

          <div className="modal-actions clip-props-actions">
            <button type="button" className="btn btn-ghost" onClick={() => void window.clips.revealClip(clip.originalName)}>
              <FolderOpen size={14} /> Reveal in Explorer
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() =>
                void window.clips.openClipExternal(clip.originalName).then((r) => {
                  if (!r?.success) toast.show("Couldn't open the file", "error");
                })
              }
            >
              <ExternalLink size={14} /> Open with default app
            </button>
            <button type="button" className="btn btn-ghost" disabled={!props} onClick={copyPath}>
              <Copy size={14} /> Copy path
            </button>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
