// one elevated step that makes setsu audio work without uac prompts later: the usbip driver, the
// engine copied into program files and the SetsuAudio service that attaches devices for it.
// setsu runs `--setup`, which relaunches itself elevated as `--install-service <user sid>`

use std::path::Path;
use std::sync::atomic::AtomicBool;

use openwave::vdev::service::{
    DEVICE_HELPER, ENGINE_EXE, SERVICE_EXE, SERVICE_NAME, VST_WORKER, find_in, install_dir,
};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_SERVICE_DOES_NOT_EXIST, HANDLE, HLOCAL, LocalFree, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows::Win32::System::Services::{
    ChangeServiceConfig2W, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
    OpenSCManagerW, OpenServiceW, QueryServiceStatus, SC_HANDLE, SC_MANAGER_ALL_ACCESS,
    SERVICE_ALL_ACCESS, SERVICE_AUTO_START, SERVICE_CONFIG_DESCRIPTION, SERVICE_CONTROL_STOP,
    SERVICE_DESCRIPTIONW, SERVICE_ERROR_NORMAL, SERVICE_STATUS, SERVICE_STOPPED,
    SERVICE_WIN32_OWN_PROCESS, StartServiceW,
};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcessToken, WaitForSingleObject,
};
use windows::Win32::UI::Shell::{
    IsUserAnAdmin, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
use windows::core::{HSTRING, PCWSTR, PWSTR, w};

use crate::usbip_installer::{self, SetupOutcome};

// copied next to the engine, the engine finds both by its own folder
const SIBLINGS: [[&str; 2]; 3] = [VST_WORKER, DEVICE_HELPER, SERVICE_EXE];

// exit codes setsu reads
pub const RESTART_REQUIRED: i32 = 3010;
pub const CANCELLED: i32 = 1223;

struct Service(SC_HANDLE);
impl Drop for Service {
    fn drop(&mut self) {
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

fn user_sid() -> Result<String, String> {
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
        .map_err(|e| e.to_string())?;
    let mut size = 0;
    let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut size) };
    let mut buffer = vec![0_u8; size as usize];
    let result = unsafe {
        GetTokenInformation(token, TokenUser, Some(buffer.as_mut_ptr().cast()), size, &mut size)
    };
    let _ = unsafe { CloseHandle(token) };
    result.map_err(|e| e.to_string())?;
    let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
    let mut text = PWSTR::null();
    unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) }.map_err(|e| e.to_string())?;
    let sid = unsafe { text.to_string() }.map_err(|e| e.to_string());
    unsafe { LocalFree(Some(HLOCAL(text.0.cast()))) };
    sid
}

/// `--setup` and `--remove`, from setsu without elevation. returns the exit code
pub fn elevate(install: bool) -> i32 {
    let arguments = if install {
        match user_sid() {
            Ok(sid) => format!("--install-service {sid}"),
            Err(error) => {
                eprintln!("{error}");
                return 1;
            }
        }
    } else {
        "--uninstall-service".to_owned()
    };
    if unsafe { IsUserAnAdmin().as_bool() } {
        let mut parts = arguments.split(' ').skip(1);
        return report(if install {
            self::install(parts.next().unwrap_or_default())
        } else {
            uninstall()
        });
    }
    let Ok(exe) = std::env::current_exe() else { return 1 };
    let file = HSTRING::from(exe.as_os_str());
    let parameters = HSTRING::from(arguments);
    let mut execute = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    if unsafe { ShellExecuteExW(&mut execute) }.is_err() || execute.hProcess.is_invalid() {
        // declined at the uac prompt
        return CANCELLED;
    }
    let mut code = 1;
    // the usbip setup inside can sit on its own dialogs for a while
    if unsafe { WaitForSingleObject(execute.hProcess, 15 * 60 * 1000) } == WAIT_OBJECT_0 {
        let _ = unsafe { GetExitCodeProcess(execute.hProcess, &mut code) };
    }
    let _ = unsafe { CloseHandle(execute.hProcess) };
    code as i32
}

pub fn report(result: Result<bool, String>) -> i32 {
    match result {
        Ok(false) => 0,
        Ok(true) => RESTART_REQUIRED,
        Err(error) => {
            eprintln!("{error}");
            if let Some(log) = crate::config::config_path().map(|p| p.with_file_name("setup.log")) {
                let _ = std::fs::write(log, &error);
            }
            1
        }
    }
}

/// elevated. Ok(true) means windows wants a restart before the driver works
pub fn install(sid: &str) -> Result<bool, String> {
    if !sid.starts_with("S-1-") || !sid.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("bad user sid".into());
    }
    let restart = match usbip_installer::ensure_installed(&AtomicBool::new(false))? {
        SetupOutcome::Ready { restart_requested } => restart_requested,
        SetupOutcome::RestartRequired => true,
    };
    let manager = Service(
        unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ALL_ACCESS) }
            .map_err(|e| e.to_string())?,
    );
    remove_service(&manager)?;

    let source = std::env::current_exe().map_err(|e| e.to_string())?;
    let from = source.parent().ok_or("exe has no folder")?;
    let dir = install_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    copy(&source, &dir.join(ENGINE_EXE))?;
    for names in SIBLINGS {
        let file = find_in(from, names).ok_or_else(|| format!("{} is missing", names[0]))?;
        copy(&file, &dir.join(names[0]))?;
    }
    remove_old_names(&dir);
    if from.join("LICENSE").is_file() {
        let _ = std::fs::copy(from.join("LICENSE"), dir.join("LICENSE"));
    }

    let binary = HSTRING::from(format!("\"{}\" {sid}", dir.join(SERVICE_EXE[0]).display()));
    let name = HSTRING::from(SERVICE_NAME);
    let service = Service(
        unsafe {
            CreateServiceW(
                manager.0,
                &name,
                w!("Setsu Mix"),
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL,
                &binary,
                PCWSTR::null(),
                None,
                PCWSTR::null(),
                PCWSTR::null(),
                PCWSTR::null(),
            )
        }
        .map_err(|e| format!("create service: {e}"))?,
    );
    let mut text: Vec<u16> =
        "Attaches the Setsu Mix virtual devices.".encode_utf16().chain([0]).collect();
    let description = SERVICE_DESCRIPTIONW { lpDescription: PWSTR(text.as_mut_ptr()) };
    let _ = unsafe {
        ChangeServiceConfig2W(
            service.0,
            SERVICE_CONFIG_DESCRIPTION,
            Some((&raw const description).cast()),
        )
    };
    unsafe { StartServiceW(service.0, None) }.map_err(|e| format!("start service: {e}"))?;
    Ok(restart)
}

// a worker the running engine still uses can only be renamed. under the new name's .old it goes
// with the next swap (replace_running)
fn remove_old_names(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let file = entry.file_name().to_string_lossy().into_owned();
        let Some([new, _]) = SIBLINGS.into_iter().find(|[_, old]| file.starts_with(old)) else { continue };
        if std::fs::remove_file(entry.path()).is_err() {
            let stamp = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_nanos());
            let _ = std::fs::rename(entry.path(), dir.join(format!("{new}.old-{stamp}")));
        }
    }
}

fn copy(from: &Path, to: &Path) -> Result<(), String> {
    if from == to {
        return Ok(());
    }
    // rename aside so a repair works while the engine still runs from the old file
    let bytes = std::fs::read(from).map_err(|e| format!("read {}: {e}", from.display()))?;
    openwave::vdev::service::replace_running(to, &bytes).map_err(|e| {
        // 32 is a sharing violation, the engine from there is still running
        if e.raw_os_error() == Some(32) {
            format!("{} is in use, quit Setsu Mix first", to.display())
        } else {
            format!("copy {}: {e}", from.display())
        }
    })
}

fn remove_service(manager: &Service) -> Result<(), String> {
    let name = HSTRING::from(SERVICE_NAME);
    let service = match unsafe { OpenServiceW(manager.0, &name, SERVICE_ALL_ACCESS) } {
        Ok(handle) => Service(handle),
        Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let mut status = SERVICE_STATUS::default();
    let _ = unsafe { ControlService(service.0, SERVICE_CONTROL_STOP, &mut status) };
    for _ in 0..50 {
        if unsafe { QueryServiceStatus(service.0, &mut status) }.is_err()
            || status.dwCurrentState == SERVICE_STOPPED
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    unsafe { DeleteService(service.0) }.map_err(|e| format!("delete service: {e}"))?;
    Ok(())
}

/// elevated. leaves the usbip driver, other apps can use it and wave link never needed it
pub fn uninstall() -> Result<bool, String> {
    let manager = Service(
        unsafe { OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_ALL_ACCESS) }
            .map_err(|e| e.to_string())?,
    );
    remove_service(&manager)?;
    drop(manager);
    // the scm lets go of the exe a moment after the stop
    std::thread::sleep(std::time::Duration::from_millis(500));
    let _ = std::fs::remove_dir_all(install_dir()?);
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repair_leaves_no_file_under_an_old_name() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "Setsu Audio.exe",
            "Setsu Mix VST.exe",
            "openwave-vst-worker.exe",
            "openwave-vst-worker.exe.old-1797913612773",
            "openwave-vdev.exe",
            "openwave-vdev-svc.exe",
        ] {
            std::fs::write(dir.path().join(name), []).unwrap();
        }
        remove_old_names(dir.path());
        let mut left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(left, ["Setsu Audio.exe", "Setsu Mix VST.exe"]);
    }
}
