'use strict';
// the studio ui's only way to the host. guests never get this, they run setsu's own preload.js

const { contextBridge, ipcRenderer } = require('electron');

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
  frameAttached: (frameId, wcId) => ipcRenderer.invoke('studio:frame-attached', frameId, wcId),
  capture: (frameId) => ipcRenderer.invoke('studio:capture', frameId),
  navigate: (frameId) => ipcRenderer.invoke('studio:navigate', frameId),
  devtools: (frameId) => ipcRenderer.invoke('studio:devtools', frameId),
  resetScenario: (name) => ipcRenderer.invoke('studio:reset-scenario', name),
  addScenario: (name) => ipcRenderer.invoke('studio:add-scenario', name),
  openLog: (name) => ipcRenderer.invoke('studio:open-log', name),
  reply: (id, ok, value) => ipcRenderer.invoke('studio:reply', id, ok, value),
  onDoc: listen('studio:doc'),
  onCmd: listen('studio:cmd'),
  onFrameReady: listen('studio:frame-ready'),
  onSourceChanged: listen('studio:source-changed'),
  onBackend: listen('studio:backend'),
});
