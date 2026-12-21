use super::*;
use crate::plugin_library::{Folders, Library};
use std::sync::mpsc::TryRecvError;

fn publish(state: &SettingsState<'_>, library: &Library) {
    let labels = library.folders.paths.each_ref().map(|p| {
        p.as_ref()
            .map(|path| SharedString::from(path.to_string_lossy().as_ref()))
            .unwrap_or_default()
    });
    let [vst2, vst3] = labels;
    state.set_vst2_folder(vst2);
    state.set_vst3_folder(vst3);
    state.set_notify_plugins(library.folders.notify);
    state.set_scan_status(library.status.as_str().into());
    state.set_scanning(library.scan.is_some());
    state.set_can_resume(!library.remaining.is_empty());
    let rows = library
        .entries
        .iter()
        .map(|entry| PluginRow {
            name: entry.name.as_str().into(),
            status: entry.status.into(),
            detail: format!("{}  {}", entry.reason, entry.path.display()).into(),
        })
        .collect::<Vec<_>>();
    state.set_plugins(ModelRc::new(VecModel::from(rows)));
}

pub(super) fn wire(window: &MainWindow, mixer: &Rc<RefCell<Mixer>>, interactive: bool) -> Timer {
    let state = window.global::<SettingsState>();
    let mut library = Library { folders: Folders::load(), ..Default::default() };
    if interactive && library.folders.notify {
        library.start(false);
    }
    publish(&state, &library);
    let library = Rc::new(RefCell::new(library));
    let lib = library.clone();
    let weak = window.as_weak();
    state.on_scan_plugins(move |resume| {
        let Some(window) = weak.upgrade() else { return };
        let mut lib = lib.borrow_mut();
        lib.start(resume);
        publish(&window.global::<SettingsState>(), &lib);
    });
    let lib = library.clone();
    let weak = window.as_weak();
    state.on_plugin_folder(move |index, clear| {
        let Some(window) = weak.upgrade() else { return };
        let path = if clear { Ok(None) } else { preset::plugin_folder() };
        let mut lib = lib.borrow_mut();
        match path {
            Ok(None) if !clear => return,
            Ok(path) => {
                let Some(slot) = lib.folders.paths.get_mut(index as usize) else { return };
                *slot = path;
                lib.entries.clear();
                lib.remaining.clear();
                lib.status = lib
                    .folders
                    .save()
                    .err()
                    .unwrap_or_else(|| "Scan folders to refresh the list".into());
            }
            Err(error) => lib.status = error,
        }
        publish(&window.global::<SettingsState>(), &lib);
    });
    let lib = library.clone();
    let weak = window.as_weak();
    state.on_notify_plugins_changed(move |on| {
        let mut lib = lib.borrow_mut();
        lib.folders.notify = on;
        if let Err(error) = lib.folders.save() {
            lib.status = error;
        }
        if let Some(window) = weak.upgrade() {
            publish(&window.global::<SettingsState>(), &lib);
        }
    });
    let lib = library.clone();
    let m = mixer.clone();
    state.on_add_plugin(move |idx| {
        let lib = lib.borrow();
        let Some(entry) = lib.entries.get(idx as usize).filter(|e| e.status == "Available") else {
            return;
        };
        let mut m = m.borrow_mut();
        effects::rack(
            &mut m,
            RackCommand::Add(crate::plugins::SavedEffect::from_path(entry.path.clone())),
        );
    });
    let timer = Timer::default();
    let weak = window.as_weak();
    let m = mixer.clone();
    timer.start(TimerMode::Repeated, Duration::from_millis(200), move || {
        let mut lib = library.borrow_mut();
        if lib.scan.is_none() {
            return;
        }
        let Some(window) = weak.upgrade() else { return };
        let mut changed = false;
        while let Some(rx) = &lib.scan {
            match rx.try_recv() {
                Ok((entry, remaining)) => {
                    changed = true;
                    lib.entries.push(entry);
                    lib.remaining = remaining;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    lib.scan = None;
                    if lib.remaining.is_empty() {
                        match lib.finish() {
                            Ok(count) if count > 0 && lib.folders.notify => {
                                m.borrow_mut().plugin_install_status =
                                    Some(Ok(format!("{count} new VST effects available")))
                            }
                            Err(error) => lib.status = error,
                            _ => (),
                        }
                    } else {
                        lib.status = "Plugin failed. Continue to skip it.".into();
                    }
                    changed = true;
                }
            }
        }
        if changed {
            publish(&window.global::<SettingsState>(), &lib);
        }
    });
    timer
}
