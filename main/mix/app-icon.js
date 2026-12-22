'use strict';
// exe icons for the mix page, used by setsu's main process and by the standalone app

function register(ipcMain, app) {
  ipcMain.handle('mix-app-icon', async (event, exe) => {
    if (typeof exe !== 'string' || !/\.exe$/i.test(exe)) return null;
    try {
      const icon = await app.getFileIcon(exe, { size: 'normal' });
      return icon.isEmpty() ? null : icon.toDataURL();
    } catch {
      return null;
    }
  });
}

module.exports = { register };
