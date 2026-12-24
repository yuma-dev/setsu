// node openwave/streamdeck/test.mjs
// runs the real plugin process between a fake stream deck and a fake engine control socket
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import * as L from './com.setsu.mix.sdPlugin/bin/logic.js'
import * as K from './com.setsu.mix.sdPlugin/bin/keys.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const LOCAL = L.LOCAL, STREAM = L.STREAM, TV = '0e7a0000-0000-4000-8000-000000000005'

function sample() {
  const send = (id, level, isMuted) => ({id, level, isMuted})
  return {
    micMuted: false,
    channels: [
      {id: 'Wave Link Mic In 1', name: 'Elgato Wave:XLR', isAvailable: true, mixes: [send(LOCAL, 100, true), send(STREAM, 100, false)]},
      {id: 'Wave Link Game', name: 'Game', isAvailable: false, mixes: [send(LOCAL, 100, false), send(STREAM, 100, false)]},
      {id: 'music', name: 'Music', isAvailable: true, isBypassed: false, mixes: [send(LOCAL, 12, false), send(STREAM, 12, false), send(TV, 12, true)]},
    ],
    wave: {name: 'Elgato Wave:XLR', muted: false, gainDb: 40, gainMax: 80, gainLevel: 50, outputDb: -10, outputLevel: 70, outputMuted: null, pcMix: 50, clipguard: true},
    effects: {music: [{id: '7', name: 'RoughRider3', enabled: true}, {id: '9', name: 'Noise removal', enabled: false}]},
    outputs: [{id: 'windows-default', name: 'Windows default'}, {id: 'arctis', name: 'Headphones (Arctis Nova Pro Wireless)'}, {id: 'tv', name: 'LG TV'}],
    selectedOutput: {local: 'arctis', stream: 'PCM_IN_01_V_00_SD2', [TV]: 'tv'},
    mixes: [
      {id: LOCAL, name: 'Monitor Mix', level: 100, isMuted: false},
      {id: STREAM, name: 'Stream Mix', level: 100, isMuted: false},
      {id: TV, name: 'TV ONLY', level: 100, isMuted: false},
    ],
  }
}

function logic() {
  const model = sample()
  assert.deepEqual(L.pickable(model, {}).channels.map(c => c.id), ['Wave Link Mic In 1', 'music'])

  // all mixes: closed tv send stays closed through a mute and unmute
  const s = {channel: 'music', mix: 'all', press: 'toggle'}
  const mute = L.press(model, 'channel', s)
  assert.deepEqual(mute.request.mixes, [{id: LOCAL, isMuted: true}, {id: STREAM, isMuted: true}])
  assert.deepEqual(mute.settings.restore, [LOCAL, STREAM])
  L.apply(model, 'channel', mute.request)
  assert.equal(L.target(model, 'channel', s).muted, true)
  const unmute = L.press(model, 'channel', mute.settings)
  assert.deepEqual(unmute.request.mixes, [{id: LOCAL, isMuted: false}, {id: STREAM, isMuted: false}])
  L.apply(model, 'channel', unmute.request)
  assert.equal(model.channels[2].mixes[2].isMuted, true)

  // one mix
  assert.deepEqual(L.press(model, 'channel', {channel: 'music', mix: TV, press: 'toggle'}).request.mixes, [{id: TV, isMuted: false}])

  // steps move open sends only, clamp, and stop at the end
  const down = L.press(model, 'channel', {channel: 'music', mix: 'all', press: 'adjust', step: -20})
  assert.deepEqual(down.request.mixes, [{id: LOCAL, level: 0}, {id: STREAM, level: 0}])
  L.apply(model, 'channel', down.request)
  assert.equal(L.press(model, 'channel', {channel: 'music', mix: 'all', press: 'adjust', step: -4}), null)

  // an engine that can mute the whole source: the mixes stay as they are
  const whole = {...sample()}
  whole.channels[2] = {...whole.channels[2], canMute: true, isMuted: false, level: 27}
  const quiet = L.press(whole, 'channel', s)
  assert.deepEqual(quiet, {request: {id: 'music', isMuted: true}})
  L.apply(whole, 'channel', quiet.request)
  assert.equal(L.target(whole, 'channel', {channel: 'music', mix: LOCAL}).muted, true)
  assert.deepEqual(L.press(whole, 'channel', s).request, {id: 'music', isMuted: false})
  whole.channels[2].isMuted = false
  // the volume on the source itself stays, all mixes moves the sliders people see in the mixer
  Object.assign(whole.channels[2].mixes.find(m => m.id === LOCAL), {level: 7, isMuted: false})
  const louder = L.press(whole, 'channel', {...s, press: 'adjust', step: 5})
  assert.equal(louder.request.level, undefined)
  assert.equal(louder.request.mixes.find(m => m.id === LOCAL).level, 12)
  L.apply(whole, 'channel', louder.request)
  assert.equal(whole.channels[2].level, 27)
  assert.equal(L.target(whole, 'channel', {...s, mix: LOCAL}).level, 12)
  assert.deepEqual(L.press(whole, 'channel', {...s, mix: LOCAL}).request.mixes, [{id: LOCAL, isMuted: true}])

  // set goes back to the level from before on the second press
  const set = {channel: 'music', mix: LOCAL, press: 'set', value: 40}
  const first = L.press(model, 'channel', set)
  assert.deepEqual(first.request.mixes, [{id: LOCAL, level: 40}])
  assert.equal(first.settings.previous, 0)
  L.apply(model, 'channel', first.request)
  const second = L.press(model, 'channel', first.settings)
  assert.deepEqual(second.request.mixes, [{id: LOCAL, level: 0}])
  assert.equal(second.settings.previous, undefined)

  assert.deepEqual(L.press(model, 'mix', {mix: TV, press: 'toggle'}).request, {id: TV, isMuted: true})
  assert.equal(L.press(model, 'mix', {mix: STREAM, press: 'adjust', step: 5}), null)
  assert.deepEqual(L.press(model, 'mix', {mix: STREAM, press: 'adjust', step: -5}).request, {id: STREAM, level: 95})

  assert.equal(L.target(model, 'channel', {channel: 'gone', mix: 'all'}), null)
  assert.match(L.render(null, {}, 'x'), /Setsu Mix is off/)
  const t = {kind: 'channel', id: 'music', name: 'A&B <x>', available: true, muted: false, level: 50}
  assert.match(L.render(t, {style: 'static'}, '+5'), /A&amp;B &lt;x&gt;/)

  // a stacked pair shows two windows of one slider
  assert.equal(L.half({press: 'adjust', step: 5, style: 'vertical'}), 'top')
  assert.equal(L.half({press: 'adjust', step: -4, style: 'vertical'}), 'bottom')
  assert.equal(L.half({press: 'adjust', step: -4, style: 'horizontal'}), 'left')
  assert.equal(L.half({press: 'toggle', style: 'vertical'}), 'full')
  assert.match(L.render(t, {press: 'adjust', step: 5, style: 'vertical'}, '', 0.5), /viewBox="0 0 144 144"/)
  assert.match(L.render(t, {press: 'adjust', step: -4, style: 'vertical'}, '', 0.5), /viewBox="0 144 144 144"/)
  assert.match(L.render(t, {press: 'adjust', step: 5, style: 'horizontal'}, '', 0.5), /viewBox="144 0 144 144"/)

  // meters: 60 db scale after the send level, nothing when muted, none for custom mixes
  // master peaks in the engine's bus order: stream, then headphones
  const meters = {mixes: [{id: 'music', peak: [1, 0.5]}], sources: [], master: [[0, 0], [0.1, 0.1]]}
  const pct = pair => pair.map(v => Math.round(v * 100))
  assert.deepEqual(pct(L.meterOf(meters, {...t, level: 100})), [100, 90])
  assert.deepEqual(pct(L.meterOf(meters, {...t, level: 10})), [42, 32], 'the slider curve, not a straight line')
  assert.deepEqual(L.meterOf(meters, {...t, muted: true}), [0, 0])
  assert.deepEqual(pct(L.meterOf(meters, {kind: 'mix', id: LOCAL, level: 100})), [67, 67])
  assert.equal(L.meterOf(meters, {kind: 'mix', id: TV, level: 100}), null)
  assert.deepEqual(L.meterOf(meters, {kind: 'mix', id: STREAM, level: 100}), [0, 0])

  // slider keys say which key they are, the step is a size
  assert.equal(L.half({style: 'vertical', part: 'down', step: 5}), 'bottom')
  assert.equal(L.half({style: 'vertical', part: 'single', press: 'adjust', step: 5}), 'full')
  assert.deepEqual(L.press(model, 'mix', {mix: STREAM, style: 'vertical', part: 'down', step: 5}).request, {id: STREAM, level: 95})
  assert.deepEqual(L.press(model, 'mix', {mix: STREAM, style: 'vertical', part: 'down', step: -5}).request, {id: STREAM, level: 95})
  // two peak bars on either side of the rail, no step chip, header on top by default
  const up = L.render(t, {style: 'vertical', part: 'up', step: 5}, 'All mixes', [0.5, 0.5])
  assert.equal((up.match(/url\(#p\)/g) || []).length, 2)
  assert.doesNotMatch(up, />5</)
  assert.match(L.withHead('bottom', () => L.render(t, {style: 'vertical', part: 'down'}, '', null)), /A&amp;B/)

  assert.deepEqual(L.defaults('channel', model, {}), {channel: 'music', mix: 'all', press: 'toggle', step: 5, value: 100, style: 'static'})
  assert.equal(L.pickable(model, {}).mixes[0].name, 'My Mix')

  // mic mute: the wave by default, its own mute. a mic channel mutes only what is open
  assert.equal(L.defaults('mic-mute', model, {}).mic, L.WAVE)
  assert.deepEqual(L.act(model, 'mic-mute', {mic: L.WAVE}).call, {cmd: 'mic_mute', muted: true})
  const mic = L.act(model, 'mic-mute', {mic: 'Wave Link Mic In 1'})
  assert.deepEqual(mic.call.params.mixes, [{id: STREAM, isMuted: true}], 'headphones stay muted, no echo')
  L.applyCall(model, 'mic-mute', mic)
  assert.deepEqual(L.act(model, 'mic-mute', mic.settings).call.params.mixes, [{id: STREAM, isMuted: false}])
  const muteWave = L.act(model, 'mic-mute', {mic: L.WAVE})
  L.applyCall(model, 'mic-mute', muteWave)
  assert.equal(model.wave.muted, true)
  assert.match(L.renderKey(model, 'mic-mute', {mic: L.WAVE}), /#1a0509/, 'muted key is red')
  model.wave.muted = false

  // wave control: steps on 0-100, toggle on gain mutes, the xlr has no headphone mute
  assert.deepEqual(L.act(model, 'wave', {control: 'gain', press: 'adjust', step: 5}).call, {cmd: 'wave', gainLevel: 55})
  assert.deepEqual(L.act(model, 'wave', {control: 'gain', press: 'toggle'}).call, {cmd: 'wave', muted: true})
  const hp = L.act(model, 'wave', {control: 'output', press: 'toggle'})
  assert.deepEqual(hp.call, {cmd: 'wave', outputLevel: 0})
  L.applyCall(model, 'wave', hp)
  assert.deepEqual(L.act(model, 'wave', {control: 'output', press: 'toggle', ...hp.settings}).call, {cmd: 'wave', outputLevel: 70})
  assert.deepEqual(L.act(model, 'wave', {control: 'clipguard'}).call, {cmd: 'wave', clipguard: false})
  assert.match(L.renderKey(model, 'wave', {control: 'pcmix', press: 'adjust', step: 5}), /50% PC/)

  // effects: one plugin, or the channel's whole chain
  assert.deepEqual(L.effectChannels(model).map(c => c.id), ['music'])
  assert.deepEqual(L.act(model, 'effect', {channel: 'music', effect: '9'}).call, {cmd: 'effect', channel: 'music', effect: '9', enabled: true})
  const chain = L.act(model, 'effect', {channel: 'music', effect: 'all'})
  assert.deepEqual(chain.call.params, {id: 'music', isBypassed: true})
  L.applyCall(model, 'effect', chain)
  assert.match(L.renderKey(model, 'effect', {channel: 'music', effect: 'all'}), />Off</)

  // output: picks a device, a second one makes the key switch
  assert.equal(L.act(model, 'output', {mix: LOCAL, device: 'arctis'}), null)
  const swap = L.act(model, 'output', {mix: LOCAL, device: 'arctis', device2: 'tv'})
  assert.deepEqual(swap.call.params, {id: 'tv', mixId: LOCAL})
  L.applyCall(model, 'output', swap)
  assert.deepEqual(L.act(model, 'output', {mix: LOCAL, device: 'arctis', device2: 'tv'}).call.params, {id: 'arctis', mixId: LOCAL})
  assert.deepEqual(L.act(model, 'output', {mix: TV, device: '', device2: 'tv'}).call.params, {id: 'off', mixId: TV})
  assert.equal(L.outputTarget(model, {mix: STREAM}).name, 'Virtual device only')
  assert.equal(L.outputChoices(model, STREAM)[0].id, 'PCM_IN_01_V_00_SD2')
}

// the engine side of headless.rs as far as the plugin uses it
function fakeEngine() {
  const token = 'secret'
  const state = {model: sample(), rev: 1, calls: [], waits: new Set(), meterReads: 0,
    meters: {sources: [], mixes: [{id: 'music', peak: [0, 0]}], master: [[0, 0], [0, 0]]}}
  const bump = () => {
    state.rev++
    for (const w of state.waits) w()
    state.waits.clear()
  }
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let authed = false, buffer = ''
    socket.setEncoding('utf8')
    socket.on('error', () => {})
    socket.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const body = JSON.parse(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        const reply = r => socket.writable && socket.write(JSON.stringify({...r, id: body.id}) + '\n')
        if (!authed) {
          if (body.token !== token) return socket.end(JSON.stringify({error: 'bad token'}) + '\n')
          authed = true
          socket.write(JSON.stringify({ok: true, version: 'test'}) + '\n')
          continue
        }
        state.calls.push(body)
        if (body.cmd === 'wait') {
          const answer = () => reply({ok: true, rev: state.rev, model: state.model})
          if (body.rev !== state.rev) answer()
          else state.waits.add(answer)
        } else if (body.cmd === 'meters') {
          state.meterReads++
          reply({ok: true, ...state.meters})
        } else if (body.cmd === 'deck' && body.method === 'setChannel') {
          L.apply(state.model, 'channel', body.params)
          reply({ok: true, result: {}})
          bump()
        } else if (body.cmd === 'deck' && body.method === 'setMix') {
          L.apply(state.model, 'mix', body.params)
          reply({ok: true, result: {}})
          bump()
        } else if (body.cmd === 'mic_mute') {
          state.model.micMuted = body.muted ?? !state.model.micMuted
          state.model.wave.muted = state.model.micMuted
          reply({ok: true, muted: state.model.micMuted})
          bump()
        } else if (body.cmd === 'wave' || body.cmd === 'effect' || (body.cmd === 'deck' && body.method === 'setOutputDevice')) {
          L.applyCall(state.model, '', {call: body, output: body.params?.id === 'off' ? '' : body.params?.id})
          reply({ok: true})
          bump()
        } else if (body.cmd === 'route') {
          reply(body.channel === 'music' ? {ok: true} : {error: 'Unknown playback channel'})
        } else reply({error: 'unknown'})
      }
    })
  })
  const kill = () => new Promise(resolve => {
    server.close(resolve)
    for (const socket of sockets) socket.destroy()
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, state, token, bump, kill})))
}

// just enough of rfc 6455 for unfragmented text frames
function fakeDeck() {
  const events = []
  let client, waiting = []
  const server = http.createServer()
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    client = socket
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 2) {
        let length = buffer[1] & 127, offset = 2
        if (length === 126) { length = buffer.readUInt16BE(2); offset = 4 }
        else if (length === 127) { length = Number(buffer.readBigUInt64BE(2)); offset = 10 }
        if (buffer.length < offset + 4 + length) break
        const mask = buffer.subarray(offset, offset + 4)
        const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length)).map((b, i) => b ^ mask[i % 4])
        const opcode = buffer[0] & 15
        buffer = buffer.subarray(offset + 4 + length)
        if (opcode !== 1) continue
        events.push(JSON.parse(data.toString()))
        for (const w of waiting) w()
      }
    })
  })
  const send = message => {
    const data = Buffer.from(JSON.stringify(message))
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
    client.write(Buffer.concat([head, data]))
  }
  const until = (test, label, ms = 3000) => new Promise((resolve, reject) => {
    const check = () => {
      const found = events.find(test)
      if (found) {
        waiting = waiting.filter(w => w !== check)
        clearTimeout(timer)
        resolve(found)
      }
    }
    const timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), ms)
    waiting.push(check)
    check()
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, events, send, until})))
}

async function eventually(check, label) {
  for (let i = 0; i < 250; i++) {
    try {
      return check()
    } catch {
      await new Promise(r => setTimeout(r, 20))
    }
  }
  throw new Error('never settled: ' + label)
}

const image = svg => decodeURIComponent(svg.replace('data:image/svg+xml;charset=utf8,', ''))

async function plugin() {
  const engine = await fakeEngine()
  const deck = await fakeDeck()
  const appdata = fs.mkdtempSync(path.join(os.tmpdir(), 'setsu-deck-'))
  fs.mkdirSync(path.join(appdata, 'Setsu Mix', 'engine'), {recursive: true})
  fs.writeFileSync(path.join(appdata, 'Setsu Mix', 'engine', 'control.json'), JSON.stringify({port: engine.server.address().port, token: engine.token, pid: 1}))
  const child = spawn(process.execPath, [path.join(here, 'com.setsu.mix.sdPlugin/bin/plugin.js'),
    '-port', String(deck.server.address().port), '-pluginUUID', 'PLUGIN', '-registerEvent', 'registerPlugin', '-info', '{}'],
  {env: {...process.env, APPDATA: appdata}, stdio: ['ignore', 'inherit', 'inherit']})
  try {
    await deck.until(e => e.event === 'registerPlugin' && e.uuid === 'PLUGIN', 'register')
    const appear = (context, action, settings = {}) => deck.send({event: 'willAppear', action: 'com.setsu.mix.' + action, context, payload: {settings}})
    const imageOf = context => image(deck.events.filter(e => e.event === 'setImage' && e.context === context).at(-1)?.payload.image || '')
    const settled = async (context, test, label) => {
      const start = deck.events.length
      if (test(imageOf(context))) return
      await deck.until(e => deck.events.indexOf(e) >= start && e.event === 'setImage' && e.context === context && test(image(e.payload.image)), label)
    }

    appear('k1', 'channel', {channel: 'music', mix: 'all', press: 'toggle', style: 'static'})
    appear('k2', 'channel', {channel: 'music', mix: 'all', press: 'adjust', step: 5, style: 'static'})
    appear('k3', 'mic-mute')
    appear('k4', 'add-app')
    appear('k5', 'mix', {mix: TV, press: 'toggle', style: 'static'})
    await settled('k2', svg => svg.includes('>12<'), 'music level 12')
    await settled('k3', svg => svg.includes('>Live<'), 'mic live')

    // k4 got a default channel written back
    const set = await deck.until(e => e.event === 'setSettings' && e.context === 'k4', 'add-app defaults')
    assert.equal(set.payload.channel, 'music')

    // static keys never ask for meters
    await new Promise(r => setTimeout(r, 200))
    assert.equal(engine.state.meterReads, 0)

    deck.send({event: 'keyDown', context: 'k2', payload: {}})
    await settled('k2', svg => svg.includes('>17<'), 'music level 17')
    deck.send({event: 'keyDown', context: 'k2', payload: {}})
    await settled('k2', svg => svg.includes('>22<'), 'music level 22')
    // keys redraw before the engine answers, the engine catches up
    await eventually(() => assert.equal(engine.state.model.channels[2].mixes[0].level, 22), 'engine at 22')
    assert.equal(engine.state.model.channels[2].mixes[2].level, 12, 'closed tv send keeps its level')

    deck.send({event: 'keyDown', context: 'k1', payload: {}})
    await settled('k2', svg => svg.includes('>Muted<'), 'music muted')
    const saved = await deck.until(e => e.event === 'setSettings' && e.context === 'k1' && e.payload.restore, 'restore saved')
    assert.deepEqual(saved.payload.restore, [LOCAL, STREAM])
    deck.send({event: 'keyDown', context: 'k1', payload: {}})
    await settled('k2', svg => svg.includes('>22<'), 'music back')
    await eventually(() => assert.equal(engine.state.model.channels[2].mixes[0].isMuted, false), 'engine unmuted')
    assert.equal(engine.state.model.channels[2].mixes[2].isMuted, true)

    deck.send({event: 'keyDown', context: 'k3', payload: {}})
    await settled('k3', svg => svg.includes('>Muted<') && svg.includes('#1a0509'), 'mic muted, key red')
    await eventually(() => assert.equal(engine.state.model.wave.muted, true), 'wave muted')
    assert.equal(engine.state.model.channels[0].mixes[0].isMuted, true, 'mic stays out of the headphones')

    appear('k7', 'wave', {control: 'gain', press: 'adjust', step: 10})
    // the mic is still muted from k3, the gain key says so
    await settled('k7', svg => svg.includes('Mic gain') && svg.includes('>Muted<'), 'gain shown muted')
    deck.send({event: 'keyDown', context: 'k7', payload: {}})
    await eventually(() => assert.equal(engine.state.model.wave.gainLevel, 60), 'gain stepped')

    appear('k8', 'effect', {channel: 'music', effect: '9'})
    await settled('k8', svg => svg.includes('>Noise') && svg.includes('>Off<'), 'effect off')
    deck.send({event: 'keyDown', context: 'k8', payload: {}})
    await settled('k8', svg => svg.includes('>On<'), 'effect on')
    await eventually(() => assert.equal(engine.state.model.effects.music[1].enabled, true), 'engine effect on')

    appear('k9', 'output', {mix: LOCAL, device: 'arctis', device2: 'tv'})
    await settled('k9', svg => svg.includes('Arctis'), 'output shown')
    deck.send({event: 'keyDown', context: 'k9', payload: {}})
    await settled('k9', svg => svg.includes('LG TV'), 'output switched')
    await eventually(() => assert.equal(engine.state.model.selectedOutput.local, 'tv'), 'engine output')
    for (const k of ['k7', 'k8', 'k9']) deck.send({event: 'willDisappear', context: k, payload: {}})

    deck.send({event: 'keyDown', context: 'k4', payload: {}})
    await deck.until(e => e.event === 'showOk' && e.context === 'k4', 'route ok')

    // a slider key starts the meter loop, a loud peak fills its meter and it falls off after
    appear('k6', 'channel', {channel: 'music', mix: 'all', press: 'adjust', step: 5, style: 'vertical'})
    engine.state.meters.mixes[0].peak = [1, 1]
    // the left peak bar is drawn from its top edge, 22 percent on the slider is -23 db, 0.62 of the 60 db scale
    const meterTop = svg => Number(svg.match(/<rect x="42" y="([\d.]+)"[^>]*url\(#p\)/)?.[1] ?? 999)
    await settled('k6', svg => meterTop(svg) < 190, 'meter up')
    engine.state.meters.mixes[0].peak = [0, 0]
    await settled('k6', svg => meterTop(svg) === 999, 'meter fell')
    const reads = engine.state.meterReads
    deck.send({event: 'willDisappear', context: 'k6', payload: {}})
    await new Promise(r => setTimeout(r, 200))
    assert.ok(engine.state.meterReads - reads <= 1, 'meter loop stops with the last slider key')

    // a change from elsewhere reaches the key through the parked wait
    engine.state.model.mixes[2].isMuted = true
    engine.bump()
    await settled('k5', svg => svg.includes('>Muted<'), 'tv mix muted from outside')

    // the inspector gets the pickable lists
    deck.send({event: 'propertyInspectorDidAppear', context: 'k1', action: 'com.setsu.mix.channel-mute'})
    const pi = await deck.until(e => e.event === 'sendToPropertyInspector' && e.context === 'k1', 'inspector data')
    assert.deepEqual(pi.payload.model.channels.map(c => c.id), ['Wave Link Mic In 1', 'music'])

    // engine restarts on a new port: keys show offline, then follow the new one
    await engine.kill()
    await settled('k2', svg => svg.includes('Setsu Mix is off'), 'offline')
    const next = await fakeEngine()
    next.state.model.channels[2].mixes[0].level = 64
    fs.writeFileSync(path.join(appdata, 'Setsu Mix', 'engine', 'control.json'), JSON.stringify({port: next.server.address().port, token: next.token, pid: 2}))
    await settled('k2', svg => svg.includes('>64<'), 'back online')
    engine.kill = next.kill

    // no key visible: the plugin stops parking waits
    for (const k of ['k1', 'k2', 'k3', 'k4', 'k5']) deck.send({event: 'willDisappear', context: k, payload: {}})
    await new Promise(r => setTimeout(r, 300))
  } finally {
    child.kill()
    deck.server.close()
    await engine.kill()
    fs.rmSync(appdata, {recursive: true, force: true})
  }
}

// a colour and icon picked in setsu win over the name defaults, any colour stays visible
function looks() {
  const model = sample()
  model.channels[2].look = {icon: 'game', color: '#000000', name: 'Tunes'}
  model.mixes[2].look = {color: '#ff0000'}
  const channel = L.target(model, 'channel', {channel: 'music', mix: LOCAL})
  assert.equal(channel.name, 'Tunes')
  assert.deepEqual(K.look(channel), ['game', '#999999'])
  assert.deepEqual(K.look(L.target(model, 'mix', {mix: TV})), ['tv', '#ff3333'])
  assert.deepEqual(K.look(L.target(model, 'mix', {mix: LOCAL})), ['headphones', '#70b5ff'])
}

logic()
looks()
console.log('logic ok')
await plugin()
console.log('plugin ok')
process.exit(0)
