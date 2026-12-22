import { useId, type CSSProperties } from "react";
import dynamic from "./icons/dynamic.webp";
import condenser from "./icons/condenser.webp";
import headset from "./icons/headset.webp";
import webcam from "./icons/webcam.webp";
import clipOn from "./icons/clip-on.webp";
import usb from "./icons/usb.webp";
import config from "./micBuilder.json";
import { DEFAULT_CODE, searchMics, type MicModel } from "./micLibrary";

// a mic look is one short string in the engine config, "mic-" plus one of
//   headset              the first six drawings, kept for headsets, webcams and clip-ons
//   lib-shure-sm7b       a library picture
//   b-2230, b-223-ff00aa a built one: body, grille, mount, then a palette digit or a hex colour
// the engine only takes letters, digits and dashes there, 32 at most

const SIMPLE: Record<string, string> = { dynamic, condenser, headset, webcam, "clip-on": clipOn, usb };

// public/mics is copied next to the built app once, the standalone window sits a folder deeper
const root = new URL(document.documentElement.dataset.mics ?? "mics/", document.baseURI).href;

export const builder = config;
export const micImage = (model: MicModel) => (model.group === "simple" ? SIMPLE[model.id] : `${root}${model.id}.webp`);
export const micLookOf = (model: MicModel) => (model.group === "simple" ? model.id : "lib-" + model.id);

export function codeOf(look: string | undefined): string | null {
  const m = /^b-([0-4][0-5][0-6])(?:([0-9a-f])|-([0-9a-f]{6}))$/.exec(look ?? "");
  return m ? m[1] + (m[2] ?? "#" + m[3]) : null;
}
export const lookOf = (code: string) => "b-" + code.replace("#", "-");
export const startCode = (look: string | undefined) => codeOf(look) ?? (/sm7|mv7|broadcast|dynamic/.test(look ?? "") ? "2230" : DEFAULT_CODE);

export function finishOf(code: string) {
  const token = code.slice(3);
  if (token[0] === "#") return { name: token, color: token };
  const i = parseInt(token, 16);
  return { name: config.finish[i], color: config.swatches[i] };
}

// remaps the midtones of the grey render and leaves its shadows and highlights. the mask keeps the
// grille, the controls and the stand out of it
const curve = (hex: string, i: number) => {
  const tone = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
  return [0, tone * 0.42, tone, tone + (1 - tone) * 0.39, 1].join(" ");
};

function Built({ code, className, style }: { code: string; className: string; style?: CSSProperties }) {
  const id = useId();
  const shell = `${root}shells/${code.slice(0, 3)}`;
  const { color } = finishOf(code);
  return (
    <svg className={className} style={style} viewBox="0 0 640 640" aria-hidden>
      <mask id={id + "m"} maskUnits="userSpaceOnUse" x="0" y="0" width="640" height="640">
        <image width="640" height="640" href={shell + "-mask.webp"} />
      </mask>
      <filter id={id + "f"} colorInterpolationFilters="sRGB">
        <feComponentTransfer>
          <feFuncR type="table" tableValues={curve(color, 0)} />
          <feFuncG type="table" tableValues={curve(color, 1)} />
          <feFuncB type="table" tableValues={curve(color, 2)} />
        </feComponentTransfer>
      </filter>
      <image width="640" height="640" href={shell + ".webp"} />
      <image width="640" height="640" href={shell + ".webp"} filter={`url(#${id}f)`} mask={`url(#${id}m)`} />
    </svg>
  );
}

export function MicArt({ look, className = "", style }: { look: string | undefined; className?: string; style?: CSSProperties }) {
  const cls = "sm-micpic " + className;
  const code = codeOf(look);
  if (code) return <Built code={code} className={cls} style={style} />;
  const model = searchMics("").find((m) => micLookOf(m) === look);
  // a look from a newer setsu falls back to the plain drawing
  return <img className={cls} style={style} src={model ? micImage(model) : (SIMPLE[look ?? ""] ?? dynamic)} alt="" draggable={false} />;
}
