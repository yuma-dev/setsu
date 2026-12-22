use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
    ERROR_SERVICE_DOES_NOT_EXIST, HANDLE, HLOCAL, LocalFree, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, FILE_SHARE_MODE,
    FILE_FLAGS_AND_ATTRIBUTES, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, ReadFile,
    SECURITY_IDENTIFICATION, SECURITY_IMPERSONATION, SECURITY_SQOS_PRESENT, WriteFile,
};
use windows::Win32::System::IO::{
    CancelIoEx, GetOverlappedResult, GetOverlappedResultEx, OVERLAPPED,
};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId,
    GetNamedPipeServerProcessId, ImpersonateNamedPipeClient, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_MESSAGE, PeekNamedPipe, SetNamedPipeHandleState, TransactNamedPipe, WaitNamedPipeW,
};
use windows::Win32::System::Services::{
    CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx,
    RegisterServiceCtrlHandlerExW, SC_HANDLE, SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO,
    SERVICE_ACCEPT_SESSIONCHANGE, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_SESSIONCHANGE,
    SERVICE_CONTROL_STOP, SERVICE_QUERY_STATUS, SERVICE_RUNNING,
    SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE,
    SERVICE_STATUS_PROCESS, SERVICE_STOP_PENDING, SERVICE_STOPPED, SERVICE_TABLE_ENTRYW,
    SERVICE_WIN32_OWN_PROCESS, SetServiceStatus, StartServiceCtrlDispatcherW,
};
use windows::Win32::Security::{RevertToSelf, TOKEN_IMPERSONATE, TOKEN_QUERY};
use windows::Win32::System::Threading::{
    GetCurrentThread, OpenProcess, OpenThreadToken, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::Shell::GetUserProfileDirectoryW;
use windows::Win32::UI::WindowsAndMessaging::WTS_SESSION_LOGON;
use windows::core::{HSTRING, PCWSTR, PWSTR, w};

use super::host::{Host, Request as HostRequest};
use super::ipc::{self, Attach};

// setsu's own service, so an upstream openwave install next to it keeps its OpenWaveVdev
pub const SERVICE_NAME: &str = "SetsuAudio";
const NAME: PCWSTR = w!("SetsuAudio");
const PIPE: PCWSTR = w!(r"\\.\pipe\SetsuAudio");
// admin only folder. the service trusts whatever exe sits at this path, so it can not be user writable
pub const INSTALL_DIR: &str = "Setsu Audio";
pub const ENGINE_EXE: &str = "Setsu Audio.exe";
// shipped name, then cargo's. installs from before eval.13 have the cargo names until a --repair
pub const VST_WORKER: [&str; 2] = ["Setsu Mix VST.exe", "openwave-vst-worker.exe"];
pub const DEVICE_HELPER: [&str; 2] = ["Setsu Mix Devices.exe", "openwave-vdev.exe"];
pub const SERVICE_EXE: [&str; 2] = ["Setsu Mix Service.exe", "openwave-vdev-svc.exe"];
const HEADER: [u8; 4] = *b"OW\x01\x01";
const UPDATE: [u8; 8] = *b"OW\x01\x02\0\0\0\0";
// the engine and its plugin worker run as the user, swapping them gives nothing the user could not
// do already. the service exe and the device helper run as system and never come from here
const UPDATABLE: [&str; 2] = [ENGINE_EXE, VST_WORKER[0]];
// under the owner's profile, read while impersonating them so a junction can not point the
// service at a file only system may read
pub const UPDATE_DIR: &str = r"AppData\Local\Setsu Audio\update";
const PIPE_ACCESS: u32 = 0x0012_0183;
// device rings. only system and admins may create global names, so a user process can not
// put a ring of its own under a name the engine will open
const RING_PREFIX: &str = r"Global\SetsuMix-";
// json requests from the device host protocol, a list of 30 devices is about 5 KB
const PIPE_BUFFER: usize = 16 * 1024;
const POLL: Duration = Duration::from_millis(25);
static STOPPING: AtomicBool = AtomicBool::new(false);
static LOGON: AtomicBool = AtomicBool::new(false);
static WATCHDOG: std::sync::OnceLock<std::thread::Thread> = std::sync::OnceLock::new();
// the profile and the session can be a moment behind the logon event
const LOGON_WAIT: Duration = Duration::from_secs(30);
const LOGON_RETRY: Duration = Duration::from_millis(250);
// a service that starts later than this was updated or repaired, setsu starts the engine then
const BOOT: Duration = Duration::from_secs(300);

pub fn install_dir() -> Result<PathBuf, String> {
    Ok(ipc::program_files()?.join(INSTALL_DIR))
}

pub fn find_in(dir: &std::path::Path, names: [&str; 2]) -> Option<PathBuf> {
    names.map(|name| dir.join(name)).into_iter().find(|path| path.is_file())
}

fn mixer_path() -> Result<PathBuf, String> {
    let path = install_dir()?.join(ENGINE_EXE);
    path.canonicalize().map_err(|error| error.to_string())
}

pub(super) fn use_service() -> Result<bool, String> {
    let path = std::env::current_exe().map_err(|error| error.to_string())?;
    let path = path.canonicalize().map_err(|error| error.to_string())?;
    Ok(mixer_path().is_ok_and(|installed| installed == path)
        && !service_pid().is_err_and(|error| matches_error(&error, ERROR_SERVICE_DOES_NOT_EXIST.0)))
}

fn encode(request: Attach) -> [u8; 8] {
    let mut packet = [0; 8];
    packet[..4].copy_from_slice(&HEADER);
    packet[4..6].copy_from_slice(&request.port.to_le_bytes());
    packet[6..8].copy_from_slice(&request.device.to_le_bytes());
    packet
}

fn decode(packet: [u8; 8]) -> Result<Attach, String> {
    let [a, b, version, action, port_low, port_high, id_low, id_high] = packet;
    if [a, b, version, action] != HEADER {
        return Err("Unknown virtual device service request".into());
    }
    Attach::new(u16::from_le_bytes([port_low, port_high]), u16::from_le_bytes([id_low, id_high]))
}

struct ServiceHandle(SC_HANDLE);

impl Drop for ServiceHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseServiceHandle(self.0) };
    }
}

/// Only use the installation trusted by the running device service.
pub fn installed_engine() -> Option<PathBuf> {
    service_pid().ok()?;
    mixer_path().ok()
}

fn service_pid() -> windows::core::Result<u32> {
    let manager = ServiceHandle(unsafe {
        OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT)?
    });
    let service = ServiceHandle(unsafe { OpenServiceW(manager.0, NAME, SERVICE_QUERY_STATUS)? });
    let mut status = SERVICE_STATUS_PROCESS::default();
    let buffer = unsafe {
        std::slice::from_raw_parts_mut(
            (&mut status as *mut SERVICE_STATUS_PROCESS).cast(),
            size_of::<SERVICE_STATUS_PROCESS>(),
        )
    };
    unsafe { QueryServiceStatusEx(service.0, SC_STATUS_PROCESS_INFO, Some(buffer), &mut 0)? };
    if status.dwCurrentState != SERVICE_RUNNING || status.dwProcessId == 0 {
        return Err(windows::core::Error::from_hresult(windows::core::HRESULT::from_win32(1062)));
    }
    Ok(status.dwProcessId)
}

pub(super) fn attach(request: Attach) -> Result<(), String> {
    request_attach(request).map_err(|error| format!("Setsu Mix virtual device service: {error}"))
}

fn open_pipe(name: PCWSTR) -> windows::core::Result<OwnedHandle> {
    open_pipe_as(name, SECURITY_IDENTIFICATION)
}

fn open_pipe_as(
    name: PCWSTR,
    level: FILE_FLAGS_AND_ATTRIBUTES,
) -> windows::core::Result<OwnedHandle> {
    let pipe = unsafe {
        CreateFileW(
            name,
            PIPE_ACCESS,
            FILE_SHARE_MODE(0),
            None,
            OPEN_EXISTING,
            level | SECURITY_SQOS_PRESENT | FILE_FLAG_OVERLAPPED,
            None,
        )?
    };
    Ok(unsafe { OwnedHandle::from_raw_handle(pipe.0) })
}

fn request_attach(attach: Attach) -> Result<(), Box<dyn std::error::Error>> {
    match request(&encode(attach), SECURITY_IDENTIFICATION, 13_000)? {
        0 => Ok(()),
        _ => Err("The service could not attach the USB/IP device".into()),
    }
}

/// run from the installed exe. the service copies the staged build over the running one, the
/// engine picks it up on its next start. no elevation, the service already is
pub fn apply_update() -> Result<(), String> {
    match request(&UPDATE, SECURITY_IMPERSONATION, 30_000) {
        Ok(0) => Ok(()),
        Ok(_) => Err(format!("the service could not install the files in %USERPROFILE%\\{UPDATE_DIR}")),
        Err(error) => Err(format!("Setsu Mix virtual device service: {error}")),
    }
}

fn request(
    packet: &[u8; 8],
    level: FILE_FLAGS_AND_ATTRIBUTES,
    timeout_ms: u32,
) -> Result<u8, Box<dyn std::error::Error>> {
    let reply = request_bytes(packet, level, timeout_ms)?;
    match reply.as_slice() {
        [code] => Ok(*code),
        _ => Err("Invalid virtual device reply".into()),
    }
}

/// one device host request to the installed service, the reply as it came
pub(crate) fn host_request(message: &[u8]) -> Result<Vec<u8>, String> {
    request_bytes(message, SECURITY_IDENTIFICATION, 13_000)
        .map_err(|error| format!("Setsu Mix virtual device service: {error}"))
}

fn request_bytes(
    packet: &[u8],
    level: FILE_FLAGS_AND_ATTRIBUTES,
    timeout_ms: u32,
) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let expected = service_pid()?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let pipe = loop {
        match open_pipe_as(PIPE, level) {
            Ok(pipe) => break pipe,
            Err(error) if matches_error(&error, ERROR_PIPE_BUSY.0) && Instant::now() < deadline => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                let _ = unsafe { WaitNamedPipeW(PIPE, remaining.as_millis().max(1) as u32) };
            }
            Err(error)
                if Instant::now() < deadline && matches_error(&error, ERROR_FILE_NOT_FOUND.0) =>
            {
                std::thread::sleep(POLL);
            }
            Err(error) => return Err(error.into()),
        }
    };
    let pipe_handle = HANDLE(pipe.as_raw_handle());
    let mut actual = 0;
    unsafe { GetNamedPipeServerProcessId(pipe_handle, &mut actual)? };
    if actual != expected || service_pid()? != actual {
        return Err("The named pipe is owned by a different process".into());
    }
    Ok(transact_bytes(pipe_handle, packet, timeout_ms)?)
}

fn read_staged(pipe: HANDLE) -> Result<Vec<(&'static str, Vec<u8>)>, Box<dyn std::error::Error>> {
    unsafe { ImpersonateNamedPipeClient(pipe)? };
    let result = (|| {
        let mut token = HANDLE::default();
        unsafe {
            OpenThreadToken(GetCurrentThread(), TOKEN_QUERY | TOKEN_IMPERSONATE, true, &mut token)?
        };
        let token = unsafe { OwnedHandle::from_raw_handle(token.0) };
        let mut profile = vec![0_u16; 1024];
        let mut size = profile.len() as u32;
        unsafe {
            GetUserProfileDirectoryW(
                HANDLE(token.as_raw_handle()),
                Some(PWSTR(profile.as_mut_ptr())),
                &mut size,
            )?
        };
        let profile = String::from_utf16_lossy(&profile[..size.saturating_sub(1) as usize]);
        let dir = PathBuf::from(profile).join(UPDATE_DIR);
        let mut files = Vec::new();
        for name in UPDATABLE {
            match std::fs::read(dir.join(name)) {
                Ok(bytes) => files.push((name, bytes)),
                Err(error) if error.kind() == io::ErrorKind::NotFound && name != ENGINE_EXE => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok::<_, Box<dyn std::error::Error>>(files)
    })();
    let _ = unsafe { RevertToSelf() };
    result
}

fn install_staged(pipe: HANDLE, installed: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    let dir = installed.parent().ok_or("engine has no folder")?;
    for (name, bytes) in read_staged(pipe)? {
        replace_running(&dir.join(name), &bytes)?;
    }
    Ok(())
}

/// windows lets a running exe be renamed but not overwritten, the old process keeps its file
pub fn replace_running(target: &std::path::Path, bytes: &[u8]) -> io::Result<()> {
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_owned();
    let dir = target.parent().unwrap_or(std::path::Path::new("."));
    // leftovers from earlier swaps, still locked while an old engine runs from them
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&format!("{name}.old")) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let stamp = std::time::UNIX_EPOCH.elapsed().map_or(0, |d| d.as_millis());
    let old = dir.join(format!("{name}.old-{stamp}"));
    let moved = target.exists() && std::fs::rename(target, &old).is_ok();
    std::fs::write(target, bytes).inspect_err(|_| {
        if moved {
            let _ = std::fs::remove_file(target);
            let _ = std::fs::rename(&old, target);
        }
    })
}

fn pipe_io(
    pipe: HANDLE,
    timeout_ms: u32,
    start: impl FnOnce(*mut OVERLAPPED) -> windows::core::Result<()>,
) -> windows::core::Result<u32> {
    let mut op = OVERLAPPED::default();
    if let Err(error) = start(&mut op)
        && !matches_error(&error, ERROR_IO_PENDING.0)
    {
        return Err(error);
    }
    let mut size = 0;
    unsafe {
        if let Err(error) = GetOverlappedResultEx(pipe, &op, &mut size, timeout_ms, false) {
            let _ = CancelIoEx(pipe, Some(&op));
            let _ = GetOverlappedResult(pipe, &op, &mut size, true);
            return Err(error);
        }
    }
    Ok(size)
}

#[cfg(test)]
fn transact(pipe: HANDLE, request: &[u8; 8], timeout_ms: u32) -> io::Result<u8> {
    match transact_bytes(pipe, request, timeout_ms)?.as_slice() {
        [code] => Ok(*code),
        _ => Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid virtual device reply")),
    }
}

fn transact_bytes(pipe: HANDLE, request: &[u8], timeout_ms: u32) -> io::Result<Vec<u8>> {
    let mut reply = vec![0u8; PIPE_BUFFER];
    let mut bytes = 0;
    unsafe { SetNamedPipeHandleState(pipe, Some(&PIPE_READMODE_MESSAGE), None, None)? };
    let result = pipe_io(pipe, timeout_ms, |op| unsafe {
        TransactNamedPipe(
            pipe,
            Some(request.as_ptr().cast()),
            request.len() as u32,
            Some(reply.as_mut_ptr().cast()),
            PIPE_BUFFER as u32,
            &mut bytes,
            Some(op),
        )
    });
    match result {
        Ok(0) => Err(io::Error::new(io::ErrorKind::InvalidData, "Invalid virtual device reply")),
        Ok(size) => {
            reply.truncate(size as usize);
            Ok(reply)
        }
        Err(e) if matches_error(&e, WAIT_TIMEOUT.0) => {
            Err(io::Error::new(io::ErrorKind::TimedOut, "Virtual device service timed out"))
        }
        Err(e) => Err(e.into()),
    }
}

fn matches_error(error: &windows::core::Error, code: u32) -> bool {
    error.code() == windows::core::HRESULT::from_win32(code)
}

fn pipe_available(pipe: HANDLE) -> windows::core::Result<u32> {
    let mut available = 0;
    unsafe { PeekNamedPipe(pipe, None, 0, None, Some(&mut available), None)? };
    Ok(available)
}

fn receive<const N: usize>(pipe: HANDLE) -> Option<[u8; N]> {
    receive_message(pipe)?.try_into().ok()
}

fn receive_message(pipe: HANDLE) -> Option<Vec<u8>> {
    let mut packet = vec![0; PIPE_BUFFER];
    let size =
        pipe_io(pipe, 1000, |op| unsafe { ReadFile(pipe, Some(&mut packet), None, Some(op)) })
            .ok()?;
    if pipe_available(pipe).ok()? != 0 {
        return None;
    }
    packet.truncate(size as usize);
    Some(packet)
}

fn write(pipe: HANDLE, bytes: &[u8]) -> io::Result<()> {
    let size = pipe_io(pipe, 1000, |op| unsafe { WriteFile(pipe, Some(bytes), None, Some(op)) })?;
    if size as usize != bytes.len() {
        return Err(io::Error::new(io::ErrorKind::WriteZero, "Incomplete service message"));
    }
    Ok(())
}

fn account_sid(sid: &str) -> bool {
    let Some(parts) = sid.strip_prefix("S-1-5-21-").or_else(|| sid.strip_prefix("S-1-12-1-"))
    else {
        return false;
    };
    parts.split('-').count() == 4 && parts.split('-').all(|part| part.parse::<u32>().is_ok())
}

struct PipeSecurity(PSECURITY_DESCRIPTOR);

impl Drop for PipeSecurity {
    fn drop(&mut self) {
        let _ = unsafe { LocalFree(Some(HLOCAL(self.0.0))) };
    }
}

fn listen(name: PCWSTR, sid: &str) -> Result<OwnedHandle, Box<dyn std::error::Error>> {
    if !account_sid(sid) {
        return Err("The installer did not provide an owner account SID".into());
    }
    let sddl = HSTRING::from(format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x{PIPE_ACCESS:x};;;{sid})"));
    let mut descriptor = PipeSecurity(PSECURITY_DESCRIPTOR::default());
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(&sddl, 1, &mut descriptor.0, None)?;
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0.0,
        ..Default::default()
    };
    let pipe = unsafe {
        CreateNamedPipeW(
            name,
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            PIPE_BUFFER as u32,
            PIPE_BUFFER as u32,
            0,
            Some(&attributes),
        )
    };
    if pipe.is_invalid() {
        return Err(windows::core::Error::from_thread().into());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(pipe.0) })
}

fn client_is_mixer(pipe: HANDLE, installed: &std::path::Path) -> bool {
    let path = || -> Result<PathBuf, Box<dyn std::error::Error>> {
        let mut pid = 0;
        unsafe { GetNamedPipeClientProcessId(pipe, &mut pid)? };
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)? };
        let process = unsafe { OwnedHandle::from_raw_handle(process.0) };
        let mut path = vec![0_u16; 32_768];
        let mut size = path.len() as u32;
        unsafe {
            QueryFullProcessImageNameW(
                HANDLE(process.as_raw_handle()),
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut size,
            )?;
        }
        use std::os::windows::ffi::OsStringExt;
        Ok(PathBuf::from(std::ffi::OsString::from_wide(&path[..size as usize])).canonicalize()?)
    };
    path().is_ok_and(|path| path == installed)
}

fn request_stop(stop: &AtomicBool, name: PCWSTR) {
    stop.store(true, Ordering::Release);
    drop(open_pipe(name));
}

fn serve(
    pipe: &OwnedHandle,
    installed: &std::path::Path,
    stop: &AtomicBool,
    host: Option<&Host>,
) -> windows::core::Result<()> {
    let stopping = || stop.load(Ordering::Acquire);
    let pipe = HANDLE(pipe.as_raw_handle());
    while !stopping() {
        match pipe_io(pipe, u32::MAX, |op| unsafe { ConnectNamedPipe(pipe, Some(op)) }) {
            Ok(_) => {}
            Err(error) if matches_error(&error, ERROR_PIPE_CONNECTED.0) => {}
            Err(error) if matches_error(&error, ERROR_NO_DATA.0) => {
                let _ = unsafe { DisconnectNamedPipe(pipe) };
                continue;
            }
            Err(error) => return Err(error),
        }
        if !stopping() && client_is_mixer(pipe, installed) {
            let message = receive_message(pipe).unwrap_or_default();
            let hosted = host.zip(super::host::decode::<HostRequest>(&message));
            let reply = if let Some((host, request)) = hosted {
                let mut client = 0;
                let _ = unsafe { GetNamedPipeClientProcessId(pipe, &mut client) };
                super::host::encode(&host.handle(request, client))
            } else {
                let packet = <[u8; 8]>::try_from(message.as_slice()).ok();
                let result = if packet == Some(UPDATE) {
                    install_staged(pipe, installed).is_ok()
                } else {
                    packet.and_then(|packet| decode(packet).ok()).is_some_and(|request| {
                        !stopping()
                            && ipc::driver_path()
                                .and_then(|driver| ipc::invoke(request, &driver))
                                .is_ok()
                    })
                };
                vec![u8::from(!result)]
            };
            if write(pipe, &reply).is_ok() && !stopping() {
                let _ = receive::<1>(pipe);
            }
        }
        let _ = unsafe { DisconnectNamedPipe(pipe) };
    }
    Ok(())
}

fn status(handle: SERVICE_STATUS_HANDLE, state: SERVICE_STATUS_CURRENT_STATE, code: u32) {
    let pending = state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING;
    let _ = unsafe {
        SetServiceStatus(
            handle,
            &SERVICE_STATUS {
                dwServiceType: SERVICE_WIN32_OWN_PROCESS,
                dwCurrentState: state,
                dwControlsAccepted: if state == SERVICE_RUNNING {
                    SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SESSIONCHANGE
                } else {
                    0
                },
                dwWin32ExitCode: code,
                dwWaitHint: if pending { 15_000 } else { 0 },
                dwCheckPoint: u32::from(pending),
                ..Default::default()
            },
        )
    };
}

unsafe extern "system" fn control(
    command: u32,
    event: u32,
    _: *mut std::ffi::c_void,
    _: *mut std::ffi::c_void,
) -> u32 {
    if command == SERVICE_CONTROL_STOP {
        request_stop(&STOPPING, PIPE);
    }
    if command == SERVICE_CONTROL_SESSIONCHANGE && event == WTS_SESSION_LOGON {
        LOGON.store(true, Ordering::Release);
        if let Some(watchdog) = WATCHDOG.get() {
            watchdog.unpark();
        }
    }
    0
}

// windows goes through its Run key one by one, with 50 programs in there setsu's turn came 80 s
// after the logon. the entry still says whether the user wants it, only the start is earlier.
// None while their part of the registry is not loaded
fn wants_autostart(owner: &str) -> Option<bool> {
    use windows::Win32::System::Registry::{HKEY_USERS, RRF_RT_ANY, RegGetValueW};
    let read = |key: &str, buffer: &mut [u8]| {
        let key = HSTRING::from(format!(r"{owner}\Software\Microsoft\Windows\CurrentVersion\{key}"));
        let mut size = buffer.len() as u32;
        let to = Some(buffer.as_mut_ptr().cast());
        unsafe { RegGetValueW(HKEY_USERS, &key, NAME, RRF_RT_ANY, None, to, Some(&mut size)) }
    };
    let mut command = [0; 2048];
    let found = read("Run", &mut command);
    if found == ERROR_FILE_NOT_FOUND && !profile_loaded(owner) {
        return None;
    }
    // task manager's startup page, an odd first byte is off
    let mut approved = [0; 64];
    let off = read(r"Explorer\StartupApproved\Run", &mut approved).is_ok() && approved[0] & 1 == 1;
    Some(found.is_ok() && !off)
}

fn profile_loaded(owner: &str) -> bool {
    use windows::Win32::System::Registry::{HKEY, HKEY_USERS, KEY_READ, RegCloseKey, RegOpenKeyExW};
    let mut key = HKEY::default();
    let path = HSTRING::from(format!(r"{owner}\Software"));
    let open = unsafe { RegOpenKeyExW(HKEY_USERS, &path, None, KEY_READ, &mut key) }.is_ok();
    if open {
        let _ = unsafe { RegCloseKey(key) };
    }
    open
}

fn watch(host: &Host, owner: &str, installed: &std::path::Path) {
    let uptime = Duration::from_millis(unsafe {
        windows::Win32::System::SystemInformation::GetTickCount64()
    });
    // the logon may have been before there was anyone to tell
    let mut until = (uptime < BOOT).then(|| Instant::now() + Duration::from_secs(3));
    while !STOPPING.load(Ordering::Acquire) {
        let now = Instant::now();
        host.watch(now);
        if LOGON.swap(false, Ordering::AcqRel) {
            until = Some(now + LOGON_WAIT);
        }
        if let Some(end) = until {
            let done = host.has_engine()
                || match wants_autostart(owner) {
                    Some(true) => launch_engine(owner, installed).is_ok(),
                    Some(false) => true,
                    None => false,
                };
            if done || now >= end {
                until = None;
            }
        }
        let wait = if until.is_some() { LOGON_RETRY } else { Duration::from_secs(1) };
        std::thread::park_timeout(wait);
    }
}

unsafe extern "system" fn service_main(_: u32, _: *mut PWSTR) {
    let Ok(handle) = (unsafe { RegisterServiceCtrlHandlerExW(NAME, Some(control), None) }) else {
        return;
    };
    status(handle, SERVICE_START_PENDING, 0);
    let result = (|| {
        let owner = std::env::args().nth(1).ok_or("Missing service owner SID")?;
        let installed = mixer_path()?;
        let mixer = installed.clone();
        let pipe = listen(PIPE, &owner)?;
        let host = std::sync::Arc::new(Host::new(
            RING_PREFIX.into(),
            Some(owner.clone()),
            Box::new(|request| ipc::driver_path().and_then(|driver| ipc::invoke(request, &driver))),
            Box::new({
                let (owner, installed) = (owner.clone(), installed.clone());
                move || launch_engine(&owner, &installed)
            }),
        ));
        let watchdog = std::thread::spawn({
            let host = host.clone();
            move || watch(&host, &owner, &installed)
        });
        let _ = WATCHDOG.set(watchdog.thread().clone());
        status(handle, SERVICE_RUNNING, 0);
        let served = serve(&pipe, &mixer, &STOPPING, Some(&host));
        let _ = watchdog.join();
        served?;
        status(handle, SERVICE_STOP_PENDING, 0);
        Ok::<(), Box<dyn std::error::Error>>(())
    })();
    status(handle, SERVICE_STOPPED, if result.is_ok() { 0 } else { 31 });
}

pub fn run() -> windows::core::Result<()> {
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(NAME.0.cast_mut()),
            lpServiceProc: Some(service_main),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) }
}

/// the engine runs as the owner in their session, never as system. only an active session of
/// the account the service was installed for gets one
fn launch_engine(owner: &str, exe: &std::path::Path) -> Result<(), String> {
    use windows::Win32::Security::{GetTokenInformation, TOKEN_USER, TokenUser};
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
    use windows::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSActive, WTSEnumerateSessionsW,
        WTSFreeMemory, WTSQueryUserToken,
    };
    use windows::Win32::System::Threading::{
        CREATE_UNICODE_ENVIRONMENT, CreateProcessAsUserW, PROCESS_INFORMATION, STARTUPINFOW,
    };

    let token_sid = |token: HANDLE| -> Option<String> {
        let mut size = 0;
        let _ = unsafe { GetTokenInformation(token, TokenUser, None, 0, &mut size) };
        let mut buffer = vec![0u8; size as usize];
        unsafe { GetTokenInformation(token, TokenUser, Some(buffer.as_mut_ptr().cast()), size, &mut size) }.ok()?;
        let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
        let mut text = PWSTR::null();
        unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) }.ok()?;
        let sid = unsafe { text.to_string() }.ok();
        let _ = unsafe { LocalFree(Some(HLOCAL(text.0.cast()))) };
        sid
    };

    let mut sessions: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
    let mut count = 0;
    unsafe { WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut sessions, &mut count) }
        .map_err(|e| e.to_string())?;
    let ids: Vec<u32> = unsafe { std::slice::from_raw_parts(sessions, count as usize) }
        .iter()
        .filter(|session| session.State == WTSActive)
        .map(|session| session.SessionId)
        .collect();
    unsafe { WTSFreeMemory(sessions.cast()) };

    let token = ids
        .into_iter()
        .find_map(|id| {
            let mut token = HANDLE::default();
            unsafe { WTSQueryUserToken(id, &mut token) }.ok()?;
            let token = unsafe { OwnedHandle::from_raw_handle(token.0) };
            (token_sid(HANDLE(token.as_raw_handle())).as_deref() == Some(owner)).then_some(token)
        })
        .ok_or("the owner has no active session")?;
    let token = HANDLE(token.as_raw_handle());

    let mut environment = std::ptr::null_mut();
    unsafe { CreateEnvironmentBlock(&mut environment, Some(token), false) }.map_err(|e| e.to_string())?;
    let mut command: Vec<u16> =
        format!("\"{}\" --headless", exe.display()).encode_utf16().chain([0]).collect();
    let mut desktop: Vec<u16> = "winsta0\\default".encode_utf16().chain([0]).collect();
    let folder = HSTRING::from(exe.parent().unwrap_or(exe).as_os_str());
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        lpDesktop: PWSTR(desktop.as_mut_ptr()),
        ..Default::default()
    };
    let mut process = PROCESS_INFORMATION::default();
    let result = unsafe {
        CreateProcessAsUserW(
            Some(token),
            &HSTRING::from(exe.as_os_str()),
            Some(PWSTR(command.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_UNICODE_ENVIRONMENT,
            Some(environment),
            &folder,
            &startup,
            &mut process,
        )
    };
    let _ = unsafe { DestroyEnvironmentBlock(environment) };
    result.map_err(|e| e.to_string())?;
    unsafe {
        let _ = windows::Win32::Foundation::CloseHandle(process.hThread);
        let _ = windows::Win32::Foundation::CloseHandle(process.hProcess);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_versioned_local_attach_requests() {
        let request = Attach::new(50_002, 2).unwrap();
        let packet = encode(request);
        assert_eq!(decode(packet).unwrap().port, 50_002);
        assert_eq!(decode(packet).unwrap().device, 2);
        let mut invalid = packet;
        invalid[3] = 9;
        assert!(decode(invalid).is_err());
        let mut invalid = packet;
        invalid[4..6].copy_from_slice(&80_u16.to_le_bytes());
        assert!(decode(invalid).is_err());
        let mut invalid = packet;
        invalid[6..8].copy_from_slice(&31_u16.to_le_bytes());
        assert!(decode(invalid).is_err());
    }

    #[test]
    fn replace_running_swaps_the_file_and_clears_older_leftovers() -> io::Result<()> {
        let dir = std::env::temp_dir().join(format!("setsu-swap-{}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        let target = dir.join("engine.exe");
        std::fs::write(&target, b"one")?;
        replace_running(&target, b"two")?;
        std::thread::sleep(Duration::from_millis(5));
        replace_running(&target, b"three")?;
        assert_eq!(std::fs::read(&target)?, b"three");
        let leftovers = std::fs::read_dir(&dir)?.count();
        std::fs::remove_dir_all(&dir)?;
        assert_eq!(leftovers, 2);
        Ok(())
    }

    #[test]
    fn an_account_nobody_is_logged_on_with_has_no_answer_yet() {
        assert_eq!(wants_autostart("S-1-5-21-1-2-3-1001"), None);
        assert_eq!(wants_autostart(".DEFAULT"), Some(false));
    }

    #[test]
    fn owner_must_be_an_account_sid() {
        assert!(account_sid("S-1-5-21-1-2-3-1001"));
        assert!(account_sid("S-1-12-1-1-2-3-1001"));
        assert!(!account_sid("S-1-1-0"));
        assert!(!account_sid("S-1-5-21-1-2-3-1001)(A;;GA;;;WD"));
    }

    #[test]
    fn local_pipe_transfers_requests_with_restricted_client_access()
    -> Result<(), Box<dyn std::error::Error>> {
        let account = std::process::Command::new("whoami.exe")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()?;
        let account = String::from_utf8_lossy(&account.stdout);
        let sid = account.trim().split(',').next_back().ok_or("Missing test SID")?;
        let name = HSTRING::from(format!(r"\\.\pipe\OpenWaveVdev-test-{}", std::process::id()));
        let name = PCWSTR(name.as_ptr());
        let server = listen(name, sid.trim_matches('"'))?;
        let peer = open_pipe(name)?;
        let client_pipe = HANDLE(peer.as_raw_handle());
        let server_pipe = HANDLE(server.as_raw_handle());
        let mut client_pid = 0;
        unsafe { GetNamedPipeClientProcessId(server_pipe, &mut client_pid)? };
        assert_eq!(client_pid, std::process::id());
        write(client_pipe, &[0; 9])?;
        assert_eq!(receive::<8>(server_pipe), None);
        assert_eq!(pipe_available(server_pipe)?, 0);

        let packet = encode(Attach::new(54_000, 1)?);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let pipe = HANDLE(server.as_raw_handle());
                let timer = crate::realtime::HighResTimer::new();
                for _ in 0..10 {
                    assert_eq!(receive(pipe), Some(packet));
                    timer.sleep(Duration::from_millis(2));
                    write(pipe, &[0]).unwrap();
                }
                assert_eq!(receive(pipe), Some(packet));
                write(pipe, &[0, 0]).unwrap();
            });
            for _ in 0..10 {
                assert_eq!(transact(client_pipe, &packet, 1000).unwrap(), 0);
            }
            assert!(transact(client_pipe, &packet, 1000).is_err());
            drop(peer);
        });
        unsafe { DisconnectNamedPipe(server_pipe)? };

        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let (done, result) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _ = done.send(serve(&server, std::path::Path::new("unused"), &worker_stop, None));
        });
        assert!(unsafe { WaitNamedPipeW(name, 1000) }.as_bool());
        for _ in 0..100 {
            let peer = open_pipe(name)?;
            assert!(unsafe { WaitNamedPipeW(name, 1000) }.as_bool());
            assert!(pipe_available(HANDLE(peer.as_raw_handle())).is_err());
        }
        request_stop(&stop, name);
        result.recv_timeout(Duration::from_secs(2))??;
        worker.join().unwrap();

        let server = listen(name, sid.trim_matches('"'))?;
        let installed = std::env::current_exe()?.canonicalize()?;
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let worker = std::thread::spawn(move || serve(&server, &installed, &worker_stop, None));
        assert!(unsafe { WaitNamedPipeW(name, 1000) }.as_bool());
        for _ in 0..10 {
            let peer = open_pipe(name)?;
            assert_eq!(transact(HANDLE(peer.as_raw_handle()), &[0; 8], 1000)?, 1);
            drop(peer);
            assert!(unsafe { WaitNamedPipeW(name, 1500) }.as_bool());
        }
        for invalid in [&packet[..7], &[0; 9][..]] {
            let peer = open_pipe(name)?;
            let handle = HANDLE(peer.as_raw_handle());
            write(handle, invalid)?;
            assert_eq!(receive::<1>(handle), Some([1]), "{}-byte request", invalid.len());
            drop(peer);
            assert!(unsafe { WaitNamedPipeW(name, 1500) }.as_bool());
        }
        let stalled = open_pipe(name)?;
        assert_eq!(transact(HANDLE(stalled.as_raw_handle()), &[0; 8], 1000)?, 1);
        assert!(unsafe { WaitNamedPipeW(name, 2000) }.as_bool());
        assert!(pipe_available(HANDLE(stalled.as_raw_handle())).is_err());
        drop(stalled);
        request_stop(&stop, name);
        worker.join().unwrap()?;

        let _silent_server = listen(name, sid.trim_matches('"'))?;
        let peer = open_pipe(name)?;
        let error = transact(HANDLE(peer.as_raw_handle()), &packet, 10).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        Ok(())
    }

    #[test]
    fn devices_and_their_audio_outlive_an_engine_through_the_pipe()
    -> Result<(), Box<dyn std::error::Error>> {
        use super::super::host::{Client, Host};
        let account = std::process::Command::new("whoami.exe")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()?;
        let account = String::from_utf8_lossy(&account.stdout);
        let sid = account.trim().split(',').next_back().ok_or("Missing test SID")?.trim_matches('"').to_owned();
        let pid = std::process::id();
        let pipe_name = format!(r"\\.\pipe\OpenWaveVdev-test-host-{pid}");
        let name = HSTRING::from(&pipe_name);
        let server = listen(PCWSTR(name.as_ptr()), &sid)?;
        let attached = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let host = std::sync::Arc::new(Host::new(
            format!(r"Local\SetsuMixTest-{pid}-pipe-"),
            None,
            Box::new({
                let attached = attached.clone();
                move |request: Attach| {
                    attached.lock().unwrap().push(request.device);
                    Ok(())
                }
            }),
            Box::new(|| Ok(())),
        ));
        let installed = std::env::current_exe()?.canonicalize()?;
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let worker = std::thread::spawn({
            let (host, stop) = (host.clone(), stop.clone());
            move || serve(&server, &installed, &stop, Some(&host))
        });
        let client = || {
            let pipe_name = pipe_name.clone();
            Client::new(Box::new(move |bytes: &[u8]| {
                let name = HSTRING::from(&pipe_name);
                let _ = unsafe { WaitNamedPipeW(PCWSTR(name.as_ptr()), 2000) };
                let pipe = open_pipe(PCWSTR(name.as_ptr())).map_err(|e| e.to_string())?;
                transact_bytes(HANDLE(pipe.as_raw_handle()), bytes, 2000).map_err(|e| e.to_string())
            }))
        };
        let id = "2a5e0147-f90f-4bb3-96f8-34f299603f4f";
        let spec = |channels| super::super::VirtualDeviceSpec {
            id: id.into(),
            name: "Music".into(),
            direction: super::super::VirtualDirection::Input,
            sample_rate: 48_000,
            channels,
        };

        let mut first = client();
        assert!(first.hello()?.is_empty());
        let ring = first.ensure(spec(2))?;
        assert_eq!(attached.lock().unwrap().len(), 1);
        let mut cursor = ring.cursor();
        ring.push_frames([[7, 7], [8, 8]]);
        // the engine dies without a word, nothing reaches the service
        drop(first);

        let mut second = client();
        assert_eq!(second.hello()?, vec![spec(2)], "the device survived the engine");
        let again = second.ensure(spec(2))?;
        // the stub attach never connects, so a kept device looks dropped by windows
        assert_eq!(attached.lock().unwrap().len(), 2, "a kept but disconnected device is attached again");
        assert_eq!(again.pop(&mut cursor), Some([7, 7]), "the ring kept its audio");
        assert_eq!(again.pop(&mut cursor), Some([8, 8]));

        second.rename(id, "Songs")?;
        assert_eq!(second.list()?[0].name, "Songs");
        second.ensure(spec(1))?;
        assert_eq!(attached.lock().unwrap().len(), 3, "a new format means a new device");
        assert_eq!(second.list()?[0].channels, 1);
        second.release()?;
        assert!(second.list()?.is_empty());

        // a service from before hosting answers with one byte, the engine falls back
        let legacy = Client::new(Box::new(|_: &[u8]| Ok(vec![1])));
        assert!(legacy.hello().is_err());

        request_stop(&stop, PCWSTR(name.as_ptr()));
        worker.join().unwrap()?;
        Ok(())
    }
}
