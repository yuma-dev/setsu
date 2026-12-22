// key faces, in the mix page's look (src/renderer/mix/mix.css): channel tints, lucide icons in tinted
// tiles, a tint glow from the bottom, an 8 px style rail with the white grooved thumb, twin peak bars
import {icons} from './icons.js'
import {readable} from './color.js'

// same tints and icons as MixPage.tsx, keep them in step
const SOURCES = {
  System: ['monitor', '#5bd9f8'], Music: ['music', '#b6ed4b'], 'Voice Chat': ['chat', '#8695ff'],
  Effects: ['zap', '#ffc55d'], Speaker: ['volume', '#5ce0ba'], Laggy: ['radio', '#f88b7b'],
}
const MIXES = {
  'Monitor Mix': ['headphones', '#70b5ff'], 'Personal Mix': ['headphones', '#70b5ff'], 'Stream Mix': ['radio', '#cc86eb'],
  'Microphone FX': ['mic', '#ffc64f'], 'TV ONLY': ['tv', '#57d6ad'], 'Voice Chat Normalized': ['chat', '#ff83bf'],
  Headphones: ['headphones', '#70b5ff'], Stream: ['radio', '#cc86eb'],
}
const WAVE = {gain: ['mic', '#cd83ed'], output: ['headphones', '#70b5ff'], pcmix: ['sliders', '#afa3ff'], clipguard: ['gauge', '#ffc55d']}

// what the user picked in setsu wins, the name tables are only the defaults
export function look(t) {
  const [icon, color] = defaultLook(t)
  const picked = t?.kind === 'effect' ? {color: t.look?.color} : t?.look
  return [icons[picked?.icon] ? picked.icon : icon, picked?.color ? readable(picked.color) : color]
}

function defaultLook(t) {
  if (!t) return ['lines', '#8b8b98']
  if (t.kind === 'mix') return MIXES[t.name] ?? ['lines', '#afa3ff']
  if (t.kind === 'output') return MIXES[t.mix] ?? ['lines', '#afa3ff']
  if (t.kind === 'wave') return WAVE[t.control] ?? ['mic', '#cd83ed']
  if (t.kind === 'effect') return [t.all ? 'sparkles' : 'wave', defaultLook({name: t.channel, type: t.type})[1]]
  if (SOURCES[t.name]) return SOURCES[t.name]
  if (t.type === 'microphone' || /mic|xlr/i.test(t.name)) return ['mic', /arctis/i.test(t.name) ? '#eb8eca' : '#cd83ed']
  return ['lines', '#cd83ed']
}

const INK = '#f5f4fa'
const DIM = '#9b9ba8'
const RAIL = '#1b1b20'
const PINK = '#ff9eae'
const PINK_BG = '#ff7286'
const BG = '#0a0b0d'
// keys are small and seen from a distance, names and captions stay big and light
const NAME = 18
const CAP = 13.5
const SUB = '#b8b8c4'
const FONT = `font-family="Geist, Inter, 'Segoe UI Variable Display', 'Segoe UI', sans-serif"`

const esc = text => String(text).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c])

function fit(text, size, width) {
  const max = Math.max(3, Math.floor(width / (size * 0.55)))
  text = String(text)
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '.' : text
}

function text(value, x, y, size, fill, {weight = 600, anchor = 'start', width = 120, spacing = 0} = {}) {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" ${FONT} font-size="${size}" font-weight="${weight}" letter-spacing="${spacing}" fill="${fill}">${esc(fit(value, size, width))}</text>`
}

function icon(name, x, y, size, color, weight = 2) {
  const s = size / 24
  return `<g transform="translate(${x} ${y}) scale(${s})" fill="none" stroke="${color}" stroke-width="${weight}" stroke-linecap="round" stroke-linejoin="round">${icons[name] || icons.lines}</g>`
}

// lucide icon in a rounded tile tinted like .sm-art
function tile(name, x, y, size, color, muted) {
  const fill = muted ? PINK_BG : color
  const stroke = muted ? PINK : color
  const r = size * 0.27
  const glyph = size * 0.56
  return `<rect x="${x + 0.5}" y="${y + 0.5}" width="${size - 1}" height="${size - 1}" rx="${r}" fill="${fill}" fill-opacity=".13" stroke="${fill}" stroke-opacity=".3"/>${icon(name, x + (size - glyph) / 2, y + (size - glyph) / 2, glyph, stroke)}`
}

function chip(label, x, y, anchor, up) {
  if (!label) return ''
  const width = 16 + label.length * 8.2 + (up === undefined ? 0 : 12)
  const left = anchor === 'end' ? x - width : x
  const arrow = up === undefined ? '' : `<path d="${up ? `M${left + 9} ${y + 13.5}l4.5-4.5l4.5 4.5` : `M${left + 9} ${y + 9.5}l4.5 4.5l4.5-4.5`}" stroke="${INK}" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
  return `<rect x="${left}" y="${y}" width="${width}" height="23" rx="11.5" fill="#ffffff" fill-opacity=".08"/>${arrow}${text(label, left + width / 2 + (up === undefined ? 0 : 6), y + 16.5, 13.5, INK, {anchor: 'middle', width})}`
}

// static faces keep their icon on top, head only moves their glow
let head = 'top'
export function withHead(value, draw) {
  head = value === 'bottom' ? 'bottom' : 'top'
  try {
    return draw()
  } finally {
    head = 'top'
  }
}

function defs(color, glow, meter) {
  let [gx, gy, gr] = glow
  if (head === 'top' && glow.length === 3 && gy === 144 && !meter) gy = 0
  const meterGradient = meter
    ? `<linearGradient id="p" gradientUnits="userSpaceOnUse" x1="${meter[0]}" y1="${meter[1]}" x2="${meter[2]}" y2="${meter[3]}"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="${color}" stop-opacity=".34"/></linearGradient>`
    : ''
  return `<defs><radialGradient id="g" gradientUnits="userSpaceOnUse" cx="${gx}" cy="${gy}" r="${gr}" gradientTransform="translate(${gx} ${gy}) scale(1.25 .5) translate(${-gx} ${-gy})"><stop offset="0" stop-color="${color}" stop-opacity=".3"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>${meterGradient}</defs>`
}

const frame = (body, view, width = 144, height = 144) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="${view ?? `0 0 ${width} ${height}`}">${body}</svg>`

// the app's thumb: white, a grey groove across, soft shadow under it
function thumb(cx, cy, vertical, size = 38) {
  const [w, h] = vertical ? [size, 22] : [22, size]
  const x = cx - w / 2, y = cy - h / 2
  const groove = vertical ? `M${x + 9} ${cy}h${w - 18}` : `M${cx} ${y + 9}v${h - 18}`
  return `<rect x="${x}" y="${y + 4}" width="${w}" height="${h}" rx="8" fill="#000" fill-opacity=".35"/><rect x="${x - 1}" y="${y + 2}" width="${w + 2}" height="${h + 1}" rx="8.5" fill="#000" fill-opacity=".3"/><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8" fill="#f4f4f6"/><path d="${groove}" stroke="#bababc" stroke-width="2" stroke-linecap="round"/>`
}

function railV(x, top, bottom, level, color, muted, size) {
  const y = bottom - (bottom - top) * level / 100
  return `<rect x="${x}" y="${top}" width="12" height="${bottom - top}" rx="6" fill="${RAIL}"/><rect x="${x}" y="${Math.min(y, bottom - 12)}" width="12" height="${Math.max(12, bottom - y)}" rx="6" fill="${muted ? '#4d4d58' : color}"/>${thumb(x + 6, y, true, size)}`
}

function railH(left, right, y, level, color, muted) {
  const x = left + (right - left) * level / 100
  return `<rect x="${left}" y="${y}" width="${right - left}" height="12" rx="6" fill="${RAIL}"/><rect x="${left}" y="${y}" width="${Math.max(12, x - left)}" height="12" rx="6" fill="${muted ? '#4d4d58' : color}"/>${thumb(x, y + 6, false, 34)}`
}

function peaksV(x, top, bottom, value) {
  const y = bottom - (bottom - top) * value
  return `<rect x="${x}" y="${top}" width="5" height="${bottom - top}" rx="2.5" fill="#ffffff" fill-opacity=".06"/>${value > 0.01 ? `<rect x="${x}" y="${y}" width="5" height="${bottom - y}" rx="2.5" fill="url(#p)"/>` : ''}`
}

function peaksH(left, right, y, value) {
  const x = left + (right - left) * value
  return `<rect x="${left}" y="${y}" width="${right - left}" height="5" rx="2.5" fill="#ffffff" fill-opacity=".06"/>${value > 0.01 ? `<rect x="${left}" y="${y}" width="${x - left}" height="5" rx="2.5" fill="url(#p)"/>` : ''}`
}

function value(t, x, y, size, anchor = 'start') {
  if (t.muted) return text('Muted', x, y - size * 0.12, size * 0.72, PINK, {anchor, weight: 600})
  if (t.display) return text(t.display, x, y - size * 0.12, size * 0.72, INK, {anchor, weight: 650})
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" ${FONT} font-size="${size}" font-weight="650" fill="${INK}" style="font-variant-numeric:tabular-nums">${t.level}<tspan font-size="${size * 0.5}" font-weight="500" fill="${DIM}" dx="2">%</tspan></text>`
}

// part is top, bottom, left, right or full; a stacked pair shows two windows of one drawing.
// like the mix page: the rail in the middle, left and right peaks on either side of it. head is
// where the icon, name and glow sit, top by default since a tilted deck shows the top rows best
export function slider(t, part, opts) {
  const [name, color] = look(t)
  const meter = opts.meter
  const top = opts.head !== 'bottom'
  const nameFill = t.available ? INK : DIM
  const header = (x, y, width) =>
    tile(name, x, y, 30, color, t.muted) + value(t, x + width, y + 24, 24, 'end')
    + text(t.name, x, y + 56, NAME, nameFill, {width, weight: 650})
    + text(opts.caption, x, y + 75, CAP, SUB, {weight: 550, width})
  if (part === 'top' || part === 'bottom') {
    const [railTop, railBottom, head] = top ? [104, 270, 12] : [18, 184, 194]
    const body = `<rect width="144" height="288" fill="${BG}"/><rect y="${top ? 0 : 144}" width="144" height="144" fill="url(#g)"/>`
      + header(14, head, 116)
      + (meter ? peaksV(42, railTop, railBottom, meter[0]) + peaksV(97, railTop, railBottom, meter[1]) : '')
      + railV(66, railTop, railBottom, t.level, color, t.muted)
    return frame(defs(color, [72, top ? 0 : 288, 110], [0, railBottom, 0, railTop]) + body, part === 'top' ? '0 0 144 144' : '0 144 144 144')
  }
  if (part === 'left' || part === 'right') {
    const railY = top ? 102 : 30
    const body = `<rect width="288" height="144" fill="${BG}"/><rect width="288" height="144" fill="url(#g)"/>`
      + tile(name, 14, top ? 12 : 102, 30, color, t.muted)
      + text(t.name, 54, top ? 28 : 110, NAME, nameFill, {width: 150, weight: 650})
      + text(opts.caption, 54, top ? 46 : 128, CAP, SUB, {weight: 550, width: 150})
      + value(t, 274, top ? 34 : 124, 24, 'end')
      + (meter ? peaksH(26, 262, railY - 20, meter[0]) + peaksH(26, 262, railY + 27, meter[1]) : '')
      + railH(26, 262, railY, t.level, color, t.muted)
    return frame(defs(color, [144, top ? 0 : 144, 150], [26, 0, 262, 0]) + body, part === 'right' ? '144 0 144 144' : '0 0 144 144')
  }
  // one key on its own: words on the left, rail and peaks on the right
  const railTop = 16, railBottom = 128
  const body = `<rect width="144" height="144" fill="${BG}"/><rect width="144" height="144" fill="url(#g)"/>`
    + tile(name, 12, top ? 12 : 102, 30, color, t.muted)
    + text(t.name, 12, top ? 66 : 30, 16, nameFill, {width: 74, weight: 650})
    + text(opts.caption, 12, top ? 84 : 48, 12.5, SUB, {weight: 550, width: 74})
    + value(t, 12, top ? 124 : 88, 24)
    + (meter ? peaksV(86, railTop, railBottom, meter[0]) + peaksV(129, railTop, railBottom, meter[1]) : '')
    + railV(101, railTop, railBottom, t.level, color, t.muted, 26)
  return frame(defs(color, [72, top ? 0 : 144, 100], [0, railBottom, 0, railTop]) + body)
}

// static keys: big tile, name, one line of state
export function badge(t, opts) {
  const [name, color] = look(t)
  const toggle = opts.press === 'toggle'
  const glow = t.muted ? PINK_BG : color
  let middle
  if (toggle) middle = tile(t.muted ? 'volumeOff' : name, 40, 14, 64, color, t.muted)
  else middle = tile(name, 14, 14, 30, color, t.muted)
    + text(t.name, 52, 28, 15.5, t.available ? INK : DIM, {width: 80, weight: 650})
    + text(opts.caption, 52, 44, 12.5, SUB, {weight: 550, width: 80})
    + value(t, 14, 92, 36)
    + `<rect x="14" y="104" width="116" height="7" rx="3.5" fill="${RAIL}"/><rect x="14" y="104" width="${Math.max(7, 116 * t.level / 100)}" height="7" rx="3.5" fill="${t.muted ? '#4d4d58' : color}"/>`
    + chip(opts.step, 130, 116, 'end')
  const lines = toggle
    ? text(t.name, 72, 104, NAME, t.available ? INK : DIM, {anchor: 'middle', width: 132, weight: 650}) + text(t.muted ? 'Muted' : opts.caption, 72, 125, CAP, t.muted ? PINK : SUB, {anchor: 'middle', weight: 550, width: 132})
    : ''
  return frame(defs(glow, [72, 144, 100]) + `<rect width="144" height="144" fill="${BG}"/><rect width="144" height="144" fill="url(#g)"/>${middle}${lines}`)
}

// muted turns the whole key red, like the ring on the mic
export function micKey(t) {
  const color = '#eb8eca'
  if (t.muted) {
    return frame(`<defs><radialGradient id="r" cx="72" cy="150" r="130" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ff3b55" stop-opacity=".75"/><stop offset="1" stop-color="#ff3b55" stop-opacity=".18"/></radialGradient></defs><rect width="144" height="144" fill="#1a0509"/><rect width="144" height="144" fill="url(#r)"/><rect x="40.5" y="14.5" width="63" height="63" rx="17" fill="#ff3b55" fill-opacity=".35" stroke="#ffb3bf" stroke-opacity=".55"/>${icon('micOff', 54, 28, 36, '#fff')}${text(t.name, 72, 104, NAME, '#fff', {anchor: 'middle', width: 132, weight: 650})}${text('Muted', 72, 125, CAP, '#ffd0d7', {anchor: 'middle', weight: 600})}`)
  }
  return frame(defs(color, [72, 144, 100]) + `<rect width="144" height="144" fill="${BG}"/><rect width="144" height="144" fill="url(#g)"/>${tile('mic', 40, 14, 64, color, false)}${text(t.name, 72, 104, NAME, t.available === false ? DIM : INK, {anchor: 'middle', width: 132, weight: 650})}${text('Live', 72, 125, CAP, SUB, {anchor: 'middle', weight: 550})}`)
}

// effects and clipguard: tinted when on, grey when off
export function switchKey(t, name, caption) {
  const [glyph, color] = look(t)
  const tint = t.on ? color : '#6b6b76'
  const state = t.missing ? 'Not found' : t.on ? 'On' : 'Off'
  return frame(defs(tint, [72, 144, 100]) + `<rect width="144" height="144" fill="${BG}"/>${t.on ? '<rect width="144" height="144" fill="url(#g)"/>' : ''}${tile(glyph, 14, 14, 30, tint, false)}${text(caption || '', 52, 34, 13, SUB, {weight: 550, width: 80})}${wrap(name, 14, 72, 17, t.on ? INK : DIM, 120, true)}<rect x="14" y="104" width="${t.on ? 40 : 44}" height="23" rx="11.5" fill="${t.on ? color : '#ffffff'}" fill-opacity="${t.on ? '.2' : '.08'}"/>${text(state, t.on ? 34 : 36, 120.5, 13, t.on ? color : DIM, {anchor: 'middle', weight: 600})}`)
}

export function outputKey(t, swaps) {
  const [glyph, color] = look(t)
  return frame(defs(color, [72, 144, 100]) + `<rect width="144" height="144" fill="${BG}"/><rect width="144" height="144" fill="url(#g)"/>${tile(glyph, 14, 14, 30, color, false)}${text(t.mix, 52, 34, 13.5, SUB, {weight: 550, width: 80})}${icon(swaps ? 'swap' : 'speaker', 14, 60, 18, SUB)}${wrap(t.name, 14, 100, 16, INK, 120)}`)
}

// device names are long, two lines and then cut
function wrap(value, x, y, size, fill, width, same) {
  const max = Math.max(3, Math.floor(width / (size * 0.55)))
  const words = String(value).split(/\s+/)
  let first = ''
  while (words.length && (first + ' ' + words[0]).trim().length <= max) first = (first + ' ' + words.shift()).trim()
  if (!first) first = words.shift() || ''
  return text(first, x, y, size, fill, {width, weight: 650}) + (words.length ? text(words.join(' '), x, y + size + 3, same ? size : size * 0.85, same ? fill : SUB, {width, weight: same ? 650 : 550}) : '')
}

export function addAppKey(t) {
  const [, color] = look(t)
  return frame(defs(color, [72, 144, 100]) + `<rect width="144" height="144" fill="${BG}"/><rect width="144" height="144" fill="url(#g)"/>${tile('plus', 40, 14, 64, color, false)}${text('Add app to', 72, 104, CAP, SUB, {anchor: 'middle', weight: 550})}${text(t.name, 72, 125, NAME, INK, {anchor: 'middle', width: 132, weight: 650})}`)
}

export function offlineKey(caption) {
  return frame(`<rect width="144" height="144" fill="${BG}"/>${tile('lines', 40, 14, 64, '#8b8b98', false)}${text('Setsu Mix is off', 72, 104, 13.5, DIM, {anchor: 'middle', weight: 500})}${text(caption || '', 72, 124, 12, '#6b6b76', {anchor: 'middle', weight: 500, width: 128})}`)
}
