import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  OpenWaveClient,
  MIX_LOCAL,
  MIX_STREAM,
  MIX_ALL,
  SPEECH_FILTER_ID,
} from "../com.openwave.mixer.sdPlugin/bin/openwave-client.mjs";
import { PluginController } from "../com.openwave.mixer.sdPlugin/bin/plugin.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "../com.openwave.mixer.sdPlugin");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function createMockOpenWaveServer() {
  const state = {
    inputs: [
      {
        identifier: "Wave Link Mic In 1",
        name: "Mic In",
        inputType: 1,
        isWaveMicInput: true,
        isAvailable: true,
        inputs: [{ identifier: "wave3-mic-01", inputType: 1 }],
        filters: [
          {
            filterID: SPEECH_FILTER_ID,
            name: "Speech enhancement",
            isActive: false,
            pluginID: SPEECH_FILTER_ID,
          },
          {
            filterID: "101",
            name: "Elgato EQ",
            isActive: true,
            pluginID: "Elgato EQ",
          },
        ],
        bgColor: "#1e4b46",
        localMixer: [false, 80, false],
        streamMixer: [false, 90, false],
      },
      {
        identifier: "Wave Link Game",
        name: "Game",
        inputType: 0,
        isWaveMicInput: false,
        isAvailable: true,
        inputs: [],
        filters: [],
        bgColor: "#1e4b46",
        localMixer: [false, 60, false],
        streamMixer: [true, 45, false],
      },
    ],
    outputConfig: {
      localMixer: [false, 70],
      streamMixer: [false, 85],
    },
    switchState: MIX_LOCAL,
    mic: {
      identifier: "wave3-mic-01",
      deviceType: 1,
      gain: 0.5,
      isLowCutOn: false,
      isClipGuardOn: true,
      isMicMuted: false,
      isGainLocked: false,
      balance: 0.5,
      outputVolume: 0.75,
    },
  };

  const sockets = new Set();
  const calls = [];
  let lastOrigin = null;

  function sendWsText(socket, text) {
    const payload = Buffer.from(text, "utf8");
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    }
    socket.write(Buffer.concat([header, payload]));
  }

  function handleRpc(req) {
    calls.push(req);
    const { id, method, params = {} } = req;
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const err = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "getApplicationInfo":
        return ok({ appID: "egwl", appName: "OpenWave", interfaceRevision: 7 });
      case "getInputConfigs":
        return ok(state.inputs);
      case "getOutputConfig":
        return ok(state.outputConfig);
      case "getSwitchState":
        return ok({ value: state.switchState });
      case "getMicrophoneConfig":
        return ok([state.mic]);
      case "getOutputs":
        return ok({
          outputs: {
            localMixer: [{ identifier: "default", name: "Windows default" }],
            streamMixer: [{ identifier: "PCM_IN_01_V_00_SD2", name: "Stream Output" }],
          },
          selectedOutput: { localMixer: "default", streamMixer: "PCM_IN_01_V_00_SD2" },
        });
      case "setSelectedOutput":
        assert.equal(params.mixerID, MIX_LOCAL);
        state.selectedOutput = params.identifier;
        return ok(null);
      case "switchOutput":
        state.switchState = state.switchState === MIX_STREAM ? MIX_LOCAL : MIX_STREAM;
        return ok(null);
      case "setInputConfig": {
        const input = state.inputs.find((i) => i.identifier === params.identifier);
        if (!input) return err(-32602, "Invalid mixer parameters");
        const key = params.mixerID === MIX_STREAM ? "streamMixer" : "localMixer";
        if (params.property === "Mute") {
          if (params.mixerID === MIX_ALL) {
            input.localMixer[0] = Boolean(params.value);
            input.streamMixer[0] = Boolean(params.value);
          } else {
            input[key][0] = Boolean(params.value);
          }
          return ok(null);
        }
        if (params.property === "Volume") {
          input[key][1] = Math.round(params.value);
          return ok(null);
        }
        return err(-32602, "Invalid mixer parameters");
      }
      case "setOutputConfig": {
        const key = params.mixerID === MIX_STREAM ? "streamMixer" : "localMixer";
        if (params.property === "Output Mute") {
          if (params.mixerID === MIX_ALL) {
            state.outputConfig.localMixer[0] = Boolean(params.value);
            state.outputConfig.streamMixer[0] = Boolean(params.value);
          } else {
            state.outputConfig[key][0] = Boolean(params.value);
          }
          return ok(null);
        }
        if (params.property === "Output Level") {
          state.outputConfig[key][1] = Math.round(params.value);
          return ok(null);
        }
        return err(-32602, "Invalid mixer parameters");
      }
      case "setMicrophoneConfig": {
        if (params.identifier !== state.mic.identifier) return err(-32602, "Bad mic id");
        if (params.property === "Microphone Mute") state.mic.isMicMuted = Boolean(params.value);
        else if (params.property === "Microphone ClipGuard")
          state.mic.isClipGuardOn = Boolean(params.value);
        else if (params.property === "Microphone LowCut")
          state.mic.isLowCutOn = Boolean(params.value);
        else if (params.property === "Microphone Gain") state.mic.gain = Number(params.value);
        else return err(-32602, "Unknown property");
        return ok(null);
      }
      case "setFilterBypass": {
        const input = state.inputs.find((i) => i.identifier === params.identifier);
        if (!input) return err(-32602, "Unknown channel");
        const key = params.mixerID === MIX_STREAM ? "streamMixer" : "localMixer";
        input[key][2] = Boolean(params.value);
        return ok(null);
      }
      case "setFilter": {
        const input = state.inputs.find((i) => i.identifier === params.identifier);
        if (!input) return err(-32602, "Unknown channel");
        const filter = input.filters.find(
          (f) =>
            f.filterID === params.filterID ||
            (params.filterID === "openwave-speech-enhancement" &&
              f.filterID === SPEECH_FILTER_ID)
        );
        if (!filter) return err(-32602, "Unknown filter");
        filter.isActive = Boolean(params.value);
        return ok(null);
      }
      default:
        return err(-32601, "Method not implemented");
    }
  }

  const server = http.createServer();
  server.on("upgrade", (req, socket) => {
    lastOrigin = req.headers.origin || null;
    if (lastOrigin && !lastOrigin.startsWith("streamdeck://")) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n")
    );
    sockets.add(socket);

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        let payload = buf.subarray(off + maskLen, off + maskLen + len);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        buf = buf.subarray(off + maskLen + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const reqObj = JSON.parse(payload.toString("utf8"));
          const resObj = handleRpc(reqObj);
          sendWsText(socket, JSON.stringify(resObj));
        }
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  return {
    state,
    calls,
    getOrigin: () => lastOrigin,
    notify(method, params) {
      const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
      for (const s of sockets) sendWsText(s, msg);
    },
    listen() {
      return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve(server.address().port));
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

test("manifest.json is valid SDKv2 Node 20 and all referenced assets exist", () => {
  const manifestPath = path.join(PLUGIN_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  assert.equal(manifest.SDKVersion, 2);
  assert.equal(manifest.UUID, "com.openwave.mixer");
  assert.equal(manifest.Nodejs?.Version, "20");
  assert.equal(manifest.Actions.length, 8);

  const checkFile = (rel) => {
    const full = path.join(PLUGIN_DIR, rel);
    assert.ok(fs.existsSync(full), `Missing file: ${rel}`);
  };
  const checkIcon = (relNoExt) => {
    const hasPng = fs.existsSync(path.join(PLUGIN_DIR, `${relNoExt}.png`));
    const hasSvg = fs.existsSync(path.join(PLUGIN_DIR, `${relNoExt}.svg`));
    assert.ok(hasPng || hasSvg, `Missing icon (.png or .svg): ${relNoExt}`);
  };

  checkFile(manifest.CodePath);
  checkFile(manifest.PropertyInspectorPath);
  checkIcon(manifest.Icon);
  checkIcon(manifest.CategoryIcon);

  for (const action of manifest.Actions) {
    checkIcon(action.Icon);
    for (const st of action.States) {
      checkIcon(st.Image);
    }
  }
});

test("OpenWaveClient + PluginController round-trip all 8 actions and real-time notifications", { timeout: 5000 }, async (t) => {
  const server = createMockOpenWaveServer();
  const port = await server.listen();

  const client = new OpenWaveClient({ ports: [port], reconnectDelayMs: 200 });
  t.after(async () => {
    client.stop();
    await server.close();
  });
  const sdEvents = [];
  let sendInspector;
  const inspector = new Promise((resolve) => { sendInspector = resolve; });
  const controller = new PluginController(client, (msg) => {
    sdEvents.push(msg);
    if (msg.event === "sendToPropertyInspector") sendInspector(msg);
  });
  function appear(action, context, settings, control = "Keypad") {
    controller.handleSdEvent({
      event: "willAppear",
      action: `com.openwave.mixer.${action}`,
      context,
      payload: { controller: control, settings },
    });
  }

  const connectedPromise = new Promise((resolve) => client.once("connected", resolve));
  client.start();
  await connectedPromise;

  assert.equal(server.getOrigin(), "streamdeck://com.openwave.mixer");
  assert.equal(client.appInfo.appName, "OpenWave");
  assert.equal(client.inputs.length, 2);

  appear("input-mute", "ctx-in-mute", { channel: "Wave Link Game", mixerID: MIX_LOCAL, mode: "toggle" });
  await controller.onKeyDown("ctx-in-mute");
  assert.equal(server.state.inputs[1].localMixer[0], true);

  appear("input-volume", "ctx-in-vol", { channel: "Wave Link Game", mixerID: MIX_LOCAL, step: 5 }, "Encoder");
  await controller.onDialRotate("ctx-in-vol", 3);
  assert.equal(server.state.inputs[1].localMixer[1], 75);
  const feedbackMsg = sdEvents
    .filter((e) => e.event === "setFeedback" && e.context === "ctx-in-vol")
    .at(-1);
  assert.equal(feedbackMsg.payload.indicator.value, 75);
  await controller.onKeyDown("ctx-in-vol");
  assert.equal(server.state.inputs[1].localMixer[1], 80);

  appear("output-mute", "ctx-out-mute", { mixerID: MIX_STREAM, mode: "toggle" });
  await controller.onKeyDown("ctx-out-mute");
  assert.equal(server.state.outputConfig.streamMixer[0], true);

  appear("output-volume", "ctx-out-vol", { mixerID: MIX_LOCAL, step: 5 }, "Encoder");
  await controller.onDialRotate("ctx-out-vol", -2);
  assert.equal(server.state.outputConfig.localMixer[1], 60);
  appear("output-volume", "ctx-out-set", { mixerID: MIX_LOCAL, mode: "set", setValue: 35 });
  await controller.onKeyDown("ctx-out-set");
  assert.equal(server.state.outputConfig.localMixer[1], 35);

  appear("switch-output", "ctx-switch", {});
  await controller.onKeyDown("ctx-switch");
  assert.equal(server.state.switchState, MIX_STREAM);
  appear("switch-device", "ctx-device", { outputA: "default", outputB: "speakers" });
  await controller.onKeyDown("ctx-device");
  assert.equal(server.state.selectedOutput, "speakers");
  await controller.onKeyDown("ctx-device");
  assert.equal(server.state.selectedOutput, "default");
  assert.equal(server.state.switchState, MIX_STREAM);

  appear("mic-control", "ctx-mic-cg", { control: "clipguard" });
  await controller.onKeyDown("ctx-mic-cg");
  assert.equal(server.state.mic.isClipGuardOn, false);

  appear("mic-control", "ctx-mic-gain", { control: "gain", step: 5 }, "Encoder");
  await controller.onDialRotate("ctx-mic-gain", 2);
  assert.equal(server.state.mic.gain, 0.6);

  appear("mic-control", "ctx-mic-speech", { control: "speech" });
  await controller.onKeyDown("ctx-mic-speech");
  assert.equal(server.state.inputs[0].filters[0].isActive, true);

  appear("effect-toggle", "ctx-fx-bypass", { channel: "Wave Link Mic In 1", target: "bypass", mixerID: MIX_LOCAL });
  await controller.onKeyDown("ctx-fx-bypass");
  assert.equal(server.state.inputs[0].localMixer[2], true);

  appear("effect-toggle", "ctx-fx-single", { channel: "Wave Link Mic In 1", target: "filter", filterID: "101" });
  await controller.onKeyDown("ctx-fx-single");
  assert.equal(server.state.inputs[0].filters[1].isActive, false);

  appear("effect-toggle", "missing", { channel: "Wave Link Mic In 1", target: "filter", filterID: "missing", mode: "hold" });
  await assert.rejects(controller.onKeyDown("missing"), /unavailable/);
  assert.equal(controller.holds.size, 0);
  for (const key of ["hold-a", "hold-b"]) {
    appear("effect-toggle", key, { channel: "Wave Link Mic In 1", target: "filter", filterID: "101", mode: "hold" });
    await controller.onKeyDown(key);
  }
  await controller.onKeyUp("hold-a");
  assert.equal(server.state.inputs[0].filters[1].isActive, true);
  await controller.onKeyUp("hold-b");
  assert.equal(server.state.inputs[0].filters[1].isActive, false);

  const stateUpdatePromise = new Promise((resolve) => client.once("stateChanged", resolve));
  server.notify("inputVolumeChanged", {
    identifier: "Wave Link Game",
    mixerID: MIX_LOCAL,
    value: 42,
  });
  await stateUpdatePromise;
  assert.equal(client.getInputLevel("Wave Link Game", MIX_LOCAL).volume, 42);

  controller.handleSdEvent({
    event: "sendToPlugin",
    action: "com.openwave.mixer.input-mute",
    context: "ctx-in-mute",
    payload: { command: "getState" },
  });
  const piMsg = await inspector;
  assert.equal(piMsg.payload.state.connected, true);
  assert.equal(piMsg.payload.state.inputs.length, 2);
});
