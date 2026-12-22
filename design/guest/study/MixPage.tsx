import { MicrophoneBuilder } from "./MicrophoneBuilder";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { AudioLines, Check, ChevronDown, Columns3, Headphones, MessageCircle, Mic, Monitor, Music, Radio, Settings, Tv, Volume2, VolumeX, Zap } from "lucide-react";
import dynamic from "../../../src/renderer/mix/icons/dynamic.webp";
import condenser from "../../../src/renderer/mix/icons/condenser.webp";
import headset from "../../../src/renderer/mix/icons/headset.webp";
import webcam from "../../../src/renderer/mix/icons/webcam.webp";
import lav from "../../../src/renderer/mix/icons/clip-on.webp";
import usb from "../../../src/renderer/mix/icons/usb.webp";
import "./mix.css";

const originalLooks = { Dynamic: dynamic, Condenser: condenser, Headset: headset, Webcam: webcam, "Clip-on": lav, USB: usb };
type Level = { id: string; level: number; isMuted: boolean };
type Mix = Level & { name: string };
type Channel = Mix & { previewLabel?: string; previewStyle?: string; type: string; mixes: Level[]; apps?: string[]; rack?: string[] };
type Meter = { id: string; levelLeftPercentage: number; levelRightPercentage: number };
type Edit = ReturnType<NonNullable<Window["mixStudy"]>["connect"]>["edit"];
const sources: Record<string,[typeof Monitor,string]> = {
  System: [Monitor,"#5bd9f8"], Music: [Music,"#b6ed4b"], "Voice Chat": [MessageCircle,"#8695ff"],
  Effects: [Zap,"#ffc55d"], Speaker: [Volume2,"#5ce0ba"], Laggy: [Radio,"#f88b7b"]
};
const dest: Record<string,[typeof Monitor,string,string]> = {
  "Personal Mix":[Headphones,"#70b5ff","Headphones"], "Stream Mix":[Radio,"#cc86eb","Stream"],
  "Microphone FX":[Mic,"#ffc64f","Microphone FX"], "TV ONLY":[Tv,"#57d6ad","TV only"],
  "Voice Chat Normalized":[MessageCircle,"#ff83bf","Voice chat"]
};
const destination = (name:string):[typeof Monitor,string,string] => dest[name] ?? [AudioLines,"#afa3ff",name];
const tint = (color:string) => ({"--tint":color} as CSSProperties);
const replace = <T extends Level>(list: T[], next: T) => list.map(item => item.id === next.id ? next : item);

function Fader({ name, value, change, vertical=false }: { name: string; value: Level; change: (patch: Partial<Level>) => void; vertical?: boolean }) {
  const [preview, setPreview] = useState<number>();
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);
  const position = preview ?? Math.round(100 * value.level);
  useEffect(() => { if (!pending.current) setPreview(undefined); }, [value.level]);
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);
  return <>
    <input aria-label={name + " volume"} type="range" min="0" max="100" value={position}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      style={{"--level":position+"%"} as CSSProperties}
      onChange={e => {
        latest.current = e.currentTarget.valueAsNumber;
        setPreview(latest.current);
        if (pending.current) return;
        pending.current = setTimeout(() => {
          pending.current = null;
          change({ level: latest.current / 100 });
          setPreview(undefined);
        }, 65);
      }} />
    <output>{position}<small>%</small></output>
    <button className="sm-mute" aria-label={(value.isMuted ? "Unmute " : "Mute ") + name}
      aria-pressed={value.isMuted} onClick={() => change({ isMuted: !value.isMuted })}>
      {value.isMuted ? <VolumeX /> : <Volume2 />}{value.isMuted ? "Unmute" : "Mute"}
    </button>
  </>;
}

export default function MixPage() {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [mixes, setMixes] = useState<Mix[]>([]);
  const [mix, select] = useState("");
  const [routing, setRouting] = useState(false);
  const [dense, setDense] = useState(() => localStorage.getItem("mix-dense")==="1");
  const [options, setOptions] = useState("");
  const [error, setError] = useState("");
  const [picker, pick] = useState<Channel>();
  const studio = window.mixStudy?.studio;
  const [tab, setTab] = useState("Current");
  const sets: Record<string, Record<string,string>> = {Current:originalLooks, ...studio?.sets};
  const looks = sets[tab] ?? {};
  const [query, setQuery] = useState("");
  const library = studio && tab === "Library";
  const choices = library ? studio.search(query) :
    Object.keys(looks).map(name=>({name,source:"",match:name}));
  const [icons, setIcons] = useState<Record<string, string>>(() => {
    if (studio) return {};
    try { return JSON.parse(localStorage.getItem("mix-looks") || "{}"); } catch { return {}; }
  });
  function appearance(c: Channel) {
    if (icons[c.id]) return icons[c.id];
    if (studio && studio.style !== "Current") return (c.previewStyle ?? studio.style) + "/" + c.name;
    return /arctis|headset/i.test(c.name) ? "Headset" : "Dynamic";
  }
  function icon(c: Channel) {
    const key = appearance(c);
    // Installed preferences predate the study and contain a plain model name.
    const [style,name] = key.includes("/") ? key.split("/") : ["Current",key];
    if (studio && style==="Builder") {
      const b = studio.builder;
      const code = b.presets[name] ?? name;
      return {style,code,name:b.body[Number(code[0])],src:b.image(code)};
    }
    return {style,name,src:sets[style]?.[name] ?? dynamic};
  }
  function saveLook(c: Channel, key: string) {
    const next = {...icons, [c.id]:studio ? tab+"/"+key : key};
    if (!studio) localStorage.setItem("mix-looks",JSON.stringify(next));
    setIcons(next);
    pick(undefined);
  }
  function openPicker(c: Channel) {
    setQuery("");
    setTab(icon(c).style);
    pick(c);
  }
  const meters = useRef(new Map<string, HTMLElement>());
  const edit = useRef<Edit>(() => {});
  useEffect(() => {
    const session = window.mixStudy?.connect((event, data) => {
      switch (event) {
        case "channels": if (studio) pick(undefined); setChannels(data as Channel[]); setError(""); break;
        case "mixes": setMixes(data as Mix[]); break;
        case "mixChanged": setMixes(list => replace(list, data as Mix)); break;
        case "channelChanged": setChannels(list => replace(list, data as Channel)); break;
        case "levelMeterChanged":
          for (const m of (data as {channels: Meter[]}).channels) {
            const node=meters.current.get(m.id);
            if (!node) continue;
            node.style.setProperty("--left",String(m.levelLeftPercentage));
            node.style.setProperty("--right",String(m.levelRightPercentage));
          }
          break;
        case "offline": setChannels([]); setMixes([]); pick(undefined); setOptions(""); break;
        case "error": setError(String(data)); break;
      }
    });
    if (session) edit.current = session.edit;
    return () => session?.close();
  }, []);
  const output = mixes.find(m => m.id === mix);
  const settings = mixes.find(m => m.id === options);
  const online = channels.length > 0;
  const sourceTitle = (c:Channel) => {
    const [Icon] = sources[c.name] ?? [AudioLines];
    const hw=c.type==="Hardware";
    const name=hw ? (/arctis|headset/i.test(c.name) ? "Headset mic" : "Desk mic") : c.name;
    const subtitle = hw ? c.name.replace(/^Microphone \(\d+- |\)$/g,"").replace(/^Elgato /,"").replace(/ Pro Wireless$/,"") :
      c.apps?.length ? c.apps[0].replace(/^brave$/i,"Brave").replace(/^zen$/i,"Zen")+(c.apps.length>1 ? " +"+(c.apps.length-1) : "") : "";
    const selected = studio && hw ? icon(c) : undefined;
    const built = selected?.code;
    const label = built && studio ? studio.builder.body[Number(built[0])] :
      studio && studio.style !== "Current" ? c.name : name;
    let detail = subtitle;
    if (built && studio) detail = [studio.builder.mount[Number(built[2])],studio.builder.finishInfo(built).name].join(" · ");
    else if (selected?.style==="Library" && selected.name==="Shure MV7") detail = "Hanging";
    else if (selected?.style==="Library" && selected.name==="MV7 upright") detail = "Upright";
    else if (studio && c.previewLabel) detail = icons[c.id] ? icon(c).name : c.previewLabel;
    else if (studio && c.previewStyle) detail = icon(c).style;
    else if (studio && studio.style !== "Current") detail = name;
    return <div className="sm-head" title={[c.name,...(c.apps??[]),...(c.rack??[])].join(" · ")}>
      {hw ? <button className="sm-art" aria-label={"Change icon for " + c.name} onClick={() => openPicker(c)}>
        <img src={icon(c).src} alt="" /></button> : <span className="sm-symbol"><Icon /></span>}
      <div><strong>{label}</strong><small className={c.isMuted?"sm-muted-label":""}>{c.isMuted?"Muted in all mixes":detail}</small></div>
      {hw && !dense && <button className="sm-gear" aria-label={name+" settings"} onClick={()=>openPicker(c)}><Settings /></button>}
    </div>;
  };
  function choose(id:string) { select(id); setOptions(""); }
  return <main className={"sm"+(dense?" sm-dense":"")} onKeyDown={e=>{if(e.key==="Escape")setOptions("")}}>
    {!online && <p role="status">Connecting to Setsu Mix…</p>}
    {error && <button role="alert" onClick={()=>setError("")}>{error} ×</button>}
    {online && <>
      <header>
        <nav aria-label="Destination">
          <button className="sm-all" aria-pressed={!mix} onClick={()=>choose("")} title="All mixes"><AudioLines />All</button>
          {mixes.map(m=>{
            const [Icon,color,name]=destination(m.name);
            return <div className="sm-bus" key={m.id} style={{...tint(color),"--amount":100*m.level+"%"} as CSSProperties}
              data-selected={mix===m.id} title={m.name+" · "+Math.round(m.level*100)+"%"}>
              <button aria-pressed={mix===m.id} onClick={()=>choose(m.id)}><Icon />{name}</button>
              <button aria-label={name+" volume and mute"} aria-expanded={options===m.id}
                onClick={()=>setOptions(options===m.id?"":m.id)}>{m.isMuted?<VolumeX/>:<ChevronDown/>}</button>
            </div>;
          })}
        </nav>
        {studio ? <select className="sm-preview" aria-label="Preview microphone style" value={studio.style}
          onChange={e=>studio.show(e.target.value)}>
          {Object.keys(sets).map(s=><option key={s} value={s}>Preview · {s}</option>)}
        </select> : <span className="sm-live">Live</span>}
        {!routing && <button className="sm-density" title="Compact channels" aria-label="Compact channels" aria-pressed={dense}
          onClick={()=>{localStorage.setItem("mix-dense",dense?"0":"1");setDense(!dense)}}><Columns3 /></button>}
        <div className="sm-tabs">{["Mixer","Routing"].map((label,i)=>
          <button key={label} aria-pressed={routing===!!i} onClick={()=>{setRouting(!!i);setOptions("")}}>{label}</button>)}</div>
      </header>
      {settings && <div className="sm-master" key={settings.id} style={tint(destination(settings.name)[1])}>
        <strong>{settings.name}</strong>
        <Fader name={settings.name} value={settings} change={p=>edit.current(settings.id,p,undefined,true)}/>
      </div>}
      {routing ? <div className="sm-grid"><table><thead><tr><th>Source</th>
        {mixes.map(m=> <th key={m.id} data-selected={mix===m.id}><button onClick={()=>{choose(m.id);setRouting(false)}}>{destination(m.name)[2]}</button></th>)}
      </tr></thead><tbody>
        {channels.map(c=><tr key={c.id} data-muted={c.isMuted} style={tint(sources[c.name]?.[1]??"#cb85e9")}>
          <th>{sourceTitle(c)}</th>
          {mixes.map(m=>{
            const send=c.mixes.find(s=>s.id===m.id);
            return <td key={m.id} data-selected={mix===m.id}>{send ?
              <button aria-label={c.name+" to "+m.name} aria-pressed={!send.isMuted} title={send.isMuted?"Enable send":"Mute send"}
                onClick={()=>edit.current(c.id,{isMuted:!send.isMuted},m.id)}>
                {send.isMuted?<VolumeX/>:<><Check/>{Math.round(send.level*100)}%</>}
              </button> : <span title="No configured route">—</span>}</td>;
          })}
        </tr>)}
      </tbody></table></div> :
      <section className="sm-strips" aria-label="Source faders" onWheel={e=>{
        if (!e.deltaX && !e.shiftKey && !e.ctrlKey && e.currentTarget.scrollWidth>e.currentTarget.clientWidth) e.currentTarget.scrollLeft+=e.deltaY;
      }}>
        {channels.map(c=>{
          const value=output ? c.mixes.find(s=>s.id===output.id) : c;
          const color=sources[c.name]?.[1]??(/arctis/i.test(c.name)?"#eb8eca":"#cd83ed");
          const muted=value?.isMuted || c.isMuted || output?.isMuted;
          return <article key={c.id} style={tint(color)} data-muted={muted} data-empty={!value}>
            {sourceTitle(c)}
            {value ? <>
              <div className="sm-peaks" aria-hidden ref={el=>{if(el) meters.current.set(c.id,el);else meters.current.delete(c.id)}}><i/><i/></div>
              <Fader key={mix} vertical name={c.name} value={value} change={p=>edit.current(c.id,p,output?.id)}/>
            </> : <span className="sm-empty">Not routed</span>}
            <div className="sm-note">{output && c.isMuted ? "Muted in all mixes" : output?.isMuted ? "Mix muted" :
              c.rack?.length ? c.rack.length+" FX" : c.apps?.length ? c.apps.length+(c.apps.length===1?" app":" apps") : ""}</div>
            <div className="sm-sends">{mixes.map(m=>{
              const [Icon,t,name]=destination(m.name);
              const send=c.mixes.find(s=>s.id===m.id);
              return <button key={m.id} style={tint(t)} title={name+" · "+(!send?"Not routed":send.isMuted?"Muted":Math.round(send.level*100)+"%")}
                aria-label={"Show "+name} aria-pressed={m.id===mix} data-on={send && !send.isMuted}
                onClick={()=>choose(m.id===mix?"":m.id)}><Icon /></button>
            })}</div>
          </article>;
        })}
      </section>}
    </>}
    {picker && <dialog ref={el => { if (el && !el.open) el.showModal(); }} onCancel={() => pick(undefined)} aria-label="Microphone appearance">
      <h2>Microphone icon</h2><p>{picker.name}</p>
      {studio && <div className="sm-tabs">{Object.keys(sets).map(s=>
        <button key={s} aria-pressed={tab===s} onClick={()=>{setTab(s);setQuery("")}}>{s}</button>)}</div>}
      {studio && tab==="Builder" ? <MicrophoneBuilder builder={studio.builder}
        initial={icon(picker).code ?? (/SM7|MV7|broadcast/i.test(picker.name) ? "2230" : "0000")}
        apply={key=>saveLook(picker,key)} cancel={()=>pick(undefined)} /> : <>
      {library && <input className="sm-model-search" type="search" aria-label="Find a microphone"
        placeholder="Search models or families" value={query} onChange={e=>setQuery(e.target.value)} />}
      {library && !choices.length && <p role="status">No matches. Clear the search to browse all designs.</p>}
      <div key={tab} className={library ? "sm-looks sm-library" : "sm-looks"}>{choices.map(({name:key,source,match}) =>
        <button key={key} aria-pressed={icon(picker).style===tab && icon(picker).name===key} onClick={()=>saveLook(picker,key)}>
          <img src={looks[key]} alt="" />{key}
          {library && <small>{source}{match!==key ? " · "+match : ""}</small>}
          {icon(picker).style===tab && icon(picker).name===key && <Check />}
        </button>)}</div>
      {picker.rack?.length ? <p className="sm-chain">{picker.rack.join("  →  ")}</p> : null}
      <button className="sm-cancel" onClick={() => pick(undefined)}>Cancel</button>
      </>}
    </dialog>}
  </main>;
}
