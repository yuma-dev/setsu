use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::{Mixer, config};

const DAILY: &str = "Daily ";
const KEEP: usize = 7;
const BEFORE: &str = "Before restore ";
const KEEP_BEFORE: usize = 10;

pub(crate) fn directory() -> Result<PathBuf, String> {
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

// what the setup was before a restore, so it can be undone
fn before_path(dir: &Path) -> Result<PathBuf, String> {
    let mut old: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension().is_some_and(|e| config::BACKUP_EXT.strip_prefix('.').is_some_and(|x| e == x))
                && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(BEFORE))
        })
        .collect();
    // the date in the name sorts them
    old.sort_unstable();
    for path in old.iter().rev().skip(KEEP_BEFORE - 1) {
        let _ = fs::remove_file(path);
    }
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    Ok(dir.join(format!(
        "{BEFORE}{:04}-{:02}-{:02} {:02}-{:02}-{:02}-{:03}{}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds, config::BACKUP_EXT
    )))
}

// the save dialog already asked about replacing, save_backup itself never overwrites
fn save_over(
    path: &Path,
    config: &config::MixerConfig,
    hardware: Option<crate::wave3::HardwareSettings>,
) -> Result<(), String> {
    let fresh = path.with_extension("setsumix-new");
    let _ = fs::remove_file(&fresh);
    config::save_backup(&fresh, config, hardware)?;
    fs::rename(&fresh, path).map_err(|e| {
        let _ = fs::remove_file(&fresh);
        e.to_string()
    })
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

    pub(crate) fn save_backup_to(&mut self, path: &Path) -> Result<(), String> {
        let hardware = self.prepare_backup();
        save_over(path, &self.config, hardware)
    }

    /// writes the backup as config.json, the caller ends the process and the service starts it again
    /// on that. backup_path swaps the config live instead, but never learned about the mic chain.
    /// mic gain and the like stay as they are on the mic
    pub(crate) fn restore_backup_from(&mut self, path: &Path) -> Result<(PathBuf, usize), String> {
        let (mut loaded, _) = config::open_backup(path)?;
        let config = config::config_path().ok_or("Windows app data is unavailable")?;
        let before = before_path(&directory()?)?;
        self.save_backup_to(&before)?;
        // its last write has to land before ours
        self.finish_autosave();
        let blocked = loaded.import_effect_issues.len();
        loaded.save_if_changed(&config).map_err(|e| e.to_string())?;
        Ok((before, blocked))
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
    fn the_copies_from_before_a_restore_rotate() {
        let dir = tempfile::tempdir().unwrap();
        for day in 10..=25 {
            fs::write(dir.path().join(format!("{BEFORE}2020-01-{day} 10-00-00-000.setsumix")), []).unwrap();
        }
        fs::write(dir.path().join("Profile Work.setsumix"), []).unwrap();
        let next = before_path(dir.path()).unwrap();
        config::save_backup(&next, &config::MixerConfig::default(), None).unwrap();
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), KEEP_BEFORE + 1);
        assert!(dir.path().join(format!("{BEFORE}2020-01-25 10-00-00-000.setsumix")).exists());
    }

    #[test]
    fn saving_over_a_backup_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mine.setsumix");
        fs::write(&path, "old").unwrap();
        let mut config = config::MixerConfig::default();
        config.settings.low_cut = true;
        save_over(&path, &config, None).unwrap();
        assert!(config::open_backup(&path).unwrap().0.settings.low_cut);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn manual_names_stay_in_the_profile_directory() {
        for name in ["", "  ", "../x", r"..\x", "C:x", "name:stream", "a.b"] {
            assert!(manual_name(name).is_err());
        }
        assert_eq!(manual_name("  Studio 2 ").unwrap(), "Profile Studio 2");
    }
}
