import { useState } from "react";
import { Check, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";

type Builder = NonNullable<NonNullable<Window["mixStudy"]>["studio"]>["builder"];
type Props = {
  builder: Builder;
  initial: string;
  apply(code: string): void;
  cancel(): void;
};

const groups = [
  ["body", "Body"], ["head", "Grille"], ["mount", "Mount"]
] as const;

export function MicrophoneBuilder({builder,initial,apply,cancel}: Props) {
  const [draft,setDraft] = useState(initial);
  const [zoom,setZoom] = useState(false);
  const image = builder.image(draft);
  const change = (axis:number,index:number) => draft.slice(0,axis)+index+draft.slice(axis+1);
  const [body,head,mount] = groups.map(([axis],i)=>builder[axis][Number(draft[i])]);
  const finish = builder.finishInfo(draft);
  const setFinish = (token:string) => setDraft(draft.slice(0,3)+token);
  const zoomLabel = zoom ? "Show whole microphone" : "Inspect grille";
  return <>
    <div className="sm-builder">
      <div className="sm-sample">
        <button className="sm-zoom" aria-label={zoomLabel} title={zoomLabel} aria-pressed={zoom}
          onClick={()=>setZoom(!zoom)}
          onPointerMove={e=>{
            if (!zoom) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const x = (e.clientX-rect.left)/rect.width;
            const y = (e.clientY-rect.top)/rect.height;
            e.currentTarget.style.setProperty("--focus",x*100+"% "+y*100+"%");
          }}
          onPointerLeave={e=>e.currentTarget.style.removeProperty("--focus")}>
          <img className="sm-large" src={image} alt={[finish.name,body,head,mount].join(", ")}
            style={{transformOrigin: mount==="Hanging" || mount==="Upright" ? "var(--focus, 27% 53%)" : "var(--focus, 50% 24%)"}} />
          <span>{zoom ? <ZoomOut/> : <ZoomIn/>}</span>
        </button>
        <div className="sm-head">
          <span className="sm-art"><img src={image} alt="" /></span>
          <div><strong>{body}</strong><small>{mount} · {head}</small></div>
        </div>
      </div>
      <div className="sm-parts">
        {groups.map(([axis,label],i)=>
          <div key={axis} role="group" aria-label={label}>
            <div className="sm-part-label">{label}</div>
            <div className={"sm-options sm-part-"+axis}>
              {builder[axis].map((name,j)=>{
                const code = change(i,j);
                return <button key={name} title={name} aria-label={name}
                  aria-pressed={Number(draft[i])===j} onClick={()=>setDraft(code)}>
                  <img src={builder.image(code)} alt="" />{name}
                </button>;
              })}
            </div>
          </div>)}
        <div role="group" aria-label="Finish">
          <div className="sm-part-label">Finish <small>{finish.name}</small></div>
          <div className="sm-options sm-part-finish">
            {builder.finish.map((name,j)=>{
              const token = j.toString(16);
              const selected = draft.slice(3)===token;
              return <button key={name} title={name} aria-label={name} aria-pressed={selected} onClick={()=>setFinish(token)}>
                <span style={{backgroundColor:builder.swatches[j]}}>{selected && <Check/>}</span>
              </button>;
            })}
            <label className="sm-custom" title="Custom color">
              <input aria-label="Custom color" type="color" value={finish.color} onChange={e=>setFinish(e.target.value)} />
              Custom
            </label>
          </div>
        </div>
      </div>
    </div>
    <div className="sm-actions">
      <button disabled={initial===draft} onClick={()=>setDraft(initial)}><RotateCcw />Reset</button>
      <button onClick={cancel}>Cancel</button>
      <button className="sm-apply" onClick={()=>apply(draft)}>Use icon</button>
    </div>
  </>;
}
