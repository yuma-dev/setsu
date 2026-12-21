use std::fs::OpenOptions;
use std::os::windows::ffi::OsStringExt;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, WAIT_OBJECT_0};
use windows::Win32::Storage::FileSystem::FILE_SHARE_READ;
use windows::Win32::System::ApplicationInstallationAndServicing::{
    INSTALLPROPERTY_INSTALLSOURCE, INSTALLPROPERTY_PACKAGENAME, INSTALLPROPERTY_VERSIONSTRING,
    INSTALLSTATE_ABSENT, INSTALLSTATE_LOCAL, MSIHANDLE, MsiCloseHandle, MsiDatabaseOpenViewW,
    MsiEnumRelatedProductsW, MsiGetComponentPathW, MsiGetProductInfoW, MsiOpenDatabaseW,
    MsiQueryFeatureStateW, MsiRecordGetStringW, MsiViewExecute, MsiViewFetch,
};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::Win32::System::Threading::{GetExitCodeProcess, INFINITE, WaitForSingleObject};
use windows::Win32::UI::Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{HSTRING, PCWSTR, PWSTR, w};

const UPGRADE_CODE: PCWSTR = w!("{F5ED7042-CC19-479E-941F-81DEDAB4E188}");
const FEATURE: PCWSTR = w!("VirtualDeviceService");
const MIXER_COMPONENT: PCWSTR = w!("{16274183-B977-4E94-8ABA-E471975D2E71}");
const MAX_SETUP_BYTES: u64 = 128 << 20;

pub(super) struct Product {
    code: HSTRING,
    pub installed: bool,
}

impl Product {
    fn info(&self, property: PCWSTR) -> Result<String, String> {
        let mut value = [0_u16; 32_768];
        let mut length = value.len() as u32;
        msi_result(unsafe {
            MsiGetProductInfoW(
                &self.code,
                property,
                Some(PWSTR(value.as_mut_ptr())),
                Some(&mut length),
            )
        })?;
        String::from_utf16(&value[..length as usize]).map_err(|error| error.to_string())
    }

    fn cache(&self) -> Option<PathBuf> {
        let mut path = [0_u16; 32_768];
        let mut length = path.len() as u32;
        let state = unsafe {
            MsiGetComponentPathW(
                &self.code,
                MIXER_COMPONENT,
                Some(PWSTR(path.as_mut_ptr())),
                Some(&mut length),
            )
        };
        if state != INSTALLSTATE_LOCAL {
            return None;
        }
        let mixer = PathBuf::from(std::ffi::OsString::from_wide(&path[..length as usize]));
        Some(mixer.parent()?.join("InstallerSource"))
    }
}

pub(super) fn product() -> Option<Product> {
    for index in 0.. {
        let mut code = [0_u16; 39];
        let result =
            unsafe { MsiEnumRelatedProductsW(UPGRADE_CODE, None, index, PWSTR(code.as_mut_ptr())) };
        if result != ERROR_SUCCESS.0 {
            break;
        }
        let state = unsafe { MsiQueryFeatureStateW(PCWSTR(code.as_ptr()), FEATURE) };
        if state == INSTALLSTATE_LOCAL || state == INSTALLSTATE_ABSENT {
            return Some(Product {
                code: HSTRING::from_wide(&code[..38]),
                installed: state == INSTALLSTATE_LOCAL,
            });
        }
    }
    None
}

struct MsiHandle(MSIHANDLE);

impl Drop for MsiHandle {
    fn drop(&mut self) {
        if self.0.0 != 0 {
            unsafe { MsiCloseHandle(self.0) };
        }
    }
}

fn msi_result(code: u32) -> Result<(), String> {
    if code == ERROR_SUCCESS.0 { Ok(()) } else { Err(format!("Windows Installer error {code}")) }
}

fn read_value(database: MSIHANDLE, sql: PCWSTR) -> Result<String, String> {
    let mut view = MsiHandle(MSIHANDLE(0));
    let mut row = MsiHandle(MSIHANDLE(0));
    let mut value = [0_u16; 128];
    let mut length = value.len() as u32;
    unsafe {
        msi_result(MsiDatabaseOpenViewW(database, sql, &mut view.0))?;
        msi_result(MsiViewExecute(view.0, MSIHANDLE(0)))?;
        msi_result(MsiViewFetch(view.0, &mut row.0))?;
        msi_result(MsiRecordGetStringW(
            row.0,
            1,
            Some(PWSTR(value.as_mut_ptr())),
            Some(&mut length),
        ))?;
    }
    String::from_utf16(&value[..length as usize]).map_err(|error| error.to_string())
}

fn validate_msi(path: &Path, product: Option<&Product>, version: &str) -> Result<(), String> {
    let path = HSTRING::from(path.as_os_str());
    let mut database = MsiHandle(MSIHANDLE(0));
    let valid = unsafe { MsiOpenDatabaseW(&path, PCWSTR::null(), &mut database.0) }
        == ERROR_SUCCESS.0
        && read_value(
            database.0,
            w!("SELECT `Value` FROM `Property` WHERE `Property`='UpgradeCode'"),
        )
        .is_ok_and(|code| code.eq_ignore_ascii_case("{F5ED7042-CC19-479E-941F-81DEDAB4E188}"))
        && read_value(
            database.0,
            w!("SELECT `Value` FROM `Property` WHERE `Property`='ProductVersion'"),
        )
        .is_ok_and(|actual| actual == version)
        && product.is_none_or(|product| {
            read_value(
                database.0,
                w!("SELECT `Value` FROM `Property` WHERE `Property`='ProductCode'"),
            )
            .is_ok_and(|code| code.eq_ignore_ascii_case(&product.code.to_string_lossy()))
        })
        && read_value(
            database.0,
            w!("SELECT `Feature` FROM `Feature` WHERE `Feature`='VirtualDeviceService'"),
        )
        .is_ok();
    valid.then_some(()).ok_or("The setup package does not match this OpenWave installation.".into())
}

pub(super) enum Change {
    Install,
    AddFeature(Product),
    RemoveFeature(Product),
}

fn open_setup(path: &Path) -> Result<std::fs::File, std::io::Error> {
    OpenOptions::new().read(true).share_mode(FILE_SHARE_READ.0).open(path)
}

fn setup_source(
    product: Option<&Product>,
    version: &str,
) -> Result<(PathBuf, Option<tempfile::TempDir>), String> {
    if version.split('.').count() != 3
        || !version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return Err("Invalid OpenWave version".into());
    }
    let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
    let asset = format!("OpenWave-{version}-win-{arch}.msi");
    let name = product
        .map(|product| product.info(INSTALLPROPERTY_PACKAGENAME))
        .transpose()?
        .unwrap_or_else(|| asset.clone());
    if Path::new(&name).file_name().and_then(|name| name.to_str()) != Some(name.as_str())
        || name.contains([':', '"'])
        || !name.to_ascii_lowercase().ends_with(".msi")
    {
        return Err("Invalid OpenWave setup filename".into());
    }

    let adjacent = std::env::current_exe().ok().map(|exe| exe.with_file_name(&name));
    let cached = product.and_then(Product::cache).map(|folder| folder.join(&name));
    let original = product
        .and_then(|product| product.info(INSTALLPROPERTY_INSTALLSOURCE).ok())
        .filter(|source| !source.is_empty())
        .map(|source| PathBuf::from(source).join(&name));
    for path in [cached, adjacent, original].into_iter().flatten() {
        if path.is_file() && validate_msi(&path, product, version).is_ok() {
            return Ok((path, None));
        }
    }

    let temporary = tempfile::tempdir().map_err(|error| error.to_string())?;
    let path = temporary.path().join(name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    let url = format!("{}/releases/download/v{version}/{asset}", crate::updater::REPO_URL);
    crate::updater::download_pinned_https(&url, &mut file, MAX_SETUP_BYTES, true)
        .map_err(|error| format!("Could not download OpenWave {version} setup: {error}"))?;
    drop(file);
    Ok((path, Some(temporary)))
}

impl Change {
    pub(super) fn run(self) -> Result<(), String> {
        let mut system = [0_u16; 32_768];
        let length = unsafe { GetSystemDirectoryW(Some(&mut system)) } as usize;
        if length == 0 || length >= system.len() {
            return Err("Windows Installer path unavailable".into());
        }
        let exe =
            PathBuf::from(std::ffi::OsString::from_wide(&system[..length])).join("msiexec.exe");
        let exe = HSTRING::from(exe.as_os_str());
        let mut setup = None;
        let option = match &self {
            Self::Install | Self::AddFeature(_) => {
                let product = match &self {
                    Self::AddFeature(product) => Some(product),
                    _ => None,
                };
                let version = product
                    .map(|product| product.info(INSTALLPROPERTY_VERSIONSTRING))
                    .transpose()?
                    .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into());
                let (path, temporary) = setup_source(product, &version)?;
                let lock = open_setup(&path).map_err(|error| error.to_string())?;
                validate_msi(&path, product, &version)?;
                let path = path.to_str().ok_or("Installer path contains invalid Unicode")?;
                if path.contains('"') {
                    return Err("Invalid installer path".into());
                }
                setup = Some((lock, temporary));
                if product.is_some() {
                    format!("/i \"{path}\" ADDLOCAL=VirtualDeviceService")
                } else {
                    format!("/i \"{path}\"")
                }
            }
            Self::RemoveFeature(product) => {
                format!("/i {} REMOVE=VirtualDeviceService", product.code)
            }
        };
        let arguments = HSTRING::from(format!("{option} /passive /norestart"));
        let mut execute = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOCLOSEPROCESS,
            lpVerb: w!("runas"),
            lpFile: PCWSTR(exe.as_ptr()),
            lpParameters: PCWSTR(arguments.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        unsafe { ShellExecuteExW(&mut execute) }.map_err(|error| error.to_string())?;
        if execute.hProcess.is_invalid() {
            return Err("Windows Installer did not start".into());
        }
        let result = (|| {
            if unsafe { WaitForSingleObject(execute.hProcess, INFINITE) } != WAIT_OBJECT_0 {
                return Err("Could not wait for Windows Installer".into());
            }
            let mut exit = 0;
            unsafe { GetExitCodeProcess(execute.hProcess, &mut exit) }
                .map_err(|error| error.to_string())?;
            match exit {
                0 => Ok(()),
                1602 => Err("Service setup was cancelled".into()),
                3010 => Err("Windows Installer requests a restart to finish service setup".into()),
                _ => Err(format!("Service setup failed with Windows Installer code {exit}")),
            }
        })();
        let _ = unsafe { CloseHandle(execute.hProcess) };
        drop(setup);
        result
    }
}
