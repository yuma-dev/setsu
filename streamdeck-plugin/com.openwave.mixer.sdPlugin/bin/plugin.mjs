import path from "node:path";
import { fileURLToPath } from "node:url";
import { SimpleWebSocket } from "./ws-client.mjs";
import {
  OpenWaveClient,
  MIX_LOCAL,
  MIX_STREAM,
  MIX_ALL,
} from "./openwave-client.mjs";

const ACTIONS = {
  INPUT_MUTE: "com.openwave.mixer.input-mute",
  INPUT_VOLUME: "com.openwave.mixer.input-volume",
  OUTPUT_MUTE: "com.openwave.mixer.output-mute",
  OUTPUT_VOLUME: "com.openwave.mixer.output-volume",
  SWITCH_DEVICE: "com.openwave.mixer.switch-device",
  SWITCH_OUTPUT: "com.openwave.mixer.switch-output",
  MIC_CONTROL: "com.openwave.mixer.mic-control",
  EFFECT_TOGGLE: "com.openwave.mixer.effect-toggle",
};

function defaultSettings(action) {
  switch (action) {
    case ACTIONS.INPUT_MUTE:
      return { channel: "Wave Link Mic In 1", mixerID: MIX_LOCAL, mode: "toggle" };
    case ACTIONS.INPUT_VOLUME:
      return {
        channel: "Wave Link Mic In 1",
        mixerID: MIX_LOCAL,
        mode: "adjust",
        step: 5,
        setValue: 75,
      };
    case ACTIONS.OUTPUT_MUTE:
      return { mixerID: MIX_LOCAL, mode: "toggle" };
    case ACTIONS.OUTPUT_VOLUME:
      return { mixerID: MIX_LOCAL, mode: "adjust", step: 5, setValue: 75 };
    case ACTIONS.SWITCH_OUTPUT:
      return {};
    case ACTIONS.MIC_CONTROL:
      return { control: "mute", step: 5, setValue: 50 };
    case ACTIONS.EFFECT_TOGGLE:
      return {
        channel: "Wave Link Mic In 1",
        target: "bypass",
        mixerID: MIX_LOCAL,
        filterID: "",
      };
    default:
      return {};
  }
}

function nextMute(mode, muted) {
  if (mode === "mute") return true;
  if (mode === "unmute") return false;
  return !muted;
}

function nextVolume(settings, volume) {
  return settings.mode === "set"
    ? Number(settings.setValue ?? 75)
    : volume + Number(settings.step ?? 5);
}

function shortMixLabel(mixerID) {
  if (mixerID === MIX_STREAM) return "Stream";
  if (mixerID === MIX_ALL) return "All";
  return "Monitor";
}

function truncate(text, max = 12) {
  const s = String(text || "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export class PluginController {
  constructor(openwave, sendSd) {
    this.openwave = openwave;
    this.sendSd = sendSd;
    this.holds = new Map();
    this.contexts = new Map();
    this.activePi = null;

    this.openwave.on("stateChanged", () => {
      this.renderAll();
      this.pushPiState();
    });
  }

  handleSdEvent(msg) {
    const { event, action, context, payload = {} } = msg;
    switch (event) {
      case "willAppear": {
        const settings = { ...defaultSettings(action), ...(payload.settings || {}) };
        this.contexts.set(context, {
          action,
          controller: payload.controller || "Keypad",
          settings,
        });
        this.renderContext(context);
        break;
      }
      case "willDisappear": {
        this.onKeyUp(context).catch(() => this.showAlert(context));
        this.contexts.delete(context);
        if (this.activePi?.context === context) this.activePi = null;
        break;
      }
      case "didReceiveSettings": {
        const entry = this.contexts.get(context);
        if (entry) {
          entry.settings = { ...defaultSettings(entry.action), ...(payload.settings || {}) };
          this.renderContext(context);
        }
        break;
      }
      case "propertyInspectorDidAppear": {
        this.activePi = { action, context };
        this.pushPiState();
        break;
      }
      case "propertyInspectorDidDisappear": {
        if (this.activePi?.context === context) this.activePi = null;
        break;
      }
      case "sendToPlugin": {
        if (payload.command === "getState") {
          this.activePi = { action, context };
          if (this.openwave.connected) {
            this.openwave
              .refreshAll()
              .catch(() => {})
              .finally(() => this.pushPiState());
          } else {
            this.pushPiState();
          }
        }
        break;
      }
      case "keyUp": {
        this.onKeyUp(context).catch(() => this.showAlert(context));
        break;
      }
      case "keyDown": {
        this.onKeyDown(context).catch(() => this.showAlert(context));
        break;
      }
      case "dialRotate": {
        this.onDialRotate(context, Number(payload.ticks || 0)).catch(() =>
          this.showAlert(context)
        );
        break;
      }
      case "dialDown":
      case "touchTap": {
        this.onDialPress(context).catch(() => this.showAlert(context));
        break;
      }
    }
  }

  pushPiState() {
    if (!this.activePi) return;
    this.sendSd({
      event: "sendToPropertyInspector",
      action: this.activePi.action,
      context: this.activePi.context,
      payload: {
        type: "state",
        state: this.openwave.getSnapshot(),
      },
    });
  }

  showAlert(context) {
    this.sendSd({ event: "showAlert", context });
  }

  setState(context, state) {
    this.sendSd({ event: "setState", context, payload: { state } });
  }

  setTitle(context, title) {
    this.sendSd({ event: "setTitle", context, payload: { title, target: 0 } });
  }

  setFeedback(context, payload) {
    this.sendSd({ event: "setFeedback", context, payload });
  }

  renderAll() {
    for (const context of this.contexts.keys()) {
      this.renderContext(context);
    }
  }

  renderContext(context) {
    const entry = this.contexts.get(context);
    if (!entry) return;
    const { action, controller, settings } = entry;
    const online = this.openwave.connected;

    if (!online) {
      if (controller === "Encoder") {
        this.setFeedback(context, {
          title: "OpenWave",
          value: "Offline",
          indicator: { value: 0, enabled: false },
        });
      } else {
        this.setTitle(context, "Offline");
      }
      return;
    }

    switch (action) {
      case ACTIONS.INPUT_MUTE: {
        const info = this.openwave.getInputLevel(settings.channel, settings.mixerID);
        this.setState(context, info.muted ? 1 : 0);
        this.setTitle(context, `${truncate(info.name, 10)}\n${info.muted ? "MUTED" : shortMixLabel(settings.mixerID)}`);
        break;
      }
      case ACTIONS.INPUT_VOLUME: {
        const info = this.openwave.getInputLevel(settings.channel, settings.mixerID);
        if (controller === "Encoder") {
          this.setFeedback(context, {
            title: truncate(info.name, 14),
            value: info.muted ? "MUTE" : `${info.volume}%`,
            icon: info.muted ? "imgs/states/input-muted.svg" : "imgs/states/volume.svg",
            indicator: { value: info.volume, enabled: !info.muted },
          });
        } else {
          this.setState(context, info.muted ? 1 : 0);
          this.setTitle(context, `${truncate(info.name, 10)}\n${info.muted ? "MUTE" : `${info.volume}%`}`);
        }
        break;
      }
      case ACTIONS.OUTPUT_MUTE: {
        const info = this.openwave.getOutputLevel(settings.mixerID);
        this.setState(context, info.muted ? 1 : 0);
        this.setTitle(context, `${shortMixLabel(settings.mixerID)}\n${info.muted ? "MUTED" : "LIVE"}`);
        break;
      }
      case ACTIONS.OUTPUT_VOLUME: {
        const info = this.openwave.getOutputLevel(settings.mixerID);
        const label = `${shortMixLabel(settings.mixerID)} Out`;
        if (controller === "Encoder") {
          this.setFeedback(context, {
            title: label,
            value: info.muted ? "MUTE" : `${info.volume}%`,
            icon: info.muted ? "imgs/states/output-muted.svg" : "imgs/states/output-volume.svg",
            indicator: { value: info.volume, enabled: !info.muted },
          });
        } else {
          this.setState(context, info.muted ? 1 : 0);
          this.setTitle(context, `${shortMixLabel(settings.mixerID)}\n${info.muted ? "MUTE" : `${info.volume}%`}`);
        }
        break;
      }
      case ACTIONS.SWITCH_DEVICE: {
        const { selectedOutput, outputs } = this.openwave.outputs;
        const id = selectedOutput.localMixer;
        const device = outputs.localMixer.find((item) => item.identifier === id);
        this.setState(context, id === settings.outputB ? 1 : 0);
        this.setTitle(context, truncate(device?.name || "Output", 12));
        break;
      }
      case ACTIONS.SWITCH_OUTPUT: {
        const isStream = this.openwave.switchState === MIX_STREAM;
        this.setState(context, isStream ? 1 : 0);
        this.setTitle(context, isStream ? "Stream\nMix" : "Monitor\nMix");
        break;
      }
      case ACTIONS.MIC_CONTROL: {
        const mic = this.openwave.microphone;
        const control = settings.control || "mute";
        if (control === "gain") {
          const gainNorm = Number(mic?.gain ?? 0);
          const pct = Math.round(gainNorm * 100);
          const db = Math.round(gainNorm * 40);
          if (controller === "Encoder") {
            this.setFeedback(context, {
              title: "Mic Gain",
              value: `${db} dB`,
              icon: mic?.isMicMuted ? "imgs/states/mic-on.svg" : "imgs/states/mic-off.svg",
              indicator: { value: pct, enabled: !mic?.isMicMuted },
            });
          } else {
            this.setState(context, mic?.isMicMuted ? 1 : 0);
            this.setTitle(context, `Gain\n${db} dB`);
          }
          break;
        }
        const labels = {
          mute: ["Mic Mute", Boolean(mic?.isMicMuted)],
          clipguard: ["Clipguard", Boolean(mic?.isClipGuardOn)],
          lowcut: ["Low Cut", Boolean(mic?.isLowCutOn)],
          speech: ["Speech", this.openwave.getSpeechEnabled()],
        };
        const [label, active] = labels[control] || ["Mic", false];
        if (controller === "Encoder") {
          this.setFeedback(context, {
            title: label,
            value: active ? "ON" : "OFF",
            icon: active ? "imgs/states/mic-on.svg" : "imgs/states/mic-off.svg",
            indicator: { value: active ? 100 : 0, enabled: active },
          });
        } else {
          this.setState(context, active ? 1 : 0);
          this.setTitle(context, `${label}\n${active ? "ON" : "OFF"}`);
        }
        break;
      }
      case ACTIONS.EFFECT_TOGGLE: {
        const input = this.openwave.findInput(settings.channel);
        if (settings.target === "filter" && settings.filterID) {
          const filter = input?.filters?.find((f) => f.filterID === settings.filterID);
          const active = Boolean(filter?.isActive);
          this.setState(context, active ? 0 : 1);
          this.setTitle(context, `${truncate(filter?.name || "Effect", 10)}\n${active ? "ON" : "OFF"}`);
        } else {
          const info = this.openwave.getInputLevel(settings.channel, settings.mixerID);
          const active = !info.bypassed;
          this.setState(context, active ? 0 : 1);
          this.setTitle(context, `${truncate(info.name, 10)}\n${active ? "FX ON" : "BYPASS"}`);
        }
        break;
      }
    }
  }

  async onKeyUp(context) {
    const held = this.holds.get(context);
    if (!held) return;
    this.holds.delete(context);
    if (![...this.holds.values()].includes(held)) {
      await this.openwave.setFilter(held.channel, held.filterID, false);
    }
  }

  async onKeyDown(context) {
    const entry = this.contexts.get(context);
    if (!entry || !this.openwave.connected) {
      throw new Error("OpenWave not connected");
    }
    const { action, settings } = entry;

    switch (action) {
      case ACTIONS.INPUT_MUTE: {
        const current = this.openwave.getInputLevel(settings.channel, settings.mixerID);
        const muted = nextMute(settings.mode, current.muted);
        await this.openwave.setInputMute(settings.channel, settings.mixerID, muted);
        break;
      }
      case ACTIONS.INPUT_VOLUME: {
        const current = this.openwave.getInputLevel(settings.channel, settings.mixerID);
        const volume = nextVolume(settings, current.volume);
        await this.openwave.setInputVolume(settings.channel, settings.mixerID, volume);
        break;
      }
      case ACTIONS.OUTPUT_MUTE: {
        const current = this.openwave.getOutputLevel(settings.mixerID);
        await this.openwave.setOutputMute(settings.mixerID, nextMute(settings.mode, current.muted));
        break;
      }
      case ACTIONS.OUTPUT_VOLUME: {
        const current = this.openwave.getOutputLevel(settings.mixerID);
        await this.openwave.setOutputVolume(settings.mixerID, nextVolume(settings, current.volume));
        break;
      }
      case ACTIONS.SWITCH_DEVICE: {
        const { outputA, outputB } = settings;
        if (!outputA || !outputB || outputA === outputB) throw new Error("Choose two outputs");
        const current = this.openwave.outputs.selectedOutput.localMixer;
        await this.openwave.selectMonitor(current === outputA ? outputB : outputA);
        break;
      }
      case ACTIONS.SWITCH_OUTPUT: {
        await this.openwave.switchOutput();
        break;
      }
      case ACTIONS.MIC_CONTROL: {
        const control = settings.control || "mute";
        const mic = this.openwave.microphone;
        if (control === "gain") {
          if (settings.mode === "set") {
            const pct = Number(settings.setValue ?? 50);
            await this.openwave.setMicControl("gain", pct / 100);
          } else {
            const cur = Number(mic?.gain ?? 0);
            const deltaPct = Number(settings.step ?? 5);
            await this.openwave.setMicControl("gain", cur + deltaPct / 100);
          }
        } else if (control === "speech") {
          await this.openwave.setMicControl("speech", !this.openwave.getSpeechEnabled());
        } else {
          const currentMap = {
            mute: Boolean(mic?.isMicMuted),
            clipguard: Boolean(mic?.isClipGuardOn),
            lowcut: Boolean(mic?.isLowCutOn),
          };
          await this.openwave.setMicControl(control, !currentMap[control]);
        }
        break;
      }
      case ACTIONS.EFFECT_TOGGLE: {
        if (settings.target === "filter") {
          if (!settings.filterID) throw new Error("Choose an effect");
          const input = this.openwave.findInput(settings.channel);
          const filter = input?.filters?.find((f) => f.filterID === settings.filterID);
          if (settings.mode === "hold") {
            if (!filter) throw new Error("Effect unavailable");
            if (this.holds.has(context)) return;
            const held = [...this.holds.values()].find((key) =>
              key.channel === settings.channel && key.filterID === settings.filterID
            );
            const target = held || { channel: settings.channel, filterID: settings.filterID };
            this.holds.set(context, target);
            if (!held) {
              try {
                await this.openwave.setFilter(target.channel, target.filterID, true);
              } catch (error) {
                for (const [key, active] of this.holds) {
                  if (active === target) this.holds.delete(key);
                }
                throw error;
              }
            }
            return;
          }
          await this.openwave.setFilter(
            settings.channel,
            settings.filterID,
            !Boolean(filter?.isActive)
          );
        } else {
          const current = this.openwave.getInputLevel(settings.channel, settings.mixerID);
          await this.openwave.setFilterBypass(
            settings.channel,
            settings.mixerID,
            !current.bypassed
          );
        }
        break;
      }
    }
  }

  async onDialRotate(context, ticks) {
    const entry = this.contexts.get(context);
    if (!entry || !this.openwave.connected || !ticks) {
      throw new Error("OpenWave not connected");
    }
    const { action, settings } = entry;
    const step = Math.abs(Number(settings.step ?? 4)) || 4;

    if (action === ACTIONS.INPUT_VOLUME) {
      const current = this.openwave.getInputLevel(settings.channel, settings.mixerID);
      await this.openwave.setInputVolume(
        settings.channel,
        settings.mixerID,
        current.volume + ticks * step
      );
    } else if (action === ACTIONS.OUTPUT_VOLUME) {
      const current = this.openwave.getOutputLevel(settings.mixerID);
      await this.openwave.setOutputVolume(settings.mixerID, current.volume + ticks * step);
    } else if (action === ACTIONS.MIC_CONTROL) {
      const cur = Number(this.openwave.microphone?.gain ?? 0);
      await this.openwave.setMicControl("gain", cur + (ticks * step) / 100);
    }
  }

  async onDialPress(context) {
    const entry = this.contexts.get(context);
    if (!entry || !this.openwave.connected) {
      throw new Error("OpenWave not connected");
    }
    const { action, settings } = entry;
    if (action === ACTIONS.INPUT_VOLUME) {
      const current = this.openwave.getInputLevel(settings.channel, settings.mixerID);
      await this.openwave.setInputMute(settings.channel, settings.mixerID, !current.muted);
    } else if (action === ACTIONS.OUTPUT_VOLUME) {
      const current = this.openwave.getOutputLevel(settings.mixerID);
      await this.openwave.setOutputMute(settings.mixerID, !current.muted);
    } else if (action === ACTIONS.MIC_CONTROL) {
      if ((settings.control || "mute") === "gain") {
        await this.openwave.setMicControl("mute", !Boolean(this.openwave.microphone?.isMicMuted));
      } else {
        await this.onKeyDown(context);
      }
    }
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^-+/, "");
    const value = argv[i + 1];
    if (key && value !== undefined) args[key] = value;
  }
  return args;
}

function startPlugin() {
  const args = parseArgs(process.argv);
  if (!args.port || !args.pluginUUID || !args.registerEvent) {
    console.error("Missing Stream Deck registration arguments (-port, -pluginUUID, -registerEvent).");
    process.exit(1);
  }

  const sdWs = new SimpleWebSocket(`ws://127.0.0.1:${args.port}`, {
    connectTimeoutMs: 5000,
  });

  const openwave = new OpenWaveClient();
  const controller = new PluginController(openwave, (payload) => {
    if (sdWs.readyState === 1) {
      sdWs.send(JSON.stringify(payload));
    }
  });

  sdWs.on("open", () => {
    sdWs.send(
      JSON.stringify({
        event: args.registerEvent,
        uuid: args.pluginUUID,
      })
    );
    openwave.start();
  });

  sdWs.on("message", (raw) => {
    try {
      const msg = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      controller.handleSdEvent(msg);
    } catch {
    }
  });

  sdWs.on("close", () => {
    openwave.stop();
    process.exit(0);
  });

  sdWs.on("error", () => {
    openwave.stop();
    process.exit(1);
  });
}

if (
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)).toLowerCase() ===
    path.resolve(process.argv[1]).toLowerCase()
) {
  startPlugin();
}
