// pictures the look picker offers. "model" rows are renders of that microphone, "shape" rows are
// generic and only list devices they look like, so search finds something close
export interface MicModel {
  id: string;
  name: string;
  group: "model" | "shape" | "simple";
  note?: string;
  terms: string[];
}

export const DEFAULT_CODE = "0000";

const model = (id: string, name: string, terms: string[] = [], note?: string): MicModel => ({ id, name, group: "model", terms, note });
const shape = (id: string, name: string, ...terms: string[]): MicModel => ({ id: "shape-" + id, name, group: "shape", terms });
const simple = (id: string, name: string, ...terms: string[]): MicModel => ({ id, name, group: "simple", terms });

export const MICS: MicModel[] = [
  model("shure-sm7b", "Shure SM7B"),
  model("shure-mv7", "Shure MV7", [], "Hanging"),
  model("mv7-upright", "Shure MV7", ["MV7 upright"], "Upright"),
  model("quadcast-s", "QuadCast S", ["HyperX QuadCast S"]),
  model("blue-yeti", "Blue Yeti", ["Logitech G Yeti", "Yeti Stereo Microphone"]),
  model("razer-seiren-x", "Razer Seiren X"),
  model("blue-snowball", "Blue Snowball"),
  model("at2020", "AT2020", ["Audio-Technica AT2020"]),
  model("rode-nt1-a", "RØDE NT1-A"),
  model("samson-c01-pro", "Samson C01 Pro", ["Samson C01U Pro"]),
  model("bm-800", "BM-800"),
  model("shure-sm57", "Shure SM57"),
  model("shure-sm58", "Shure SM58"),
  shape("rgb-desk", "RGB desk", "Fifine A6V", "Fifine A8", "HyperX QuadCast", "HyperX QuadCast 2"),
  shape("broadcast", "Broadcast", "Shure SM7dB", "Shure MV7+", "RØDE PodMic", "RØDE Procaster", "Fifine AM8", "Fifine K688"),
  shape("condenser", "Condenser", "AT2020USB+", "RØDE NT1", "Fifine K669B", "RØDE NT-USB"),
  shape("compact-usb", "Compact USB", "Razer Seiren Mini", "HyperX SoloCast", "Blue Yeti Nano", "Razer Seiren V3 Mini"),
  shape("handheld", "Handheld", "Shure Beta 58A", "Sennheiser e835"),
  shape("flat-grille", "Flat grille", "Elgato Wave:3", "Elgato Wave:1", "Elgato Wave DX"),
  simple("headset", "Headset", "Arctis", "Cloud", "BlackShark", "gaming headset"),
  simple("webcam", "Webcam", "Logitech C920", "Brio", "Facecam"),
  simple("clip-on", "Clip-on", "lavalier", "DJI Mic", "RØDE Wireless"),
];

const normalize = (value: string) => value.toLowerCase().replace(/ø/g, "o").replace(/\+/g, "plus").replace(/[^a-z0-9]/g, "");

/** exact names first, otherwise library order. an empty query is everything */
export function searchMics(query: string): (MicModel & { match: string })[] {
  const q = normalize(query);
  const hits = [];
  for (const mic of MICS) {
    const labels = [mic.name, ...mic.terms];
    const exact = labels.find((l) => normalize(l) === q);
    const match = exact ?? labels.find((l) => normalize(l).includes(q));
    if (match) hits.push({ ...mic, match, exact: !!exact });
  }
  return hits.sort((a, b) => Number(b.exact) - Number(a.exact));
}

/** the picture for a windows device name, only when that name carries a whole model name. the longest
 * one wins, a "Yeti Nano" is not a "Yeti" */
export function micFor(device: string): MicModel | undefined {
  const name = normalize(device);
  let best: MicModel | undefined;
  let length = 5;
  for (const mic of MICS) {
    if (mic.group === "simple") continue;
    for (const label of [mic.name, ...mic.terms]) {
      const l = normalize(label);
      if (l.length > length && name.includes(l)) [best, length] = [mic, l.length];
    }
  }
  return best;
}
