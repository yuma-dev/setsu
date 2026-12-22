use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::{Mixer, config};

const DAILY: &str = "Daily ";
const KEEP: usize = 7;

fn directory() -> Result<PathBuf, String> {
    let path =
        config::config_path().ok_or("Windows app data is unavailable")?.with_file_name("Profiles");
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path)
}

fn manual_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 64
        || !name.chars().all(|c| c.is_alphanumeric() || " _-".contains(c))
    {
        return Err("Use 1–64 letters, numbers, spaces, hyphens or underscores".into());
    }
    Ok(format!("Profile {name}"))
}

fn is_daily(name: &str) -> bool {
    name.strip_prefix(DAILY).is_some_and(|date| {
        date.len() == 10
            && date
                .bytes()
                .enumerate()
                .all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
    })
}

fn list(dir: &Path) -> Result<Vec<String>, String> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.file_type().is_ok_and(|t| t.is_file())
            && let Some(name) = entry.file_name().to_str().and_then(|s| s.strip_suffix(config::BACKUP_EXT))
            && (is_daily(name) || name.starts_with("Profile "))
        {
            names.push(name.to_owned());
        }
    }
    names.sort_unstable_by(|a, b| b.cmp(a));
    Ok(names)
}

fn prune(dir: &Path) -> Result<(), String> {
    for name in list(dir)?.into_iter().filter(|n| is_daily(n)).skip(KEEP) {
        fs::remove_file(dir.join(format!("{name}{}", config::BACKUP_EXT))).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Default)]
pub(crate) struct Profiles {
    pub names: Vec<String>,
    pub revision: u64,
    next_check: Option<Instant>,
    worker: Option<std::thread::JoinHandle<Result<(), String>>>,
}

impl Mixer {
    pub(crate) fn refresh_profiles(&mut self) {
        match directory().and_then(|dir| list(&dir)) {
            Ok(names) => {
                self.profiles.names = names;
                self.profiles.revision += 1;
            }
            Err(error) => self.backup_status = Some(Err(error)),
        }
    }

    pub(crate) fn profile(&mut self, name: &str, save: bool, delete: bool) {
        let result = (|| {
            let dir = directory()?;
            let name = if save {
                manual_name(name)?
            } else {
                list(&dir)?.into_iter().find(|n| n == name).ok_or("Profile no longer available")?
            };
            let path = dir.join(format!("{name}{}", config::BACKUP_EXT));
            if delete {
                fs::remove_file(path).map_err(|e| e.to_string())?;
                Ok("Profile deleted")
            } else {
                self.backup_path(&path, save)
            }
        })();
        self.backup_status = Some(result);
        self.refresh_profiles();
    }

    pub(crate) fn poll_backups(&mut self) {
        if let Some(worker) = &self.profiles.worker {
            if !worker.is_finished() {
                return;
            }
            let result = self
                .profiles
                .worker
                .take()
                .unwrap()
                .join()
                .unwrap_or_else(|_| Err("Backup worker failed".into()));
            if let Err(error) = result {
                self.backup_status = Some(Err(format!("Automatic backup failed. {error}")));
            }
            self.refresh_profiles();
        }
        if !self.config.daily_backups {
            self.profiles.next_check = None;
            return;
        }
        let now = Instant::now();
        if self.profiles.next_check.is_some_and(|next| next > now) {
            return;
        }
        self.profiles.next_check = Some(now + Duration::from_secs(3600));
        let hardware = self.prepare_backup();
        let settings = self.config.settings.clone();
        let worker = std::thread::Builder::new().name("daily-backup".into()).spawn(move || {
            let dir = directory()?;
            let date = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
            let name = format!(
                "{DAILY}{:04}-{:02}-{:02}{}",
                date.wYear,
                date.wMonth,
                date.wDay,
                config::BACKUP_EXT
            );
            let path = dir.join(name);
            if !path.try_exists().map_err(|e| e.to_string())? {
                let mut snapshot = config::MixerConfig::default();
                snapshot.settings = settings;
                config::save_backup(&path, &snapshot, hardware)?;
                prune(&dir)?;
            }
            Ok(())
        });
        match worker {
            Ok(worker) => self.profiles.worker = Some(worker),
            Err(error) => self.backup_status = Some(Err(error.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_managed_daily_files_rotate() {
        let dir = tempfile::tempdir().unwrap();
        for day in 1..=9 {
            fs::write(dir.path().join(format!("Daily 2026-02-{day:02}.setsumix")), []).unwrap();
        }
        for file in ["Profile Work.setsumix", "Daily notes.setsumix", "other.setsumix"] {
            fs::write(dir.path().join(file), []).unwrap();
        }
        prune(dir.path()).unwrap();
        let names = list(dir.path()).unwrap();
        assert_eq!(names.len(), KEEP + 1);
        assert_eq!(names.last().unwrap(), "Daily 2026-02-03");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), KEEP + 3);
    }

    #[test]
    fn manual_names_stay_in_the_profile_directory() {
        for name in ["", "  ", "../x", r"..\x", "C:x", "name:stream", "a.b"] {
            assert!(manual_name(name).is_err());
        }
        assert_eq!(manual_name("  Studio 2 ").unwrap(), "Profile Studio 2");
    }
}
