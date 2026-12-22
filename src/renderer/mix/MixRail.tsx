import { useEffect, useMemo, useState, type CSSProperties } from "react";
import Icon from "./Icon";
import { MicArt } from "./mics";
import { call, refresh, useMixStore, useShownMix } from "./engine";
import { appName, type Source } from "./model";
import { APP_DRAG, AppIcon, SOURCE_DRAG, addSend, tint } from "./parts";
import { useUpdate } from "./update";
import "./mix.css";

type App = { name: string; path: string; pid: number | null; route: string | null; active?: boolean; played?: number | null };

const HOUR = 3600;
const ago = (at: number, now: number) => {
  const min = Math.round((now - at) / 60);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : "1 h ago";
};

// the rail on the Mix route: apps heard in the last hour, playing ones first, with the source each
// plays into. drag one onto a source, a closed one is remembered for its next start. below, the sources
// the open mix does not have, drag one in or click it. an engine before eval.11 has no `played`, then every app with a session shows
export default function MixRail() {
  const { online, state } = useMixStore();
  const updating = useUpdate().phase !== "idle";
  const [apps, setApps] = useState<App[]>([]);
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    if (!online) return;
    let stop = false;
    let timer = 0;
    const tick = async () => {
      if (document.visibilityState === "visible") {
        try {
          const reply = await call({ cmd: "apps" }, true);
          if (!stop) {
            setApps(reply.apps ?? []);
            setNow(Date.now() / 1000);
          }
        } catch {
          /* engine away */
        }
      }
      // windows audio sessions, 3 s is plenty and costs one com walk
      if (!stop) timer = window.setTimeout(tick, 3000);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [online]);

  const sources = useMemo(() => new Map(state?.sources.filter((s) => s.kind === "source").map((s) => [s.id, s])), [state]);
  const recent = useMemo(() => {
    const known = apps.some((a) => "played" in a);
    return apps
      .filter((a) => !known || a.active || (!!a.played && now - a.played <= HOUR))
      .sort((a, b) => Number(!!b.active) - Number(!!a.active) || (b.played ?? 0) - (a.played ?? 0) || a.name.localeCompare(b.name));
  }, [apps, now]);
  const shown = useShownMix();
  const mix = state?.mixes.find((m) => m.id === shown);
  const out = mix ? state!.sources.filter((s) => !s.sends[mix.id] || s.sends[mix.id].muted) : [];

  if (updating || !online || !state) return null;
  return (
    <>
      <div className="rail-section rail-section-fixed">
        <div className="rail-section-head">
          <span className="rail-section-title">Played recently</span>
        </div>
        <p className="sm-rail-hint r-label">The last hour. Drag one onto a source to give it its own fader.</p>
        <div className="rail-collections">
          {recent.length ? (
            recent.map((a) => {
              const source = a.route ? sources.get(a.route) : undefined;
              const direct = a.route === "Other Windows device";
              return (
                <div
                  key={a.path}
                  className="rail-collection sm-rail-app"
                  draggable
                  data-closed={a.pid == null}
                  data-rail-tip={appName(a.path)}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(APP_DRAG, a.path);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  title={
                    appName(a.path) +
                    (a.pid == null ? ", closed. Drag it onto a source and it plays there next time" : direct ? ", plays straight to a device, not through Setsu Mix" : ", drag onto a source")
                  }
                >
                  <span className="sm-rail-icon">
                    <AppIcon path={a.path} size={20} />
                    {a.active ? <i className="sm-live" aria-label="playing now" /> : null}
                  </span>
                  <span className="sm-rail-text">
                    <span className="rail-label">{appName(a.path)}</span>
                    <small className="r-label">
                      {source ? (
                        <span className="sm-rail-src" style={tint(source.color) as CSSProperties}>
                          {source.name}
                        </span>
                      ) : direct ? (
                        "Straight to a device"
                      ) : (
                        "System"
                      )}
                      {!a.active && a.played ? " · " + ago(a.played, now) : null}
                    </small>
                  </span>
                </div>
              );
            })
          ) : (
            <p className="sm-rail-hint r-label">Nothing played in the last hour.</p>
          )}
        </div>
      </div>
      {mix && out.length ? (
        <div className="rail-section rail-section-fixed">
          <div className="rail-section-head">
            <span className="rail-section-title">Not used by this mix</span>
          </div>
          <div className="rail-collections">
            {out.map((s) => (
              <Unused key={s.id} source={s} mix={mix.name} add={() => void addSend(s, mix.id)} />
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
}

function Unused({ source: s, mix, add }: { source: Source; mix: string; add(): void }) {
  const [over, setOver] = useState(false);
  return (
    <button
      type="button"
      className="rail-collection sm-rail-app sm-rail-unused"
      style={tint(s.color)}
      data-over={over}
      data-rail-tip={s.name}
      title={`Drag ${s.name} into ${mix}, or click to add it`}
      draggable
      onClick={add}
      onDragStart={(e) => {
        e.dataTransfer.setData(SOURCE_DRAG, s.id);
        e.dataTransfer.effectAllowed = "move";
      }}
      // an app can still be given to a source this mix does not play
      onDragOver={(e) => {
        if (s.kind !== "source" || !e.dataTransfer.types.includes(APP_DRAG)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={async (e) => {
        setOver(false);
        const path = e.dataTransfer.getData(APP_DRAG);
        if (!path || s.kind !== "source") return;
        e.preventDefault();
        await call({ cmd: "app_route", path, channel: s.id });
        await refresh();
      }}
    >
      <span className="sm-rail-icon sm-rail-srcicon">{s.kind === "mic" ? <MicArt look={s.mic} /> : <Icon name={s.icon} size={14} />}</span>
      <span className="sm-rail-text">
        <span className="rail-label">{s.name}</span>
        {s.apps.length ? <small className="r-label">{s.apps.map(appName).join(", ")}</small> : null}
      </span>
    </button>
  );
}
