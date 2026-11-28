// renderer console.* only exists in DevTools; diagnostics needs it persisted.
// old approach (renderer pushing its buffer over IPC) broke silently when the
// React UI stopped filling it in. webContents 'console-message' works for
// every window without renderer cooperation.
const DEFAULT_MAX_ENTRIES = 2000;
const MAX_ENTRIES = Number(process.env.CONSOLE_LOG_BUFFER_MAX) || DEFAULT_MAX_ENTRIES;

// keeps the WARN spelling the positional-args era wrote, so old and new log tails read the same
const LEVEL_NAMES = { debug: 'DEBUG', info: 'INFO', warning: 'WARN', error: 'ERROR' };

const buffer = [];

function pushEntry(level, message, line, sourceId) {
  const timestamp = new Date().toISOString();
  const source = sourceId ? ` (${sourceId}${line ? `:${line}` : ''})` : '';
  buffer.push(`${timestamp} ${level}${source} ${message}`);
  if (buffer.length > MAX_ENTRIES) {
    buffer.splice(0, buffer.length - MAX_ENTRIES);
  }
}

function attach(webContents, label = 'renderer') {
  // one-arg listener on purpose: Electron 45 logs a deprecation trace when the listener takes the old positional args
  webContents.on('console-message', (event) => {
    try {
      const level = LEVEL_NAMES[event.level] || String(event.level || 'log').toUpperCase();
      pushEntry(`[${label}] ${level}`, String(event.message ?? ''), event.lineNumber, event.sourceId);
    } catch (_) {
      // never let diagnostics capture break the window
    }
  });
}

function getBufferText() {
  return buffer.join('\n');
}

function getEntryCount() {
  return buffer.length;
}

module.exports = {
  attach,
  getBufferText,
  getEntryCount
};
