'use strict';
// file dialogs for mix backups, used by setsu's main process and by the standalone app. the engine
// reads and writes the file itself, a dialog in there would stop its event loop while it is open
const { BrowserWindow, dialog } = require('electron');

// a whole setup, or one mic (openwave/src/mic_file.rs)
const SETUP = { name: 'Setsu Mix backup', save: 'Save Setsu Mix backup', open: 'Restore Setsu Mix backup', extensions: ['setsumix', 'openwave'] };
const MIC = { name: 'Setsu Mix mic', save: 'Save mic settings', open: 'Load mic settings', extensions: ['setsumic'] };

function register(ipcMain, app) {
  ipcMain.handle('mix-backup-file', async (event, save, mic) => {
    const kind = typeof mic === 'string' ? MIC : SETUP;
    const [ext] = kind.extensions;
    const win = BrowserWindow.fromWebContents(event.sender);
    const folder = app.getPath('documents');
    if (save) {
      const day = new Date().toLocaleDateString('sv');
      const r = await dialog.showSaveDialog(win, {
        title: kind.save,
        defaultPath: require('node:path').join(folder, `${kind === MIC ? mic.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || 'Mic' : 'Setsu Mix'} ${day}.${ext}`),
        filters: [{ name: kind.name, extensions: [ext] }],
      });
      return r.canceled ? null : r.filePath;
    }
    const r = await dialog.showOpenDialog(win, {
      title: kind.open,
      defaultPath: folder,
      filters: [{ name: kind.name, extensions: kind.extensions }],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
}

module.exports = { register };
