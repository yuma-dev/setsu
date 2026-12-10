//! recorder side of ClipLib's experiments (main/experiments.js). ClipLib writes the on/off into
//! config.toml, the safety part lives here because native code runs in this process. files in
//! %LOCALAPPDATA%\clipdip\data\experiments:
//! - `<id>.strike`: it broke on this pc. off from then on, in this process and every later one,
//!   until ClipLib's toggle deletes the file. ClipLib also writes one when its own half breaks
//!   (setsu-media crashing), so the recorder stops at the next save without a restart
//! - `<id>.<n>.inflight`: written around native work, removed after. one still there at startup
//!   means the process died inside it. release builds abort on panic, so panics land here too

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tracing::warn;

use crate::config::Config;

pub const NATIVE_MEDIA: &str = "native_media";
pub const ALL: &[&str] = &[NATIVE_MEDIA];

static NATIVE_MEDIA_OFF: AtomicBool = AtomicBool::new(false);
static INFLIGHT_SEQ: AtomicU64 = AtomicU64::new(0);

fn off_flag(id: &str) -> Option<&'static AtomicBool> {
    match id {
        NATIVE_MEDIA => Some(&NATIVE_MEDIA_OFF),
        _ => None,
    }
}

fn dir() -> Option<PathBuf> {
    clipdip_diagnostics::paths::data_dir().map(|d| d.join("experiments"))
}

fn strike_path(id: &str) -> Option<PathBuf> {
    dir().map(|d| d.join(format!("{id}.strike")))
}

pub fn struck(id: &str) -> bool {
    off_flag(id).is_some_and(|f| f.load(Ordering::Relaxed)) || strike_path(id).is_some_and(|p| p.exists())
}

/// on in config.toml and not struck. a stat per call, cheap next to a save
pub fn on(cfg: &Config, id: &str) -> bool {
    let wanted = match id {
        NATIVE_MEDIA => cfg.experiments.native_media,
        _ => false,
    };
    wanted && !struck(id)
}

pub fn active(cfg: &Config) -> String {
    ALL.iter().copied().filter(|id| on(cfg, id)).collect::<Vec<_>>().join(",")
}

/// turns `id` off for good (see the module doc) and sends a fatal event. once per process
pub fn strike(id: &str, reason: &str, detail: &str) {
    if off_flag(id).is_some_and(|f| f.swap(true, Ordering::SeqCst)) {
        return;
    }
    let detail = clipdip_diagnostics::scrub_user_paths(detail);
    warn!(experiment = id, reason, detail = %detail, "experiment turned off");
    if let Some(p) = strike_path(id) {
        let body = serde_json::json!({
            "id": id,
            "reason": reason,
            "detail": detail,
            "at": chrono::Utc::now().to_rfc3339(),
            "by": "recorder",
            "version": env!("CARGO_PKG_VERSION"),
        });
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(e) = std::fs::write(&p, body.to_string()) {
            warn!("strike file {}: {e}", p.display());
        }
    }
    // the event still carries the id in context.exp, later ones do not
    clipdip_diagnostics::report_error_with(
        "experiment_struck",
        clipdip_diagnostics::Severity::Fatal,
        format!("experiment {id} turned off: {reason}"),
        Some(serde_json::json!({ "experiment": id, "reason": reason, "detail": detail })),
    );
    let left: Vec<String> = clipdip_diagnostics::experiments()
        .split(',')
        .filter(|e| !e.is_empty() && *e != id)
        .map(str::to_string)
        .collect();
    clipdip_diagnostics::set_experiments(&left.join(","));
}

/// marker for native work in progress, removed on drop
pub struct Inflight(Option<PathBuf>);

impl Inflight {
    pub fn begin(id: &str, stage: &str) -> Self {
        let n = INFLIGHT_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = dir().map(|d| d.join(format!("{id}.{n}.inflight")));
        if let Some(p) = &path {
            let _ = std::fs::create_dir_all(p.parent().unwrap_or(p));
            if std::fs::write(p, stage).is_err() {
                return Self(None);
            }
        }
        Self(path)
    }
}

impl Drop for Inflight {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// markers the last run left behind become strikes. primary instance only, after diagnostics
/// init so the event goes out, and before the first save so a fresh marker is never read
pub fn recover() {
    let Some(d) = dir() else { return };
    let Ok(entries) = std::fs::read_dir(&d) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".inflight").and_then(|n| n.split('.').next()) else { continue };
        let stage = std::fs::read_to_string(e.path()).unwrap_or_default();
        let _ = std::fs::remove_file(e.path());
        if let Some(id) = ALL.iter().find(|x| **x == id) {
            strike(id, "crash", &format!("process died during {}", stage.trim()));
        }
    }
}
