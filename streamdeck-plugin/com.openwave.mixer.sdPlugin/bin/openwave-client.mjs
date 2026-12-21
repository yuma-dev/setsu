import { EventEmitter } from "node:events";
import { SimpleWebSocket } from "./ws-client.mjs";

export const MIX_LOCAL = "com.elgato.mix.local";
export const MIX_STREAM = "com.elgato.mix.stream";
export const MIX_ALL = "com.elgato.mix.all";
export const SPEECH_FILTER_ID = "com.elgato.voicefocus";
export const OPENWAVE_SPEECH_ID = "openwave-speech-enhancement";

const DEFAULT_PORTS = [1824, 1825, 1826, 1827, 1828, 1829, 1830, 1831, 1832, 1833];

function mixKey(mixerID) {
  return mixerID === MIX_STREAM ? "streamMixer" : "localMixer";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export class OpenWaveClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.ports = options.ports || DEFAULT_PORTS;
    this.host = options.host || "127.0.0.1";
    this.origin = options.origin || "streamdeck://com.openwave.mixer";
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 2500;

    this._ws = null;
    this._nextId = 1;
    this._pending = new Map();
    this._stopped = false;
    this._reconnectTimer = null;
    this._connecting = false;

    this.connected = false;
    this.port = null;
    this.appInfo = null;
    this.inputs = [];
    this.outputConfig = {
      localMixer: [false, 100],
      streamMixer: [false, 100],
    };
    this.outputs = {
      outputs: { localMixer: [], streamMixer: [] },
      selectedOutput: { localMixer: "", streamMixer: "" },
    };
    this.switchState = MIX_LOCAL;
    this.microphone = null;
  }

  start() {
    this._stopped = false;
    this._connectLoop();
  }

  stop() {
    this._stopped = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._rejectAllPending(new Error("Client stopped"));
    if (this._ws) {
      this._ws.close();
      this._ws = null;
    }
    this.connected = false;
  }

  async _connectLoop() {
    if (this._stopped || this._connecting || this.connected) return;
    this._connecting = true;
    try {
      for (const port of this.ports) {
        if (this._stopped) return;
        const ws = await this._tryPort(port);
        if (ws) {
          this._attach(ws, port);
          await this.refreshAll();
          if (this._ws !== ws || this._stopped) {
            return;
          }
          this._reconnectAttempt = 0;
          this.connected = true;
          this.port = port;
          this.emit("connected", { port, appInfo: this.appInfo });
          this.emit("stateChanged", this.getSnapshot());
          return;
        }
      }
    } catch {
    } finally {
      this._connecting = false;
    }
    if (!this._stopped && !this.connected) {
      this._scheduleReconnect();
    }
  }

  _tryPort(port) {
    return new Promise((resolve) => {
      let settled = false;
      const ws = new SimpleWebSocket(`ws://${this.host}:${port}`, {
        headers: { Origin: this.origin },
        connectTimeoutMs: 600,
      });
      const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      ws.once("open", () => finish(ws));
      ws.once("error", () => finish(null));
      ws.once("close", () => finish(null));
    });
  }

  _attach(ws, port) {
    this._ws = ws;
    this.port = port;

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      } catch {
        return;
      }
      if (msg.id !== undefined && msg.id !== null && this._pending.has(msg.id)) {
        const entry = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || "RPC error");
          err.code = msg.error.code;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        this._handleNotification(msg.method, msg.params || {});
      }
    });

    ws.on("close", () => {
      const wasConnected = this.connected;
      this.connected = false;
      this._ws = null;
      this._rejectAllPending(new Error("Disconnected from OpenWave"));
      if (wasConnected) {
        this.emit("disconnected");
        this.emit("stateChanged", this.getSnapshot());
      }
      if (!this._stopped) {
        this._scheduleReconnect();
      }
    });

    ws.on("error", () => {
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._stopped) return;
    const attempt = this._reconnectAttempt || 0;
    const base = Math.min(15000, this.reconnectDelayMs * Math.pow(2, Math.min(attempt, 3)));
    const jitter = Math.floor(Math.random() * 250);
    this._reconnectAttempt = attempt + 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connectLoop();
    }, base + jitter);
  }

  _rejectAllPending(err) {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this._pending.clear();
  }

  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this._ws || this._ws.readyState !== 1) {
        reject(new Error("Not connected to OpenWave"));
        return;
      }
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`RPC timeout calling ${method}`));
      }, this.requestTimeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async refreshAll() {
    const [appInfo, inputs, outputConfig, switchState, mics, outputs] = await Promise.all([
      this.call("getApplicationInfo").catch(() => null),
      this.call("getInputConfigs").catch(() => []),
      this.call("getOutputConfig").catch(() => ({
        localMixer: [false, 100],
        streamMixer: [false, 100],
      })),
      this.call("getSwitchState").catch(() => ({ value: MIX_LOCAL })),
      this.call("getMicrophoneConfig").catch(() => []),
      this.call("getOutputs").catch(() => ({
        outputs: { localMixer: [], streamMixer: [] },
        selectedOutput: { localMixer: "", streamMixer: "" },
      })),
    ]);

    this.appInfo = appInfo;
    this.inputs = Array.isArray(inputs) ? inputs : [];
    if (outputConfig && outputConfig.localMixer && outputConfig.streamMixer) {
      this.outputConfig = outputConfig;
    }
    this.switchState = switchState?.value || MIX_LOCAL;
    this.microphone = Array.isArray(mics) && mics.length > 0 ? mics[0] : null;
    if (outputs && outputs.outputs) {
      this.outputs = outputs;
    }
  }

  _handleNotification(method, params) {
    if (method === "realTimeChanges") {
      this.emit("meters", params);
      return;
    }

    let changed = false;
    switch (method) {
      case "inputsChanged": {
        this.call("getInputConfigs")
          .then((inputs) => {
            if (Array.isArray(inputs)) {
              this.inputs = inputs;
              this.emit("stateChanged", this.getSnapshot());
            }
          })
          .catch(() => {});
        return;
      }
      case "inputVolumeChanged":
      case "inputMuteChanged":
      case "outputVolumeChanged":
      case "outputMuteChanged": {
        const target = method.startsWith("input") ? this.findInput(params.identifier) : this.outputConfig;
        const mix = target?.[mixKey(params.mixerID)];
        if (!Array.isArray(mix)) break;
        if (method.endsWith("VolumeChanged")) {
          if (typeof params.value !== "number") break;
          mix[1] = Math.round(params.value);
        } else {
          if (typeof params.value !== "boolean") break;
          mix[0] = params.value;
        }
        changed = true;
        break;
      }
      case "outputSwitched": {
        if (typeof params.value === "string") {
          this.switchState = params.value;
          changed = true;
        }
        break;
      }
      case "selectedOutputChanged": {
        const key = mixKey(params.mixerID);
        if (typeof params.value === "string") {
          this.outputs.selectedOutput[key] = params.value;
          changed = true;
        }
        break;
      }
      case "microphoneConfigChanged": {
        if (this.microphone) {
          const propMap = {
            "Microphone Gain": "gain",
            "Microphone Mute": "isMicMuted",
            "Microphone ClipGuard": "isClipGuardOn",
            "Microphone LowCut": "isLowCutOn",
            "Microphone GainLock": "isGainLocked",
            "Microphone DirectMonitor Volume": "balance",
            "Microphone Output Volume": "outputVolume",
          };
          const field = propMap[params.property] || params.property;
          if (field && field in this.microphone) {
            this.microphone[field] = params.value;
            changed = true;
          }
        }
        break;
      }
    }

    if (changed) {
      this.emit("notification", { method, params });
      this.emit("stateChanged", this.getSnapshot());
    }
  }

  findInput(identifier) {
    if (!identifier) return this.inputs[0] || null;
    return (
      this.inputs.find(
        (item) => item.identifier === identifier || item.name === identifier
      ) || null
    );
  }

  getInputLevel(identifier, mixerID = MIX_LOCAL) {
    const input = this.findInput(identifier);
    if (!input) return { muted: false, volume: 0, bypassed: false, name: identifier || "Input" };
    if (mixerID === MIX_ALL) {
      const local = input.localMixer || [false, 0, false];
      const stream = input.streamMixer || [false, 0, false];
      return {
        muted: Boolean(local[0] && stream[0]),
        volume: Number(local[1] ?? 0),
        bypassed: Boolean(local[2] && stream[2]),
        name: input.name || identifier,
      };
    }
    const mix = input[mixKey(mixerID)];
    return {
      muted: Boolean(mix?.[0]),
      volume: Number(mix?.[1] ?? 0),
      bypassed: Boolean(mix?.[2]),
      name: input.name || identifier,
    };
  }

  getOutputLevel(mixerID = MIX_LOCAL) {
    if (mixerID === MIX_ALL) {
      return {
        muted: Boolean(this.outputConfig.localMixer[0] && this.outputConfig.streamMixer[0]),
        volume: Number(this.outputConfig.localMixer[1] ?? 0),
      };
    }
    const mix = this.outputConfig[mixKey(mixerID)];
    return {
      muted: Boolean(mix?.[0]),
      volume: Number(mix?.[1] ?? 0),
    };
  }

  getSpeechEnabled() {
    const micInput =
      this.inputs.find((i) => i.isWaveMicInput || i.identifier === "Wave Link Mic In 1") ||
      this.inputs[0];
    if (!micInput || !Array.isArray(micInput.filters)) return false;
    const speech = micInput.filters.find(
      (f) =>
        f.filterID === SPEECH_FILTER_ID ||
        f.filterID === OPENWAVE_SPEECH_ID ||
        f.name === "Speech enhancement"
    );
    return Boolean(speech?.isActive);
  }

  async setInputMute(identifier, mixerID, muted) {
    await this.call("setInputConfig", {
      identifier,
      mixerID: mixerID || MIX_LOCAL,
      property: "Mute",
      value: Boolean(muted),
    });
    const input = this.findInput(identifier);
    if (input) {
      if (mixerID === MIX_ALL) {
        if (input.localMixer) input.localMixer[0] = Boolean(muted);
        if (input.streamMixer) input.streamMixer[0] = Boolean(muted);
      } else {
        const key = mixKey(mixerID);
        if (input[key]) input[key][0] = Boolean(muted);
      }
      this.emit("stateChanged", this.getSnapshot());
    }
  }

  async setInputVolume(identifier, mixerID, volume) {
    const clamped = clamp(Math.round(volume), 0, 100);
    const targetMix = mixerID === MIX_ALL ? MIX_LOCAL : mixerID || MIX_LOCAL;
    await this.call("setInputConfig", {
      identifier,
      mixerID: targetMix,
      property: "Volume",
      value: clamped,
      forceLink: mixerID === MIX_ALL,
    });
    const input = this.findInput(identifier);
    if (input) {
      const key = mixKey(targetMix);
      if (input[key]) input[key][1] = clamped;
      this.emit("stateChanged", this.getSnapshot());
    }
    return clamped;
  }

  async setOutputMute(mixerID, muted) {
    await this.call("setOutputConfig", {
      mixerID: mixerID || MIX_LOCAL,
      property: "Output Mute",
      value: Boolean(muted),
    });
    if (mixerID === MIX_ALL) {
      this.outputConfig.localMixer[0] = Boolean(muted);
      this.outputConfig.streamMixer[0] = Boolean(muted);
    } else {
      const key = mixKey(mixerID);
      this.outputConfig[key][0] = Boolean(muted);
    }
    this.emit("stateChanged", this.getSnapshot());
  }

  async setOutputVolume(mixerID, volume) {
    const clamped = clamp(Math.round(volume), 0, 100);
    const targetMix = mixerID === MIX_ALL ? MIX_LOCAL : mixerID || MIX_LOCAL;
    await this.call("setOutputConfig", {
      mixerID: targetMix,
      property: "Output Level",
      value: clamped,
      forceLink: mixerID === MIX_ALL,
    });
    const key = mixKey(targetMix);
    this.outputConfig[key][1] = clamped;
    this.emit("stateChanged", this.getSnapshot());
    return clamped;
  }

  async selectMonitor(identifier) {
    await this.call("setSelectedOutput", { mixerID: MIX_LOCAL, identifier });
    this.outputs.selectedOutput.localMixer = identifier;
    this.emit("stateChanged", this.getSnapshot());
  }

  async switchOutput() {
    await this.call("switchOutput", {});
    this.switchState = this.switchState === MIX_STREAM ? MIX_LOCAL : MIX_STREAM;
    this.emit("stateChanged", this.getSnapshot());
    return this.switchState;
  }

  async setMicControl(control, value) {
    if (control === "speech") {
      await this.call("setFilter", {
        identifier: "Wave Link Mic In 1",
        filterID: OPENWAVE_SPEECH_ID,
        value: Boolean(value),
      });
      await this.refreshAll().catch(() => {});
      this.emit("stateChanged", this.getSnapshot());
      return;
    }

    if (!this.microphone) {
      await this.refreshAll().catch(() => {});
    }
    const id = this.microphone?.identifier;
    if (!id) throw new Error("Wave:3 microphone not available");

    const propertyMap = {
      mute: "Microphone Mute",
      clipguard: "Microphone ClipGuard",
      lowcut: "Microphone LowCut",
      gain: "Microphone Gain",
      gainlock: "Microphone GainLock",
    };
    const property = propertyMap[control];
    if (!property) throw new Error(`Unknown mic control: ${control}`);

    const params = { identifier: id, property };
    if (control === "gain") {
      const normalized = clamp(Number(value), 0, 1);
      params.value = Number(normalized.toFixed(4));
      await this.call("setMicrophoneConfig", params);
      if (this.microphone) this.microphone.gain = params.value;
    } else {
      params.boolValue = Boolean(value);
      params.value = Boolean(value);
      await this.call("setMicrophoneConfig", params);
      if (this.microphone) {
        if (control === "mute") this.microphone.isMicMuted = Boolean(value);
        if (control === "clipguard") this.microphone.isClipGuardOn = Boolean(value);
        if (control === "lowcut") this.microphone.isLowCutOn = Boolean(value);
        if (control === "gainlock") this.microphone.isGainLocked = Boolean(value);
      }
    }
    this.emit("stateChanged", this.getSnapshot());
  }

  async setFilterBypass(identifier, mixerID, bypassed) {
    const targetMix = mixerID === MIX_STREAM ? MIX_STREAM : MIX_LOCAL;
    await this.call("setFilterBypass", {
      identifier,
      mixerID: targetMix,
      value: Boolean(bypassed),
    });
    const input = this.findInput(identifier);
    if (input) {
      const key = mixKey(targetMix);
      if (input[key]) input[key][2] = Boolean(bypassed);
      this.emit("stateChanged", this.getSnapshot());
    }
  }

  async setFilter(identifier, filterID, enabled) {
    await this.call("setFilter", {
      identifier,
      filterID,
      value: Boolean(enabled),
    });
    const input = this.findInput(identifier);
    const filter = input?.filters?.find((f) => f.filterID === filterID);
    if (filter) {
      filter.isActive = Boolean(enabled);
      this.emit("stateChanged", this.getSnapshot());
    }
  }

  getSnapshot() {
    return {
      connected: this.connected,
      port: this.port,
      appInfo: this.appInfo,
      inputs: this.inputs,
      outputConfig: this.outputConfig,
      outputs: this.outputs,
      switchState: this.switchState,
      microphone: this.microphone,
      speechEnabled: this.getSpeechEnabled(),
    };
  }
}
