import { useEffect, useMemo, useState } from "react";
import { useToast } from "../ui/Toast";
import { useSettings } from "../settings/SettingsContext";
import { clipdipBridge } from "../settings/sections/clipdip/ClipdipContext";
import { refreshPlaytime, setView, usePlaytime } from "./store";
import { build, type GameInfo } from "./model";

export interface Tracking {
  enabled: boolean | null;
  onEnabled: (on: boolean) => void;
  /** null while unknown. the log is written by the recorder process, so nothing is tracked while it is closed */
  running: boolean | null;
  /** false on machines the recorder can't run on at all */
  supported: boolean;
  onStart: () => void;
  games: GameInfo[];
  hidden: Set<string>;
  onHidden: (id: string, hide: boolean) => void;
  onDelete: () => Promise<void>;
  hasData: boolean;
  since: Date | null;
  gamesSince: Date | null;
}

/** the recorder switch, hidden games and delete, shared by the page's gear and the settings section */
export function useTracking(pollMs = 60_000): Tracking {
  const toast = useToast();
  const { settings, set } = useSettings();
  const { data, hues, at } = usePlaytime(pollMs);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [running, setRunning] = useState<boolean | null>(null);
  const [supported, setSupported] = useState(true);

  const hidden = useMemo(() => new Set<string>((settings.playtimeHidden as string[] | undefined) ?? []), [settings.playtimeHidden]);

  useEffect(() => {
    const b = clipdipBridge();
    void b
      .getConfig()
      .then(({ config }) => setEnabled(config?.playtime?.enabled !== false))
      .catch(() => setEnabled(true));
    const status = () =>
      b
        .getStatus()
        .then((s) => {
          setRunning(s.running);
          setSupported(s.supported !== false);
        })
        .catch(() => setRunning(null));
    void status();
    const t = setInterval(status, 15_000);
    return () => clearInterval(t);
  }, []);

  const base = useMemo(() => (data ? build(data, [], new Set(), hues, at || Date.now()) : null), [data, hues, at]);

  return {
    enabled,
    onEnabled: (on) => {
      setEnabled(on);
      clipdipBridge()
        .setConfig({ playtime: { enabled: on } })
        .catch(() => toast.show("Could not save the recorder setting", "error"));
    },
    running,
    supported,
    onStart: () => {
      clipdipBridge()
        .start()
        .then((r) => {
          if (r.success) setRunning(true);
          else toast.show(r.error || "Could not start Setsu Recorder", "error");
        })
        .catch(() => toast.show("Could not start Setsu Recorder", "error"));
    },
    games: base ? [...base.games.values()] : [],
    hidden,
    onHidden: (id, hide) => {
      const next = new Set(hidden);
      if (hide) next.add(id);
      else next.delete(id);
      void set("playtimeHidden", [...next]);
    },
    onDelete: async () => {
      await window.clips.deletePlaytime();
      setView({ mode: "week", off: 0, game: null, person: null });
      await refreshPlaytime();
      toast.show("Playtime history deleted");
    },
    hasData: !!data && (data.games.length > 0 || data.pc.length > 0),
    since: base?.first ?? null,
    gamesSince: base?.gamesFirst ?? null,
  };
}
