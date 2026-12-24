'use strict';
// the page of the volume overlay, src/renderer/mix/overlay
const { ipcRenderer } = require('electron');
const prefs = require('./overlay-prefs.cjs');

window.setsuMix = {
  connect: require('./client.cjs').connect,
  appIcon: async () => null,
  installed: true,
};
window.setsuOverlay = {
  prefs: prefs.get,
  save: prefs.set,
  on: (receive) => ipcRenderer.on('overlay', (_e, message) => receive(message)),
  tell: (message) => ipcRenderer.send('overlay', message),
};
