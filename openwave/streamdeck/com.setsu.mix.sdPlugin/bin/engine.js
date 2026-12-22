// client for the engine's control socket (openwave/src/headless.rs). two connections: one for
// commands, one parked in "wait" so key states follow changes made anywhere
import net from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import {EventEmitter} from 'node:events'

const TIMEOUT_MS = 3000
// over the engine's 20 s wait limit
const WAIT_TIMEOUT_MS = 25000

export function controlPath() {
  // same pick as main/mix/paths.cjs, engines before eval.13 use the old folder
  const appdata = process.env.APPDATA || ''
  const now = path.join(appdata, 'Setsu Mix', 'engine')
  const old = path.join(appdata, 'OpenWave')
  return path.join(!fs.existsSync(now) && fs.existsSync(path.join(old, 'health.jsonl')) ? old : now, 'control.json')
}

class Line {
  constructor(info, onClose) {
    this.pending = new Map()
    this.seq = 0
    this.buffer = ''
    this.socket = net.connect({host: '127.0.0.1', port: info.port})
    this.socket.setNoDelay(true)
    this.socket.setEncoding('utf8')
    this.ready = new Promise((resolve, reject) => {
      this.hello = {resolve, reject}
    })
    this.socket.on('connect', () => this.socket.write(JSON.stringify({token: info.token}) + '\n'))
    this.socket.on('data', chunk => this.read(chunk))
    // a reset with no handler kills node, and this runs inside stream deck's plugin host
    this.socket.on('error', () => {})
    this.socket.on('close', () => {
      const error = new Error('engine closed')
      this.hello?.reject(error)
      for (const {reject, timer} of this.pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      this.pending.clear()
      onClose()
    })
  }

  read(chunk) {
    this.buffer += chunk
    if (this.buffer.length > 1 << 20) return this.socket.destroy()
    let end
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 1)
      let reply
      try {
        reply = JSON.parse(line)
      } catch {
        continue
      }
      if (this.hello) {
        const hello = this.hello
        this.hello = null
        if (reply.ok) hello.resolve(reply)
        else {
          hello.reject(new Error(reply.error || 'bad hello'))
          this.socket.destroy()
        }
        continue
      }
      const waiting = this.pending.get(reply.id)
      if (!waiting) continue
      this.pending.delete(reply.id)
      clearTimeout(waiting.timer)
      if (reply.error) waiting.reject(new Error(reply.error))
      else waiting.resolve(reply)
    }
  }

  send(body, timeout = TIMEOUT_MS) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('engine did not answer'))
        // a lost reply leaves the line out of step, start over
        this.socket.destroy()
      }, timeout)
      this.pending.set(id, {resolve, reject, timer})
      this.socket.write(JSON.stringify({...body, id}) + '\n')
    })
  }

  close() {
    this.socket.destroy()
  }
}

export class Engine extends EventEmitter {
  constructor({readInfo = readControl, retryMs = 1000} = {}) {
    super()
    this.readInfo = readInfo
    this.retryMs = retryMs
    this.model = null
    this.rev = null
    this.online = false
    this.watching = false
    this.commands = null
    this.waits = null
    this.retry = null
    this.closed = false
    this.busy = 0
    this.idle = []
  }

  start() {
    this.connect()
  }

  close() {
    this.closed = true
    clearTimeout(this.retry)
    this.commands?.close()
    this.waits?.close()
  }

  // the engine builds the model every tick while a wait is parked, so park one only while a
  // key is on screen
  watch(on) {
    if (this.watching === on) return
    this.watching = on
    if (on && this.online) this.loop()
  }

  connect() {
    if (this.closed || this.commands) return
    let info
    try {
      info = this.readInfo()
    } catch {
      return this.later()
    }
    const dropped = () => this.drop()
    this.commands = new Line(info, dropped)
    this.waits = new Line(info, dropped)
    Promise.all([this.commands.ready, this.waits.ready]).then(
      () => {
        this.online = true
        this.emit('online')
        if (this.watching) this.loop()
      },
      () => this.drop(),
    )
  }

  drop() {
    if (!this.commands) return
    this.commands.close()
    this.waits.close()
    this.commands = this.waits = null
    this.looping = false
    if (this.online) {
      this.online = false
      this.model = null
      this.rev = null
      this.emit('offline')
    }
    this.later()
  }

  later() {
    if (this.closed) return
    clearTimeout(this.retry)
    this.retry = setTimeout(() => this.connect(), this.retryMs)
  }

  async loop() {
    if (this.looping) return
    this.looping = true
    const line = this.waits
    try {
      while (this.watching && line === this.waits && line) {
        const reply = await line.send({cmd: 'wait', rev: this.rev ?? undefined}, WAIT_TIMEOUT_MS)
        if (line !== this.waits) break
        // a model built before a press would undo the key's optimistic change. drop it, the next
        // wait keeps the old rev and gets the model from after the press at once
        if (this.busy) {
          await new Promise(resolve => this.idle.push(resolve))
          continue
        }
        if (reply.rev !== this.rev) {
          this.rev = reply.rev
          this.model = reply.model
          this.emit('model', this.model)
        }
      }
    } catch {
      // the line reports its own close
    } finally {
      if (line === this.waits) this.looping = false
    }
  }

  async call(body) {
    if (!this.commands || !this.online) throw new Error('Setsu Mix is not running')
    // meter reads change nothing
    if (body.cmd === 'meters') return this.commands.send(body)
    this.busy++
    try {
      return await this.commands.send(body)
    } finally {
      if (--this.busy === 0) for (const resolve of this.idle.splice(0)) resolve()
    }
  }

  deck(method, params) {
    return this.call({cmd: 'deck', method, params}).then(reply => reply.result)
  }
}

export function readControl() {
  const info = JSON.parse(fs.readFileSync(controlPath(), 'utf8'))
  if (!Number.isInteger(info.port) || typeof info.token !== 'string') throw new Error('control.json')
  return info
}
