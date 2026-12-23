// what a key does, kept apart from the sockets so it can be tested. the faces are in keys.js
import * as K from './keys.js'

export const LOCAL = 'com.elgato.mix.local'
export const STREAM = 'com.elgato.mix.stream'
export const ALL = 'all'

const clamp = level => Math.max(0, Math.min(100, Math.round(level)))

export function findChannel(model, id) {
  return model?.channels?.find(c => c.id === id)
}

export function findMix(model, id) {
  return model?.mixes?.find(m => m.id === id)
}

// legacy wave link strips stay in the engine model but mostly point at nothing
export function pickable(model, selected) {
  const channels = (model?.channels || []).filter(c => c.isAvailable || c.id === selected?.channel)
  return {
    channels: channels.map(c => ({id: c.id, name: c.look?.name || c.name})),
    mixes: (model?.mixes || []).map(m => ({id: m.id, name: m.look?.name || mixName(m.name)})),
  }
}

// what engines before eval.28 call them. the trial imported wave link's "Nomalized" spelling
const MIX_NAMES = {'Monitor Mix': 'My Mix', 'Personal Mix': 'My Mix', 'Headphones Mix': 'My Mix', 'Microphone FX': 'Mic FX'}
export const mixName = name => MIX_NAMES[name] ?? String(name || '').replace('Nomalized', 'Normalized')

function sends(channel, mix) {
  if (!channel) return []
  if (mix && mix !== ALL) return channel.mixes.filter(s => s.id === mix)
  return channel.mixes
}

export function step(settings) {
  const n = Math.round(Number(settings.step))
  return Number.isFinite(n) && n !== 0 ? Math.max(-100, Math.min(100, n)) : 5
}

const setValue = settings => clamp(settings.value ?? 100)

// a target is one channel in one mix, one channel in all its mixes, or a mix master. state()
// reads it from the model, change() turns a press into a request plus settings to keep
export function target(model, kind, settings) {
  if (kind === 'channel') {
    const channel = findChannel(model, settings.channel)
    const all = sends(channel, settings.mix)
    if (!channel || !all.length) return null
    const open = all.filter(s => !s.isMuted)
    // engines from eval.28 on have a volume and a mute on the source itself, obs and clips follow it.
    // "all mixes" is that one then. not a mic
    const canMute = !!channel.canMute
    const off = canMute && channel.isMuted
    const own = canMute && (!settings.mix || settings.mix === ALL)
    return {
      kind,
      id: channel.id,
      name: channel.look?.name || channel.name,
      look: channel.look,
      type: channel.type,
      available: channel.isAvailable,
      sends: all,
      open,
      canMute,
      off,
      own,
      muted: off || open.length === 0,
      level: own ? channel.level : Math.max(...(open.length ? open : all).map(s => s.level)),
    }
  }
  const mix = findMix(model, settings.mix)
  if (!mix) return null
  return {kind, id: mix.id, name: mix.look?.name || mixName(mix.name), look: mix.look, available: true, muted: mix.isMuted, level: mix.level}
}

export function usesSlider(settings) {
  return settings.style === 'vertical' || settings.style === 'horizontal'
}

// a slider key says which key of the slider it is. up and down keys always step, by the step
// size in their direction; older keys still say it with press adjust and a signed step
export function part(settings) {
  if (!usesSlider(settings)) return 'single'
  if (settings.part) return settings.part
  if (settings.press !== 'adjust') return 'single'
  return step(settings) > 0 ? 'up' : 'down'
}

export function effective(settings) {
  const p = part(settings)
  if (p === 'single') return settings
  const size = Math.abs(step(settings))
  return {...settings, press: 'adjust', step: p === 'up' ? size : -size}
}

export function press(model, kind, settings) {
  settings = effective(settings)
  const t = target(model, kind, settings)
  if (!t) return null
  const mode = settings.press || 'toggle'
  if (mode === 'toggle') return kind === 'channel' ? toggleChannel(t, settings) : {request: {id: t.id, isMuted: !t.muted}}
  let level, keep = settings
  if (mode === 'adjust') level = clamp(t.level + step(settings))
  else {
    // pressing "set" again goes back, like a duck key
    const value = setValue(settings)
    if (t.level === value && settings.previous !== undefined && settings.previous !== value) {
      level = clamp(settings.previous)
      keep = {...settings, previous: undefined}
    } else {
      level = value
      keep = {...settings, previous: t.level}
    }
  }
  const out = keep === settings ? {} : {settings: keep}
  if (kind === 'mix' || t.own) return level === t.level ? null : {...out, request: {id: t.id, level}}
  // steps move every open send by the same amount, closed sends keep their level for later
  const moving = t.open.length ? t.open : t.sends
  const mixes = moving
    .map(s => ({id: s.id, level: mode === 'adjust' ? clamp(s.level + step(settings)) : level, before: s.level}))
    .filter(m => m.level !== m.before)
    .map(({id, level}) => ({id, level}))
  return mixes.length ? {...out, request: {id: t.id, mixes}} : out.settings ? out : null
}

// "all mixes" mutes whatever is open and remembers it, so unmuting does not open a send the
// user keeps closed on purpose (tv only, the normalized voice chat mix)
function toggleChannel(t, settings) {
  if (t.off) return {request: {id: t.id, isMuted: false}}
  if (settings.mix && settings.mix !== ALL) {
    return {request: {id: t.id, mixes: [{id: settings.mix, isMuted: !t.muted}]}}
  }
  if (t.canMute && t.open.length) return {request: {id: t.id, isMuted: true}}
  if (t.open.length) {
    return {
      request: {id: t.id, mixes: t.open.map(s => ({id: s.id, isMuted: true}))},
      settings: {...settings, restore: t.open.map(s => s.id)},
    }
  }
  const known = new Set(t.sends.map(s => s.id))
  let restore = (settings.restore || []).filter(id => known.has(id))
  if (!restore.length) restore = [LOCAL, STREAM].filter(id => known.has(id))
  return {request: {id: t.id, mixes: restore.map(id => ({id, isMuted: false}))}}
}

// mirrors what the engine will answer, so a fast second press builds on the first
export function apply(model, kind, request) {
  if (kind === 'mix') {
    const mix = findMix(model, request.id)
    if (!mix) return
    if (request.level !== undefined) mix.level = request.level
    if (request.isMuted !== undefined) mix.isMuted = request.isMuted
    return
  }
  const channel = findChannel(model, request.id)
  if (channel && request.level !== undefined) channel.level = request.level
  if (channel && request.isMuted !== undefined) channel.isMuted = request.isMuted
  for (const change of channel ? request.mixes || [] : []) {
    const send = channel.mixes.find(s => s.id === change.id)
    if (!send) continue
    if (change.level !== undefined) send.level = change.level
    if (change.isMuted !== undefined) send.isMuted = change.isMuted
  }
}

// post fader peaks for the key, left and right on a 60 db scale like wave link's meters
export function meterOf(meters, t) {
  if (!meters || !t) return [0, 0]
  // the slider's curve, openwave/src/level.rs. a source's own volume is in its peak already
  let peak, gain = t.muted ? 0 : t.own ? 1 : (t.level / 100) ** 1.75
  if (t.kind === 'channel') {
    peak = meters.mixes?.find(m => m.id === t.id)?.peak ?? meters.sources?.find(s => s.id === t.id)?.peak
  } else {
    // master peaks come in the engine's bus order, stream first (openwave/src/driver_mix.rs)
    const index = [STREAM, LOCAL].indexOf(t.id)
    // custom mixes have no meter in the engine yet
    if (index < 0) return null
    peak = meters.master?.[index]
  }
  const scale = v => (v * gain > 0.001 ? Math.max(0, Math.min(1, 1 + Math.log10(v * gain) / 3)) : 0)
  return peak ? [scale(peak[0]), scale(peak[1])] : [0, 0]
}

export function usesMeter(settings) {
  return settings.style === 'vertical' || settings.style === 'horizontal'
}

export function defaults(kind, model, settings) {
  const next = {...settings}
  const first = pickable(model, settings)
  if (kind === 'channel' || kind === 'add-app') {
    if (!next.channel && first.channels.length) next.channel = first.channels.find(c => !c.id.startsWith('Wave Link'))?.id ?? first.channels[0].id
  }
  if (kind === 'channel') next.mix ??= ALL
  if (kind === 'mix') next.mix ??= LOCAL
  if (kind === 'channel' || kind === 'mix') {
    next.press ??= 'toggle'
    next.step ??= 5
    next.value ??= 100
    next.style ??= 'static'
  }
  if (!model) return next
  if (kind === 'mic-mute') next.mic ??= micChoices(model)[0].id
  if (kind === 'wave') {
    next.control ??= 'mute'
    next.press ??= 'adjust'
    next.step ??= 5
    next.value ??= 50
    next.style ??= 'static'
  }
  if (kind === 'effect') {
    next.channel ??= effectChannels(model).find(c => model.effects?.[c.id])?.id ?? effectChannels(model)[0]?.id
    next.effect ??= ALL
  }
  if (kind === 'output') {
    next.mix ??= LOCAL
    next.device ??= model.selectedOutput?.[outputKey(next.mix)] ?? ''
  }
  return next
}

export function pressLabel(settings) {
  const mode = settings.press || 'toggle'
  if (mode === 'set') return `Set ${setValue(settings)}`
  if (mode === 'adjust') return String(Math.abs(step(settings)))
  return ''
}

// which part of a two key slider this key draws: the up key the top or right half, the down key
// the other one, so a stacked pair reads as one control
export function half(settings) {
  const p = part(settings)
  if (p === 'single') return 'full'
  return settings.style === 'horizontal' ? (p === 'up' ? 'right' : 'left') : (p === 'up' ? 'top' : 'bottom')
}

export const withHead = K.withHead

export function render(t, settings, caption, meter) {
  if (!t) return K.offlineKey(caption)
  const style = settings.style || 'static'
  const label = pressLabel(settings)
  if (style === 'static') {
    const chip = settings.press === 'adjust' ? `${step(settings) > 0 ? '+' : '-'}${label}` : label
    return K.badge(t, {press: settings.press || 'toggle', step: chip, caption})
  }
  return K.slider(t, half(settings), {meter, caption, head: settings.head})
}

export const renderAddApp = t => (t ? K.addAppKey(t) : K.offlineKey('Add app'))
export const renderOffline = caption => K.offlineKey(caption)

export function caption(model, kind, settings) {
  if (kind === 'mix') return 'Mix master'
  return settings.mix === ALL ? 'All mixes' : mixName(findMix(model, settings.mix)?.name || '')
}

export const image = body => 'data:image/svg+xml;charset=utf8,' + encodeURIComponent(body)

// the newer actions answer with the whole engine call, {call, settings}. channel and mix keys keep
// their wl3 request shape above

// microphone mute: the wave's own mute (its ring goes red) or any channel in all of its mixes
export const WAVE = 'wave'

export function micChoices(model) {
  const out = []
  if (model?.wave) out.push({id: WAVE, name: `${model.wave.name} (mic mute)`})
  for (const c of model?.channels || []) {
    if (c.isAvailable && (c.type === 'microphone' || /mic in|aux/i.test(c.id))) out.push({id: c.id, name: c.name})
  }
  if (!out.length) out.push({id: WAVE, name: 'Microphone'})
  return out
}

export function micTarget(model, settings) {
  if (!model) return null
  const mic = settings.mic || WAVE
  if (mic === WAVE) {
    return {kind: 'mic', name: model.wave?.name || 'Microphone', muted: model.wave ? model.wave.muted : !!model.micMuted, available: true}
  }
  const t = target(model, 'channel', {channel: mic, mix: ALL})
  return t && {...t, kind: 'mic'}
}

function pressMic(model, settings) {
  const t = micTarget(model, settings)
  if (!t) return null
  if ((settings.mic || WAVE) === WAVE) return {call: {cmd: 'mic_mute', muted: !t.muted}}
  const change = toggleChannel(t, {...settings, mix: ALL})
  return {call: {cmd: 'deck', method: 'setChannel', params: change.request}, settings: change.settings}
}

// wave control: the mic's mute, gain, headphone knob, mic/pc balance and clipguard
const WAVE_LEVELS = {gain: 'gainLevel', output: 'outputLevel', pcmix: 'pcMix'}

export function waveTarget(model, settings) {
  const w = model?.wave
  if (!w) return null
  const control = settings.control || 'mute'
  const base = {kind: 'wave', control, available: true, device: w.name}
  if (control === 'gain') return {...base, name: 'Mic gain', level: w.gainLevel, muted: w.muted, display: `${w.gainDb.toFixed(1)} dB`}
  if (control === 'output') return {...base, name: 'Headphones', level: w.outputLevel, muted: !!w.outputMuted, canMute: w.outputMuted !== null && w.outputMuted !== undefined}
  if (control === 'pcmix') return {...base, name: 'Mic / PC', level: w.pcMix, muted: false, display: `${w.pcMix}% PC`}
  if (control === 'clipguard') return {...base, name: 'Clipguard', on: w.clipguard}
  return {...base, name: w.name, muted: w.muted}
}

function pressWave(model, settings) {
  settings = effective({press: 'adjust', ...settings})
  const t = waveTarget(model, settings)
  if (!t) return null
  if (t.control === 'mute') return {call: {cmd: 'wave', muted: !t.muted}}
  if (t.control === 'clipguard') return {call: {cmd: 'wave', clipguard: !t.on}}
  const mode = settings.press || 'adjust'
  if (mode === 'toggle') {
    if (t.control === 'gain') return {call: {cmd: 'wave', muted: !t.muted}}
    if (t.canMute) return {call: {cmd: 'wave', outputMuted: !t.muted}}
  }
  const field = WAVE_LEVELS[t.control]
  if (mode === 'adjust') {
    const level = clamp(t.level + step(settings))
    return level === t.level ? null : {call: {cmd: 'wave', [field]: level}}
  }
  // set, and toggle without a mute of its own, flip between the value and the level from before
  const value = mode === 'toggle' ? 0 : setValue(settings)
  if (t.level === value && settings.previous !== undefined && settings.previous !== value) {
    return {call: {cmd: 'wave', [field]: clamp(settings.previous)}, settings: {...settings, previous: undefined}}
  }
  return {call: {cmd: 'wave', [field]: value}, settings: {...settings, previous: t.level}}
}

// effects: one effect of a channel's rack, or all of them (the channel's bypass)
export function effectChoices(model, channel) {
  return [{id: ALL, name: 'All effects'}, ...(model?.effects?.[channel] || []).map(e => ({id: e.id, name: e.name}))]
}

// virtual channels. the mic chain loads its plugins once at engine start and its per mix bypass
// goes to the wave driver mix, which the universal engine does not drive
export function effectChannels(model) {
  return (model?.channels || [])
    .filter(c => c.isAvailable && c.isBypassed !== undefined)
    .map(c => ({id: c.id, name: c.name}))
}

export function effectTarget(model, settings) {
  const channel = findChannel(model, settings.channel)
  if (!channel) return null
  const base = {kind: 'effect', channel: channel.name, type: channel.type, look: channel.look, available: channel.isAvailable}
  if (!settings.effect || settings.effect === ALL) return {...base, name: 'Effects', on: !channel.isBypassed, all: true}
  const effect = model.effects?.[channel.id]?.find(e => e.id === settings.effect)
  if (!effect) return {...base, name: 'Effect removed', on: false, missing: true}
  return {...base, name: effect.name, on: effect.enabled}
}

function pressEffect(model, settings) {
  const t = effectTarget(model, settings)
  if (!t || t.missing) return null
  if (!t.all) return {call: {cmd: 'effect', channel: settings.channel, effect: settings.effect, enabled: !t.on}}
  return {call: {cmd: 'deck', method: 'setChannel', params: {id: settings.channel, isBypassed: t.on}}}
}

// output device of a mix. a second device makes the key switch between the two
const outputKey = id => (id === LOCAL ? 'local' : id === STREAM ? 'stream' : id)
// the engine's id for "the stream mix only feeds its virtual device"
const STREAM_VIRTUAL = 'PCM_IN_01_V_00_SD2'

export function outputChoices(model, mix) {
  const devices = (model?.outputs || []).map(o => ({id: o.id, name: o.name}))
  if (mix === LOCAL) return devices
  // the other mixes can also play nowhere and only feed their virtual device
  const plain = devices.filter(d => d.id !== 'windows-default')
  return [{id: mix === STREAM ? STREAM_VIRTUAL : '', name: 'Virtual device only'}, ...plain]
}

export function outputTarget(model, settings) {
  const mix = findMix(model, settings.mix)
  if (!mix) return null
  const current = model.selectedOutput?.[outputKey(mix.id)] ?? ''
  const device = (model.outputs || []).find(o => o.id === current)?.name
    ?? (current === '' || current === STREAM_VIRTUAL ? 'Virtual device only' : 'Unplugged device')
  return {kind: 'output', mixId: mix.id, mix: mixName(mix.name), look: mix.look, name: device, current, available: true}
}

function pressOutput(model, settings) {
  const t = outputTarget(model, settings)
  if (!t || settings.device === undefined) return null
  const next = settings.device2 !== undefined && settings.device2 !== settings.device && t.current === settings.device
    ? settings.device2
    : settings.device
  if (next === t.current) return null
  return {call: {cmd: 'deck', method: 'setOutputDevice', params: {id: next || 'off', mixId: t.mixId}}, output: next}
}

export function act(model, kind, settings) {
  if (!model) return null
  if (kind === 'mic-mute') return pressMic(model, settings)
  if (kind === 'wave') return pressWave(model, settings)
  if (kind === 'effect') return pressEffect(model, settings)
  if (kind === 'output') return pressOutput(model, settings)
  return null
}

// mirrors the engine's answer so the key changes on the press, the next wait brings the truth
export function applyCall(model, kind, change) {
  const call = change.call
  if (call.cmd === 'deck' && call.method === 'setChannel') {
    const channel = findChannel(model, call.params.id)
    if (!channel) return
    if (call.params.isBypassed !== undefined) channel.isBypassed = call.params.isBypassed
    for (const m of call.params.mixes || []) {
      const send = channel.mixes.find(s => s.id === m.id)
      if (!send) continue
      for (const k of ['level', 'isMuted', 'isBypassed']) if (m[k] !== undefined) send[k] = m[k]
    }
  } else if (call.cmd === 'mic_mute') {
    model.micMuted = call.muted
    if (model.wave) model.wave.muted = call.muted
  } else if (call.cmd === 'wave' && model.wave) {
    const {cmd, ...fields} = call
    Object.assign(model.wave, fields)
    if (fields.gainLevel !== undefined) model.wave.gainDb = fields.gainLevel / 100 * model.wave.gainMax
  } else if (call.cmd === 'effect') {
    const effect = model.effects?.[call.channel]?.find(e => e.id === call.effect)
    if (effect) effect.enabled = call.enabled
  } else if (call.cmd === 'deck' && call.method === 'setOutputDevice') {
    model.selectedOutput ??= {}
    model.selectedOutput[outputKey(call.params.mixId)] = change.output
  }
}

export function renderKey(model, kind, settings, meter) {
  if (!model) return K.offlineKey(kind.replace('-', ' '))
  if (kind === 'mic-mute') {
    const t = micTarget(model, settings)
    return t ? K.micKey(t) : K.offlineKey('Microphone')
  }
  if (kind === 'wave') {
    const t = waveTarget(model, settings)
    if (!t) return K.offlineKey('No Wave mic')
    if (t.control === 'mute') return K.micKey({...t, name: 'Microphone'})
    if (t.control === 'clipguard') return K.switchKey(t, 'Clipguard', t.device)
    const style = settings.style || 'static'
    const caption = t.device
    if (style === 'static') {
      const label = pressLabel({...settings, press: settings.press || 'adjust'})
      const press = settings.press || 'adjust'
      return K.badge(t, {press: press === 'toggle' && !t.canMute && t.control !== 'gain' ? 'set' : press, step: press === 'adjust' ? `${step(settings) > 0 ? '+' : '-'}${label}` : label, caption})
    }
    return K.slider(t, half({press: 'adjust', ...settings}), {meter, caption, head: settings.head})
  }
  if (kind === 'effect') {
    const t = effectTarget(model, settings)
    return t ? K.switchKey(t, t.name, t.channel) : K.offlineKey('Effect')
  }
  if (kind === 'output') {
    const t = outputTarget(model, settings)
    return t ? K.outputKey(t, settings.device2 !== undefined && settings.device2 !== settings.device) : K.offlineKey('Output')
  }
  return K.offlineKey(kind)
}
