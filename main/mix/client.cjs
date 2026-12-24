// setsu mix engine client, loaded by the preload only when the setsu_mix experiment is on. the
// control token from the engine's control.json stays in here, page code only gets call()
// one connection for requests and meters, a second one for "wait": the engine answers a parked wait
// only when the deck model changes (or after 20 s) and a connection handles one request at a time
const net = require('node:net')
const fs = require('node:fs')
const {engineFile} = require('./paths.cjs')

// read only commands plus the ones the mix page needs. quit, wave firmware and the like stay out
const ALLOWED = new Set(['state', 'deck', 'meters', 'apps', 'app_route', 'auto_apps', 'auto_found', 'starter', 'defaults', 'set_defaults', 'app_icons', 'devices', 'look', 'effect', 'wave', 'mic_mute', 'press', 'mic_effect', 'mic_take', 'plugins', 'mic_input', 'mic_file', 'inputs', 'eq_preset', 'source_order', 'backup', 'stats'])

function line(port, token, onLine, onClose) {
  const socket = net.connect(port, '127.0.0.1')
  let buffer = ''
  socket.setNoDelay(true)
  socket.on('error', () => socket.destroy())
  socket.on('close', onClose)
  socket.on('data', chunk => {
    buffer += chunk
    if (buffer.length > 4 << 20) return socket.destroy()
    let at
    while ((at = buffer.indexOf('\n')) >= 0) {
      const text = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      try { onLine(JSON.parse(text)) } catch { socket.destroy() }
    }
  })
  socket.write(JSON.stringify({token}) + '\n')
  return socket
}

function connect(onEvent) {
  let closed = false, retry, main, watch, rev
  const waiting = []
  const queue = []
  let ready = false

  function fail() {
    if (closed) return
    ready = false
    for (const {reject} of waiting.splice(0)) reject(new Error('Setsu Mix is not running'))
    queue.length = 0
    main?.destroy(); watch?.destroy()
    main = watch = undefined
    onEvent('offline')
    clearTimeout(retry)
    retry = setTimeout(open, 1500)
  }

  function open() {
    if (closed) return
    let info
    try {
      info = JSON.parse(fs.readFileSync(engineFile('control.json'), 'utf8'))
      if (!Number.isInteger(info.port) || typeof info.token !== 'string') throw Error()
    } catch {
      onEvent('offline')
      retry = setTimeout(open, 1500)
      return
    }
    let hello = false
    main = line(info.port, info.token, reply => {
      if (!hello) {
        hello = true
        if (!reply.ok) return fail()
        ready = true
        onEvent('online', {version: reply.version})
        while (queue.length) main.write(queue.shift())
        return
      }
      const pending = waiting.shift()
      if (!pending) return
      if (reply.error) pending.reject(new Error(String(reply.error)))
      else pending.resolve(reply)
    }, fail)
    let watchHello = false
    const park = () => watch?.write(JSON.stringify({cmd: 'wait', rev}) + '\n')
    watch = line(info.port, info.token, reply => {
      if (!watchHello) {
        watchHello = true
        rev = undefined
        return park()
      }
      if (reply.rev !== undefined && reply.rev !== rev) {
        rev = reply.rev
        onEvent('model', reply.model)
      }
      park()
    }, fail)
  }

  function call(body) {
    if (!body || !ALLOWED.has(body.cmd)) return Promise.reject(new Error('not allowed'))
    return new Promise((resolve, reject) => {
      // replies come back in order on one connection, so no request id: the engine reads `id` as
      // the request id, and look / devices need it for the source or mix they change
      waiting.push({resolve, reject})
      const text = JSON.stringify(body) + '\n'
      if (ready) main.write(text)
      else if (!closed) queue.push(text)
      else reject(new Error('closed'))
    })
  }

  open()
  return {
    call,
    close() {
      closed = true
      clearTimeout(retry)
      main?.destroy(); watch?.destroy()
    },
  }
}

module.exports = {connect, line}
