use crate::{config, plugins};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::mpsc::{self, Receiver};

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Folders {
    pub paths: [Option<PathBuf>; 2],
    pub notify: bool,
    known: Vec<PathBuf>,
}

impl Folders {
    pub fn load() -> Self {
        config::config_path()
            .and_then(|p| std::fs::read(p.with_file_name("plugins.json")).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) -> Result<(), String> {
        let path = config::config_path()
            .ok_or("Windows app data is unavailable")?
            .with_file_name("plugins.json");
        let dir = path.parent().unwrap();
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
        serde_json::to_writer(&mut file, self).map_err(|e| e.to_string())?;
        file.persist(path).map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub(crate) struct Entry {
    pub path: PathBuf,
    pub name: String,
    pub status: &'static str,
    pub reason: String,
}

fn classify(path: PathBuf) -> Entry {
    let fallback = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let (name, status, reason) = match plugins::scan_plugin(&path) {
        Ok(class) if class.category.to_ascii_lowercase().contains("instrument") => {
            (class.name, "Instrument", class.category)
        }
        Ok(class) => (class.name, "Available", class.vendor),
        Err(error) => {
            let msg = error.to_ascii_lowercase();
            let status =
                if ["crash", "timeout", "timed out", "exited", "disconnected", "terminated"]
                    .iter()
                    .any(|s| msg.contains(s))
                {
                    "Broken"
                } else {
                    "Incompatible"
                };
            (fallback, status, error)
        }
    };
    Entry { path, name, status, reason }
}

#[derive(Default)]
pub(crate) struct Library {
    pub entries: Vec<Entry>,
    pub folders: Folders,
    pub scan: Option<Receiver<(Entry, Vec<PathBuf>)>>,
    pub remaining: Vec<PathBuf>,
    pub status: String,
}

impl Library {
    pub fn start(&mut self, resume: bool) {
        if self.scan.is_some() {
            return;
        }
        let remaining = std::mem::take(&mut self.remaining);
        if !resume {
            self.entries.clear();
        }
        let (tx, rx) = mpsc::channel();
        let result = std::thread::Builder::new().name("plugin-scan".into()).spawn(move || {
            let paths = if resume {
                remaining
            } else {
                plugins::installed().map(|(path, _)| plugins::local_path(&path)).collect()
            };
            let mut paths = paths.into_iter().peekable();
            while let Some(path) = paths.next() {
                let entry = classify(path);
                if entry.status == "Broken" && paths.peek().is_some() {
                    let _ = tx.send((entry, paths.collect()));
                    return;
                }
                if tx.send((entry, Vec::new())).is_err() {
                    break;
                }
            }
        });
        match result {
            Ok(_) => {
                self.scan = Some(rx);
                self.status = "Scanning folders…".into();
            }
            Err(error) => self.status = error.to_string(),
        }
    }

    pub fn finish(&mut self) -> Result<usize, String> {
        let available: Vec<_> = self
            .entries
            .iter()
            .filter(|e| e.status == "Available")
            .map(|e| e.path.clone())
            .collect();
        let added = available.iter().filter(|path| !self.folders.known.contains(path)).count();
        self.status = format!(
            "{} available, {} skipped",
            available.len(),
            self.entries.len() - available.len()
        );
        self.folders.known = available;
        self.folders.save()?;
        Ok(added)
    }
}
