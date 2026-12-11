import { useMemo, useState } from "react";
import { Code2, Search } from "lucide-react";
import type { Token } from "../types";
import { Swatch, ValueInput, isColor } from "../fields";

// css custom properties from @theme and :root, edited where they are declared
export default function TokensPanel({ tokens, onCommitted, onNote }: { tokens: Token[]; onCommitted(): void; onNote(t: string): void }) {
  const [q, setQ] = useState("");
  const [colorsOnly, setColorsOnly] = useState(false);
  const byName = useMemo(() => new Map(tokens.map((t) => [t.name, t])), [tokens]);
  const resolve = (v: string, depth = 0): string => {
    const m = /^var\((--[\w-]+)\)$/.exec(v.trim());
    if (!m || depth > 5) return v;
    const t = byName.get(m[1]);
    return t ? resolve(t.value, depth + 1) : v;
  };
  const shown = tokens.filter((t) => (!q || t.name.includes(q.toLowerCase()) || t.value.toLowerCase().includes(q.toLowerCase())) && (!colorsOnly || isColor(resolve(t.value))));
  const groups = new Map<string, Token[]>();
  for (const t of shown) {
    const k = `${t.block} in ${t.file.replace(/^src\/renderer\//, "")}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }
  const set = async (t: Token, value: string) => {
    try {
      await window.studio.tokenSet({ name: t.name, value, file: t.file, block: t.block });
      onCommitted();
    } catch (error) {
      onNote(String((error as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    }
  };

  return (
    <div className="insp tokens">
      <div className="search">
        <Search size={13} />
        <input placeholder="filter tokens" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="chk">
          <input type="checkbox" checked={colorsOnly} onChange={(e) => setColorsOnly(e.target.checked)} /> colors
        </label>
      </div>
      {[...groups].map(([k, list]) => (
        <section key={k}>
          <h4>{k}</h4>
          {list.map((t) => {
            const real = resolve(t.value);
            return (
              <div key={`${t.file}${t.block}${t.name}`} className="token">
                {isColor(real) ? <Swatch value={real} onPick={(hex) => void set(t, hex)} /> : <span className="swatch none" />}
                <div className="token-main">
                  <div className="token-name">
                    {t.name}
                    <button className="icon tiny" title={`${t.file}:${t.line}`} onClick={() => void window.studio.openSource(t.file, t.line)}>
                      <Code2 size={10} />
                    </button>
                  </div>
                  <ValueInput value={t.value} onCommit={(v) => void set(t, v)} />
                </div>
              </div>
            );
          })}
        </section>
      ))}
      {!shown.length && <p className="hint pad">No tokens match.</p>}
    </div>
  );
}
