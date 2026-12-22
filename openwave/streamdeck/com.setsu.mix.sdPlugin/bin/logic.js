// what a key does and how it looks, kept apart from the sockets so it can be tested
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
  const mixes = model?.mixes || []
  return {
    channels: channels.map(c => ({id: c.id, name: c.name})),
    mixes: mixes.map(m => ({id: m.id, name: mixName(m.name)})),
  }
}

// the trial imported wave link's own spelling
export const mixName = name => String(name || '').replace('Nomalized', 'Normalized')

function sends(channel, mix) {
  if (!channel) return []
  if (mix && mix !== ALL) return channel.mixes.filter(s => s.id === mix)
  return channel.mixes
}

export function channelState(model, settings) {
  const channel = findChannel(model, settings.channel)
  if (!channel) return null
  const targets = sends(channel, settings.mix)
  if (!targets.length) return null
  const open = targets.filter(s => !s.isMuted)
  return {
    name: channel.name,
    muted: open.length === 0,
    level: Math.max(...(open.length ? open : targets).map(s => s.level)),
    available: channel.isAvailable,
  }
}

// "all mixes" mutes whatever is open and remembers it, so unmuting does not open a send the
// user keeps closed on purpose (tv only, the normalized voice chat mix)
export function channelMute(model, settings) {
  const channel = findChannel(model, settings.channel)
  const targets = sends(channel, settings.mix)
  if (!targets.length) return null
  const open = targets.filter(s => !s.isMuted)
  if (settings.mix && settings.mix !== ALL) {
    return {request: {id: channel.id, mixes: [{id: settings.mix, isMuted: open.length > 0}]}}
  }
  if (open.length) {
    return {
      request: {id: channel.id, mixes: open.map(s => ({id: s.id, isMuted: true}))},
      settings: {...settings, restore: open.map(s => s.id)},
    }
  }
  const known = new Set(targets.map(s => s.id))
  let restore = (settings.restore || []).filter(id => known.has(id))
  if (!restore.length) restore = [LOCAL, STREAM].filter(id => known.has(id))
  return {request: {id: channel.id, mixes: restore.map(id => ({id, isMuted: false}))}}
}

// steps move every open send by the same amount, closed sends keep their level for later
export function channelVolume(model, settings) {
  const channel = findChannel(model, settings.channel)
  const targets = sends(channel, settings.mix)
  if (!targets.length) return null
  const open = targets.filter(s => !s.isMuted)
  const moving = open.length ? open : targets
  const mixes = moving.map(s => ({
    id: s.id,
    level: settings.mode === 'set' ? clamp(settings.value ?? 100) : clamp(s.level + step(settings)),
  }))
  if (mixes.every((m, i) => m.level === moving[i].level)) return null
  return {request: {id: channel.id, mixes}}
}

export function mixState(model, settings) {
  const mix = findMix(model, settings.mix)
  if (!mix) return null
  return {name: mixName(mix.name), muted: mix.isMuted, level: mix.level, available: true}
}

export function mixMute(model, settings) {
  const mix = findMix(model, settings.mix)
  return mix ? {request: {id: mix.id, isMuted: !mix.isMuted}} : null
}

export function mixVolume(model, settings) {
  const mix = findMix(model, settings.mix)
  if (!mix) return null
  const level = settings.mode === 'set' ? clamp(settings.value ?? 100) : clamp(mix.level + step(settings))
  return level === mix.level ? null : {request: {id: mix.id, level}}
}

function step(settings) {
  const n = Number(settings.step)
  return Number.isFinite(n) && n !== 0 ? n : 5
}

// mirrors what the engine will answer, so a fast second press builds on the first
export function applyChannel(model, request) {
  const channel = findChannel(model, request.id)
  if (!channel) return
  for (const change of request.mixes) {
    const send = channel.mixes.find(s => s.id === change.id)
    if (!send) continue
    if (change.level !== undefined) send.level = change.level
    if (change.isMuted !== undefined) send.isMuted = change.isMuted
  }
}

export function applyMix(model, request) {
  const mix = findMix(model, request.id)
  if (!mix) return
  if (request.level !== undefined) mix.level = request.level
  if (request.isMuted !== undefined) mix.isMuted = request.isMuted
}

export function defaults(action, model, settings) {
  const next = {...settings}
  const first = pickable(model, settings)
  if (action.endsWith('.channel-mute') || action.endsWith('.channel-volume') || action.endsWith('.add-app')) {
    if (!next.channel && first.channels.length) next.channel = first.channels.find(c => !c.id.startsWith('Wave Link'))?.id ?? first.channels[0].id
  }
  if (action.endsWith('.channel-mute') || action.endsWith('.channel-volume')) next.mix ??= ALL
  if (action.endsWith('.mix-mute') || action.endsWith('.mix-volume')) next.mix ??= LOCAL
  if (action.endsWith('-volume')) {
    next.mode ??= 'step'
    next.step ??= 5
  }
  return next
}

const escape = text => String(text).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c])

function fit(text, size) {
  const max = Math.floor(132 / (size * 0.56))
  return text.length > max ? text.slice(0, max - 1) + '.' : text
}

const BG = '#121417'
const INK = '#eef1f4'
const DIM = '#7d8590'
const ACCENT = '#4fd1c5'
const MUTED = '#f0596b'

function frame(body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><rect width="144" height="144" rx="18" fill="${BG}"/>${body}</svg>`
}

function label(text, y, size, fill, weight = 600) {
  return `<text x="72" y="${y}" text-anchor="middle" font-family="Segoe UI, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${escape(fit(text, size))}</text>`
}

const speaker = (fill, muted) => `<g transform="translate(52 44)" fill="${fill}"><path d="M2 12h8l10-9v34l-10-9H2z"/>${muted
  ? `<path d="M27 13l12 14M39 13L27 27" stroke="${fill}" stroke-width="4" stroke-linecap="round"/>`
  : `<path d="M27 10q8 10 0 20" stroke="${fill}" stroke-width="4" fill="none" stroke-linecap="round"/>`}</g>`

export function renderLevel(state, caption, kind) {
  if (!state) return renderOffline(caption)
  const color = state.muted ? MUTED : ACCENT
  const bar = Math.round(116 * state.level / 100)
  const top = label(state.name, 30, 20, state.available ? INK : DIM)
  const middle = kind === 'mute'
    ? speaker(color, state.muted)
    : label(state.muted ? 'muted' : String(state.level), 86, 40, color, 700)
  return frame(`${top}${middle}<rect x="14" y="104" width="116" height="8" rx="4" fill="#262a30"/><rect x="14" y="104" width="${bar}" height="8" rx="4" fill="${color}"/>${label(caption, 132, 15, DIM, 500)}`)
}

export function renderMic(muted) {
  if (muted === undefined) return renderOffline('mic')
  const color = muted ? MUTED : ACCENT
  const slash = muted ? `<path d="M50 34l44 56" stroke="${MUTED}" stroke-width="6" stroke-linecap="round"/>` : ''
  return frame(`<g fill="none" stroke="${color}" stroke-width="6" stroke-linecap="round"><rect x="60" y="28" width="24" height="44" rx="12" fill="${color}" stroke="none"/><path d="M50 60q0 22 22 22t22-22M72 82v14"/></g>${slash}${label(muted ? 'mic muted' : 'mic live', 128, 18, color)}`)
}

export function renderAddApp(name) {
  if (!name) return renderOffline('add app')
  return frame(`<path d="M72 34v40M52 54h40" stroke="${ACCENT}" stroke-width="7" stroke-linecap="round"/>${label('app to', 100, 16, DIM, 500)}${label(name, 126, 20, INK)}`)
}

export function renderOffline(caption) {
  return frame(`${label('Setsu Mix', 62, 18, DIM)}${label('offline', 88, 18, MUTED)}${label(caption || '', 128, 15, DIM, 500)}`)
}

export function caption(model, settings, kind) {
  const mix = settings.mix === ALL ? 'all mixes' : mixName(findMix(model, settings.mix)?.name || '')
  return kind === 'mute' ? mix : `${stepText(settings)}  ${mix}`
}

export function stepText(settings) {
  if (settings.mode === 'set') return `set ${clamp(settings.value ?? 100)}`
  const n = step(settings)
  return `${n > 0 ? '+' : ''}${n}`
}

export const image = svg => 'data:image/svg+xml;charset=utf8,' + encodeURIComponent(svg)
