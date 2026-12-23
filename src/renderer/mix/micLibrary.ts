import models from "./micModels.json" with { type: "json" };

// pictures the look picker offers. micModels.json is brand, then [id, name, kind, other names], one
// picture each. shapes are ours and stand in for whatever has no picture
export interface MicModel {
  id: string;
  name: string;
  brand?: string;
  kind: "mic" | "headset" | "clip";
  terms: string[];
}

export const DEFAULT_CODE = "0000";

export const BRANDS = Object.keys(models);
export const MODELS: MicModel[] = Object.entries(models).flatMap(([brand, rows]) =>
  (rows as string[][]).map(([id, name, kind, ...terms]) => ({ id, name, brand, kind: kind as MicModel["kind"], terms })),
);

const shape = (id: string, name: string, kind: MicModel["kind"], ...terms: string[]): MicModel => ({ id, name, kind, terms });

export const SHAPES: MicModel[] = [
  shape("shape-broadcast", "Broadcast", "mic", "dynamic", "podcast mic", "Electro-Voice RE20", "Heil PR40"),
  shape("shape-condenser", "Condenser", "mic", "BM-800", "studio mic", "Neumann TLM 103", "Behringer C-1", "Marantz MPM-1000", "AKG P120"),
  shape("shape-compact-usb", "Compact USB", "mic", "usb mic", "Razer Seiren Mini", "NZXT Capsule Mini"),
  shape("shape-rgb-desk", "RGB desk", "mic", "gaming mic", "Redragon"),
  shape("shape-handheld", "Handheld", "mic", "vocal mic", "karaoke", "Behringer XM8500"),
  shape("shape-flat-grille", "Flat grille", "mic", "NZXT Capsule", "AKG Lyra"),
  shape("headset", "Headset", "headset", "gaming headset", "headphones", "JBL Quantum", "EPOS", "Sony INZONE", "NZXT Relay"),
  shape("webcam", "Webcam", "clip", "Logitech C920", "Brio", "Facecam"),
  shape("clip-on", "Clip-on", "clip", "lavalier", "lav mic", "DJI Mic", "RØDE Wireless", "Hollyland"),
];

export const MICS = [...MODELS, ...SHAPES];

// looks saved before the pictures were redone
const MOVED: Record<string, string> = {
  dynamic: "shape-broadcast",
  condenser: "shape-condenser",
  usb: "shape-compact-usb",
  "bm-800": "shape-condenser",
  "shure-mv7": "shure-mv7-plus",
  "mv7-upright": "shure-mv7-plus",
  "quadcast-s": "hyperx-quadcast-s",
  at2020: "audio-technica-at2020",
  "rode-nt1-a": "rode-nt1",
  "samson-c01-pro": "samson-c01u-pro",
};

const byId = new Map(MICS.map((m) => [m.id, m]));

/** the picture behind a look. one from a newer setsu gets the plain shape */
export function micOf(look: string | undefined): MicModel {
  const id = (look ?? "").replace(/^lib-/, "");
  return byId.get(MOVED[id] ?? id) ?? SHAPES[0];
}

export const fullName = (mic: MicModel) => (mic.brand ? mic.brand + " " + mic.name : mic.name);

const normalize = (value: string) => value.toLowerCase().replace(/ø/g, "o").replace(/\+/g, "plus").replace(/[^a-z0-9]/g, "");

const labelsOf = (mic: MicModel) => [fullName(mic), mic.name, ...mic.terms].map(normalize);
const LABELS = new Map(MICS.map((m) => [m.id, labelsOf(m)]));

/** every typed word has to be in one name of the mic. a whole name comes first, then names that start with it */
export function searchMics(query: string): MicModel[] {
  const words = query.split(/\s+/).map(normalize).filter(Boolean);
  const q = normalize(query);
  if (!q) return MICS;
  const rank = (mic: MicModel) => {
    const labels = LABELS.get(mic.id)!;
    if (labels.includes(q)) return 0;
    if (labels.some((l) => l.startsWith(q))) return 1;
    return labels.some((l) => l.includes(q) || words.every((w) => l.includes(w))) ? 2 : 3;
  };
  return MICS.map((mic) => ({ mic, at: rank(mic) })).filter((h) => h.at < 3).sort((a, b) => a.at - b.at).map((h) => h.mic);
}

// windows drops the brand and the small print, an "Arctis Nova 7 Wireless Gen 2" shows up as "Arctis Nova 7"
const short = (name: string) => name.replace(/ (wireless|gen \d|signature series|5th generation|hyperspeed|surround|rgb)\b/gi, "");

const GUESSES = MODELS.flatMap((mic) =>
  [...new Set([fullName(mic), mic.name, short(mic.name), ...mic.terms].map(normalize))].filter((l) => l.length > 5).map((label) => ({ mic, label })),
).concat(SHAPES[2].terms.slice(1).map((t) => ({ mic: SHAPES[2], label: normalize(t) })));

const DULL = new Set(["usb", "wireless", "mic", "microphone", "headset", "headphones", "audio", "pro", "gaming", "plus", "gen", "mini", "sound", "rgb", "surround"]);
const wordsOf = (name: string) =>
  [...new Set(name.toLowerCase().replace(/\u00f8/g, "o").split(/[^a-z0-9]+/))].filter((w) => w.length > 1 && !DULL.has(w));
const WORDS = MODELS.map((mic) => ({ mic, brand: wordsOf(mic.brand!), words: wordsOf([fullName(mic), ...mic.terms].join(" ")) }));
const RARE = new Map<string, number>();
for (const { words } of WORDS) for (const w of words) RARE.set(w, (RARE.get(w) ?? 0) + 1);

/** models that share words with the device name, the rarest shared word counts most */
function near(device: string) {
  const said = new Set(wordsOf(device));
  const all = WORDS.map((m) => ({ ...m, at: m.words.reduce((n, w) => n + (said.has(w) ? 1 / RARE.get(w)! : 0), 0) })).filter((m) => m.at);
  // a corsair "elite" is not the arctis one
  const named = all.filter((m) => m.brand.some((w) => said.has(w)));
  const known = (m: MicModel) => COMMON.indexOf(m.id) + 1 || 99;
  return (named.length ? named : all).sort((a, b) => b.at - a.at || known(a.mic) - known(b.mic));
}

/** the picture for a windows device name, when that name carries a whole model name or at least its
 * number. the longest one wins, a "Yeti Nano" is not a "Yeti" */
export function micFor(device: string): MicModel | undefined {
  const name = normalize(device);
  let best: MicModel | undefined;
  let length = 5;
  for (const { mic, label } of GUESSES) if (label.length > length && name.includes(label)) [best, length] = [mic, label.length];
  if (best) return best;
  // "G733 Gaming Headset", "Astro A50 Game"
  const number = wordsOf(device).filter((w) => /^[a-z]*\d{2,}[a-z]*$/.test(w) && RARE.has(w) && RARE.get(w)! <= 4);
  return near(device).find((m) => number.some((w) => m.words.includes(w)))?.mic;
}

// what people have the most, for a device name that says nothing. the order is the one shown
const COMMON = [
  "hyperx-quadcast-s", "blue-yeti", "shure-mv7-plus", "elgato-wave-3-mk2", "fifine-am8", "rode-nt-usb-plus", "hyperx-solocast", "fifine-k688", "fifine-k669", "samson-q2u",
  "arctis-nova-7", "hyperx-cloud-ii", "logitech-g-pro-x", "razer-blackshark-v2-x", "corsair-hs80-rgb-wl", "astro-a50-x", "arctis-nova-pro-wireless", "hyperx-cloud-iii", "razer-kraken-v4-x",
];
// an interface never says which mic is in it
const XLR = /xlr|scarlett|focusrite|audient|\bvolt\b|motu|rodecaster|goxlr|\bumc\d|steinberg|presonus|analogue/i;
const COMMON_XLR = ["shure-sm7b", "rode-podmic", "shure-sm58", "audio-technica-at2020", "rode-nt1", "shure-mv7-plus"];

/** what the device might look like, best first. its own picture if the name gives it away, then the
 * ones close to that name, then the ones many people have */
export function suggestMics(device: string, headset: boolean, count = 6): MicModel[] {
  const own = micFor(device);
  const kind = own ? own.kind : headset ? "headset" : "mic";
  const xlr = !own && kind === "mic" && XLR.test(device);
  const close = xlr ? [] : near(own ? device + " " + fullName(own) : device).filter((m) => m.mic.kind === kind).map((m) => m.mic);
  const common = (xlr ? COMMON_XLR : COMMON).map((id) => byId.get(id)!).filter((m) => m.kind === kind);
  // a brand with sixty mics would leave no room for the others
  return [...new Set([...(own ? [own] : []), ...close.slice(0, count - 2), ...common, ...close])].slice(0, count);
}
