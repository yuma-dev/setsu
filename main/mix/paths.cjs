const fs = require('node:fs')
const path = require('node:path')

// the engine's folder: config.json, control.json, logs. it was %APPDATA%\OpenWave until eval.13 and
// moves when the new engine first starts, so ask every time. same pick as folder() in
// openwave/src/config.rs
function engineDir() {
  const appdata = process.env.APPDATA || ''
  const now = path.join(appdata, 'Setsu Mix', 'engine')
  const old = path.join(appdata, 'OpenWave')
  return !fs.existsSync(now) && fs.existsSync(path.join(old, 'health.jsonl')) ? old : now
}
const engineFile = name => path.join(engineDir(), name)

module.exports = {engineDir, engineFile}
