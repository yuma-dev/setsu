export interface View {
  route: "library" | "feed" | "playtime" | "settings" | "profile";
  section?: string;
  userId?: string;
  /** open the player: index in newest-first order, or an originalName */
  clip?: number | string;
  /** js run in the frame once the view is up, e.g. "__showOnboarding()" */
  run?: string;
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
  rendererUrl?: string;
  preload?: string;
}

export interface StudioApi {
  doc(): Promise<Doc>;
  updateFrame(id: string, patch: Partial<Frame>): Promise<Frame>;
  addFrame(def: Partial<Frame>): Promise<Frame>;
  removeFrame(id: string): Promise<void>;
  partition(scenario: string, frameId: string): Promise<string>;
  setZoom(frameId: string, factor: number): Promise<void>;
  frameAttached(frameId: string, wcId: number): Promise<boolean>;
  capture(frameId: string): Promise<{ url: string; at: number }>;
  navigate(frameId: string): Promise<void>;
  devtools(frameId: string): Promise<void>;
  resetScenario(name: string): Promise<void>;
  addScenario(name: string): Promise<string>;
  openLog(name: string): Promise<void>;
  reply(id: number, ok: boolean, value: unknown): Promise<void>;
  onDoc(cb: (doc: Doc) => void): () => void;
  onCmd(cb: (c: { id: number; cmd: string; args: Record<string, unknown> }) => void): () => void;
  onFrameReady(cb: (r: { frameId: string | null }) => void): () => void;
  onSourceChanged(cb: (r: { at: number }) => void): () => void;
  onBackend(cb: (r: { scenario: string; state: string; code?: number }) => void): () => void;
}

declare global {
  interface Window {
    studio: StudioApi;
  }
}

export type Mode = "use" | "select";
