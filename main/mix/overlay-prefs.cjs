// the volume keys and their overlay, one file next to the tray app's others. setsu's window writes it,
// the tray app (overlay.cjs) lives by it
const fs = require('node:fs')
const path = require('node:path')

const DIR = path.join(process.env.APPDATA || '', 'Setsu Mix')
const NAME = 'overlay.json'
const FILE = path.join(DIR, NAME)
const START = {on: false, look: 'dock', place: {dock: 'a', strips: 'a', side: 'a'}, dark: true, mix: '', order: {}, off: {}, setup: 0, taken: false}
const LOOKS = Object.keys(START.place)

const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}
function get() {
  let saved = {}
  try { saved = plain(JSON.parse(fs.readFileSync(FILE, 'utf8'))) } catch {}
  const prefs = {...START, ...saved, order: plain(saved.order), off: plain(saved.off)}
  if (!LOOKS.includes(prefs.look)) prefs.look = START.look
  prefs.place = Object.fromEntries(LOOKS.map(look => [look, plain(saved.place)[look] === 'b' ? 'b' : 'a']))
  return prefs
}

function set(patch) {
  const next = {...get(), ...patch}
  fs.mkdirSync(DIR, {recursive: true})
  // the other process never reads half a file
  const fresh = `${FILE}.${process.pid}`
  fs.writeFileSync(fresh, JSON.stringify(next))
  fs.renameSync(fresh, FILE)
  return next
}

function watch(changed) {
  let last = JSON.stringify(get())
  let timer
  fs.mkdirSync(DIR, {recursive: true})
  const watcher = fs.watch(DIR, (_event, name) => {
    if (name && name !== NAME) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      const prefs = get()
      const text = JSON.stringify(prefs)
      if (text === last) return
      last = text
      changed(prefs)
    }, 30)
  })
  watcher.on('error', () => {})
  return () => { clearTimeout(timer); watcher.close() }
}

module.exports = {get, set, watch}
