use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_DEVNODE_STATUS_FLAGS, CM_GETIDLIST_FILTER_PRESENT, CM_GETIDLIST_FILTER_SERVICE,
    CM_Get_DevNode_Status, CM_Get_Device_ID_List_SizeW, CM_Get_Device_ID_ListW,
    CM_LOCATE_DEVNODE_NORMAL, CM_Locate_DevNodeW, CM_PROB, CM_PROB_NEED_RESTART, CR_SUCCESS,
    DN_STARTED,
};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Security::Cryptography::{BCRYPT_SHA256_ALG_HANDLE, BCryptHash};
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows::Win32::UI::Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, PCWSTR, w};

use crate::authenticode::{open_read_only, verify_publisher};

const URL: &str =
    "https://github.com/vadimgrn/usbip-win2/releases/download/v.0.9.8.1/USBip-0.9.8.1-x64.exe";
const SHA256: [u8; 32] = [
    0x38, 0xca, 0xd6, 0xd4, 0x43, 0x2b, 0x52, 0xd5, 0xbb, 0x94, 0x09, 0xd9, 0xad, 0x03, 0xb7, 0x2f,
    0xdf, 0xfc, 0x4a, 0xda, 0x4c, 0xd3, 0xa4, 0x8f, 0xbe, 0xca, 0x1a, 0x27, 0x52, 0xa8, 0x51, 0x8a,
];
const MAX_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
enum DriverState {
    Ready,
    RestartRequired,
    Missing,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum SetupOutcome {
    Ready { restart_requested: bool },
    RestartRequired,
}

fn state() -> DriverState {
    let service = w!("usbip2_ude");
    let flags = CM_GETIDLIST_FILTER_SERVICE | CM_GETIDLIST_FILTER_PRESENT;
    let mut length = 0;
    if unsafe { CM_Get_Device_ID_List_SizeW(&mut length, service, flags) } != CR_SUCCESS {
        return DriverState::Missing;
    }
    let mut ids = vec![0_u16; length as usize];
    if unsafe { CM_Get_Device_ID_ListW(service, &mut ids, flags) } != CR_SUCCESS {
        return DriverState::Missing;
    }
    let mut outcome = DriverState::Missing;
    for id in ids.split_inclusive(|&unit| unit == 0).take_while(|id| id.len() > 1) {
        let mut node = 0;
        let mut status = CM_DEVNODE_STATUS_FLAGS(0);
        let mut problem = CM_PROB(0);
        if unsafe { CM_Locate_DevNodeW(&mut node, PCWSTR(id.as_ptr()), CM_LOCATE_DEVNODE_NORMAL) }
            == CR_SUCCESS
            && unsafe { CM_Get_DevNode_Status(&mut status, &mut problem, node, 0) } == CR_SUCCESS
        {
            if status.0 & DN_STARTED.0 != 0 && openwave::vdev::ipc::driver_path().is_ok() {
                return DriverState::Ready;
            }
            if problem == CM_PROB_NEED_RESTART {
                outcome = DriverState::RestartRequired;
            }
        }
    }
    outcome
}

pub(crate) fn ensure_installed(stopping: &AtomicBool) -> Result<SetupOutcome, String> {
    match state() {
        DriverState::Ready => {
            return Ok(SetupOutcome::Ready { restart_requested: false });
        }
        DriverState::RestartRequired => {
            return finish_setup(3010, stopping, state, Duration::from_secs(8));
        }
        DriverState::Missing => {}
    }
    if !cfg!(target_arch = "x86_64") {
        return Err("Setsu Mix virtual audio driver setup is available on Windows x64.".into());
    }
    let temporary = tempfile::tempdir().map_err(|error| error.to_string())?;
    let path = temporary.path().join("OpenWave-Virtual-Audio-Setup.exe");
    let package = download(&path)?;
    if stopping.load(Ordering::Acquire) {
        return Err("Virtual audio driver setup was cancelled.".into());
    }
    let code = launch(&path, stopping)?;
    drop(package);
    finish_setup(code, stopping, state, Duration::from_secs(8))
}

fn finish_setup(
    code: u32,
    stopping: &AtomicBool,
    mut read_state: impl FnMut() -> DriverState,
    timeout: Duration,
) -> Result<SetupOutcome, String> {
    let restart_requested = match code {
        0 => false,
        3010 => true,
        2 | 5 => return Err("Virtual audio driver setup was cancelled.".into()),
        _ => {
            return Err(format!("Virtual audio driver setup failed with exit code {code}."));
        }
    };
    let deadline = Instant::now() + timeout;
    loop {
        if stopping.load(Ordering::Acquire) {
            return Err("Virtual audio driver setup was cancelled.".into());
        }
        if read_state() == DriverState::Ready {
            return Ok(SetupOutcome::Ready { restart_requested });
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(SetupOutcome::RestartRequired);
        }
        std::thread::sleep(remaining.min(Duration::from_millis(150)));
    }
}

fn download(path: &Path) -> Result<std::fs::File, String> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    crate::download::download_pinned_https(URL, &mut file, MAX_BYTES, true)?;
    drop(file);
    let file = open_read_only(path).map_err(|error| error.to_string())?;
    verify_hash(&file)?;
    verify_publisher(path, &file, |name| name == "Cloudyne Systems (Scheibling Consulting AB)")?;
    Ok(file)
}

fn verify_hash(file: &std::fs::File) -> Result<(), String> {
    let mut payload = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut payload).map_err(|error| error.to_string())?;
    if payload.len() as u64 > MAX_BYTES {
        return Err("The virtual audio driver package exceeds the size limit.".into());
    }
    let mut hash = [0; 32];
    unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, &payload, &mut hash) }
        .ok()
        .map_err(|error| error.to_string())?;
    if hash != SHA256 {
        return Err("The virtual audio driver package did not match the pinned release.".into());
    }
    Ok(())
}

struct Process(HANDLE);

impl Drop for Process {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn launch(path: &Path, stopping: &AtomicBool) -> Result<u32, String> {
    let path = HSTRING::from(path.as_os_str());
    let mut execute = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(path.as_ptr()),
        lpParameters: w!(
            "/SILENT /SUPPRESSMSGBOXES /NORESTART /RESTARTEXITCODE=3010 /SP- /NOICONS /COMPONENTS=main,client"
        ),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut execute) }.map_err(|error| {
        format!("Could not authorize the virtual audio driver installation: {error}")
    })?;
    if execute.hProcess.is_invalid() {
        return Err("Windows did not start the virtual audio driver installer.".into());
    }
    let process = Process(execute.hProcess);
    let deadline = Instant::now() + Duration::from_secs(10 * 60);
    loop {
        match unsafe { WaitForSingleObject(process.0, 200) } {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                unsafe { GetExitCodeProcess(process.0, &mut code) }
                    .map_err(|error| error.to_string())?;
                return Ok(code);
            }
            WAIT_TIMEOUT if stopping.load(Ordering::Acquire) => {
                return Err(
                    "Setsu Mix closed while Windows was installing the virtual audio driver."
                        .into(),
                );
            }
            WAIT_TIMEOUT if Instant::now() < deadline => {}
            _ => {
                return Err(
                    "Windows did not report a virtual audio driver installation result.".into()
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn restart_exit_code_allows_a_controller_that_starts() {
        let stopping = AtomicBool::new(false);
        let mut states = [DriverState::RestartRequired, DriverState::Ready].into_iter();
        assert_eq!(
            finish_setup(
                3010,
                &stopping,
                || states.next().unwrap_or(DriverState::Missing),
                Duration::from_secs(1)
            ),
            Ok(SetupOutcome::Ready { restart_requested: true })
        );
    }

    #[test]
    fn controller_that_never_starts_requires_a_restart() {
        let stopping = AtomicBool::new(false);
        for code in [0, 3010] {
            assert_eq!(
                finish_setup(code, &stopping, || DriverState::Missing, Duration::ZERO),
                Ok(SetupOutcome::RestartRequired)
            );
        }
    }

    #[test]
    fn rejects_a_changed_installer() -> std::io::Result<()> {
        let mut file = tempfile::NamedTempFile::new()?;
        file.write_all(b"changed payload")?;
        assert!(verify_hash(&file.reopen()?).unwrap_err().contains("pinned release"));
        Ok(())
    }

    #[test]
    #[ignore = "downloads and verifies the official package without launching it"]
    fn verifies_pinned_usbip_release() -> Result<(), Box<dyn std::error::Error>> {
        let temporary = tempfile::tempdir()?;
        download(&temporary.path().join("usbip.exe"))?;
        Ok(())
    }
}
