'use strict';
// one running backend (setsu's main.js for one scenario) as seen from the host

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const ENTRY = path.resolve(__dirname, '..', 'backend', 'entry.cjs');

class Backend extends EventEmitter {
  constructor({ name, dir, realProfile, logDir, traits }) {
    super();
    this.name = name;
    this.traits = traits || {};
    this.dir = dir;
    this.realProfile = realProfile;
    this.logDir = logDir;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = null;
    this.channels = new Set();
    this.hooks = [];
    this.start();
  }

  start() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.logDir, { recursive: true });
    // safeStorage's key sits in chromium's Local State; without it the backend can't read the
    // sign-in token and every frame looks signed out
    const chromium = path.join(this.dir, 'chromium');
    fs.mkdirSync(chromium, { recursive: true });
    try {
      fs.copyFileSync(path.join(this.realProfile, 'Local State'), path.join(chromium, 'Local State'));
    } catch (_) {}
    const env = {
      ...process.env,
      STUDIO_SCENARIO_DIR: this.dir,
      STUDIO_REAL_PROFILE: this.realProfile,
      // the worker thread and setsu-media read files outside the overlay, in-process reads see it
      CLIPLIB_LIBRARY_WORKER: '0',
      CLIPLIB_MEDIA_HELPER: '0',
      STUDIO_TRAITS: JSON.stringify(this.traits),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.CLIPLIB_PROFILE_DIR;
    const log = fs.openSync(path.join(this.logDir, `${this.name}.log`), 'w');
    this.child = spawn(process.execPath, [ENTRY], { stdio: ['ignore', log, log, 'ipc'], serialization: 'advanced', env, windowsHide: true });
    fs.closeSync(log);
    let markReady;
    this.ready = new Promise((resolve) => (markReady = resolve));
    // a main.js that never loads its window still answers invokes; don't hold guests forever
    const fallback = setTimeout(() => markReady(), 15000);
    this.child.on('message', (m) => {
      if (!m || typeof m !== 'object') return;
      if (m.t === 'reply' || m.t === 'state') {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        if (m.t === 'state') p.resolve(m);
        else if (m.ok) p.resolve(m.value);
        else p.reject(Object.assign(new Error(m.error?.message || 'backend error'), { code: m.error?.code }));
      } else if (m.t === 'channels') {
        for (const c of m.handle) this.channels.add(c);
        this.emit('channels', m.handle);
      } else if (m.t === 'ready') {
        clearTimeout(fallback);
        markReady();
      } else if (m.t === 'send') {
        this.emit('send', m.to, m.channel, m.args || []);
      } else if (m.t === 'webrequest') {
        this.hooks.push(m.hook);
        this.emit('webrequest', m.hook);
      } else if (m.t === 'relaunch') {
        this.emit('relaunch');
      }
    });
    this.child.on('exit', (code) => {
      for (const p of this.pending.values()) p.reject(new Error(`studio backend ${this.name} exited (${code})`));
      this.pending.clear();
      this.emit('exit', code);
    });
  }

  post(msg) {
    if (this.child && this.child.connected) this.child.send(msg);
  }

  async invoke(sender, channel, args) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.post({ t: 'invoke', id, sender, channel, args });
    });
  }

  async data(op, args) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.post({ t: 'data', id, op, args });
    });
  }

  emitToMain(sender, channel, args) {
    this.ready.then(() => this.post({ t: 'emit', sender, channel, args }));
  }

  guest(op, sender, url) {
    this.ready.then(() => this.post({ t: 'guest', op, sender, url }));
  }

  callHook(hook, details) {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, { resolve, reject: () => resolve({}) });
      this.post({ t: 'webrequest-call', id, hook, details });
      setTimeout(() => {
        if (this.pending.delete(id)) resolve({});
      }, 5000);
    });
  }

  async state() {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.post({ t: 'state', id });
      setTimeout(() => reject(new Error('backend did not answer')), 5000);
    });
  }

  async metrics() {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.post({ t: 'metrics', id });
      setTimeout(() => reject(new Error('backend did not answer')), 5000);
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.child || this.child.exitCode !== null) return resolve();
      this.child.once('exit', () => resolve());
      this.child.kill();
    });
  }
}

module.exports = { Backend };
