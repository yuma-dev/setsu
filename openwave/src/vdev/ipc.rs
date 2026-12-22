use std::os::windows::io::AsRawHandle;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::{os::windows::process::CommandExt, path::Path};

use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
use windows::Win32::UI::Shell::{
    FOLDERID_ProgramFiles, IsUserAnAdmin, KNOWN_FOLDER_FLAG, SEE_MASK_NOCLOSEPROCESS,
    SHELLEXECUTEINFOW, SHGetKnownFolderPath, ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
use windows::core::{HSTRING, PCWSTR, w};

#[derive(Clone, Copy)]
pub struct Attach {
    pub(super) port: u16,
    pub(super) device: u16,
}

impl Attach {
    pub fn new(port: u16, device: u16) -> Result<Self, String> {
        if port < 1024 || !(1..=30).contains(&device) {
            return Err("Invalid Setsu Mix USB/IP address".into());
        }
        Ok(Self { port, device })
    }

    pub fn parse(args: impl IntoIterator<Item = String>) -> Result<Self, String> {
        let mut args = args.into_iter();
        match (args.next(), args.next(), args.next(), args.next()) {
            (Some(command), Some(port), Some(device), None) if command == "attach" => {
                let number =
                    |value: &str| value.parse::<u16>().map_err(|_| "Invalid USB/IP address");
                Self::new(number(&port)?, number(&device)?)
            }
            _ => Err("Usage: attach <local port> <device number>".into()),
        }
    }
}

pub(super) fn program_files() -> Result<PathBuf, String> {
    let folder =
        unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, KNOWN_FOLDER_FLAG(0), None) }
            .map_err(|error| error.to_string())?;
    let path = unsafe { folder.to_string() };
    unsafe { CoTaskMemFree(Some(folder.0.cast())) };
    path.map(PathBuf::from).map_err(|error| error.to_string())
}

pub fn driver_path() -> Result<PathBuf, String> {
    let path = program_files()?.join("USBip").join("usbip.exe");
    if !path.is_file() {
        return Err("The Setsu Mix virtual audio driver setup has not completed.".into());
    }
    Ok(path)
}

pub(crate) fn attach(request: Attach, driver: &Path) -> Result<(), String> {
    if super::service::use_service()? {
        return super::service::attach(request);
    }
    if unsafe { IsUserAnAdmin().as_bool() } {
        return invoke(request, driver);
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let helper = exe
        .parent()
        .and_then(|dir| super::service::find_in(dir, super::service::DEVICE_HELPER))
        .ok_or("The Setsu Mix virtual device helper is missing")?;
    let target = HSTRING::from(helper.as_os_str());
    let parameters = HSTRING::from(format!("attach {} {}", request.port, request.device));
    let mut execute = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(target.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut execute) }
        .map_err(|error| format!("Could not authorize the virtual device: {error}"))?;
    if execute.hProcess.is_invalid() {
        return Err("The virtual device helper did not start".into());
    }
    let result = if unsafe { WaitForSingleObject(execute.hProcess, 30_000) } == WAIT_OBJECT_0 {
        let mut code = 0;
        match unsafe { GetExitCodeProcess(execute.hProcess, &mut code) } {
            Ok(()) if code == 0 => Ok(()),
            Ok(()) => Err(format!(
                "Virtual device helper failed ({code}). Check that the signed USBip client and driver are installed."
            )),
            Err(error) => Err(error.to_string()),
        }
    } else {
        Err("The virtual device helper did not respond".into())
    };
    let _ = unsafe { CloseHandle(execute.hProcess) };
    result
}

pub fn run_helper(request: Attach) -> Result<(), String> {
    invoke(request, &driver_path()?)
}

pub(super) fn invoke(request: Attach, driver: &Path) -> Result<(), String> {
    let child = Command::new(driver)
        .creation_flags(0x0800_0000)
        .current_dir(driver.parent().ok_or("USBip installation folder unavailable")?)
        .args([
            "--tcp-port",
            &request.port.to_string(),
            "attach",
            "--remote",
            "127.0.0.1",
            "--bus-id",
            &format!("1-{}", request.device),
            "--once",
            "--terse",
            // the default zero-copy mode gives each device its own receive thread at normal
            // priority 8, a busy cpu starved it for up to 158 ms and app audio crackled. event
            // mode completes urbs in the wsk callback, on loopback that is our mmcss sender
            "--receive-mode",
            "low-latency",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Could not run usbip.exe: {error}"))?;
    wait_attach(child, 10_000)
}

fn wait_attach(mut child: Child, timeout_ms: u32) -> Result<(), String> {
    let error = match unsafe { WaitForSingleObject(HANDLE(child.as_raw_handle()), timeout_ms) } {
        WAIT_OBJECT_0 => {
            let status = child.wait().map_err(|error| error.to_string())?;
            return if status.success() {
                Ok(())
            } else {
                Err(format!("USB/IP attach failed ({status})"))
            };
        }
        WAIT_TIMEOUT => "USB/IP attach timed out".into(),
        _ => std::io::Error::last_os_error().to_string(),
    };
    let _ = child.kill();
    let _ = child.wait();
    Err(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_wait_handles_exit_failure_and_timeout() {
        let spawn = |program: &str, args: &[&str]| {
            Command::new(
                PathBuf::from(std::env::var_os("SystemRoot").unwrap())
                    .join("System32")
                    .join(program),
            )
            .args(args)
            .creation_flags(0x0800_0000)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
        };
        wait_attach(spawn("cmd.exe", &["/d", "/c", "exit 0"]), 5000).unwrap();
        let error = wait_attach(spawn("cmd.exe", &["/d", "/c", "exit 7"]), 5000).unwrap_err();
        assert!(error.contains("USB/IP attach failed"));
        assert_eq!(wait_attach(spawn("more.com", &[]), 0).unwrap_err(), "USB/IP attach timed out");
    }

    #[test]
    fn accepts_only_local_attach_with_bounded_numeric_arguments() {
        let parse = |args: &[&str]| Attach::parse(args.iter().map(|arg| arg.to_string()));
        assert!(parse(&["attach", "65535", "1"]).is_ok());
        assert!(parse(&["attach", "65536", "1"]).is_err());
        assert!(parse(&["attach", "80", "1"]).is_err());
        assert!(parse(&["attach", "3240", "255"]).is_err());
        assert!(parse(&["attach", "3240", "1", "8.8.8.8"]).is_err());
        assert!(parse(&["attach", "1.1.1.1", "1"]).is_err());
        assert!(parse(&["install", "3240", "1"]).is_err());
    }
}
