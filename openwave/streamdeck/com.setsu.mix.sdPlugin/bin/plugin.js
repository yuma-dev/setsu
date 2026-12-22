// stream deck starts this with -port -pluginUUID -registerEvent -info and talks over a websocket
// (sdk v2, node 24 has WebSocket built in, so no packages)
import {Engine} from './engine.js'
import * as L from './logic.js'

const args = {}
for (let i = 2; i + 1 < process.argv.length; i += 2) args[process.argv[i].replace(/^-/, '')] = process.argv[i + 1]

const engine = new Engine()
// context -> {action, settings, last image}
const keys = new Map()
let deck

const kind = action => action.slice(action.lastIndexOf('.') + 1)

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
  let svg
  if (!model) svg = L.renderOffline(kind(key.action).replace('-', ' '))
  else switch (kind(key.action)) {
    case 'channel-mute':
      svg = L.renderLevel(L.channelState(model, s), L.caption(model, s, 'mute'), 'mute')
      break
    case 'channel-volume':
      svg = L.renderLevel(L.channelState(model, s), L.caption(model, s, 'volume'), 'volume')
      break
    case 'mix-mute':
      svg = L.renderLevel(L.mixState(model, s), 'mix', 'mute')
      break
    case 'mix-volume':
      svg = L.renderLevel(L.mixState(model, s), L.stepText(s), 'volume')
      break
    case 'mic-mute':
      svg = L.renderMic(model.micMuted)
      break
    case 'add-app':
      svg = L.renderAddApp(L.findChannel(model, s.channel)?.name)
      break
  }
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
  try {
    switch (kind(key.action)) {
      case 'channel-mute':
      case 'channel-volume': {
        const change = kind(key.action) === 'channel-mute' ? L.channelMute(model, s) : L.channelVolume(model, s)
        if (!change) return
        if (change.settings) save(context, change.settings)
        L.applyChannel(model, change.request)
        drawAll()
        await engine.deck('setChannel', change.request)
        break
      }
      case 'mix-mute':
      case 'mix-volume': {
        const change = kind(key.action) === 'mix-mute' ? L.mixMute(model, s) : L.mixVolume(model, s)
        if (!change) return
        L.applyMix(model, change.request)
        drawAll()
        await engine.deck('setMix', change.request)
        break
      }
      case 'mic-mute': {
        const reply = await engine.call({cmd: 'mic_mute'})
        if (model) model.micMuted = reply.muted
        drawAll()
        break
      }
      case 'add-app':
        if (!s.channel) throw new Error('no channel')
        await engine.call({cmd: 'route', channel: s.channel})
        send('showOk', context)
        break
    }
  } catch {
    send('showAlert', context)
  }
}

function inspectorData(key) {
  return {model: L.pickable(engine.model, key.settings), online: engine.online, settings: key.settings}
}

function appear(context, action, settings) {
  const fresh = L.defaults(action, engine.model, settings || {})
  keys.set(context, {action, settings: fresh, image: null})
  if (JSON.stringify(fresh) !== JSON.stringify(settings || {})) send('setSettings', context, fresh)
  engine.watch(true)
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
      break
    case 'didReceiveSettings': {
      const key = keys.get(context)
      if (!key) break
      key.settings = payload?.settings || {}
      key.image = null
      draw(context)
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
    const fresh = L.defaults(key.action, engine.model, key.settings)
    if (JSON.stringify(fresh) !== JSON.stringify(key.settings)) save(context, fresh)
  }
  drawAll()
})
engine.on('offline', drawAll)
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
