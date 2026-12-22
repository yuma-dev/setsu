// any colour the user picks for a source or mix has to stay visible on the near black keys and
// strips. hue and saturation stay, only the lightness is lifted into a band that reads on #0a0b0d.
// the mix page imports this file too
export function readable(hex, fallback = '#afa3ff') {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''))
  if (!m) return fallback
  const n = parseInt(m[1], 16)
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map(v => v / 255)
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  let l = (max + min) / 2
  const d = max - min
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1))
  let h = 0
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  h = (h * 60 + 360) % 360
  // grey and white picks stay neutral, pure black becomes a mid grey
  l = Math.min(0.82, Math.max(0.6, l))
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const o = l - c / 2
  const [rr, gg, bb] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]
  return '#' + [rr, gg, bb].map(v => Math.round((v + o) * 255).toString(16).padStart(2, '0')).join('')
}
