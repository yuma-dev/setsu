import { ALL_SECTIONS, type SectionId } from "./nav";

// the index is read from the sections' own source: every SetRow/SetGroup title and plain string
// description, so a renamed row is found by its new name without anyone touching this file.
// loaded on the first search only, the raw sources are their own lazy chunks
const SOURCES = import.meta.glob<string>("./sections/**/*.tsx", { query: "?raw", import: "default" });

const FILES: Record<SectionId, string[]> = {
  general: ["GeneralSection"],
  discord: ["discord/DiscordSection", "discord/DiscordCard", "discord/ExtensionConfig", "discord/GameList"],
  appearance: ["AppearanceSection"],
  player: ["PlayerSection"],
  audio: ["AnalysisSection", "LoudnessSection"],
  export: ["ExportSection"],
  storage: ["StorageSection"],
  playtime: ["PlaytimeSection"],
  shortcuts: ["ShortcutsSection"],
  cliplib: ["CliplibSection"],
  "dev-messages": [],
  whatsnew: ["WhatsNewSection"],
  experimental: ["ExperimentalSection"],
  about: ["AboutSection"],
  "clipdip-general": ["clipdip/ClipdipGeneralSection"],
  "clipdip-video": ["clipdip/ClipdipVideoSection", "clipdip/QualityCompare"],
  "clipdip-audio": ["clipdip/ClipdipAudioSection"],
  "clipdip-output": ["clipdip/ClipdipOutputSection"],
  "clipdip-hotkeys": ["clipdip/ClipdipHotkeysSection"],
  "clipdip-notifications": ["clipdip/ClipdipNotificationsSection"],
};

interface Entry {
  title: string;
  description: string;
}

let parsed: Map<SectionId, Entry[]> | null = null;
let loading: Promise<void> | null = null;

/** the opening tag only, a row's children carry their own title= attributes (buttons, icons) */
function openingTag(src: string, from: number): string {
  let depth = 0;
  let quote = "";
  for (let i = from; i < src.length && i - from < 4000; i++) {
    const c = src[i];
    // no ' here: an apostrophe in jsx text inside an attribute would swallow the rest
    if (quote) {
      if (c === quote && src[i - 1] !== "\\") quote = "";
    } else if (c === '"' || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return src.slice(from, i);
  }
  return "";
}

const TICK = "`";

/** a plain string attribute: name="x", name={"x"} or name={`x`} without interpolation */
function attr(tag: string, name: string): string | null {
  const m = new RegExp(String.raw`\b${name}=(?:"([^"]+)"|\{"([^"]+)"\}|\{` + TICK + "([^$" + TICK + "]+)" + TICK + String.raw`\})`).exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/\s+/g, " ").trim() : null;
}

function parse(src: string): Entry[] {
  const out: Entry[] = [];
  const re = /<Set(?:Row|Group)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const tag = openingTag(src, m.index);
    const title = attr(tag, "title");
    if (title) out.push({ title, description: attr(tag, "description") ?? "" });
  }
  return out;
}

/** starts the source read once; resolves when the index has the parsed rows */
export function loadSettingsIndex(): Promise<void> {
  if (!loading) {
    loading = (async () => {
      const map = new Map<SectionId, Entry[]>();
      await Promise.all(
        (Object.keys(FILES) as SectionId[]).map(async (id) => {
          const entries: Entry[] = [];
          for (const f of FILES[id]) {
            const load = SOURCES[`./sections/${f}.tsx`];
            if (load) entries.push(...parse(await load().catch(() => "")));
          }
          map.set(id, entries);
        }),
      );
      parsed = map;
    })();
  }
  return loading;
}

// hand-kept words per section that the rendered titles don't use (and the titles from before the
// index read the sources, they still match while it loads)
const TITLES: Record<SectionId, string[]> = {
  general: ["Clip library location", "Current location", "Games", "Find games for older clips", "Tags", "Manage tags", "Startup sound", "Play a sound at startup"],
  discord: [
    "While you play",
    "Show the game you're in",
    "Ranked as Competing",
    "Hours played",
    "Games that show",
    "In the library",
    "Show what you're doing",
    "Clip names",
    "The clip's game",
    "Library facts",
    "Editing and exporting",
  ],
  appearance: ["App font", "Interface font", "New clip indicators", "Greyscale game icons"],
  player: ["Playback", "Preview volume", "Ambient glow", "Card hover glow"],
  audio: ["Audio analysis", "Loudness match"],
  export: ["Export", "Master export preset", "Current strategy", "Import", "Import from SteelSeries"],
  storage: ["Clip folder", "Clean up"],
  playtime: ["Playtime", "Track playtime", "Setsu Recorder", "Games", "Delete history"],
  shortcuts: ["Player shortcuts"],
  cliplib: ["Setsu account", "API tokens", "Create token", "Invite codes", "Invite friends"],
  "dev-messages": ["Release notes", "Broadcasts", "Publish"],
  whatsnew: ["Release notes", "Changelog", "Updates", "Announcements"],
  experimental: ["How these work", "Native media", "Turn it on", "Report a problem"],
  about: ["Updates", "Check for updates", "Report a problem", "Send diagnostics", "Anonymous diagnostics"],
  "clipdip-general": ["Enable Setsu Recorder", "Start with Windows", "Process", "Setsu Recorder binary", "Diagnostics"],
  "clipdip-video": [
    "Clip quality",
    "Smoothness",
    "Clip length",
    "What gets recorded",
    "Screen",
    "Show the mouse cursor",
    "Manual recordings",
    "Advanced",
    "Video format",
    "Bitrate limit",
    "How quality is kept",
    "Exact quality",
    "Bitrate",
    "Exact recording quality",
    "Full picture every",
    "Capture method",
  ],
  "clipdip-audio": ["Sources", "Recorded tracks", "Mixing", "Combined mix track"],
  "clipdip-output": [
    "Clips folder",
    "Filename",
    "Audio bitrate",
    "Game metadata",
    "Capture game metadata",
    "Extract game icon",
    "Save Discord call info",
    "Keep raw files",
    "FFmpeg path",
  ],
  "clipdip-hotkeys": ["Hotkeys"],
  "clipdip-notifications": ["Show notification", "Play sound", "Position", "Auto-dismiss", "Health alerts", "Preview on screen", "Recent notifications"],
};

const SYNONYMS: Partial<Record<SectionId, string>> = {
  discord: "rich presence rpc status activity game details",
  appearance: "theme look font",
  player: "glow volume preview",
  audio: "loudness normalize waveform",
  export: "render preset share",
  storage: "disk space delete",
  playtime: "screen time hours played stats activity games tracking hidden",
  shortcuts: "keybinds keys",
  cliplib: "account login token invite cliplib",
  experimental: "beta alpha experiments features flags native media mux faster saves",
  about: "version update bug",
  "clipdip-general": "recorder clipdip",
  "clipdip-video": "fps frame rate replay buffer length monitor cursor codec bitrate cap limit resolution encoder nvenc av1 hevc h264 qp keyframe compare file size",
  "clipdip-audio": "mic microphone desktop tracks",
  "clipdip-output": "folder path name",
  "clipdip-hotkeys": "keybind shortcut save clip",
  "clipdip-notifications": "toast overlay popup",
};

export interface SearchHit {
  section: SectionId;
  /** the row to bring into view, null when only the section matched */
  title: string | null;
  /** the row matched on its description, shown under the title */
  description?: string;
  /** a Discord game with live details */
  game?: { id: string; name: string };
}

/** sections first by best match, rows under them; `games` adds Discord's live detail games */
export function searchSettings(query: string, games: { id: string; name: string }[] = []): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: (SearchHit & { rank: number })[] = [];
  for (const s of ALL_SECTIONS) {
    const label = s.label.toLowerCase();
    if (label.startsWith(q)) hits.push({ section: s.id, title: null, rank: 0 });
    else if (label.includes(q) || s.blurb.toLowerCase().includes(q) || (SYNONYMS[s.id] ?? "").includes(q))
      hits.push({ section: s.id, title: null, rank: 2 });
    const seen = new Set<string>();
    const rows: Entry[] = [...(parsed?.get(s.id) ?? []), ...TITLES[s.id].map((title) => ({ title, description: "" }))];
    for (const r of rows) {
      const l = r.title.toLowerCase();
      if (seen.has(l)) continue;
      seen.add(l);
      if (l.startsWith(q)) hits.push({ section: s.id, title: r.title, rank: 1 });
      else if (l.includes(q)) hits.push({ section: s.id, title: r.title, rank: 3 });
      else if (q.length > 2 && r.description.toLowerCase().includes(q))
        hits.push({ section: s.id, title: r.title, description: r.description, rank: 4 });
    }
  }
  for (const g of games) {
    const l = g.name.toLowerCase();
    if (l.startsWith(q) || l.includes(` ${q}`)) hits.push({ section: "discord", title: null, game: g, rank: 1 });
  }
  return hits.sort((a, b) => a.rank - b.rank).slice(0, 14);
}
