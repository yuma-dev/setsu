// the parked export cards (drag-park.html) only get their own state and three messages back
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('park', {
  onState: (cb) => ipcRenderer.on('drag-park-state', (_e, cards) => cb(cards)),
  send: (type, id) => ipcRenderer.send('drag-park', { type, id }),
});
