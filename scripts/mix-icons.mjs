// writes the lucide icons setsu mix offers into the deck plugin's bin/icons.js. the mix page imports
// the same file, so a source or mix icon the user picks draws the same on a key
// run: node scripts/mix-icons.mjs
import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
// key in config.json looks -> lucide name. keys already saved by users must never change
const ICONS = {
  monitor: 'monitor', music: 'music', chat: 'message-circle', zap: 'zap', volume: 'volume-2',
  volumeOff: 'volume-x', radio: 'radio', headphones: 'headphones', headphonesOff: 'headphone-off',
  tv: 'tv', mic: 'mic', micOff: 'mic-off', lines: 'audio-lines', plus: 'plus', layers: 'layers',
  sparkles: 'sparkles', speaker: 'speaker', gauge: 'gauge', swap: 'arrow-right-left',
  sliders: 'sliders-horizontal', wave: 'audio-waveform',
  game: 'gamepad-2', browser: 'globe', video: 'video', film: 'film', users: 'users', bell: 'bell',
  star: 'star', heart: 'heart', podcast: 'podcast', disc: 'disc-3', guitar: 'guitar', piano: 'piano',
  laptop: 'laptop', phone: 'smartphone', coffee: 'coffee', ghost: 'ghost', flame: 'flame', bot: 'bot',
  cast: 'cast', tower: 'radio-tower', vocal: 'mic-vocal', trophy: 'trophy', swords: 'swords',
  crosshair: 'crosshair', book: 'book-open', moon: 'moon', bolt: 'cloud-lightning', car: 'car',
}
const lines = []
for (const [key, name] of Object.entries(ICONS)) {
  const file = path.join(root, 'node_modules/lucide-react/dist/esm/icons', name + '.mjs')
  const {__iconNode} = await import(pathToFileURL(file))
  const markup = __iconNode.map(([tag, {key: _, ...attrs}]) =>
    `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}></${tag}>`).join('')
  lines.push(`  ${key}: ${JSON.stringify(markup)},`)
}
const out = path.join(root, 'openwave/streamdeck/com.setsu.mix.sdPlugin/bin/icons.js')
fs.writeFileSync(out, `// lucide icons (isc license, see LICENSE-lucide), inner markup of the 24 x 24 stroke icons.
// written by scripts/mix-icons.mjs in the setsu repo, the mix page imports this file too
export const icons = {
${lines.join('\n')}
}
`)
console.log(Object.keys(ICONS).length, 'icons ->', out)
