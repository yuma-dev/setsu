// the curve the engine's shape effect draws in sound. same filters as openwave/src/builtin_dsp.rs
// (EqBand::coeffs), change both together. eq.test compares them at the points the rust test measures

export type Shape = "Bell" | "LowShelf" | "HighShelf" | "LowCut" | "HighCut";
export interface Band {
  enabled: boolean;
  shape: Shape;
  freq_hz: number;
  gain_db: number;
  q: number;
}

const RATE = 48000;
const TAU = Math.PI * 2;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
type Coeffs = [b0: number, b1: number, b2: number, a1: number, a2: number];
const FLAT: Coeffs = [1, 0, 0, 0, 0];
const over = (a0: number, b0: number, b1: number, b2: number, a1: number, a2: number): Coeffs => [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];

function cut(high: boolean, freq: number, q: number): Coeffs {
  const w = (TAU * clamp(freq, 10, RATE * 0.45)) / RATE;
  const alpha = Math.sin(w) / (2 * clamp(q, 0.1, 18));
  const c = Math.cos(w);
  const s = high ? 1 : -1;
  return over(1 + alpha, (1 + s * c) / 2, -s * (1 + s * c), (1 + s * c) / 2, -2 * c, 1 - alpha);
}

function shelf(high: boolean, freq: number, q: number, gain: number): Coeffs {
  if (Math.abs(gain) < 1e-4) return FLAT;
  const w = (TAU * clamp(freq, 10, RATE * 0.45)) / RATE;
  const a = 10 ** (gain / 40);
  const k = (2 * Math.sqrt(a) * Math.sin(w)) / (2 * clamp(q, 0.1, 18));
  const c = high ? -Math.cos(w) : Math.cos(w);
  const s = high ? -1 : 1;
  return over(
    a + 1 + (a - 1) * c + k,
    a * (a + 1 - (a - 1) * c + k),
    s * 2 * a * (a - 1 - (a + 1) * c),
    a * (a + 1 - (a - 1) * c - k),
    s * -2 * (a - 1 + (a + 1) * c),
    a + 1 + (a - 1) * c - k,
  );
}

// Vicanek's matched bell, keeps its shape up to 20 kHz
function bell(freq: number, qIn: number, gain: number): Coeffs {
  if (Math.abs(gain) < 1e-4) return FLAT;
  const f0 = clamp(freq, 10, RATE * 0.49);
  const q = clamp(qIn, 0.05, 40);
  const a = 10 ** (gain / 40);
  const w0 = (TAU * f0) / RATE;
  const zeta = 1 / (2 * q * a);
  const root = Math.sqrt(Math.abs(1 - zeta * zeta)) * w0;
  const a1 = -2 * Math.exp(-zeta * w0) * (zeta <= 1 ? Math.cos(root) : Math.cosh(root));
  const a2 = Math.exp(-2 * zeta * w0);
  const analog = (f: number) => {
    const w = f / f0;
    const re = (1 - w * w) ** 2;
    return (re + ((w * a) / q) ** 2) / (re + (w / (a * q)) ** 2);
  };
  const A0 = (1 + a1 + a2) ** 2;
  const A1 = (1 - a1 + a2) ** 2;
  const s = Math.sin(w0 / 2) ** 2;
  const [p0, p1, p2] = [1 - s, s, 4 * (1 - s) * s];
  const B1 = A1 * analog(RATE / 2);
  const B2 = (analog(f0) * (A0 * p0 + A1 * p1 - 4 * a2 * p2) - A0 * p0 - B1 * p1) / p2;
  const w = (Math.sqrt(A0) + Math.sqrt(B1)) / 2;
  const b0 = (w + Math.sqrt(Math.max(0, w * w + B2))) / 2;
  const out: Coeffs = [b0, (Math.sqrt(A0) - Math.sqrt(B1)) / 2, -B2 / (4 * b0), a1, a2];
  return out.every(Number.isFinite) ? out : FLAT;
}

function coeffs(band: Band): Coeffs {
  if (!band.enabled) return FLAT;
  const { freq_hz: f, gain_db: g, q } = band;
  switch (band.shape) {
    case "Bell": return bell(f, q * Math.SQRT1_2, g);
    case "LowShelf": return shelf(false, f, q * 0.841, g);
    case "HighShelf": return shelf(true, f, q * 0.771, g);
    case "LowCut": return cut(true, f, q);
    case "HighCut": return cut(false, f, q);
  }
}

/** dB at each frequency, all bands together */
export function response(bands: Band[], freqs: number[]): number[] {
  const all = bands.map(coeffs);
  return freqs.map((f) => {
    const w = (TAU * f) / RATE;
    const [c1, s1, c2, s2] = [Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w)];
    return all.reduce((db, [b0, b1, b2, a1, a2]) => {
      const num = (b0 + b1 * c1 + b2 * c2) ** 2 + (b1 * s1 + b2 * s2) ** 2;
      const den = (1 + a1 * c1 + a2 * c2) ** 2 + (a1 * s1 + a2 * s2) ** 2;
      return db + 10 * Math.log10(Math.max(1e-24, num / den));
    }, 0);
  });
}

export const LOW = 20;
export const HIGH = 20000;
/** 0..1 across the graph, log like every eq */
export const toX = (freq: number) => Math.log(freq / LOW) / Math.log(HIGH / LOW);
export const toFreq = (x: number) => LOW * (HIGH / LOW) ** clamp(x, 0, 1);

export const hz = (f: number) => (f >= 1000 ? Number((f / 1000).toFixed(2)) + " kHz" : Number(f.toFixed(f < 100 ? 1 : 0)) + " Hz");
/** "1.2k", "3,5 dB" or "250 Hz" typed by hand, null when there is no number in it */
export function parseNumber(text: string): number | null {
  const m = /^\s*([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+))\s*(k)?/i.exec(text);
  return m ? Number(m[1].replace(",", ".")) * (m[2] ? 1000 : 1) : null;
}

// MAX_EQ_BANDS in builtin_dsp.rs
export const MAX_BANDS = 24;
export const isCut = (b: Band) => b.shape === "LowCut" || b.shape === "HighCut";

// where a bell has half its gain left, as a factor on its frequency. |1 - w^2| / w = 1 / Q there,
// whatever the gain is, with q / sqrt(2) as the analog Q. that is where the width handles sit
export function edge(q: number, side: number) {
  const half = Math.SQRT1_2 / q;
  const up = half + Math.sqrt(1 + half * half);
  return side > 0 ? up : 1 / up;
}
/** the q that puts the handle of that side there */
export function qAt(factor: number, side: number) {
  const w = Math.max(1.0001, side > 0 ? factor : 1 / factor);
  return (Math.SQRT2 * w) / (w * w - 1);
}

const band = (shape: Shape, freq_hz: number, gain_db = 0, q = 1): Band => ({ enabled: true, shape, freq_hz, gain_db, q });
export const PRESETS: [string, Band[]][] = [
  ["Flat", [band("LowCut", 80, 0, 0.707), band("Bell", 250), band("Bell", 3000), band("HighShelf", 9000, 0, 0.707)]],
  ["Warmer", [band("LowCut", 70, 0, 0.707), band("Bell", 180, 3, 0.8), band("Bell", 3000, -1.5, 0.8), band("HighShelf", 9000, -1, 0.707)]],
  ["Clearer", [band("LowCut", 90, 0, 0.707), band("Bell", 320, -3, 1), band("Bell", 3400, 3.5, 0.9), band("HighShelf", 10000, 2.5, 0.707)]],
  ["Less boomy", [band("LowCut", 110, 0, 0.707), band("Bell", 200, -4.5, 1), band("Bell", 3000, 1, 0.8), band("HighShelf", 9000, 0, 0.707)]],
];
