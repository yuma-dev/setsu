'use strict';
// same shape as setsu's preload (preload.js), the page cannot tell the two apart except by standalone
const fs = require('node:fs');
const path = require('node:path');
const { ipcRenderer } = require('electron');

window.setsuMix = {
  connect: require('./client.cjs').connect,
  appIcon: (exe) => ipcRenderer.invoke('mix-app-icon', exe),
  backupFile: (save, mic) => ipcRenderer.invoke('mix-backup-file', save, mic),
  overlay: require('./overlay-prefs.cjs'),
  standalone: true,
  installed: fs.existsSync(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Setsu Audio', 'Setsu Audio.exe')),
};
