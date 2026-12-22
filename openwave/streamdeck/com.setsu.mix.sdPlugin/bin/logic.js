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
    channels: channels.map(c => ({id: c.id, name: c.name})),
    mixes: (model?.mixes || []).map(m => ({id: m.id, name: mixName(m.name)})),
  }
}

// the trial imported wave link's own spelling
export const mixName = name => String(name || '').replace('Nomalized', 'Normalized')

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
    return {
      kind,
      id: channel.id,
      name: channel.name,
      type: channel.type,
      available: channel.isAvailable,
      sends: all,
      open,
      muted: open.length === 0,
      level: Math.max(...(open.length ? open : all).map(s => s.level)),
    }
  }
  const mix = findMix(model, settings.mix)
  if (!mix) return null
  return {kind, id: mix.id, name: mixName(mix.name), available: true, muted: mix.isMuted, level: mix.level}
}

export function press(model, kind, settings) {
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
  if (kind === 'mix') return level === t.level ? null : {...out, request: {id: t.id, level}}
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
  if (settings.mix && settings.mix !== ALL) {
    return {request: {id: t.id, mixes: [{id: settings.mix, isMuted: !t.muted}]}}
  }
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
  for (const change of channel ? request.mixes : []) {
    const send = channel.mixes.find(s => s.id === change.id)
    if (!send) continue
    if (change.level !== undefined) send.level = change.level
    if (change.isMuted !== undefined) send.isMuted = change.isMuted
  }
}

// post fader peaks for the key, left and right on a 60 db scale like wave link's meters
export function meterOf(meters, t) {
  if (!meters || !t) return [0, 0]
  let peak, gain = t.muted ? 0 : t.level / 100
  if (t.kind === 'channel') {
    peak = meters.mixes?.find(m => m.id === t.id)?.peak ?? meters.sources?.find(s => s.id === t.id)?.peak
  } else {
    const index = [LOCAL, STREAM].indexOf(t.id)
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
  if (settings.press !== 'adjust') return 'full'
  const up = step(settings) > 0
  return settings.style === 'horizontal' ? (up ? 'right' : 'left') : (up ? 'top' : 'bottom')
}

export function render(t, settings, caption, meter) {
  if (!t) return K.offlineKey(caption)
  const style = settings.style || 'static'
  const label = pressLabel(settings)
  if (style === 'static') {
    const chip = settings.press === 'adjust' ? `${step(settings) > 0 ? '+' : '-'}${label}` : label
    return K.badge(t, {press: settings.press || 'toggle', step: chip, caption})
  }
  return K.slider(t, half(settings), {meter, caption, step: label, style})
}

export const renderMic = muted => (muted === undefined ? K.offlineKey('Microphone') : K.micKey(muted))
export const renderAddApp = t => (t ? K.addAppKey(t) : K.offlineKey('Add app'))
export const renderOffline = caption => K.offlineKey(caption)

export function caption(model, kind, settings) {
  if (kind === 'mix') return 'Mix master'
  return settings.mix === ALL ? 'All mixes' : mixName(findMix(model, settings.mix)?.name || '')
}

export const image = body => 'data:image/svg+xml;charset=utf8,' + encodeURIComponent(body)
