export interface View {
  route: "library" | "feed" | "playtime" | "mix" | "settings" | "profile";
  section?: string;
  userId?: string;
  /** open the player: index in newest-first order, or an originalName */
  clip?: number | string;
  /** js run in the frame once the view is up, e.g. "__showOnboarding()" */
  run?: string;
  /** state ids from the catalog, run in order once the view is up */
  states?: string[];
}

export interface ViewEntry {
  id: string;
  group: string;
  label: string;
  blurb: string;
  view: View;
}

export interface StateEntry {
  id: string;
  group: "Interaction" | "App";
  label: string;
  /** routes it makes sense on, null for any. "library" means the grid, not the player */
  routes: View["route"][] | null;
}

export interface TraitDef {
  label: string;
  options: { id: string; label: string }[];
}

/** what a scenario starts from; missing keys are the first option */
export interface Traits {
  library?: string;
  account?: string;
  network?: string;
  /** forced on, an empty list is all off, missing is what the real profile has */
  experiments?: string[];
}

export interface Catalog {
  views: ViewEntry[];
  states: StateEntry[];
  traits: Record<"library" | "account" | "network", TraitDef>;
  experiments: { id: string; title: string; stage: string }[];
}

export interface Frame {
  id: string;
  page: string;
  title: string;
  view: View;
  scenario: string;
  x: number;
  y: number;
  w: number;
  h: number;
  capturedAt?: number;
  /** when the view, scenario or size last changed, a capture before it is out of date */
  changedAt?: number;
  /** a mockup, render or image from local/sources.json instead of the app */
  file?: FrameFile;
  /** a release note frame, the note's version in the setsu-messages clone */
  note?: string;
  /** the source it comes from, drawn as a titled box round its frames, or its family's */
  box?: { key: string; title: string; note?: string };
  /** a named group inside that box, from "groups" or a family member in local/sources.json */
  group?: { key: string; title: string; note?: string; dropped?: boolean };
  /** the frame's name inside its box, the label on the canvas */
  short?: string;
  /** a line under the frame on what this alternative is, from "items" */
  caption?: string;
}

/** the one sound setting, local/sound.json: set from the top bar only, kept across launches */
export interface SoundSetting {
  on: boolean;
  volume: number;
}

export type SoundKind = "sfx" | "music";

// one result from the online sound search, freesound, openverse (jamendo, wikimedia) or a kenney pack
export interface OnlineSound {
  id: string;
  source: "freesound" | "kenney" | "jamendo" | "wikimedia";
  title: string;
  author: string;
  license: "cc0" | "by";
  landing: string;
  duration: number | null;
  preview: string;
  wave: string | null;
  downloads?: number;
  rating?: number;
  ratings?: number;
  tags: string[];
  fsid?: number;
  score: number;
  used: boolean;
}

export interface SoundResults {
  results: OnlineSound[];
  errors: Record<string, string>;
}

export interface SoundStatus {
  freesound: { key: boolean; signedIn: boolean; user: string | null };
  kenney: { have: number; total: number; busy: boolean };
}

export interface SoundCredit {
  title: string;
  author: string;
  license: string;
  url: string;
  source: string;
  original?: boolean;
}

export interface FrameFile {
  source: string;
  /** relative to the source folder */
  path: string;
  kind: "html" | "video" | "image";
  /** studio-file://source/path */
  url: string;
  mtime: number;
  /** videos rendered from this page (same folder, one page in it), shown in the motion editor */
  renders?: { path: string; url: string; title: string }[];
  /** the piece's own doc, DESIGN.md in its source folder or the source's doc field */
  doc?: { path: string; exists: boolean };
}

export interface FakeClip {
  file: string;
  source: string;
  name: string;
  date: string;
  favorite: boolean;
  at: number;
}

export interface LibClip {
  file: string;
  name: string;
  createdAt: number;
  fake: boolean;
  favorite: boolean;
}

export interface ClipInfo {
  file: string;
  name: string;
  date: string | null;
  favorite: boolean;
  tags: string[];
  game: { id: string; name: string } | null;
  /** discord ids of everyone in the call, bots left out */
  people: string[];
  channel: string | null;
}

export interface GameRow {
  id: string;
  name: string;
  count: number;
}

export interface PersonRow {
  id: string;
  username: string;
  global_name: string | null;
  nick: string | null;
  avatar_url: string | null;
  /** clips they are in, 0 for a made up friend */
  count: number;
}

export interface Page {
  id: string;
  title: string;
  later?: string;
}

export interface Doc {
  pages: Page[];
  frames: Frame[];
  scenarios: string[];
  traits: Record<string, Traits>;
  catalog: Catalog;
  rendererUrl?: string;
  preload?: string;
}

export interface Rule {
  selector: string;
  /** the selector part that matched, for specificity */
  hit: string;
  spec: number;
  order: number;
  media: string | null;
  /** vite dev id: absolute path of the css file, null for constructed sheets */
  file: string | null;
  decls: { name: string; value: string; important: boolean }[];
}

export interface SourceLoc {
  file: string;
  line: number;
  col?: number;
}

export interface PickInfo {
  path: string;
  tag: string;
  id: string | null;
  classes: string[];
  text: string | null;
  rect: { x: number; y: number; w: number; h: number };
  viewport: { w: number; h: number };
  components: string[];
  source: SourceLoc | null;
  ownerSource: SourceLoc | null;
  computed: Record<string, string>;
  rules: Rule[];
  inline: string | null;
  children: number;
  hasParent: boolean;
}

export type PickMsg =
  | { frameId: string; t: "hello" }
  | { frameId: string; t: "select"; why: string; info: PickInfo | null; more?: PickInfo[] }
  | { frameId: string; t: "rect"; path: string; rect: PickInfo["rect"] }
  | { frameId: string; t: "text"; path: string; before: string; after: string; info: PickInfo }
  | { frameId: string; t: "resize"; path: string; props: Record<string, string>; info: PickInfo };

export interface Comment {
  id: string;
  createdAt: number;
  status: "open" | "resolved";
  frameId: string;
  kind: "comment" | "prompt";
  text: string;
  element: (Partial<PickInfo> & { rule?: { selector: string; file: string; line?: number }; also?: { path: string; source: SourceLoc | null; rule?: { selector: string; file: string } }[] }) | null;
  crop: string | null;
  replies: { at: number; by: string; text: string }[];
  // the T3 thread it was sent to
  thread?: string;
}

export interface T3Status {
  connected: boolean;
  paired: boolean;
  origin: string | null;
  expiresAt: number | null;
  connecting: boolean;
}

export interface AgentThread {
  id: string;
  title?: string;
  status?: string;
  updatedAt?: string;
  link?: string | null;
  settled?: boolean;
}

export interface AgentItem {
  id: string;
  by: "you" | "agent";
  text: string;
  cut: boolean;
  at: string;
  status?: string;
}

export interface AgentSend {
  threadId?: string | null;
  text: string;
  frameId?: string | null;
  commentId?: string | null;
  shot?: boolean;
  // more context under the message, e.g. what the motion editor has selected
  extra?: string | null;
  // point the agent at the hyperframes skills for this message
  skills?: boolean;
}

export interface JournalEntry {
  id: string;
  at: number;
  file: string;
  kind: string;
  summary: string;
  line: number | null;
  by: string;
  undone?: boolean;
}

export interface Journal {
  entries: JournalEntry[];
  checkpoints: { id: string; at: number; name: string; files: Record<string, string> }[];
}

export interface Token {
  name: string;
  value: string;
  file: string;
  block: string;
  line: number;
}

export interface CssTarget {
  file: string;
  selector: string;
  media?: string | null;
}

export interface Mask {
  on: boolean;
  selectors: string[];
}

export interface CastPerson {
  id: string;
  /** the made up name shown in frames */
  name: string;
  /** every real name and handle seen for this id */
  names: string[];
  hue: number;
}

export interface Cast {
  on: boolean;
  /** the signed in account gets a made up name too */
  self: boolean;
  selfId: string | null;
  people: CastPerson[];
}

export interface StudioApi {
  doc(): Promise<Doc>;
  updateFrame(id: string, patch: Partial<Frame>): Promise<Frame>;
  addFrame(def: Partial<Frame>): Promise<Frame>;
  removeFrame(id: string): Promise<void>;
  partition(scenario: string, frameId: string): Promise<string>;
  setZoom(frameId: string, factor: number): Promise<void>;
  hold(frameId: string): Promise<void>;
  frameAttached(frameId: string, wcId: number): Promise<boolean>;
  /** a running guest takes over a frame; switched false means it reloads or is still booting */
  assign(wcId: number, frameId: string): Promise<{ switched: boolean }>;
  /** the guest no longer shows a frame; its scroll positions are kept for that frame */
  release(wcId: number): Promise<void>;
  /** jpeg data url of the guest as it is */
  snap(frameId: string): Promise<string | null>;
  /** resolves after two animation frames in the guest */
  painted(frameId: string): Promise<void>;
  capture(frameId: string): Promise<{ url: string; at: number }>;
  navigate(frameId: string): Promise<void>;
  devtools(frameId: string): Promise<void>;
  resetScenario(name: string): Promise<void>;
  data(scenario: string, op: "list" | "clips" | "add" | "remove" | "generate" | "info" | "edit" | "games" | "people" | "friend", args?: Record<string, unknown>): Promise<unknown>;
  pathOf(file: File): string;
  addScenario(name: string, traits?: Traits): Promise<string>;
  setTraits(name: string, traits: Traits): Promise<Traits>;
  openLog(name: string): Promise<void>;
  reply(id: number, ok: boolean, value: unknown): Promise<void>;
  onDoc(cb: (doc: Doc) => void): () => void;
  onCmd(cb: (c: { id: number; cmd: string; args: Record<string, unknown> }) => void): () => void;
  onFrameReady(cb: (r: { frameId: string | null; wcId: number; ms: number }) => void): () => void;
  onSourceChanged(cb: (r: { at: number }) => void): () => void;
  onBackend(cb: (r: { scenario: string; state: string; code?: number }) => void): () => void;
  /** space pressed or let go while a guest had focus */
  onSpace(cb: (r: { down: boolean }) => void): () => void;
  onNav(cb: (dir: "back" | "fwd") => void): () => void;
  setTool(tool: Mode): Promise<void>;
  mask(next?: Mask): Promise<Mask>;
  cast(next?: { on?: boolean; self?: boolean; rename?: { id: string; name: string } }): Promise<Cast>;
  sound(next?: Partial<SoundSetting>): Promise<SoundSetting>;
  tidy(page: string): Promise<void>;
  reveal(frameId: string): Promise<void>;
  t3(op: "status" | "connect" | "disconnect"): Promise<T3Status>;
  t3(op: "pair", args: { link: string }): Promise<T3Status>;
  agent(op: "threads"): Promise<AgentThread[]>;
  agent(op: "read", args: { threadId: string }): Promise<{ thread: AgentThread; items: AgentItem[] }>;
  agent(op: "send", args: AgentSend): Promise<{ threadId: string }>;
  agent(op: "interrupt", args: { threadId: string }): Promise<unknown>;
  agent(op: "open", args: { link: string }): Promise<void>;
  agent(op: "skills"): Promise<string[]>;
  motion(op: "tween", args: { site: { url: string; line: number; col: number }; change: Record<string, unknown> }): Promise<{ file: string }>;
  motion(op: "clip", args: { url: string; clip: { id: string | null; i: number }; change: Record<string, number | string> }): Promise<{ file: string }>;
  motion(op: "addClip", args: { url: string; attrs: Record<string, string | number> }): Promise<{ file: string; id: string }>;
  motion(op: "removeClip", args: { url: string; clip: { id: string | null; i: number } }): Promise<{ file: string }>;
  motion(op: "sounds", args: { url: string }): Promise<{ id: string; path: string; url: string; size: number; library: boolean }[]>;
  motion(op: "useSound", args: { url: string; id: string }): Promise<{ src: string }>;
  motion(op: "credit", args: { url: string; src: string }): Promise<SoundCredit | null>;
  motion(op: "soundSearch", args: { q: string; kind: SoundKind; license: "by" | "cc0" }): Promise<SoundResults>;
  motion(op: "soundSimilar", args: { id: string; license: "by" | "cc0" }): Promise<SoundResults>;
  motion(op: "soundFetch", args: { id: string; kind: SoundKind }): Promise<{ id: string; path: string; url: string; size: number; library: boolean; name: string; duration: number | null }>;
  motion(op: "soundStatus" | "soundLogin" | "soundLogout"): Promise<SoundStatus>;
  motion(op: "source", args: { site: { url: string; line: number; col: number } }): Promise<{ file: string; line: number; text: string; method: string }>;
  motion(op: "remove", args: { site: { url: string; line: number; col: number } }): Promise<{ file: string }>;
  motion(op: "add", args: { anchor: { url: string; line: number; col: number }; selector: string; method?: "to" | "from" | "fromTo" | "set"; vars: Record<string, string | number | boolean>; from?: Record<string, string | number | boolean>; position: number }): Promise<{ file: string; text: string }>;
  motion(op: "css", args: { url: string; name: string; change: { delay?: number; duration?: number } }): Promise<{ file: string }>;
  motion(op: "sections", args: { url: string }): Promise<{ line: number; title: string }[]>;
  motion(op: "undo", args: { url: string }): Promise<{ file: string; left: number }>;
  pick(frameId: string, cmd: "selectPath" | "parent" | "child" | "refresh" | "preview" | "clearPreview" | "editText" | "clear" | "rectOf", arg?: unknown): Promise<unknown>;
  metrics(): Promise<unknown>;
  cssSet(args: CssTarget & { prop: string; value: string }): Promise<JournalEntry | { unchanged: true }>;
  cssRead(args: CssTarget): Promise<{ file: string; line: number; decls: { name: string; value: string }[] } | null>;
  cssAddRule(args: { file: string; selector: string; decls: Record<string, string> }): Promise<JournalEntry>;
  textSet(args: { before: string; after: string; file?: string }): Promise<JournalEntry>;
  tokens(): Promise<Token[]>;
  tokenSet(args: { name: string; value: string; file: string; block: string }): Promise<JournalEntry>;
  journal(): Promise<Journal>;
  undo(id: string, force?: boolean): Promise<JournalEntry>;
  undoLast(): Promise<JournalEntry | null>;
  checkpoint(name: string): Promise<unknown>;
  restore(id: string): Promise<unknown>;
  openSource(file: string, line?: number | null): Promise<void>;
  comments(): Promise<Comment[]>;
  addComment(c: { frameId: string; kind: Comment["kind"]; text: string; element: Comment["element"] }): Promise<Comment>;
  updateComment(id: string, patch: Partial<Comment>): Promise<Comment>;
  removeComment(id: string): Promise<void>;
  copyComment(id: string): Promise<void>;
  onPick(cb: (m: PickMsg) => void): () => void;
  onJournal(cb: (j: Journal) => void): () => void;
  onComments(cb: (c: Comment[]) => void): () => void;
  onNote(cb: (n: { text: string }) => void): () => void;
  onCast(cb: (c: Cast) => void): () => void;
}

declare global {
  interface Window {
    studio: StudioApi;
  }
}

// use: the app as is. select: frames on the canvas. inspect: elements inside frames. comment: pin notes
export type Mode = "use" | "select" | "inspect" | "comment";
