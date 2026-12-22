import { useId, type CSSProperties } from "react";
import config from "./micBuilder.json";
import { DEFAULT_CODE, micOf, type MicModel } from "./micLibrary";

// a mic look is one short string in the engine config, "mic-" plus one of
//   headset              the shapes for headsets, webcams and clip-ons, and three names from before the library
//   lib-shure-sm7b       a library picture
//   b-2230, b-223-ff00aa a built one: body, grille, mount, then a palette digit or a hex colour
// the engine only takes letters, digits and dashes there, 32 at most

// public/mics is copied next to the built app once, the standalone window sits a folder deeper
const root = new URL(document.documentElement.dataset.mics ?? "mics/", document.baseURI).href;

export const builder = config;
export const micLookOf = (model: MicModel) => (/^(headset|webcam|clip-on)$/.test(model.id) ? model.id : "lib-" + model.id);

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
    <span className={className} style={style} aria-hidden>
      <svg viewBox="0 0 640 640">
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
        <image width="640" height="640" href={shell + ".avif"} />
        <image width="640" height="640" href={shell + ".avif"} filter={`url(#${id}f)`} mask={`url(#${id}m)`} />
      </svg>
      <i style={{ maskImage: `url("${shell}-light.webp")`, maskMode: "luminance" }} />
    </span>
  );
}

// two layers, here and in Built: the mic in neutral light, and its coloured light as a mask over --tint
export function MicArt({ look, className = "", style, lazy }: { look: string | undefined; className?: string; style?: CSSProperties; lazy?: boolean }) {
  const cls = "sm-micpic " + className;
  const code = codeOf(look);
  if (code) return <Built code={code} className={cls} style={style} />;
  const mic = micOf(look);
  const file = `${root}${mic.brand ? "brands/" : ""}${mic.id}`;
  return (
    <span className={cls} style={style} aria-hidden>
      <img src={file + ".avif"} alt="" draggable={false} loading={lazy ? "lazy" : undefined} decoding="async" />
      <i style={{ maskImage: `url("${file}-light.webp")`, maskMode: "luminance" }} />
    </span>
  );
}
