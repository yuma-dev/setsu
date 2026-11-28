// Machine profile, sent once per session on the first successful beat.
// Category/number only: no hostname, username, path or serial. Electron/Chrome/Node versions and DPI/refresh
// are cliplib-only additions over clipdip's block, for "only on 4K at 150% scaling" style bug reports.

const os = require('os');
const { execFile } = require('child_process');
const fsp = require('fs').promises;
const path = require('path');

// Win32_LogicalDisk DriveType; 3 (fixed) is split system/other via %SystemDrive%.
const DRIVE_TYPES = { 2: 'removable', 3: 'fixed', 4: 'network', 5: 'removable' };

const GPU_VENDORS = {
  0x10de: 'nvidia',
  0x1002: 'amd',
  0x1022: 'amd',
  0x8086: 'intel'
};

function windowsMarketingVersion(release) {
  // os.release() is "10.0.26100"; build >= 22000 = Windows 11
  const parts = String(release || '').split('.');
  const build = Number.parseInt(parts[2], 10);
  if (!Number.isFinite(build)) return release || null;
  return `${build >= 22000 ? '11' : '10'} ${build}`;
}

// each powershell query is ~0.5 s of cpu on every launch for answers that only change with a new
// driver or drive, so they're kept in userData. the gpu one is keyed on 'basic' info's device ids
// and driver versions, which change exactly when the answer can
const CACHE_FILE = 'telemetry-machine.json';
const DRIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function readCache(dir) {
  if (!dir) return {};
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(dir, CACHE_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeCache(dir, cache) {
  if (!dir) return;
  await fsp.writeFile(path.join(dir, CACHE_FILE), JSON.stringify(cache)).catch(() => undefined);
}

// getGPUInfo('complete') blocks the browser process (~2.1s stall, freezes every window); 'basic' +
// a PowerShell query avoids that.
async function collectGpu(app, cache) {
  const out = {};
  let key = null;
  let device = null;
  try {
    const info = await app.getGPUInfo('basic');
    const devices = Array.isArray(info?.gpuDevice) ? info.gpuDevice : [];
    device = devices.find((d) => d.active) || devices[0] || null;
    if (device) out.gpu_vendor = GPU_VENDORS[device.vendorId] || 'other';
    if (devices.length) key = devices.map((d) => `${d.vendorId}:${d.deviceId}:${d.driverVersion}`).join('|');
  } catch {
    /* GPU info is best effort */
  }
  if (process.platform === 'win32') {
    let controller = key && cache.gpu?.key === key ? cache.gpu.controller : undefined;
    if (controller === undefined) {
      controller = pickController(await queryVideoControllers(), device);
      // a failed query is retried next launch
      if (controller && key) cache.gpu = { key, controller };
    }
    if (controller?.Name) out.gpu_model = String(controller.Name);
    if (controller?.DriverVersion) out.gpu_driver = String(controller.DriverVersion);
  }
  return out;
}

const hex4 = (n) => Number(n).toString(16).toUpperCase().padStart(4, '0');

// the controller electron's gpu is, by pci ids. the first one was often a parsec or other virtual
// adapter, or the igpu, next to gpu_vendor=nvidia
function pickController(list, device) {
  if (!list.length) return null;
  if (device) {
    const ids = `VEN_${hex4(device.vendorId)}&DEV_${hex4(device.deviceId)}`;
    const match = list.find((c) => String(c?.PNPDeviceID || '').toUpperCase().includes(ids));
    if (match) return { Name: match.Name, DriverVersion: match.DriverVersion };
  }
  const real = list.find((c) => String(c?.PNPDeviceID || '').toUpperCase().startsWith('PCI\\')) || list[0];
  return { Name: real.Name, DriverVersion: real.DriverVersion };
}

function queryVideoControllers() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion, PNPDeviceID | ConvertTo-Json -Compress'
      ],
      { windowsHide: true, timeout: 10000 },
      (error, stdout) => {
        if (error) return resolve([]);
        try {
          const parsed = JSON.parse(String(stdout).trim());
          resolve((Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean));
        } catch {
          resolve([]);
        }
      }
    );
  });
}

function collectDisplays(screen) {
  const out = {};
  try {
    const displays = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    out.monitor_count = displays.length;
    out.monitors = displays
      .map((d) => {
        const w = Math.round(d.size.width * (d.scaleFactor || 1));
        const h = Math.round(d.size.height * (d.scaleFactor || 1));
        return `${w}x${h}${d.id === primary.id ? '*' : ''}`;
      })
      .join(',')
      .slice(0, 200);
    out.dpi_scale = primary.scaleFactor || 1;
    if (primary.displayFrequency) out.display_refresh_hz = primary.displayFrequency;
  } catch {
    /* screen module needs app ready */
  }
  return out;
}

/** category of the clips folder's volume; network share is the strongest predictor of watcher/enumeration failures.
 * Never returns anything derived from the path itself, only the category. */
function classifyVolumeCheap(clipLocation) {
  if (/^\\\\/.test(clipLocation)) return 'network';
  const match = /^([A-Za-z]):/.exec(clipLocation);
  if (!match) return undefined;
  const systemDrive = String(process.env.SystemDrive || 'C:').toUpperCase();
  return `${match[1]}:`.toUpperCase() === systemDrive ? 'system' : 'other';
}

function queryDriveType(letter) {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${letter}:'").DriveType`
      ],
      { windowsHide: true, timeout: 10000 },
      (error, stdout) => {
        if (error) return resolve(null);
        const parsed = Number.parseInt(String(stdout).trim(), 10);
        resolve(Number.isFinite(parsed) ? parsed : null);
      }
    );
  });
}

async function collectDisk(clipLocation, cache) {
  const out = {};
  if (!clipLocation || typeof clipLocation !== 'string') return out;

  try {
    if (typeof fsp.statfs === 'function') {
      const stats = await fsp.statfs(clipLocation);
      const freeBytes = Number(stats.bavail) * Number(stats.bsize);
      if (Number.isFinite(freeBytes) && freeBytes >= 0) {
        out.disk_free_gb = Math.round((freeBytes / 1e9) * 10) / 10;
      }
    }
  } catch {
    /* unreachable volume, missing folder */
  }

  const cheap = classifyVolumeCheap(clipLocation);
  out.disk_volume = cheap;

  const letter = /^([A-Za-z]):/.exec(clipLocation)?.[1];
  if (letter && process.platform === 'win32') {
    const id = letter.toUpperCase();
    const known = cache.drives?.[id];
    let type = known && Date.now() - known.at < DRIVE_TTL_MS ? known.type : undefined;
    if (type === undefined) {
      type = await queryDriveType(letter);
      if (type != null) cache.drives = { ...(cache.drives || {}), [id]: { type, at: Date.now() } };
    }
    const mapped = DRIVE_TYPES[type];
    if (mapped === 'network' || mapped === 'removable') out.disk_volume = mapped;
    else if (mapped === 'fixed') out.disk_volume = cheap === 'system' ? 'system' : 'other';
  }
  return out;
}

/** Requires app.whenReady() for the display half. */
async function collect({ app, screen, clipLocation }) {
  const cpus = os.cpus() || [];
  const profile = {
    os: process.platform === 'win32' ? 'windows' : process.platform,
    os_version: process.platform === 'win32' ? windowsMarketingVersion(os.release()) : os.release(),
    arch: process.arch,
    cpu: cpus[0]?.model ? String(cpus[0].model).trim().slice(0, 100) : undefined,
    cores: cpus.length || undefined,
    ram_mb: Math.round(os.totalmem() / (1024 * 1024)),
    locale: undefined,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  };

  try {
    profile.locale = app.getLocale() || undefined;
  } catch {
    /* pre-ready */
  }

  try {
    profile.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    /* ICU unavailable */
  }

  let dir = null;
  try {
    dir = app.getPath('userData');
  } catch {
    /* no cache then */
  }
  const cache = await readCache(dir);
  const before = JSON.stringify(cache);
  Object.assign(profile, await collectGpu(app, cache));
  if (screen) Object.assign(profile, collectDisplays(screen));
  Object.assign(profile, await collectDisk(clipLocation, cache));
  if (JSON.stringify(cache) !== before) await writeCache(dir, cache);

  for (const key of Object.keys(profile)) {
    if (profile[key] === undefined) delete profile[key];
  }
  return profile;
}

module.exports = { collect };
