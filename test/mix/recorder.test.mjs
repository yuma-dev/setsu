// what a new setup puts into the clips, main/mix/recorder.js
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), "setsu-recorder-"));
const engine = path.join(process.env.APPDATA, "Setsu Mix", "engine");
fs.mkdirSync(engine, { recursive: true });
const spec = (id, name, direction) => ({ spec: { id, name, direction } });
fs.writeFileSync(path.join(engine, "config.json"), JSON.stringify({ virtual_mixer: { devices: [spec("g", "Games", "input"), spec("m", "Music", "input"), spec("x", "Mic FX", "output")] } }));
const recorder = createRequire(import.meta.url)("../../main/mix/recorder.js");

const fake = (sources) => {
  const saved = [];
  return {
    saved,
    getConfig: async () => ({ config: sources && { audio: { sources } } }),
    listAudioDevices: async () => ({ ok: true, devices: [{ id: "{games}", flow: "Render", friendly_name: "Speakers (Games (Setsu Mix))" }, { id: "{music}", flow: "Render", friendly_name: "Speakers (Music (Setsu Mix))" }] }),
    setConfig: async (patch) => saved.push(patch.audio.sources),
  };
};

const pin = (id, name) => ({ kind: "system_loopback", device_id: id, device_name: `Speakers (${name} (Setsu Mix))` });

test("the plan says what is recorded now and what windows does not have yet", async () => {
  const clipdip = fake(null);
  const r = await recorder.plan(clipdip, ["g", "x"]);
  assert.deepEqual(r.now.map((t) => [t.kind, t.id, t.name]), [["system_loopback", null, null], ["microphone", null, null]]);
  assert.deepEqual(r.next.map((t) => [t.id, t.name, t.available]), [["g", "Games", true], ["x", "Mic FX", false]]);
  assert.equal(clipdip.saved.length, 0);
});

test("a device of somebody else keeps its name in the plan, ours is found again", async () => {
  const r = await recorder.plan(fake([{ kind: "system_loopback", device_id: "{tv}", device_name: "TV (NVIDIA)" }, pin("{old}", "Music")]), []);
  assert.deepEqual(r.now.map((t) => [t.id, t.name]), [[null, "TV (NVIDIA)"], ["m", "Music"]]);
});

test("replacing takes out what was there and keeps the fallbacks of one that stays", async () => {
  const music = { ...pin("{music}", "Music"), fallbacks: ["default"] };
  const clipdip = fake([{ kind: "microphone" }, { kind: "system_loopback", device_id: "{tv}", device_name: "TV" }, music]);
  assert.deepEqual(await recorder.replace(clipdip, ["g", "m"]), { ok: true });
  assert.deepEqual(clipdip.saved, [[pin("{games}", "Games"), music]]);
});

test("nothing is replaced while one of them is missing", async () => {
  for (const ids of [["g", "x"], ["g", "gone"], []]) {
    const clipdip = fake(null);
    assert.equal((await recorder.replace(clipdip, ids)).ok, false);
    assert.equal(clipdip.saved.length, 0);
  }
});
