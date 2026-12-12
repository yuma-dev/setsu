import { useEffect, useMemo, useState } from "react";
import { Film, Pencil, Star, UserPlus, X } from "lucide-react";
import type { Cast, ClipInfo, GameRow, LibClip, PersonRow } from "../types";
import { timeAgo } from "../fields";

const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);

interface Props {
  scenario: string;
  clips: LibClip[];
  cast: Cast;
  onNote(t: string): void;
  onErr(e: unknown): void;
  onSaved(): void;
}

interface Draft {
  name: string;
  date: string;
  favorite: boolean;
  tags: string;
  game: string;
  people: string[];
  channel: string;
}

// without a .date sidecar the app dates a clip by its file, createdAt from the scan
const draftOf = (i: ClipInfo, createdAt?: number): Draft => ({
  name: i.name,
  date: i.date ? localInput(new Date(i.date)) : createdAt ? localInput(new Date(createdAt)) : "",
  favorite: i.favorite,
  tags: i.tags.join(", "),
  game: i.game?.id ?? "",
  people: i.people,
  channel: i.channel ?? "",
});

// any clip in the scenario, real ones too: the edit lands in the overlay as sidecars the app reads
export default function ClipEditor({ scenario, clips, cast, onNote, onErr, onSaved }: Props) {
  const [query, setQuery] = useState("");
  const [file, setFile] = useState<string | null>(null);
  const [info, setInfo] = useState<ClipInfo | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [games, setGames] = useState<GameRow[] | null>(null);
  const [people, setPeople] = useState<PersonRow[] | null>(null);
  const [friend, setFriend] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setFile(null);
    setInfo(null);
    setGames(null);
    setPeople(null);
  }, [scenario]);

  const open = async (f: string) => {
    setFile(f);
    try {
      const [i, g, p] = await Promise.all([
        window.studio.data(scenario, "info", { file: f }) as Promise<ClipInfo>,
        games ? Promise.resolve(games) : (window.studio.data(scenario, "games") as Promise<GameRow[]>),
        people ? Promise.resolve(people) : (window.studio.data(scenario, "people") as Promise<PersonRow[]>),
      ]);
      setInfo(i);
      setDraft(draftOf(i, clips.find((c) => c.file === f)?.createdAt));
      setGames(g);
      setPeople(p);
    } catch (e) {
      onErr(e);
    }
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? clips.filter((c) => c.name.toLowerCase().includes(q) || c.file.toLowerCase().includes(q)) : clips).slice(0, 40);
  }, [clips, query]);

  const castName = useMemo(() => new Map(cast.people.map((p) => [p.id, p.name])), [cast]);
  const personName = (p: PersonRow) => {
    const real = p.global_name || p.nick || p.username || p.id;
    return cast.on && !p.id.startsWith("studio-") ? castName.get(p.id) ?? real : real;
  };
  const byId = useMemo(() => new Map((people ?? []).map((p) => [p.id, p])), [people]);

  const save = async () => {
    if (!file || !info || !draft) return;
    const patch: Record<string, unknown> = { file };
    if (draft.name !== info.name) patch.name = draft.name;
    if (draft.date && draft.date !== draftOf(info, clips.find((c) => c.file === file)?.createdAt).date) patch.date = new Date(draft.date).toISOString();
    if (draft.favorite !== info.favorite) patch.favorite = draft.favorite;
    const tags = draft.tags.split(",").map((t) => t.trim()).filter(Boolean);
    if (tags.join("\n") !== info.tags.join("\n")) patch.tags = tags;
    if (draft.game !== (info.game?.id ?? "")) patch.game = draft.game || null;
    if (draft.people.join() !== info.people.join()) patch.people = draft.people;
    if (draft.channel !== (info.channel ?? "")) patch.channel = draft.channel;
    if (Object.keys(patch).length === 1) return onNote("nothing changed");
    setBusy(true);
    try {
      const next = (await window.studio.data(scenario, "edit", patch)) as ClipInfo;
      setInfo(next);
      setDraft(draftOf(next, clips.find((c) => c.file === file)?.createdAt));
      onNote(`saved "${next.name}" in ${scenario}, its frames reload`);
      onSaved();
    } catch (e) {
      onErr(e);
    } finally {
      setBusy(false);
    }
  };

  const addFriend = async () => {
    if (!friend.trim() || !draft) return;
    try {
      const p = (await window.studio.data(scenario, "friend", { name: friend })) as PersonRow;
      setPeople([...(people ?? []), { ...p, count: 0 }]);
      setDraft({ ...draft, people: [...draft.people, p.id] });
      setFriend("");
    } catch (e) {
      onErr(e);
    }
  };

  const set = (patch: Partial<Draft>) => draft && setDraft({ ...draft, ...patch });
  const free = (people ?? []).filter((p) => !draft?.people.includes(p.id));

  return (
    <section>
      <h4>
        <Pencil size={12} /> Edit a clip
      </h4>
      <input placeholder="search clips in this scenario" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="clip-pick">
        {shown.map((c) => (
          <button key={c.file} className={c.file === file ? "on" : ""} onClick={() => void open(c.file)} title={c.file}>
            {c.favorite ? <Star size={11} className="fav" /> : <Film size={11} />}
            <span className="clip-name">{c.name}</span>
            {c.fake && <span className="pill">fake</span>}
            <span className="clip-age">{timeAgo(c.createdAt)}</span>
          </button>
        ))}
        {!shown.length && <p className="hint pad">No clips match.</p>}
      </div>
      {file && !draft && <p className="hint">reading the clip...</p>}
      {draft && info && (
        <div className="clip-edit">
          <label>
            Name <input value={draft.name} onChange={(e) => set({ name: e.target.value })} />
          </label>
          <label>
            Recorded <input type="datetime-local" value={draft.date} onChange={(e) => set({ date: e.target.value })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={draft.favorite} onChange={(e) => set({ favorite: e.target.checked })} /> Favorite
          </label>
          <label>
            Tags <input value={draft.tags} placeholder="comma separated" onChange={(e) => set({ tags: e.target.value })} />
          </label>
          <label>
            Game
            <select value={draft.game} onChange={(e) => set({ game: e.target.value })}>
              <option value="">none</option>
              {info.game && !(games ?? []).some((g) => g.id === info.game!.id) && <option value={info.game.id}>{info.game.name}</option>}
              {(games ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({g.count})
                </option>
              ))}
            </select>
          </label>
          <div className="trait">
            <span className="trait-label">In the call</span>
            <div className="chips">
              {draft.people.map((id) => {
                const p = byId.get(id);
                return (
                  <span key={id} className="chip on person">
                    {p ? personName(p) : id}
                    <button className="icon tiny" title="Take out of the call" onClick={() => set({ people: draft.people.filter((x) => x !== id) })}>
                      <X size={10} />
                    </button>
                  </span>
                );
              })}
              {!draft.people.length && <span className="hint">nobody, the clip shows no call</span>}
            </div>
            {free.length > 0 && (
              <select value="" onChange={(e) => e.target.value && set({ people: [...draft.people, e.target.value] })}>
                <option value="">add someone seen in a call...</option>
                {free.map((p) => (
                  <option key={p.id} value={p.id}>
                    {personName(p)}
                    {p.count ? ` (${p.count} clips)` : " (made up)"}
                  </option>
                ))}
              </select>
            )}
            <div className="row-add">
              <input placeholder="made up friend" value={friend} onChange={(e) => setFriend(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void addFriend()} />
              <button className="icon" title="Add a made up friend to the call" disabled={!friend.trim()} onClick={() => void addFriend()}>
                <UserPlus size={12} />
              </button>
            </div>
          </div>
          <div className="row-add">
            <button className="accent" disabled={busy} onClick={() => void save()}>
              Save to {scenario}
            </button>
            <button className="ghost" disabled={busy} onClick={() => setDraft(draftOf(info, clips.find((c) => c.file === file)?.createdAt))}>
              Revert
            </button>
          </div>
          <p className="hint">{info.file}. Saved into the scenario only, the real clip keeps its name, tags and game.</p>
        </div>
      )}
    </section>
  );
}
