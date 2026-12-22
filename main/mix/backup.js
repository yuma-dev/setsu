'use strict';
// file dialogs for mix backups, used by setsu's main process and by the standalone app. the engine
// reads and writes the file itself, a dialog in there would stop its event loop while it is open
const { BrowserWindow, dialog } = require('electron');

const NAME = 'Setsu Mix backup';

function register(ipcMain, app) {
  ipcMain.handle('mix-backup-file', async (event, save) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const folder = app.getPath('documents');
    if (save) {
      const day = new Date().toLocaleDateString('sv');
      const r = await dialog.showSaveDialog(win, {
        title: 'Save Setsu Mix backup',
        defaultPath: require('node:path').join(folder, `Setsu Mix ${day}.setsumix`),
        filters: [{ name: NAME, extensions: ['setsumix'] }],
      });
      return r.canceled ? null : r.filePath;
    }
    const r = await dialog.showOpenDialog(win, {
      title: 'Restore Setsu Mix backup',
      defaultPath: folder,
      filters: [{ name: NAME, extensions: ['setsumix', 'openwave'] }],
      properties: ['openFile'],
    });
    return r.canceled ? null : r.filePaths[0];
  });
}

module.exports = { register };
