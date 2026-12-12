'use strict';
// the studio ui's only way to the host. guests never get this, they run setsu's own preload.js

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const listen = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('studio', {
  doc: () => ipcRenderer.invoke('studio:doc'),
  updateFrame: (id, patch) => ipcRenderer.invoke('studio:update-frame', id, patch),
  addFrame: (def) => ipcRenderer.invoke('studio:add-frame', def),
  removeFrame: (id) => ipcRenderer.invoke('studio:remove-frame', id),
  partition: (scenario, frameId) => ipcRenderer.invoke('studio:partition', scenario, frameId),
  setZoom: (frameId, factor) => ipcRenderer.invoke('studio:zoom', frameId, factor),
  hold: (frameId) => ipcRenderer.invoke('studio:hold', frameId),
  frameAttached: (frameId, wcId) => ipcRenderer.invoke('studio:frame-attached', frameId, wcId),
  assign: (wcId, frameId) => ipcRenderer.invoke('studio:assign', wcId, frameId),
  release: (wcId) => ipcRenderer.invoke('studio:release', wcId),
  snap: (frameId) => ipcRenderer.invoke('studio:snap', frameId),
  painted: (frameId) => ipcRenderer.invoke('studio:painted', frameId),
  capture: (frameId) => ipcRenderer.invoke('studio:capture', frameId),
  navigate: (frameId) => ipcRenderer.invoke('studio:navigate', frameId),
  devtools: (frameId) => ipcRenderer.invoke('studio:devtools', frameId),
  resetScenario: (name) => ipcRenderer.invoke('studio:reset-scenario', name),
  data: (scenario, op, args) => ipcRenderer.invoke('studio:data', scenario, op, args),
  // File.path is gone since electron 32
  pathOf: (file) => webUtils.getPathForFile(file),
  addScenario: (name, traits) => ipcRenderer.invoke('studio:add-scenario', name, traits),
  setTraits: (name, traits) => ipcRenderer.invoke('studio:set-traits', name, traits),
  openLog: (name) => ipcRenderer.invoke('studio:open-log', name),
  reply: (id, ok, value) => ipcRenderer.invoke('studio:reply', id, ok, value),
  setTool: (tool) => ipcRenderer.invoke('studio:tool', tool),
  mask: (next) => ipcRenderer.invoke('studio:mask', next),
  cast: (next) => ipcRenderer.invoke('studio:cast', next),
  sound: (next) => ipcRenderer.invoke('studio:sound', next),
  reveal: (frameId) => ipcRenderer.invoke('studio:reveal', frameId),
  t3: (op, args) => ipcRenderer.invoke('studio:t3', op, args),
  agent: (op, args) => ipcRenderer.invoke('studio:agent', op, args),
  motion: (op, args) => ipcRenderer.invoke('studio:motion', op, args),
  pick: (frameId, cmd, arg) => ipcRenderer.invoke('studio:pick-cmd', frameId, cmd, arg),
  metrics: () => ipcRenderer.invoke('studio:metrics'),
  cssSet: (args) => ipcRenderer.invoke('studio:css-set', args),
  cssRead: (args) => ipcRenderer.invoke('studio:css-read', args),
  cssAddRule: (args) => ipcRenderer.invoke('studio:css-add-rule', args),
  textSet: (args) => ipcRenderer.invoke('studio:text-set', args),
  tokens: () => ipcRenderer.invoke('studio:tokens'),
  tokenSet: (args) => ipcRenderer.invoke('studio:token-set', args),
  journal: () => ipcRenderer.invoke('studio:journal'),
  undo: (id, force) => ipcRenderer.invoke('studio:undo', id, force),
  undoLast: () => ipcRenderer.invoke('studio:undo-last'),
  checkpoint: (name) => ipcRenderer.invoke('studio:checkpoint', name),
  restore: (id) => ipcRenderer.invoke('studio:restore', id),
  openSource: (file, line) => ipcRenderer.invoke('studio:open-source', file, line),
  comments: () => ipcRenderer.invoke('studio:comments'),
  addComment: (c) => ipcRenderer.invoke('studio:comment-add', c),
  updateComment: (id, patch) => ipcRenderer.invoke('studio:comment-update', id, patch),
  removeComment: (id) => ipcRenderer.invoke('studio:comment-remove', id),
  copyComment: (id) => ipcRenderer.invoke('studio:comment-copy', id),
  onPick: listen('studio:pick'),
  onJournal: listen('studio:journal'),
  onComments: listen('studio:comments'),
  onNote: listen('studio:note'),
  onCast: listen('studio:cast'),
  onDoc: listen('studio:doc'),
  onCmd: listen('studio:cmd'),
  onFrameReady: listen('studio:frame-ready'),
  onSourceChanged: listen('studio:source-changed'),
  onBackend: listen('studio:backend'),
  onSpace: listen('studio:space'),
});
