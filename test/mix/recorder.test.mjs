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

test("a recorder with its two defaults gets the new sources too", async () => {
  const clipdip = fake(null);
  assert.deepEqual(await recorder.start(clipdip, ["g", "m", "x"]), { ok: true });
  assert.deepEqual(clipdip.saved, [[
    { kind: "system_loopback" },
    { kind: "microphone" },
    { kind: "system_loopback", device_id: "{games}", device_name: "Speakers (Games (Setsu Mix))" },
    { kind: "system_loopback", device_id: "{music}", device_name: "Speakers (Music (Setsu Mix))" },
  ]]);
});

test("a list somebody picked stays", async () => {
  const clipdip = fake([{ kind: "system_loopback", device_id: "{a}", device_name: "TV" }]);
  assert.deepEqual(await recorder.start(clipdip, ["g"]), { ok: false });
  assert.equal(clipdip.saved.length, 0);
});
