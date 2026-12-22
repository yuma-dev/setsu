use std::borrow::Cow;
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{BTreeMap, HashSet};
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use crate::driver_mix::Bus;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use vst_audio::{
    AudioEndpoint, AudioStatus, BlockEndpoint, ClassInfo, Command, Configuration, Fallback, Host,
    HostEvent, Instance, PluginDescriptor, PluginFormat, Rendered, SandboxPolicy,
};

const VST3_NATIVE: &str =
    if cfg!(target_arch = "aarch64") { r"Contents\arm64-win" } else { r"Contents\x86_64-win" };
const RATE: u32 = 48_000;
const FRAMES: usize = RATE as usize / 4;
const MAX_STATE: usize = 1024 * 1024;
const STATE_INTERVAL: Duration = Duration::from_millis(250);
const REPLICA_INTERVAL: Duration = Duration::from_millis(64);
const STATE_REPLY_DELAY: Duration = Duration::from_millis(16);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
pub const MAX_EFFECTS: usize = 10;
static EFFECT_ID: AtomicU64 = AtomicU64::new(0);
static VST_SANDBOX: AtomicBool = AtomicBool::new(false);

pub fn set_sandbox_enabled(enabled: bool) {
    VST_SANDBOX.store(enabled, Ordering::Relaxed);
}

pub fn sandbox_enabled() -> bool {
    VST_SANDBOX.load(Ordering::Relaxed)
}

fn current_sandbox() -> Option<SandboxPolicy> {
    sandbox_enabled().then(SandboxPolicy::default)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedEffect {
    path: PathBuf,
    #[serde(default)]
    state: Option<Arc<String>>,
    #[serde(default)]
    pub id: u64,
    #[serde(default = "effect_enabled")]
    pub enabled: bool,
    #[serde(default = "all_mixes")]
    pub mixes: [bool; Bus::ALL.len()],
    #[serde(default)]
    legacy_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    alias: Option<String>,
}

fn effect_enabled() -> bool {
    true
}

fn all_mixes() -> [bool; Bus::ALL.len()] {
    [true; Bus::ALL.len()]
}

pub enum RackCommand {
    Add(SavedEffect),
    Import(Vec<SavedEffect>, bool),
    Export(PathBuf, [bool; crate::driver_mix::Bus::ALL.len()]),
    Remove(u64),
    SetEnabled(u64, bool),
    SetMix(u64, Bus, bool),
    Rename(u64, String),
    Copy(u64, std::sync::mpsc::Sender<Result<SavedEffect, String>>),
    Preset(u64, PathBuf, bool),
    Move(u64, isize),
    Edit(u64, bool),
    Clear,
}

impl SavedEffect {
    pub fn from_path(path: PathBuf) -> Self {
        Self {
            path,
            state: None,
            id: 0,
            enabled: true,
            mixes: all_mixes(),
            legacy_id: None,
            alias: None,
        }
    }

    pub fn from_legacy(
        path: PathBuf,
        state: Option<&[u8]>,
        id: String,
        mixes: [bool; Bus::ALL.len()],
    ) -> Self {
        let enabled = mixes.contains(&true);
        Self {
            path,
            state: state.map(|bytes| Arc::new(STANDARD.encode(bytes))),
            id: 0,
            enabled,
            mixes: if enabled { mixes } else { all_mixes() },
            legacy_id: Some(id),
            alias: None,
        }
    }

    pub fn assign_id(&mut self) {
        let epoch = SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default().as_nanos() as u64;
        self.id = EFFECT_ID
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |last| {
                Some(epoch.max(last.saturating_add(1)))
            })
            .unwrap_or(0)
            .saturating_add(1)
            .max(epoch);
    }

    // what the rack shows before its plugin is loaded
    pub fn label(&self) -> String {
        self.alias.clone().unwrap_or_else(|| {
            self.path.file_stem().map_or_else(String::new, |s| s.to_string_lossy().into_owned())
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn set_state(&mut self, state: Arc<String>) {
        self.state = Some(state);
    }

    pub fn set_alias(&mut self, name: &str) {
        let name = name.trim();
        self.alias = (!name.is_empty()).then(|| name.chars().take(80).collect());
    }

    pub fn alias(&self) -> Option<&str> {
        self.alias.as_deref()
    }

    pub fn file_label(&self) -> String {
        self.path.file_name().unwrap_or_default().to_string_lossy().into_owned()
    }

    fn decode(&self) -> Result<Option<Vec<u8>>, String> {
        let Some(state) = self.state.as_ref() else {
            return Ok(None);
        };
        if state.len() > MAX_STATE.div_ceil(3) * 4 {
            return Err("Saved VST state exceeds 1 MiB".into());
        }
        let bytes = STANDARD
            .decode(state.as_bytes())
            .map_err(|error| format!("The saved VST state is invalid: {error}"))?;
        if bytes.len() > MAX_STATE {
            return Err("Saved VST state exceeds 1 MiB".into());
        }
        Ok(Some(bytes))
    }
}

fn effect(path: &Path) -> Result<PluginDescriptor, String> {
    let path = path
        .canonicalize()
        .map_err(|error| format!("Could not find {}: {error}", path.display()))?;
    let format =
        match path.extension().and_then(|ext| ext.to_str()).map(str::to_ascii_lowercase).as_deref()
        {
            Some("dll") => PluginFormat::Vst2,
            Some("vst3") => PluginFormat::Vst3,
            _ => return Err("Select a VST2 .dll or a .vst3 plugin".into()),
        };
    let path = if format == PluginFormat::Vst3 && path.is_dir() {
        let native = path.join(VST3_NATIVE);
        let standard = path.file_name().map(|name| native.join(name));
        if standard.is_some_and(|candidate| candidate.is_file()) {
            path
        } else if let Ok(files) = std::fs::read_dir(&native) {
            let mut candidates = files.flatten().map(|entry| entry.path()).filter(|file| {
                file.is_file()
                    && file.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("vst3"))
            });
            match (candidates.next(), candidates.next()) {
                (Some(binary), None) => binary,
                _ => path,
            }
        } else {
            path
        }
    } else {
        path
    };
    Ok(PluginDescriptor::new(path, format))
}

pub fn local_path(path: &Path) -> PathBuf {
    if let Some(s) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\"))
        && s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && s.as_bytes().get(1..3) == Some(b":\\")
    {
        return PathBuf::from(s);
    }
    path.to_owned()
}

pub fn is_plugin(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("dll") || ext.eq_ignore_ascii_case("vst3"))
}

#[derive(Default)]
pub struct EffectValidator(OnceCell<HashSet<PathBuf>>);

impl EffectValidator {
    pub fn validate(&self, path: &Path) -> Result<(), String> {
        let path = local_path(path);
        let raw = path.to_string_lossy();
        if raw.starts_with(r"\\") || raw.starts_with("//") {
            return Err(format!("Blocked network/UNC plugin path in backup: {}", path.display()));
        }
        if !path.is_absolute() || !is_plugin(&path) {
            return Err(format!("Blocked invalid plugin path in backup: {}", path.display()));
        }
        let canonical = path
            .canonicalize()
            .map_err(|_| format!("Backup plugin is not installed: {}", path.display()))?;
        let allowed = self.0.get_or_init(|| installed().map(|(_, path)| path).collect());
        if !allowed.contains(&canonical) {
            return Err(format!(
                "Blocked untrusted plugin outside standard VST folders: {}",
                path.display()
            ));
        }
        Ok(())
    }
}

pub fn installed() -> impl Iterator<Item = (PathBuf, PathBuf)> {
    const REPARSE_POINT: u32 = 0x400;
    let known = crate::legacy_effects::KnownPlugins::read();
    let mut plugins = BTreeMap::new();
    let mut add = |path: PathBuf| {
        if path.is_absolute()
            && is_plugin(&path)
            && let Ok(canonical) = path.canonicalize()
        {
            let label = path.file_stem().unwrap_or_default().to_string_lossy().to_lowercase();
            plugins.insert((label, canonical.to_string_lossy().to_lowercase()), (path, canonical));
        }
    };
    for path in known.paths() {
        add(path.to_owned());
    }
    let mut directories: Vec<_> = std::env::var_os("CommonProgramW6432")
        .or_else(|| std::env::var_os("CommonProgramFiles"))
        .map(|path| {
            let path = PathBuf::from(path);
            vec![(path.join("VST3"), "vst3"), (path.join("VST2"), "dll")]
        })
        .unwrap_or_default();
    if let Some(path) =
        std::env::var_os("ProgramW6432").or_else(|| std::env::var_os("ProgramFiles"))
    {
        directories.push((PathBuf::from(path).join("VSTPlugins"), "dll"));
    }
    for (folder, ext) in
        crate::plugin_library::Folders::load().paths.into_iter().zip(["dll", "vst3"])
    {
        if let Some(path) = folder {
            directories.push((path, ext));
        }
    }
    while let Some((directory, extension)) = directories.pop() {
        let Ok(entries) = std::fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(extension)) {
                add(path);
            } else if kind.is_dir()
                && entry
                    .metadata()
                    .is_ok_and(|metadata| metadata.file_attributes() & REPARSE_POINT == 0)
            {
                directories.push((path, extension));
            }
        }
    }
    plugins.into_values()
}

pub fn find_plugin(id: u32, name: &str, format: PluginFormat) -> Option<PathBuf> {
    let host = Host::new(worker_path().ok()?);
    let extension = if format == PluginFormat::Vst2 { "dll" } else { "vst3" };
    let mut candidates: Vec<_> = installed()
        .map(|(path, _)| path)
        .filter(|path| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case(extension)))
        .collect();
    let first_word = name.split_whitespace().next().unwrap_or("").to_ascii_lowercase();
    candidates.sort_by_key(|path| {
        !path.file_stem().is_some_and(|stem| {
            stem.to_string_lossy().to_ascii_lowercase().starts_with(&first_word)
        })
    });
    candidates.into_iter().find(|path| {
        effect(path).ok().and_then(|plugin| host.scan(&plugin).ok()).is_some_and(|classes| {
            classes.iter().any(|class| {
                if format == PluginFormat::Vst2 {
                    &class.id[..4] == b"VST2" && class.id[4..8] == id.to_be_bytes()
                } else {
                    crate::legacy_effects::vst3_id(class.id) == id
                        || crate::legacy_effects::vst3_normalized_id(class.id) == id
                }
            })
        })
    })
}

fn export_vst2_bank(path: &Path, id: u32, state: &[u8]) -> Result<Vec<u8>, String> {
    let scratch = tempfile::tempdir().map_err(|error| error.to_string())?;
    let input = scratch.path().join("state");
    let output = scratch.path().join("bank");
    let log = scratch.path().join("error");
    std::fs::write(&input, state).map_err(|error| error.to_string())?;
    let errors = std::fs::File::create(&log).map_err(|error| error.to_string())?;
    let mut child = std::process::Command::new(worker_path()?)
        .arg("--export-wave-link-vst2")
        .arg(path)
        .arg(format!("{id:08x}"))
        .arg(input)
        .arg(&output)
        .creation_flags(windows::Win32::System::Threading::CREATE_NO_WINDOW.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(errors)
        .spawn()
        .map_err(|error| error.to_string())?;
    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::WaitForSingleObject;
    if unsafe { WaitForSingleObject(HANDLE(child.as_raw_handle()), 8_000) } != WAIT_OBJECT_0 {
        let _ = child.kill();
        let _ = child.wait();
        return Err("The VST2 bank export worker did not finish".into());
    }
    let status = child.wait().map_err(|error| error.to_string())?;
    if !status.success() {
        let message = std::fs::read_to_string(log).unwrap_or_default();
        return Err(format!("VST2 bank export failed ({status}). {}", message.trim()));
    }
    std::fs::read(output).map_err(|error| error.to_string())
}

pub fn scan_plugin(path: &Path) -> Result<ClassInfo, String> {
    let host = Host::new(worker_path()?);
    let descriptor = effect(path)?;
    let classes = match current_sandbox() {
        Some(policy) => host.scan_sandboxed(&descriptor, &policy),
        None => host.scan(&descriptor),
    }
    .map_err(|error| error.to_string())?;
    classes.into_iter().next().ok_or_else(|| "No audio classes".into())
}

fn worker_path() -> Result<PathBuf, String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let dir = executable.parent().ok_or("exe has no folder")?;
    // tests run from target/release/deps
    #[cfg(test)]
    let dir = dir.parent().unwrap_or(dir);
    openwave::vdev::service::find_in(dir, openwave::vdev::service::VST_WORKER).ok_or_else(|| {
        format!("Setsu Mix's VST worker is missing in {}. Build with cargo build --bins.", dir.display())
    })
}

#[derive(PartialEq)]
struct ScanKey {
    path: PathBuf,
    sandboxed: bool,
    created: u64,
    modified: u64,
    size: u64,
}

fn scan_key(path: &Path, sandboxed: bool) -> Option<ScanKey> {
    let mut file = path.metadata().ok()?;
    if file.is_dir() {
        file = path.join(VST3_NATIVE).join(path.file_name()?).metadata().ok()?;
    }
    file.is_file().then(|| ScanKey {
        path: path.to_owned(),
        sandboxed,
        created: file.creation_time(),
        modified: file.last_write_time(),
        size: file.file_size(),
    })
}

type Scan = Arc<OnceLock<Result<ClassInfo, String>>>;

fn scan_slot(key: ScanKey) -> Scan {
    static CACHE: Mutex<Vec<(ScanKey, Scan)>> = Mutex::new(Vec::new());
    let mut cache = CACHE.lock().unwrap();
    if let Some((_, slot)) = cache.iter().find(|(k, _)| *k == key)
        && !matches!(slot.get(), Some(Err(_)))
    {
        return slot.clone();
    }
    cache.retain(|(k, _)| k.path != key.path || k.sandboxed != key.sandboxed);
    if cache.len() == 32 {
        cache.remove(0);
    }
    let slot = Scan::default();
    cache.push((key, slot.clone()));
    slot
}

fn first_class(
    host: &Host,
    plugin: &PluginDescriptor,
    sandbox: Option<&SandboxPolicy>,
) -> Result<ClassInfo, String> {
    let scan = || {
        match sandbox {
            Some(policy) => host.scan_sandboxed(plugin, policy),
            None => host.scan(plugin),
        }
        .map_err(|error| format!("VST scan failed: {error}"))?
        .into_iter()
        .next()
        .ok_or_else(|| "The plugin reported no loadable classes".into())
    };
    match scan_key(&plugin.path, sandbox.is_some()) {
        Some(key) => scan_slot(key).get_or_init(scan).clone(),
        None => scan(),
    }
}

type Loaded = (Instance, ClassInfo, PluginFormat, Option<[u8; 16]>);

fn load(path: &Path, config: &Configuration, state: Option<&[u8]>) -> Result<Loaded, String> {
    let host = Host::new(worker_path()?);
    let mut plugin = effect(path)?;
    let class = first_class(&host, &plugin, config.sandbox.as_ref())?;
    if plugin.format == PluginFormat::Vst3 {
        plugin.class_id = Some(class.id);
    }
    let instance = host
        .spawn(&plugin, config, state)
        .map_err(|error| format!("VST worker startup failed: {error}"))?;
    Ok((instance, class, plugin.format, plugin.class_id))
}

pub struct EffectWorker {
    instance: Instance,
    class: ClassInfo,
    pub info: EffectInfo,
    dirty: bool,
    last_request: Instant,
    pending_state: Cell<Option<vst_audio::RequestId>>,
    changed_state: RefCell<Option<Vec<u8>>>,
}

#[derive(Clone)]
pub struct EffectInfo {
    pub name: String,
    pub id: u64,
    pub enabled: bool,
    pub mixes: [bool; Bus::ALL.len()],
    pub class_id: Option<[u8; 16]>,
    pub legacy_id: Option<String>,
    processed: Arc<AtomicU32>,
    saved: Arc<Mutex<SavedEffect>>,
}

impl EffectInfo {
    pub fn active(&self, bus: Bus) -> bool {
        self.enabled && self.mixes[bus as usize]
    }

    pub fn processed(&self) -> u32 {
        self.processed.load(Ordering::Relaxed)
    }

    fn snapshot(&self) -> std::sync::MutexGuard<'_, SavedEffect> {
        self.saved.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn matches_saved(&self, effect: &SavedEffect) -> bool {
        if self.enabled != effect.enabled || self.mixes != effect.mixes {
            return false;
        }
        let state = {
            let saved = self.snapshot();
            if saved.id != effect.id
                || saved.path != effect.path
                || saved.alias != effect.alias
                || saved.legacy_id != effect.legacy_id
            {
                return false;
            }
            saved.state.clone()
        };
        state == effect.state
    }

    pub fn saved(&self) -> SavedEffect {
        let mut saved = self.snapshot().clone();
        saved.enabled = self.enabled;
        saved.mixes = self.mixes;
        saved
    }
}

impl EffectWorker {
    fn ensure_running(&self) -> Result<(), String> {
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        while self.instance.status() == vst_audio::Status::Recovering {
            let now = Instant::now();
            if now >= deadline {
                return Err(format!("{} is still restarting", self.info.name));
            }
            std::thread::sleep(
                Duration::from_millis(10).min(deadline.saturating_duration_since(now)),
            );
        }
        if self.instance.status() == vst_audio::Status::Failed {
            let id = self
                .instance
                .controller()
                .request(Command::Recover { use_previous: false })
                .map_err(|error| error.to_string())?;
            self.wait_for_state_change(id, Instant::now() + REQUEST_TIMEOUT)?;
        }
        if self.instance.status() != vst_audio::Status::Running {
            return Err(format!("{} is not running", self.info.name));
        }
        Ok(())
    }

    pub fn edit(&self, auto_scale: bool) -> Result<(), String> {
        self.ensure_running()?;
        self.instance
            .controller()
            .request(Command::OpenEditorWith {
                parent: None,
                scaling: if auto_scale {
                    vst_audio::EditorScaling::Auto
                } else {
                    vst_audio::EditorScaling::Off
                },
            })
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    pub fn rename(&mut self, name: &str) {
        let name = name.trim();
        let alias = (!name.is_empty()).then(|| name.chars().take(80).collect::<String>());
        self.info.name = alias.clone().unwrap_or_else(|| self.class.name.clone());
        self.info.snapshot().alias = alias;
    }

    pub fn copy_effect(&self) -> Result<SavedEffect, String> {
        if self.snapshot_state()?.len() > MAX_STATE {
            return Err("The VST state exceeds 1 MiB".into());
        }
        let mut saved = self.info.saved();
        saved.id = 0;
        saved.legacy_id = None;
        Ok(saved)
    }

    pub fn apply_preset(
        &self,
        row: [Option<&Self>; Bus::ALL.len()],
        state: Vec<u8>,
    ) -> Result<(), String> {
        let [_, copies @ ..] = row;
        let request = self.request_snapshot()?;
        let previous = self.receive_snapshot(request, Instant::now() + REQUEST_TIMEOUT)?;
        if let Err(error) = Self::restore_all([Some(self)], &state) {
            let rollback = Self::restore_all([Some(self)], &previous).or_else(|failure| {
                if self.instance.status() != vst_audio::Status::Failed {
                    return Err(failure);
                }
                self.instance
                    .controller()
                    .request(Command::Recover { use_previous: false })
                    .map_err(|e| e.to_string())
                    .and_then(|id| self.wait_for_state_change(id, Instant::now() + REQUEST_TIMEOUT))
                    .map(|_| ())
            });
            self.store_state(Cow::Owned(previous));
            rollback.map_err(|restore| {
                format!("{error}; could not restore the previous preset: {restore}")
            })?;
            return Err(error);
        }
        for copy in copies.into_iter().flatten() {
            copy.changed_state.take();
        }
        if let Err(error) = Self::restore_all(copies, &state) {
            let rollback = Self::restore_all(row, &previous);
            self.store_state(Cow::Owned(previous));
            rollback.map_err(|restore| {
                format!("{error}; could not restore the previous preset: {restore}")
            })?;
            self.changed_state.take();
            return Err(error);
        }
        if self.store_state(Cow::Owned(state)).is_some() {
            self.store_state(Cow::Owned(previous));
        }
        self.changed_state.take();
        Ok(())
    }

    fn restore_all<const N: usize>(
        workers: [Option<&Self>; N],
        state: &[u8],
    ) -> Result<(), String> {
        let pending = workers.map(|slot| {
            slot.map(|worker| {
                let request =
                    worker.instance.controller().request(Command::RestoreState(state.to_vec()));
                (worker, request)
            })
        });
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        let mut result = Ok(());
        for (worker, request) in pending.into_iter().flatten() {
            let reply = request
                .map_err(|error| error.to_string())
                .and_then(|id| worker.wait_for_state_change(id, deadline))
                .map(|_| ());
            result = result.and(reply);
        }
        result
    }

    pub fn sync_replica(
        &mut self,
        state: Option<Vec<u8>>,
        next: &mut Instant,
    ) -> Result<(), String> {
        if let Some(bytes) = state {
            *self.changed_state.get_mut() = Some(bytes);
        }
        let mut result = Ok(());
        if let Some(id) = self.pending_state.get() {
            let deadline = self.last_request + REQUEST_TIMEOUT;
            let Some(reply) = poll_reply(id, deadline, || self.instance.try_next_event()) else {
                if self.changed_state.get_mut().is_some() {
                    let now = Instant::now();
                    let delay = if now < self.last_request + REPLICA_INTERVAL * 2 {
                        STATE_REPLY_DELAY
                    } else {
                        REPLICA_INTERVAL
                    };
                    *next = (*next).min(now + delay).min(deadline);
                }
                return Ok(());
            };
            self.pending_state.set(None);
            result = reply.map(|_| ());
        }
        if let Some(bytes) = self.changed_state.get_mut().take() {
            let id = self
                .instance
                .controller()
                .request(Command::RestoreState(bytes))
                .map_err(|e| e.to_string())?;
            self.pending_state.set(Some(id));
            self.last_request = Instant::now();
        }
        result
    }

    fn wait_for_state_change(
        &self,
        id: vst_audio::RequestId,
        deadline: Instant,
    ) -> Result<HostEvent, String> {
        self.pending_state.set(None);
        wait_until(id, deadline, || self.instance.try_next_event())
    }

    pub fn begin_snapshot(&self) -> impl FnOnce() -> Result<Vec<u8>, String> + '_ {
        let request = self.request_snapshot();
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        move || self.finish_snapshot(request?, deadline)
    }

    pub fn snapshot_state(&self) -> Result<Vec<u8>, String> {
        self.begin_snapshot()()
    }

    fn request_snapshot(&self) -> Result<vst_audio::RequestId, String> {
        self.instance.controller().request(Command::SaveState).map_err(|e| e.to_string())
    }

    fn finish_snapshot(
        &self,
        request: vst_audio::RequestId,
        deadline: Instant,
    ) -> Result<Vec<u8>, String> {
        let bytes = self.receive_snapshot(request, deadline)?;
        self.store_state(Cow::Borrowed(&bytes));
        Ok(bytes)
    }

    fn receive_snapshot(
        &self,
        request: vst_audio::RequestId,
        deadline: Instant,
    ) -> Result<Vec<u8>, String> {
        let HostEvent::State { bytes, .. } = self.wait_for_state_change(request, deadline)? else {
            return Err("The VST worker did not return plugin state".into());
        };
        Ok(bytes)
    }

    pub fn snapshots<'a>(
        workers: impl Iterator<Item = &'a Self>,
    ) -> impl Iterator<Item = (&'a Self, Result<Vec<u8>, String>)> {
        let pending: Vec<_> = workers.map(|worker| (worker, worker.request_snapshot())).collect();
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        pending.into_iter().map(move |(worker, request)| {
            (worker, request.and_then(|id| worker.finish_snapshot(id, deadline)))
        })
    }

    pub fn export_wave_link(
        &self,
        state: &[u8],
        active: [bool; crate::driver_mix::Bus::ALL.len()],
    ) -> Result<crate::legacy_effects::ExportedEffect, String> {
        if state.len() > MAX_STATE {
            return Err("The VST state exceeds 1 MiB".into());
        }
        let (id, settings) = if let Some(id) = self.info.class_id {
            (crate::legacy_effects::vst3_id(id), crate::legacy_effects::encode_vst3_state(state)?)
        } else {
            let id = u32::from_be_bytes(self.class.id[4..8].try_into().unwrap());
            if &self.class.id[..4] != b"VST2" || id == 0 {
                return Err("This VST2 effect has no portable plug-in ID".into());
            }
            let path = self.info.snapshot().path.clone();
            (id, export_vst2_bank(&path, id, state)?)
        };
        crate::legacy_effects::ExportedEffect::new(
            id,
            &self.class,
            &settings,
            if self.info.enabled {
                std::array::from_fn(|bus| active[bus] && self.info.mixes[bus])
            } else {
                [false; crate::driver_mix::Bus::ALL.len()]
            },
            self.info.legacy_id.as_deref(),
        )
    }

    fn store_state(&self, bytes: Cow<'_, [u8]>) -> Option<String> {
        if bytes.len() > MAX_STATE {
            return Some(format!(
                "{}: saved state ({:.1} MiB) exceeds the 1 MiB limit and was not persisted",
                self.info.name,
                bytes.len() as f64 / (1024.0 * 1024.0)
            ));
        }
        let state = STANDARD.encode(&bytes);
        let previous = self.info.snapshot().state.clone();
        if previous.as_deref() != Some(&state) {
            self.info.snapshot().state = Some(Arc::new(state));
            self.changed_state.replace(Some(bytes.into_owned()));
        }
        None
    }

    pub fn update_state(
        &mut self,
        sync: Option<&mut Instant>,
    ) -> (Option<Vec<u8>>, Option<String>) {
        let mut warning = None;
        while let Some(event) = self.instance.try_next_event() {
            match event {
                HostEvent::State { request, bytes } => {
                    if request.is_some() && request != self.pending_state.get() {
                        continue;
                    }
                    if request.is_some() {
                        self.pending_state.set(None);
                    }
                    if let Some(msg) = self.store_state(Cow::Owned(bytes)) {
                        warning = Some(msg);
                    }
                }
                HostEvent::RequestFailed { request, .. }
                    if Some(request) == self.pending_state.get() =>
                {
                    self.pending_state.set(None);
                }
                HostEvent::NotificationsLost | HostEvent::Recovered { .. } => {
                    self.pending_state.set(None);
                    self.dirty = true;
                }
                HostEvent::ParameterEdited { .. }
                | HostEvent::ParametersChanged
                | HostEvent::EditorClosed => {
                    self.dirty = true;
                }
                _ => {}
            }
        }
        if self.dirty || sync.is_some() || self.pending_state.get().is_some() {
            self.request_state(Instant::now(), sync);
        }
        (self.changed_state.take(), warning)
    }

    fn request_state(&mut self, now: Instant, sync: Option<&mut Instant>) {
        if now >= self.last_request + REQUEST_TIMEOUT {
            self.pending_state.set(None);
        }
        let interval = if sync.is_some() { REPLICA_INTERVAL } else { STATE_INTERVAL };
        if self.dirty
            && self.pending_state.get().is_none()
            && now >= self.last_request + interval
            && let Ok(id) = self.request_snapshot()
        {
            self.pending_state.set(Some(id));
            self.last_request = now;
            self.dirty = false;
        }
        if let Some(next) = sync {
            let pending = self.pending_state.get().is_some();
            for delay in [STATE_REPLY_DELAY, STATE_REPLY_DELAY * 2, REPLICA_INTERVAL] {
                let due = self.last_request + delay;
                if now < due && (pending || delay == REPLICA_INTERVAL) {
                    *next = (*next).min(due);
                    break;
                }
            }
        }
    }
}

impl EffectInfo {
    pub fn open_replica(
        &self,
        saved: SavedEffect,
        state: &[u8],
        rate: u32,
        frames: u32,
    ) -> Result<(LiveEffect, EffectWorker), String> {
        if state.len() > MAX_STATE {
            return Err("The VST state exceeds 1 MiB".into());
        }
        let mut saved = saved;
        saved.state = self.snapshot().state.clone();
        let (mut audio, worker) = LiveEffect::open_with_state(saved, rate, frames, Some(state))?;
        audio.processed = self.processed.clone();
        Ok((audio, worker))
    }
}

const MAX_PLANES: usize = 16;

pub struct LiveEffect {
    audio: AudioEndpoint,
    silence: Vec<f32>,
    output: Vec<Vec<f32>>,
    inputs: usize,
    processed: Arc<AtomicU32>,
}

impl LiveEffect {
    pub fn open(
        saved: SavedEffect,
        rate: u32,
        frames: u32,
    ) -> Result<(Self, EffectWorker), String> {
        let state = saved.decode()?;
        Self::open_with_state(saved, rate, frames, state.as_deref())
    }

    fn open_with_state(
        mut saved: SavedEffect,
        rate: u32,
        frames: u32,
        state: Option<&[u8]>,
    ) -> Result<(Self, EffectWorker), String> {
        // A 10 ms WASAPI packet produces up to four adjacent 128-frame
        // callbacks. Give the worker time to consume the whole burst.
        let universal = std::env::var_os("OW_UNIVERSAL").is_some()
            || std::env::var_os("OW_REALTIME_REPLAY").is_some();
        let callback = if universal && frames == 128 {
            std::env::var("OW_REPLAY_DEPTH")
                .ok()
                .and_then(|v| v.parse::<u32>().ok())
                .filter(|_| std::env::var_os("OW_REALTIME_REPLAY").is_some())
                .unwrap_or(5)
                .clamp(1, 10)
                * frames
        } else {
            frames
        };
        let mut config = Configuration {
            sample_rate: rate,
            quantum: frames,
            max_callback_frames: Some(callback),
            fallback: if universal { Fallback::Silence } else { Fallback::DelayedInput },
            recovery: vst_audio::RecoveryPolicy::Watch,
            sandbox: current_sandbox(),
            ..Configuration::default()
        };
        saved.path = local_path(&saved.path);
        let (mut instance, mut class, _, mut class_id) = load(&saved.path, &config, state)?;
        let mut audio = instance.take_audio().ok_or("The VST worker supplied no audio endpoint")?;
        let plugin_latency = audio.latency_frames().saturating_sub((callback + frames) as usize);
        if plugin_latency > frames as usize && frames < 512 {
            drop(audio);
            drop(instance);
            config.quantum = 512;
            config.max_callback_frames = Some(512);
            (instance, class, _, class_id) = load(&saved.path, &config, state)?;
            audio = instance.take_audio().ok_or("The VST worker supplied no audio endpoint")?;
        }
        let geometry = audio.geometry();
        let inputs = geometry.input_channels as usize;
        let outputs = geometry.output_channels as usize;
        if !(1..=MAX_PLANES).contains(&inputs) || !(1..=MAX_PLANES).contains(&outputs) {
            return Err("The selected effect has an unsupported channel layout".into());
        }
        let frames = frames as usize;
        let processed = Arc::new(AtomicU32::new(0));
        let processor = Self {
            audio,
            inputs,
            silence: if inputs > 2 { vec![0.0; frames] } else { Vec::new() },
            output: vec![vec![0.0; frames]; outputs],
            processed: processed.clone(),
        };
        Ok((
            processor,
            EffectWorker {
                instance,
                info: EffectInfo {
                    name: saved.alias.clone().unwrap_or_else(|| class.name.clone()),
                    id: saved.id,
                    enabled: saved.enabled,
                    mixes: saved.mixes,
                    class_id,
                    legacy_id: saved.legacy_id.clone(),
                    processed,
                    saved: Arc::new(Mutex::new(saved)),
                },
                class,
                dirty: true,
                last_request: Instant::now(),
                pending_state: Cell::new(None),
                changed_state: RefCell::default(),
            },
        ))
    }

    pub fn process(&mut self, stereo: [&[f32]; 2]) -> [&[f32]; 2] {
        let input: [&[f32]; MAX_PLANES] =
            std::array::from_fn(|index| stereo.get(index).copied().unwrap_or(&self.silence));
        let outputs = self.output.len();
        let mut planes = self.output.iter_mut().map(Vec::as_mut_slice);
        let mut output: [&mut [f32]; MAX_PLANES] =
            std::array::from_fn(|_| planes.next().unwrap_or(&mut []));
        if self.audio.process(&input[..self.inputs], &mut output[..outputs])
            == AudioStatus::Processed
        {
            self.processed.fetch_add(1, Ordering::Relaxed);
        }
        for plane in &mut self.output {
            for sample in plane.iter_mut() {
                *sample = if sample.is_finite() { sample.clamp(-2.0, 2.0) } else { 0.0 };
            }
        }
        self.output()
    }

    pub fn output(&self) -> [&[f32]; 2] {
        [&self.output[0], &self.output[usize::from(self.output.len() > 1)]]
    }
}

pub fn probe(path: &Path) -> Result<(), String> {
    let config = Configuration {
        sample_rate: RATE,
        offline: true,
        sandbox: current_sandbox(),
        ..Configuration::default()
    };
    let (mut instance, class, format, _) = load(path, &config, None)?;
    let mut blocks =
        instance.take_blocks().ok_or("The VST worker could not supply an audio endpoint")?;
    let geometry = blocks.geometry();
    let mut wave: Vec<_> = (0..FRAMES)
        .map(|i| {
            let phase = std::f32::consts::TAU * 1_000.0 * i as f32 / RATE as f32;
            [0.1 * phase.sin(); 2]
        })
        .collect();
    render(&mut blocks, &mut wave, || true)?;
    let peak = wave.into_iter().flatten().map(f32::abs).fold(0.0, f32::max);
    println!(
        "{} ({:?}): {} in / {} out, rendered {FRAMES} frames, peak {peak:.4}",
        class.name, format, geometry.input_channels, geometry.output_channels
    );
    Ok(())
}

// normalized values only, the protocol carries no display text
pub fn dump_parameters(saved: &SavedEffect) -> Result<Vec<(u32, String, String, f64)>, String> {
    let config = Configuration {
        offline: true,
        sandbox: current_sandbox(),
        ..Configuration::default()
    };
    let state = saved.decode()?;
    let (instance, _, _, _) = load(&saved.path, &config, state.as_deref())?;
    let mut out = Vec::new();
    let mut start = 0;
    loop {
        let request = instance
            .controller()
            .request(Command::ListParameters { start, count: 32 })
            .map_err(|error| error.to_string())?;
        let HostEvent::Parameters { total, entries, .. } = wait(&instance, request)? else {
            return Err("The VST worker did not report its parameters".into());
        };
        let got = entries.len() as u32;
        out.extend(entries.into_iter().map(|p| (p.id, p.name, p.unit, p.value)));
        start += got;
        if got == 0 || start >= total {
            break;
        }
    }
    Ok(out)
}

pub fn render_preview(
    saved: &SavedEffect,
    stereo: &mut [[f32; 2]],
    sample_rate: u32,
    current: impl Fn() -> bool,
) -> Result<(), String> {
    let config = Configuration {
        sample_rate,
        quantum: 512,
        offline: true,
        sandbox: current_sandbox(),
        ..Configuration::default()
    };
    let state = saved.decode()?;
    let (mut instance, _, _, _) = load(&saved.path, &config, state.as_deref())?;
    let mut blocks = instance.take_blocks().ok_or("The VST worker supplied no audio endpoint")?;
    render(&mut blocks, stereo, current)
}

fn render(
    blocks: &mut BlockEndpoint,
    stereo: &mut [[f32; 2]],
    current: impl Fn() -> bool,
) -> Result<(), String> {
    let geometry = blocks.geometry();
    render_blocks(
        stereo,
        geometry.max_frames as usize,
        geometry.input_channels as usize,
        geometry.output_channels as usize,
        current,
        |input, output| {
            let status = blocks
                .process_wait(input, output, Duration::from_secs(2))
                .map_err(|error| format!("VST render failed: {error}"))?;
            Ok((status, blocks.latency_frames()))
        },
    )
}

fn render_blocks(
    stereo: &mut [[f32; 2]],
    quantum: usize,
    inputs: usize,
    outputs: usize,
    current: impl Fn() -> bool,
    mut process: impl FnMut(&[f32], &mut [f32]) -> Result<(Rendered, usize), String>,
) -> Result<(), String> {
    if quantum == 0 || !(1..=MAX_PLANES).contains(&inputs) || !(1..=MAX_PLANES).contains(&outputs) {
        return Err("The selected effect has an unsupported channel layout".into());
    }
    let mut input = vec![0.0; quantum * inputs];
    let mut output = vec![0.0; quantum * outputs];
    let (mut read, mut written, mut skip) = (0, 0, 0);
    while written < stereo.len() && current() {
        let count = quantum.min(stereo.len() - read);
        for (side, plane) in input.chunks_exact_mut(quantum).take(2).enumerate() {
            for (sample, frame) in plane.iter_mut().zip(&stereo[read..read + count]) {
                *sample = frame[side];
            }
            plane[count..].fill(0.0);
        }
        let (status, latency) = process(&input, &mut output)?;
        if read == 0 {
            skip = latency;
        }
        read += count;
        let trim = skip.min(quantum);
        skip -= trim;
        if trim == quantum {
            continue;
        }
        if status != Rendered::Delivered {
            return Err("The VST worker did not deliver the expected block".into());
        }
        let count = (quantum - trim).min(stereo.len() - written);
        if output
            .chunks_exact(quantum)
            .any(|plane| plane[trim..trim + count].iter().any(|sample| !sample.is_finite()))
        {
            return Err("The plugin returned a non-finite audio sample".into());
        }
        let right = if outputs > 1 { quantum } else { 0 };
        for (i, frame) in stereo[written..written + count].iter_mut().enumerate() {
            *frame = [output[trim + i], output[right + trim + i]];
        }
        written += count;
    }
    Ok(())
}

fn wait(instance: &Instance, id: vst_audio::RequestId) -> Result<HostEvent, String> {
    wait_until(id, Instant::now() + REQUEST_TIMEOUT, || instance.try_next_event())
}

fn poll_reply(
    id: vst_audio::RequestId,
    deadline: Instant,
    mut next: impl FnMut() -> Option<HostEvent>,
) -> Option<Result<HostEvent, String>> {
    while let Some(event) = next() {
        match event {
            HostEvent::Completed { request }
            | HostEvent::Parameters { request, .. }
            | HostEvent::State { request: Some(request), .. }
                if request == id =>
            {
                return Some(Ok(event));
            }
            HostEvent::RequestFailed { request, reason } if request == id => {
                return Some(Err(reason));
            }
            _ => {}
        }
    }
    (Instant::now() >= deadline).then(|| Err("The VST worker did not answer in time".into()))
}

fn wait_until(
    id: vst_audio::RequestId,
    deadline: Instant,
    mut next: impl FnMut() -> Option<HostEvent>,
) -> Result<HostEvent, String> {
    let quick = Instant::now() + STATE_REPLY_DELAY;
    loop {
        if let Some(result) = poll_reply(id, deadline, &mut next) {
            return result;
        }
        let now = Instant::now();
        let delay = Duration::from_millis(if now < quick { 1 } else { 10 });
        std::thread::sleep(delay.min(deadline.saturating_duration_since(now)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preset_wait_drains_queued_replies_at_the_shared_deadline() {
        use vst_audio::RequestId;
        let deadline = Instant::now();
        let id = RequestId(2);
        let mut events = [
            HostEvent::RequestFailed { request: RequestId(1), reason: "stale".into() },
            HostEvent::Completed { request: id },
        ]
        .into_iter();
        assert!(matches!(
            wait_until(id, deadline, || events.next()),
            Ok(HostEvent::Completed { .. })
        ));
        assert_eq!(
            wait_until(id, deadline, || None).unwrap_err(),
            "The VST worker did not answer in time"
        );
        let failed = HostEvent::RequestFailed { request: id, reason: "invalid preset".into() };
        assert_eq!(
            wait_until(id, deadline, || Some(failed.clone())).unwrap_err(),
            "invalid preset"
        );
    }

    #[test]
    fn restore_validates_each_path_against_one_local_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let plugin = dir.path().join("fx.vst3");
        let other = dir.path().join("other.dll");
        let validator = EffectValidator::default();
        assert!(validator.validate(Path::new(r"\\server\share\fx.dll")).is_err());
        assert!(validator.validate(Path::new(r"\\?\UNC\server\share\fx.dll")).is_err());
        assert!(validator.validate(Path::new("relative.dll")).is_err());
        assert!(validator.validate(&plugin).is_err());
        assert!(validator.0.get().is_none());
        std::fs::write(&plugin, []).unwrap();
        std::fs::write(&other, []).unwrap();
        let canonical = plugin.canonicalize().unwrap();
        validator.0.set(HashSet::from([canonical.clone()])).unwrap();
        validator.validate(&plugin).unwrap();
        validator.validate(&canonical).unwrap();
        assert!(validator.validate(&other).is_err());
        std::fs::remove_file(&plugin).unwrap();
        assert!(validator.validate(&plugin).is_err());
    }

    #[test]
    fn preview_trims_pipeline_and_partial_plugin_delay_once() {
        let mut audio: Vec<_> = (1..=11).map(|i| [i as f32, -(i as f32)]).collect();
        let original = audio.clone();
        let mut fifo = std::collections::VecDeque::from([[0.0; 2]; 2]);
        let mut calls = 0;
        render_blocks(
            &mut audio,
            4,
            3,
            2,
            || true,
            |input, output| {
                assert_eq!(input.len(), 12);
                assert_eq!(output.len(), 8);
                assert_eq!(&input[8..], &[0.0; 4]);
                for i in 0..4 {
                    fifo.push_back([input[i], input[4 + i]]);
                }
                calls += 1;
                if calls == 1 {
                    return Ok((Rendered::Priming, 6));
                }
                for i in 0..4 {
                    let [left, right] = fifo.pop_front().unwrap();
                    output[i] = left;
                    output[4 + i] = right;
                }
                Ok((Rendered::Delivered, 6))
            },
        )
        .unwrap();
        assert_eq!(calls, 5);
        assert_eq!(audio, original);
        assert!(fifo.iter().all(|frame| *frame == [0.0; 2]));
    }

    #[test]
    fn cancelled_mono_preview_stops_before_the_next_block() {
        let current = std::cell::Cell::new(true);
        let mut audio = [[0.25, 0.75]; 9];
        render_blocks(
            &mut audio,
            4,
            1,
            1,
            || current.get(),
            |input, output| {
                assert!(current.replace(false));
                output.copy_from_slice(input);
                Ok((Rendered::Delivered, 0))
            },
        )
        .unwrap();
        assert_eq!(audio[..4], [[0.25; 2]; 4]);
        assert_eq!(audio[4..], [[0.25, 0.75]; 5]);
    }

    #[test]
    fn preview_rejects_nonfinite_plugin_output() {
        let mut audio = [[0.0; 2]; 2];
        let result = render_blocks(
            &mut audio,
            4,
            2,
            2,
            || true,
            |_, output| {
                output[5] = f32::NAN;
                Ok((Rendered::Delivered, 0))
            },
        );
        assert!(result.unwrap_err().contains("non-finite"));
    }

    #[test]
    fn rack_comparison_uses_live_routing_and_latest_plugin_state() {
        let saved = SavedEffect::from_path("test.vst3".into());
        let mut info = EffectInfo {
            name: "test".into(),
            id: saved.id,
            enabled: saved.enabled,
            mixes: saved.mixes,
            class_id: None,
            legacy_id: None,
            processed: Arc::default(),
            saved: Arc::new(Mutex::new(saved.clone())),
        };
        assert!(info.matches_saved(&saved));
        info.enabled = false;
        assert!(!info.matches_saved(&saved));
        let saved = info.saved();
        info.mixes[0] = false;
        assert!(!info.matches_saved(&saved));
        let saved = info.saved();
        info.snapshot().state = Some(Arc::new("YWJj".into()));
        assert!(!info.matches_saved(&saved));
        assert!(info.matches_saved(&info.saved()));
        let before = info.saved();
        info.snapshot().alias = Some("Lead vocal".into());
        assert!(!info.matches_saved(&before));
        let restored: SavedEffect =
            serde_json::from_slice(&serde_json::to_vec(&info.saved()).unwrap()).unwrap();
        assert_eq!(restored.alias.as_deref(), Some("Lead vocal"));
        assert!(info.matches_saved(&restored));
    }

    #[test]
    fn cloned_effects_share_state_without_changing_json() {
        let effect =
            SavedEffect::from_legacy("test.vst3".into(), Some(b"abc"), "test".into(), all_mixes());
        let copy = effect.clone();
        assert!(Arc::ptr_eq(effect.state.as_ref().unwrap(), copy.state.as_ref().unwrap()));
        let json = serde_json::to_value(copy).unwrap();
        assert_eq!(json["state"], "YWJj");
        let restored: SavedEffect = serde_json::from_value(json).unwrap();
        assert_eq!(restored.decode().unwrap().unwrap(), b"abc");
    }

    #[test]
    fn scan_key_tracks_bundle_binary_and_sandbox() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let bundle = dir.path().join("test.vst3");
        let native = bundle.join(VST3_NATIVE);
        std::fs::create_dir_all(&native)?;
        assert!(scan_key(&bundle, false).is_none());
        let binary = native.join("test.vst3");
        std::fs::write(&binary, b"one")?;
        let slot = |sandbox| scan_slot(scan_key(&bundle, sandbox).unwrap());
        let first = slot(false);
        assert!(Arc::ptr_eq(&first, &slot(false)));
        assert!(!Arc::ptr_eq(&first, &slot(true)));
        assert!(first.set(Err("scan failed".into())).is_ok());
        let retry = slot(false);
        assert!(!Arc::ptr_eq(&first, &retry));
        std::fs::write(binary, b"replacement")?;
        assert!(!Arc::ptr_eq(&retry, &slot(false)));
        Ok(())
    }

    #[test]
    #[ignore = "requires an installed chunk-based VST2 effect"]
    fn restores_wave_link_vst2_bank() -> Result<(), String> {
        let plugin = std::env::var_os("OPENWAVE_TEST_VST").ok_or("Missing test VST2")?;
        let path = Path::new(&plugin);
        let config = Configuration { offline: true, ..Default::default() };
        let host = Host::new(worker_path()?);
        let class = host.scan(&effect(path)?).map_err(|error| error.to_string())?[0].id;
        if &class[..4] != b"VST2" {
            return Err("The test plugin is not VST2".into());
        }
        let id = u32::from_be_bytes(class[4..8].try_into().unwrap());
        let save = |instance: &Instance| -> Result<Vec<u8>, String> {
            let id = instance
                .controller()
                .request(Command::SaveState)
                .map_err(|error| error.to_string())?;
            let HostEvent::State { bytes, .. } = wait(instance, id)? else {
                return Err("The VST worker supplied no state".into());
            };
            Ok(bytes)
        };
        let (source, _, _, _) = load(path, &config, None)?;
        let state = save(&source)?;
        if state.is_empty() {
            return Err("The test plugin supplied no state bytes".into());
        }
        let mut bank = vec![0; 160];
        bank[..4].copy_from_slice(b"CcnK");
        bank[8..12].copy_from_slice(b"FBCh");
        bank[16..20].copy_from_slice(&id.to_be_bytes());
        bank[156..160].copy_from_slice(&(state.len() as u32).to_be_bytes());
        bank.extend_from_slice(&state);
        let loaded = crate::legacy_effects::decode_vst2_bank(&bank, id)?;
        let (restored, _, _, _) = load(path, &config, Some(&loaded))?;
        assert_eq!(save(&restored)?, state);
        Ok(())
    }

    fn check_snapshot_requests(primary: &mut EffectWorker) -> Result<Vec<u8>, String> {
        let start = Instant::now() - REPLICA_INTERVAL;
        primary.last_request = start;
        let mut next = start + Duration::from_millis(100);
        primary.request_state(start, Some(&mut next));
        assert_eq!(next, start + REPLICA_INTERVAL);
        primary.request_state(next, None);
        assert!(primary.dirty);
        let mut check = next + Duration::from_millis(100);
        primary.request_state(next, Some(&mut check));
        assert_eq!(check, next + STATE_REPLY_DELAY);
        assert!(!primary.dirty);
        let mut interrupted = next + Duration::from_millis(100);
        primary.request_state(next + Duration::from_millis(5), Some(&mut interrupted));
        assert_eq!(interrupted, check);
        let mut delayed = next + Duration::from_millis(100);
        primary.request_state(check, Some(&mut delayed));
        assert_eq!(delayed, check + STATE_REPLY_DELAY);
        let mut wake = check;
        let snapshot = loop {
            std::thread::sleep(wake.saturating_duration_since(Instant::now()));
            let idle = Instant::now() + Duration::from_millis(100);
            wake = idle;
            let (state, warning) = primary.update_state(Some(&mut wake));
            assert!(warning.is_none());
            if let Some(state) = state {
                assert!(wake == next + REPLICA_INTERVAL || wake == idle);
                assert!(primary.pending_state.get().is_none());
                break state;
            }
            assert!(next.elapsed() < Duration::from_secs(3));
        };
        let mut follow_up = next + Duration::from_millis(100);
        primary.request_state(check, Some(&mut follow_up));
        assert_eq!(follow_up, next + REPLICA_INTERVAL);
        let mut idle = follow_up + Duration::from_millis(100);
        primary.request_state(follow_up, Some(&mut idle));
        assert_eq!(idle, follow_up + Duration::from_millis(100));
        assert!(primary.pending_state.get().is_none());
        primary.dirty = true;
        primary.request_state(next + REPLICA_INTERVAL, Some(&mut wake));
        let pending = primary.pending_state.get().unwrap();
        primary.dirty = true;
        primary.request_state(next + REPLICA_INTERVAL * 2, Some(&mut wake));
        assert_eq!(primary.pending_state.get(), Some(pending));
        assert!(primary.dirty);
        primary.request_state(next + REPLICA_INTERVAL + REQUEST_TIMEOUT, Some(&mut wake));
        assert_ne!(primary.pending_state.get().unwrap(), pending);
        assert!(!primary.dirty);
        assert_eq!(primary.snapshot_state()?, snapshot);
        assert!(primary.pending_state.get().is_none());
        Ok(snapshot)
    }

    fn check_rack_edits(path: &Path, snapshot: &[u8], edited: &[u8]) -> Result<(), String> {
        use crate::effect_rack::tests::commit_preallocated;
        use crate::effect_rack::{Rack, RackAudio};
        let mut rack = Rack::default();
        let mut output = RackAudio::default();
        let pair = [snapshot, edited].map(|bytes| {
            SavedEffect::from_legacy(path.to_owned(), Some(bytes), "test".into(), all_mixes())
        });
        let pending = rack.prepare(RackCommand::Import(pair.into(), true), RATE, 128)?.unwrap();
        commit_preallocated(pending, &mut output, &mut rack);
        let info = rack.info();
        assert_eq!(info.len(), 2);
        assert_ne!(info[0].id, info[1].id);
        for (effect, expected) in info.iter().zip([snapshot, edited]) {
            assert_eq!(effect.saved().decode()?.as_deref(), Some(expected));
        }
        let pending = rack.prepare_speech(true, RATE, 128)?.unwrap();
        commit_preallocated(pending, &mut output, &mut rack);
        assert!(rack.prepare_speech(true, RATE, 128)?.is_none());
        crate::effect_rack::tests::check_split(&rack, [snapshot, edited])?;
        let pending = rack.prepare_speech(false, RATE, 128)?.unwrap();
        commit_preallocated(pending, &mut output, &mut rack);
        assert!(rack.prepare_speech(false, RATE, 128)?.is_none());
        let id = info[0].id;
        rack.prepare(RackCommand::Rename(id, "  Lead  ".into()), RATE, 128)?;
        let (reply, rx) = std::sync::mpsc::channel();
        rack.prepare(RackCommand::Copy(id, reply), RATE, 128)?;
        let copy = rx.recv().unwrap()?;
        assert_eq!(copy.alias.as_deref(), Some("Lead"));
        assert_eq!(copy.id, 0);
        assert!(copy.legacy_id.is_none());
        assert_eq!(copy.decode()?.as_deref(), Some(snapshot));
        for command in [
            RackCommand::Move(id, 1),
            RackCommand::SetMix(id, Bus::Monitor, false),
            RackCommand::SetEnabled(id, false),
            RackCommand::Remove(info[1].id),
        ] {
            let pending = rack.prepare(command, RATE, 128)?.unwrap();
            commit_preallocated(pending, &mut output, &mut rack);
        }
        let remaining = rack.info();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, id);
        assert!(!remaining[0].enabled);
        assert!(!remaining[0].mixes[Bus::Monitor as usize]);
        assert!(Arc::ptr_eq(&remaining[0].processed, &info[0].processed));
        for command in [
            RackCommand::Move(id, 0),
            RackCommand::SetEnabled(id, false),
            RackCommand::SetMix(id, Bus::Stream, false),
            RackCommand::SetMix(id, Bus::MicrophoneFx, false),
            RackCommand::SetEnabled(id, true),
            RackCommand::Import(vec![], false),
        ] {
            assert!(rack.prepare(command, RATE, 128)?.is_none());
        }
        let saved = rack.info()[0].saved();
        assert!(saved.enabled);
        assert_eq!(saved.mixes, [false; 3]);
        assert!(!output.is_active());
        let enable = || RackCommand::SetMix(id, Bus::Monitor, true);
        let pending = rack.prepare(enable(), RATE, 128)?.unwrap();
        commit_preallocated(pending, &mut output, &mut rack);
        assert!(output.is_active());
        assert!(rack.prepare(enable(), RATE, 128)?.is_none());
        let pending = rack.prepare(RackCommand::Import(vec![], true), RATE, 128)?.unwrap();
        commit_preallocated(pending, &mut output, &mut rack);
        assert!(!output.is_active() && rack.info().is_empty());
        Ok(())
    }

    fn check_live_workers(path: &Path, state: &[u8]) -> Result<(), String> {
        let saved =
            SavedEffect::from_legacy(path.to_owned(), Some(state), "test".into(), all_mixes());
        let (mut audio, mut primary) = LiveEffect::open(saved.clone(), RATE, 128)?;
        assert!(audio.silence.is_empty());
        let snapshot = check_snapshot_requests(&mut primary)?;
        let (replica_audio, replica) = primary.info.open_replica(saved, &snapshot, RATE, 128)?;
        assert!(replica_audio.silence.is_empty());
        assert_eq!(replica.snapshot_state()?, snapshot);
        assert!(Arc::ptr_eq(
            primary.info.saved().state.as_ref().unwrap(),
            replica.info.saved().state.as_ref().unwrap(),
        ));
        let (_audio, second) =
            primary.info.open_replica(primary.info.saved(), &snapshot, RATE, 128)?;
        let row = [Some(&primary), Some(&second), Some(&replica)];
        for _ in 0..10 {
            assert_eq!(primary.snapshot_state()?, snapshot);
        }
        let mut edited = snapshot.clone();
        edited[224..228].copy_from_slice(&0.625f32.to_be_bytes());
        check_rack_edits(path, &snapshot, &edited)?;
        primary.apply_preset(row, edited.clone())?;
        assert_eq!(primary.info.saved().decode()?, Some(edited.clone()));
        assert!(primary.changed_state.take().is_none());
        for worker in row.iter().flatten() {
            assert_eq!(worker.snapshot_state()?, edited);
        }
        EffectWorker::restore_all([Some(&second)], &snapshot)?;
        let serial = row
            .into_iter()
            .flatten()
            .map(EffectWorker::snapshot_state)
            .collect::<Result<Vec<_>, _>>()?;
        assert_eq!(serial, [&edited, &snapshot, &edited].map(Clone::clone));
        let batch = EffectWorker::snapshots(row.into_iter().flatten()).collect::<Vec<_>>();
        assert_eq!(batch.len(), serial.len());
        for ((worker, state), expected) in batch.into_iter().zip(serial) {
            let state = state?;
            assert_eq!(state, expected);
            worker.export_wave_link(&state, all_mixes())?;
        }
        EffectWorker::restore_all([Some(&second)], &edited)?;
        let replica_pid = replica.instance.controller().worker_pid();
        for workers in [row, [Some(&primary), None, None]] {
            primary.info.snapshot().state = Some(Arc::new(STANDARD.encode(&snapshot)));
            let failure = primary.apply_preset(workers, vec![0]).unwrap_err();
            assert!(!failure.contains("could not restore"), "{failure}");
            assert_eq!(primary.info.saved().decode()?, Some(edited.clone()));
            let deadline = Instant::now() + REQUEST_TIMEOUT;
            loop {
                assert!(Instant::now() < deadline, "worker did not resume the previous audio");
                let [left, right] = audio.process([&[0.0; 128]; 2]);
                if primary.instance.status() == vst_audio::Status::Running
                    && left[127] == 0.5
                    && right[127] == 0.625
                {
                    break;
                }
                std::thread::sleep(Duration::from_millis(2));
            }
            assert_eq!(primary.snapshot_state()?, edited);
        }
        assert_eq!(replica.instance.controller().worker_pid(), replica_pid);
        assert_eq!(replica.snapshot_state()?, edited);
        assert_eq!(second.snapshot_state()?, edited);
        primary.apply_preset(row, snapshot.clone())?;
        for worker in row.into_iter().flatten() {
            assert_eq!(worker.snapshot_state()?, snapshot);
        }
        let (_extra_audio, mut extra) =
            primary.info.open_replica(primary.info.saved(), &snapshot, RATE, 128)?;
        extra.pending_state.set(Some(vst_audio::RequestId(u64::MAX)));
        extra.last_request = Instant::now();
        let idle = Instant::now() + Duration::from_millis(100);
        let mut next = idle;
        extra.sync_replica(None, &mut next)?;
        assert_eq!(next, idle);
        extra.sync_replica(Some(snapshot.clone()), &mut next)?;
        assert!(next <= Instant::now() + STATE_REPLY_DELAY);
        let scheduled = next;
        extra.sync_replica(Some(edited.clone()), &mut next)?;
        assert_eq!(next, scheduled);
        extra.last_request = Instant::now() - REPLICA_INTERVAL * 2;
        let before = Instant::now();
        next = before + Duration::from_millis(100);
        extra.sync_replica(None, &mut next)?;
        assert!((before + REPLICA_INTERVAL..=Instant::now() + REPLICA_INTERVAL).contains(&next));
        extra.last_request = Instant::now() - REQUEST_TIMEOUT;
        assert!(extra.sync_replica(None, &mut next).unwrap_err().contains("in time"));
        assert!(extra.pending_state.get().is_some());
        assert!(extra.changed_state.get_mut().is_none());
        let deadline = Instant::now() + REQUEST_TIMEOUT;
        while extra.pending_state.get().is_some() {
            assert!(Instant::now() < deadline, "replica state request stalled");
            std::thread::sleep(Duration::from_millis(1));
            extra.sync_replica(None, &mut next)?;
        }
        EffectWorker::restore_all([Some(&primary), Some(&replica)], &edited)?;
        assert_eq!(primary.snapshot_state()?, edited);
        assert_eq!(extra.snapshot_state()?, edited);
        EffectWorker::restore_all([Some(&extra)], &snapshot)?;
        assert_eq!(extra.snapshot_state()?, snapshot);
        crate::effect_rack::tests::sync_channels(
            [(primary, second), (extra, replica)],
            [&edited, &snapshot],
        )
    }

    #[test]
    #[ignore = "build both binaries before running this native VST2 worker test"]
    fn restores_all_programs_in_a_wave_link_vst2_parameter_bank() -> Result<(), String> {
        let dir = tempfile::tempdir().map_err(|error| error.to_string())?;
        let path = dir.path().join("bank-fixture.dll");
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/vst2_program_bank.rs");
        let compiled = std::process::Command::new("rustc")
            .args(["--edition=2024", "--crate-type=cdylib", "-o"])
            .arg(&path)
            .arg(fixture)
            .output()
            .map_err(|error| error.to_string())?;
        if !compiled.status.success() {
            return Err(String::from_utf8_lossy(&compiled.stderr).into_owned());
        }
        let id = u32::from_be_bytes(*b"Tbnk");
        let mut bank = vec![0; 156];
        bank[..4].copy_from_slice(b"CcnK");
        bank[8..12].copy_from_slice(b"FxBk");
        bank[12..16].copy_from_slice(&1u32.to_be_bytes());
        bank[16..20].copy_from_slice(&id.to_be_bytes());
        bank[24..28].copy_from_slice(&2u32.to_be_bytes());
        for (name, value) in [(b'A', 0.25f32), (b'B', 0.5)] {
            let mut program = [0; 60];
            program[..4].copy_from_slice(b"CcnK");
            program[8..12].copy_from_slice(b"FxCk");
            program[12..16].copy_from_slice(&1u32.to_be_bytes());
            program[16..20].copy_from_slice(&id.to_be_bytes());
            program[24..28].copy_from_slice(&1u32.to_be_bytes());
            program[28] = name;
            program[56..60].copy_from_slice(&value.to_be_bytes());
            bank.extend_from_slice(&program);
        }
        let config = Configuration { offline: true, ..Default::default() };
        let state = crate::legacy_effects::decode_vst2_bank(&bank, id)?;
        let scans = AtomicU32::new(0);
        let barrier = std::sync::Barrier::new(2);
        let cold_scan = || {
            let slot = scan_slot(scan_key(&path, false).unwrap());
            barrier.wait();
            slot.get_or_init(|| {
                scans.fetch_add(1, Ordering::Relaxed);
                let host = Host::new(worker_path()?);
                host.scan(&effect(&path)?)
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .next()
                    .ok_or_else(|| "missing fixture".into())
            })
            .as_ref()
            .map(|class| class.id)
            .map_err(Clone::clone)
        };
        std::thread::scope(|scope| -> Result<(), String> {
            let other = scope.spawn(cold_scan);
            assert_eq!(cold_scan()?, other.join().unwrap()?);
            Ok(())
        })?;
        assert_eq!(scans.load(Ordering::Relaxed), 1);
        let exported = export_vst2_bank(&path, id, &state)?;
        assert_eq!(crate::legacy_effects::decode_vst2_bank(&exported, id)?, state);
        assert!(export_vst2_bank(&path, id, b"invalid").is_err());
        check_live_workers(&path, &state)?;
        let (mut instance, _, _, _) = load(&path, &config, Some(&state))?;
        let mut blocks = instance.take_blocks().ok_or("Missing VST2 audio endpoint")?;
        let mut audio = vec![[0.0; 2]; 1031];
        render(&mut blocks, &mut audio, || true)?;
        assert_eq!(audio, vec![[0.5, 0.25]; 1031]);
        let request = |command| {
            instance
                .controller()
                .request(command)
                .map_err(|error| error.to_string())
                .and_then(|id| wait(&instance, id))
        };
        request(Command::SetParameter { id: 0, value: 0.75 })?;
        let HostEvent::State { bytes, .. } = request(Command::SaveState)? else {
            return Err("Missing VST2 bank snapshot".into());
        };
        assert_eq!(&bytes[8..12], &1i32.to_le_bytes());
        let (mut reopened, _, _, _) = load(&path, &config, Some(&bytes))?;
        let mut blocks = reopened.take_blocks().ok_or("Missing reopened VST2 audio endpoint")?;
        let mut audio = [[0.0; 2]; 8];
        render(&mut blocks, &mut audio, || true)?;
        assert_eq!(audio, [[0.75, 0.25]; 8]);
        assert!(load(&path, &config, Some(&bytes[..bytes.len() - 1])).is_err());
        let mut invalid = bytes;
        invalid[224..228].copy_from_slice(&f32::NAN.to_be_bytes());
        assert!(load(&path, &config, Some(&invalid)).is_err());
        Ok(())
    }

    #[test]
    #[ignore = "requires an installed VST3 and exported Wave Link component state"]
    fn restores_wave_link_component_state() -> Result<(), String> {
        let plugin = std::env::var_os("OPENWAVE_TEST_VST").ok_or("Missing test VST3")?;
        let state = std::env::var_os("OPENWAVE_TEST_WAVE_LINK_STATE")
            .ok_or("Missing Wave Link state fixture")?;
        let component = std::fs::read(state).map_err(|error| error.to_string())?;
        let state = crate::legacy_effects::decode_state(&STANDARD.encode(component))?;
        let config = Configuration { offline: true, ..Configuration::default() };
        let (instance, _, _, _) = load(Path::new(&plugin), &config, Some(&state))?;
        let request =
            instance.controller().request(Command::SaveState).map_err(|error| error.to_string())?;
        let HostEvent::State { bytes, .. } = wait(&instance, request)? else {
            return Err("The VST worker supplied no restored state".into());
        };
        let (restored, _) = vst_audio::state::decode(&bytes).map_err(|error| error.to_string())?;
        let (input, _) = vst_audio::state::decode(&state).map_err(|error| error.to_string())?;
        assert_eq!(restored, input, "the plugin should preserve the imported processor settings");
        Ok(())
    }

    #[test]
    #[ignore = "requires an installed VST and the openwave-vst-worker binary"]
    fn restores_an_edited_plugin_parameter() -> Result<(), String> {
        let path = std::env::var_os("OPENWAVE_TEST_VST")
            .ok_or("Set OPENWAVE_TEST_VST to a plugin path")?;
        let config = Configuration { offline: true, ..Configuration::default() };
        let path = PathBuf::from(path);
        let (instance, _, _, class) = load(&path, &config, None)?;
        let parameter = |instance: &Instance, id: Option<u32>| -> Result<(u32, f64), String> {
            let request = instance
                .controller()
                .request(Command::ListParameters { start: 0, count: 32 })
                .map_err(|error| error.to_string())?;
            let HostEvent::Parameters { entries, .. } = wait(instance, request)? else {
                return Err("The VST worker did not report its parameters".into());
            };
            entries
                .into_iter()
                .find(|parameter| match id {
                    Some(id) => parameter.id == id,
                    None => {
                        parameter.automatable
                            && !parameter.read_only
                            && parameter.steps.unwrap_or(0) == 0
                    }
                })
                .map(|parameter| (parameter.id, parameter.value))
                .ok_or("The VST worker exposed no matching test parameter".into())
        };
        let (id, current) = parameter(&instance, None)?;
        let value = if current < 0.5 { 0.75 } else { 0.25 };
        let command =
            |command| instance.controller().request(command).map_err(|error| error.to_string());
        wait(&instance, command(Command::SetParameter { id, value })?)?;
        let (_, edited) = parameter(&instance, Some(id))?;
        assert!((edited - current).abs() > 0.05);
        let HostEvent::State { bytes, .. } = wait(&instance, command(Command::SaveState)?)? else {
            return Err("The VST worker did not return plugin state".into());
        };
        drop(instance);
        let bytes = if let Some(class) = class {
            let dir = tempfile::tempdir().map_err(|error| error.to_string())?;
            let preset = dir.path().join("edited.vstpreset");
            crate::preset::vst3::write(&preset, class, &bytes)?;
            crate::preset::vst3::read(&preset, class)?
        } else {
            bytes
        };
        let saved = SavedEffect {
            path,
            state: Some(Arc::new(STANDARD.encode(bytes))),
            id: 0,
            enabled: true,
            mixes: all_mixes(),
            legacy_id: None,
            alias: None,
        };
        let encoded = serde_json::to_string(&saved).map_err(|error| error.to_string())?;
        let decoded: SavedEffect =
            serde_json::from_str(&encoded).map_err(|error| error.to_string())?;
        let (restored, _, _, _) = load(&decoded.path, &config, decoded.decode()?.as_deref())?;
        let (_, restored) = parameter(&restored, Some(id))?;
        assert!((restored - edited).abs() < 0.001);
        let recording: Vec<_> = (0..RATE / 2)
            .map(|frame| {
                let phase = std::f32::consts::TAU * 30.0 * frame as f32 / RATE as f32;
                [0.2 * phase.sin(); 2]
            })
            .collect();
        let dry = crate::sound_check::render_effects(
            std::slice::from_ref(&decoded),
            &recording,
            RATE,
            false,
            None,
            0.0,
            || true,
        )?;
        let filtered = crate::sound_check::render_effects(
            std::slice::from_ref(&decoded),
            &recording,
            RATE,
            true,
            None,
            0.0,
            || true,
        )?;
        assert_eq!(dry.len(), recording.len());
        assert_eq!(filtered.len(), recording.len());
        let energy = |buffer: &[[f32; 2]]| {
            buffer.iter().skip(2400).map(|[left, right]| left * left + right * right).sum::<f32>()
        };
        assert!(energy(&dry) > 0.0);
        let mut filter = crate::low_cut::LowCut::new(f64::from(RATE));
        let mut reference: Vec<_> =
            recording.iter().map(|frame| [filter.process(f64::from(frame[0])) as f32; 2]).collect();
        assert!(energy(&reference) < energy(&recording) * 0.15);
        render_preview(&decoded, &mut reference, RATE, || true)?;
        let error = reference
            .iter()
            .zip(&filtered)
            .flat_map(|(expected, actual)| expected.iter().zip(actual))
            .map(|(expected, actual)| (expected - actual).powi(2))
            .sum::<f32>();
        assert!(
            error < energy(&reference) * 0.001 + 1e-8,
            "Unexpected low-cut preview error: {error}"
        );
        Ok(())
    }
}

/// the audio half of a mic plugin, owned by the chain's audio thread
pub(crate) struct MicStage {
    endpoint: BlockEndpoint,
    input: Vec<f32>,
    output: Vec<f32>,
}

/// the control half: window, saved state, lifetime. dropping it ends the plugin's process
pub(crate) struct MicPlugin {
    instance: Instance,
    pub name: String,
    state: Option<Arc<String>>,
    dirty: bool,
    pending: Option<vst_audio::RequestId>,
    last_request: Instant,
}

impl MicStage {
    pub fn open(effect: &SavedEffect) -> Result<(Self, MicPlugin), String> {
        use crate::mic_chain::N;
        let config = Configuration {
            sample_rate: 48000,
            quantum: N as u32,
            sandbox: current_sandbox(),
            ..Default::default()
        };
        let (mut instance, class, _, _) =
            load(&local_path(effect.path()), &config, effect.decode()?.as_deref())?;
        let mut endpoint = instance.take_blocks().ok_or("Missing mic worker endpoint")?;
        endpoint.restart(1).map_err(|e| format!("{e:?}"))?;
        let g = endpoint.geometry();
        let (ins, outs) = (g.input_channels as usize, g.output_channels as usize);
        if g.max_frames as usize != N
            || !(1..=MAX_PLANES).contains(&ins)
            || !(1..=MAX_PLANES).contains(&outs)
        {
            return Err("This plugin does not work on a stereo mic".into());
        }
        let stage = Self { endpoint, input: vec![0.; N * ins], output: vec![0.; N * outs] };
        let plugin = MicPlugin {
            instance,
            name: class.name,
            // a new plugin has no state yet, ask for its defaults once
            dirty: effect.state.is_none(),
            state: effect.state.clone(),
            pending: None,
            last_request: Instant::now(),
        };
        Ok((stage, plugin))
    }

    /// moves when the user turns on linear phase or lookahead in the plugin's own window
    pub fn latency(&self) -> usize {
        self.endpoint.latency_frames()
    }

    /// for a stage that sat out of the chain, so its old block does not come out first
    pub fn rejoin(&mut self) {
        let _ = self.endpoint.restart(1);
    }

    pub fn process(&mut self, audio: &mut [[f32; 2]]) -> Result<(), ()> {
        use crate::mic_chain::N;
        for (ch, plane) in self.input.chunks_exact_mut(N).take(2).enumerate() {
            for (dst, s) in plane.iter_mut().zip(audio.iter()) {
                *dst = s[ch];
            }
        }
        let status = self
            .endpoint
            .process_wait(&self.input, &mut self.output, Duration::from_millis(40))
            .map_err(|_| ())?;
        if status == Rendered::Priming {
            audio.fill([0.; 2]);
            return Ok(());
        }
        let right = if self.output.len() > N { N } else { 0 };
        for (i, s) in audio.iter_mut().enumerate() {
            *s = [self.output[i], self.output[right + i]];
            if !s.iter().all(|v| v.is_finite()) {
                return Err(());
            }
        }
        Ok(())
    }
}

impl MicPlugin {
    pub fn pid(&self) -> u32 {
        self.instance.controller().worker_pid()
    }

    pub fn open_window(&self, auto_scale: bool) -> Result<(), String> {
        let scaling = if auto_scale {
            vst_audio::EditorScaling::Auto
        } else {
            vst_audio::EditorScaling::Off
        };
        self.instance
            .controller()
            .request(Command::OpenEditorWith { parent: None, scaling })
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// drains events, hands back the state when an edit in the plugin's window changed it. the
    /// error is a request the plugin turned down, or a state too big to keep
    pub fn poll(&mut self) -> (Option<Arc<String>>, Option<String>) {
        let (mut changed, mut error) = (None, None);
        while let Some(event) = self.instance.try_next_event() {
            match event {
                HostEvent::State { request, bytes } => {
                    if request.is_some() && request != self.pending {
                        continue;
                    }
                    self.pending = None;
                    if bytes.len() > MAX_STATE {
                        error = Some("Its settings are over 1 MB and were not saved".into());
                        continue;
                    }
                    let state = Arc::new(STANDARD.encode(bytes));
                    if self.state.as_ref() != Some(&state) {
                        self.state = Some(state.clone());
                        changed = Some(state);
                    }
                }
                HostEvent::RequestFailed { request, reason } => {
                    if Some(request) == self.pending {
                        self.pending = None;
                    } else {
                        error = Some(reason);
                    }
                }
                HostEvent::NotificationsLost => {
                    self.pending = None;
                    self.dirty = true;
                }
                HostEvent::ParameterEdited { .. }
                | HostEvent::ParametersChanged
                | HostEvent::EditorClosed => self.dirty = true,
                _ => {}
            }
        }
        let now = Instant::now();
        if now >= self.last_request + REQUEST_TIMEOUT {
            self.pending = None;
        }
        if self.dirty
            && self.pending.is_none()
            && now >= self.last_request + STATE_INTERVAL
            && let Ok(id) = self.instance.controller().request(Command::SaveState)
        {
            self.pending = Some(id);
            self.last_request = now;
            self.dirty = false;
        }
        (changed, error)
    }
}
