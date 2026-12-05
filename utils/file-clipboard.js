'use strict';
// electron 45 dropped clipboard.writeBuffer/readBuffer, the FileNameW write threw "not a function"
// and every copy-to-clipboard export with it. a text/uri-list item lands on windows as CF_HDROP
// plus FileNameW, what Explorer itself puts there on ctrl+c, so Discord and Explorer paste the
// files, several at once too
const { clipboard, ClipboardItem } = require('electron');
const { pathToFileURL, fileURLToPath } = require('url');

const URI_LIST = 'text/uri-list';

/** @param {string[]} paths absolute */
async function copyFiles(paths) {
  const list = paths.map((p) => pathToFileURL(p).href).join('\r\n');
  await clipboard.write([new ClipboardItem({ [URI_LIST]: list })]);
}

/** whether the clipboard holds exactly these files, the write itself has no failure signal */
async function holdsFiles(paths) {
  try {
    const items = await clipboard.read();
    const item = items.find((i) => i.types.includes(URI_LIST));
    if (!item) return false;
    const blob = await item.getType(URI_LIST);
    const text = typeof blob === 'string' ? blob : await blob.text();
    const got = text.split(/\r?\n/).filter(Boolean).map((u) => fileURLToPath(u).toLowerCase());
    return got.length === paths.length && paths.every((p, i) => got[i] === p.toLowerCase());
  } catch {
    return false;
  }
}

module.exports = { copyFiles, holdsFiles };
