// stream deck starts this with -port -pluginUUID -registerEvent -info and talks over a websocket
// (sdk v2, node 24 has WebSocket built in, so no packages)
import {Engine} from './engine.js'
import * as L from './logic.js'

const args = {}
for (let i = 2; i + 1 < process.argv.length; i += 2) args[process.argv[i].replace(/^-/, '')] = process.argv[i + 1]

// 20 hz is what a deck key can show without the app falling behind, and the engine holds the
// peaks between reads so nothing is missed
const METER_MS = 50
// meters fall at about 24 db a second instead of dropping to silence between two reads
const RELEASE = 0.02

const engine = new Engine()
// context -> {action, settings, image, meter}
const keys = new Map()
let deck, meters = null, meterTimer = null, meterBusy = false

const kind = action => action.slice(action.lastIndexOf('.') + 1)
const level = k => k === 'channel' || k === 'mix'
// only channel and mix sliders have a meter in the engine
const metered = key => level(kind(key.action)) && L.usesMeter(key.settings)

function send(event, context, payload) {
  if (deck?.readyState === WebSocket.OPEN) deck.send(JSON.stringify({event, context, payload}))
}

function toInspector(key, context, payload) {
  if (deck?.readyState === WebSocket.OPEN) {
    deck.send(JSON.stringify({event: 'sendToPropertyInspector', action: key.action, context, payload}))
  }
}

function draw(context) {
  const key = keys.get(context)
  if (!key) return
  const model = engine.model
  const s = key.settings
  const k = kind(key.action)
  let svg
  if (!model) svg = L.renderOffline(k.replace('-', ' '))
  else if (level(k)) {
    const t = L.target(model, k, s)
    let meter = null
    if (metered(key)) {
      const now = L.meterOf(meters, t)
      const before = key.meter || [0, 0]
      // quantized so a steady signal does not redraw the key every frame
      meter = now && now.map((v, i) => Math.round(Math.max(v, before[i] - RELEASE) * 50) / 50)
      key.meter = meter
    }
    svg = L.withHead(s.head, () => L.render(t, s, L.caption(model, k, s), meter))
  } else if (k === 'add-app') svg = L.withHead(s.head, () => L.renderAddApp(L.findChannel(model, s.channel)))
  else svg = L.withHead(s.head, () => L.renderKey(model, k, s))
  if (svg && svg !== key.image) {
    key.image = svg
    send('setImage', context, {image: L.image(svg), target: 0})
  }
}

function drawAll() {
  for (const context of keys.keys()) draw(context)
}

function save(context, settings) {
  const key = keys.get(context)
  key.settings = settings
  send('setSettings', context, settings)
}

async function press(context) {
  const key = keys.get(context)
  const model = engine.model
  if (!key) return
  const s = key.settings
  const k = kind(key.action)
  try {
    if (level(k)) {
      if (!model) throw new Error('offline')
      const change = L.press(model, k, s)
      if (!change) return
      if (change.settings) save(context, change.settings)
      if (!change.request) return
      L.apply(model, k, change.request)
      drawAll()
      await engine.deck(k === 'channel' ? 'setChannel' : 'setMix', change.request)
    } else if (k === 'add-app') {
      if (!s.channel) throw new Error('no channel')
      await engine.call({cmd: 'route', channel: s.channel})
      send('showOk', context)
    } else {
      if (!model) throw new Error('offline')
      const change = L.act(model, k, s)
      if (!change) return
      if (change.settings) save(context, change.settings)
      L.applyCall(model, k, change)
      drawAll()
      await engine.call(change.call)
    }
  } catch {
    send('showAlert', context)
  }
}

async function readMeters() {
  if (meterBusy || !engine.online) return
  meterBusy = true
  try {
    meters = await engine.call({cmd: 'meters', reader: 'deck'})
  } catch {
    meters = null
  } finally {
    meterBusy = false
  }
  for (const [context, key] of keys) if (metered(key)) draw(context)
}

// meters cost the engine a 60 hz snapshot, so they only run while a slider key is on screen
function meterLoop() {
  const wanted = engine.online && [...keys.values()].some(metered)
  if (wanted && !meterTimer) meterTimer = setInterval(readMeters, METER_MS)
  if (!wanted && meterTimer) {
    clearInterval(meterTimer)
    meterTimer = null
    meters = null
  }
}

// the inspector only gets the lists it shows, the engine model stays here
function inspectorData(key) {
  const m = engine.model, s = key.settings
  const model = L.pickable(m, s)
  model.mics = L.micChoices(m)
  model.effectChannels = L.effectChannels(m)
  model.effects = L.effectChoices(m, s.channel)
  model.outputs = L.outputChoices(m, s.mix)
  model.wave = m?.wave ? {name: m.wave.name, canMuteOutput: m.wave.outputMuted !== null} : null
  return {model, online: engine.online, settings: s}
}

function appear(context, action, settings) {
  const fresh = L.defaults(kind(action), engine.model, settings || {})
  keys.set(context, {action, settings: fresh, image: null, meter: null})
  if (JSON.stringify(fresh) !== JSON.stringify(settings || {})) send('setSettings', context, fresh)
  engine.watch(true)
  meterLoop()
  draw(context)
}

function handle(message) {
  const {event, context, action, payload} = message
  switch (event) {
    case 'willAppear':
      appear(context, action, payload?.settings)
      break
    case 'willDisappear':
      keys.delete(context)
      if (!keys.size) engine.watch(false)
      meterLoop()
      break
    case 'didReceiveSettings': {
      const key = keys.get(context)
      if (!key) break
      key.settings = payload?.settings || {}
      // a new mix or channel picked in the inspector needs its own defaults
      const fresh = L.defaults(kind(key.action), engine.model, key.settings)
      if (JSON.stringify(fresh) !== JSON.stringify(key.settings)) save(context, fresh)
      key.image = null
      meterLoop()
      draw(context)
      toInspector(key, context, inspectorData(key))
      break
    }
    case 'keyDown':
      press(context)
      break
    case 'propertyInspectorDidAppear': {
      const key = keys.get(context)
      if (key) toInspector(key, context, inspectorData(key))
      break
    }
    case 'sendToPlugin': {
      const key = keys.get(context)
      if (key && payload?.get === 'model') toInspector(key, context, inspectorData(key))
      break
    }
  }
}

engine.on('model', () => {
  // keys dropped before the engine answered get their defaults now
  for (const [context, key] of keys) {
    const fresh = L.defaults(kind(key.action), engine.model, key.settings)
    if (JSON.stringify(fresh) !== JSON.stringify(key.settings)) save(context, fresh)
  }
  drawAll()
})
engine.on('online', meterLoop)
engine.on('offline', () => {
  meterLoop()
  drawAll()
})
engine.start()

function open() {
  deck = new WebSocket(`ws://127.0.0.1:${args.port}`)
  deck.onopen = () => deck.send(JSON.stringify({event: args.registerEvent, uuid: args.pluginUUID}))
  deck.onmessage = e => {
    try {
      handle(JSON.parse(e.data))
    } catch {
      // one bad event must not take the plugin down
    }
  }
  // stream deck restarts its plugins when it goes away, nothing to keep alive
  deck.onclose = () => {
    engine.close()
    process.exit(0)
  }
}

if (args.port) open()
