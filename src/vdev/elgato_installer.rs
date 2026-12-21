use std::path::Path;

use crate::authenticode::open_read_only;
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_GETIDLIST_FILTER_ENUMERATOR, CM_GETIDLIST_FILTER_PRESENT, CM_GETIDLIST_FILTER_SERVICE,
    CM_Get_Device_ID_List_SizeW, CM_Get_Device_ID_ListW, CR_SUCCESS,
};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::core::{PCWSTR, w};

const INSTALLER_URL: &str =
    "https://edge.elgato.com/egc/windows/wavelink/2.0.6/WaveLink_2.0.6.3780_x64.msi";
const MAX_BYTES: u64 = 180 * 1024 * 1024;

fn supported_wave_usb_device(instance: &str) -> bool {
    let instance = instance.to_ascii_uppercase();
    let Some((id, _)) = instance
        .split_once('\\')
        .and_then(|(bus, rest)| (bus == "USB").then(|| rest.split_once('\\')).flatten())
    else {
        return false;
    };
    let Some(pid) =
        id.strip_prefix("VID_0FD9&PID_").and_then(|pid| u16::from_str_radix(pid, 16).ok())
    else {
        return false;
    };
    matches!(
        crate::wave3::DeviceModel::from_pid(pid),
        Some(
            crate::wave3::DeviceModel::Wave1
                | crate::wave3::DeviceModel::Wave3Mk1
                | crate::wave3::DeviceModel::WaveXlr
                | crate::wave3::DeviceModel::WaveNeo
                | crate::wave3::DeviceModel::XlrDock
        )
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DriverStatus {
    NoDevice,
    Missing,
    Installed,
}

impl DriverStatus {
    pub(crate) fn can_install(self) -> bool {
        cfg!(target_arch = "x86_64") && self == Self::Missing
    }
}

fn classify_driver(connected: bool, installed: bool) -> DriverStatus {
    match (connected, installed) {
        (false, _) => DriverStatus::NoDevice,
        (true, false) => DriverStatus::Missing,
        (true, true) => DriverStatus::Installed,
    }
}

pub(crate) fn driver_status() -> DriverStatus {
    let connected = has_wave_device(w!("USB"), CM_GETIDLIST_FILTER_ENUMERATOR);
    let installed = connected
        && (crate::wave3::driver_api_installed()
            || has_wave_device(w!("ElgatoUsbAudio"), CM_GETIDLIST_FILTER_SERVICE));
    classify_driver(connected, installed)
}

fn has_wave_device(filter: PCWSTR, flags: u32) -> bool {
    let flags = flags | CM_GETIDLIST_FILTER_PRESENT;
    let mut length = 0;
    if unsafe { CM_Get_Device_ID_List_SizeW(&mut length, filter, flags) } != CR_SUCCESS {
        return false;
    }
    let mut ids = vec![0; length as usize];
    if unsafe { CM_Get_Device_ID_ListW(filter, &mut ids, flags) } != CR_SUCCESS {
        return false;
    }
    ids.split(|&unit| unit == 0)
        .take_while(|id| !id.is_empty())
        .any(|id| supported_wave_usb_device(&String::from_utf16_lossy(id)))
}

pub(crate) enum InstallOutcome {
    Installed,
    RestartRequired,
}

pub(crate) fn install() -> Result<InstallOutcome, String> {
    if !driver_status().can_install() {
        return Err("No supported Wave device needs the Elgato driver".into());
    }
    let temporary = tempfile::tempdir().map_err(|error| error.to_string())?;
    let path = temporary.path().join("WaveLink.msi");
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    crate::updater::download_pinned_https(INSTALLER_URL, &mut file, MAX_BYTES, false)?;
    drop(file);
    let trusted_file = open_read_only(&path).map_err(|error| error.to_string())?;
    verify(&path, &trusted_file)?;
    let mut system = [0; 260];
    let length = unsafe { GetSystemDirectoryW(Some(&mut system)) } as usize;
    if length == 0 || length >= system.len() {
        return Err("Windows Installer could not be located".into());
    }
    let system = String::from_utf16_lossy(&system[..length]);
    let status = std::process::Command::new(Path::new(&system).join("msiexec.exe"))
        .arg("/i")
        .arg(&path)
        .arg("/norestart")
        .status()
        .map_err(|error| error.to_string())?;
    drop(trusted_file);
    match status.code() {
        Some(0) => Ok(InstallOutcome::Installed),
        Some(3010) => Ok(InstallOutcome::RestartRequired),
        Some(1602) => Err("Elgato installation cancelled".into()),
        _ => Err(format!("Elgato installation failed ({status})")),
    }
}

fn verify(path: &Path, file: &std::fs::File) -> Result<(), String> {
    crate::authenticode::verify_publisher(path, file, allowed_publisher)
}

fn allowed_publisher(organization: &str) -> bool {
    ["Corsair Memory, Inc.", "Corsair Gaming, Inc.", "Elgato Systems GmbH"].contains(&organization)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn driver_status_requires_a_connected_wave_device() {
        assert_eq!(classify_driver(false, false), DriverStatus::NoDevice);
        assert_eq!(classify_driver(false, true), DriverStatus::NoDevice);
        assert_eq!(classify_driver(true, false), DriverStatus::Missing);
        assert_eq!(classify_driver(true, true), DriverStatus::Installed);
    }

    #[test]
    fn detects_supported_physical_hardware() {
        assert!(supported_wave_usb_device(r"USB\VID_0FD9&PID_0070\SERIAL"));
        assert!(!supported_wave_usb_device(r"USB\VID_0FD9&PID_0071\DFU"));
        assert!(!supported_wave_usb_device(r"ROOT\VID_0FD9&PID_0096\0000"));
        assert!(!supported_wave_usb_device(r"USB\VID_1234&PID_0070\SERIAL"));
    }

    #[test]
    fn rejects_unsigned_and_similar_publishers() -> std::io::Result<()> {
        let temporary = tempfile::tempdir()?;
        let path = temporary.path().join("unsigned.msi");
        std::fs::write(&path, "unsigned")?;
        assert!(verify(&path, &open_read_only(&path)?).is_err());
        assert!(!allowed_publisher("Fake Corsair Memory, Inc."));
        Ok(())
    }

    #[test]
    #[ignore = "downloads the official 135 MiB package without launching it"]
    fn signed_package_passes_windows_trust() -> Result<(), Box<dyn std::error::Error>> {
        let temporary = tempfile::tempdir()?;
        let path = temporary.path().join("WaveLink.msi");
        let mut file = std::fs::File::create(&path)?;
        crate::updater::download_pinned_https(INSTALLER_URL, &mut file, MAX_BYTES, false)?;
        drop(file);
        verify(&path, &open_read_only(&path)?)?;
        Ok(())
    }
}
