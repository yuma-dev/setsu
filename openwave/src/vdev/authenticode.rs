use std::io;
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::Security::Cryptography::{CERT_NAME_ATTR_TYPE, CertGetNameStringW};
use windows::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO,
    WTD_CHOICE_FILE, WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT, WTD_REVOKE_WHOLECHAIN,
    WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvCertFromChain,
    WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows::core::{HSTRING, PCWSTR};

pub(crate) fn open_read_only(path: &Path) -> io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().read(true).share_mode(1).open(path)
}

pub(crate) fn verify_publisher(
    path: &Path,
    file: &std::fs::File,
    allowed: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    let path = HSTRING::from(path.as_os_str());
    let mut info = WINTRUST_FILE_INFO {
        cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32,
        pcwszFilePath: PCWSTR(path.as_ptr()),
        hFile: HANDLE(file.as_raw_handle()),
        ..Default::default()
    };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_WHOLECHAIN,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        dwProvFlags: WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT,
        ..Default::default()
    };
    let mut policy = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    unsafe {
        let status =
            WinVerifyTrust(HWND::default(), &mut policy, (&mut data as *mut WINTRUST_DATA).cast());
        let result = if status == 0 {
            let organization = signer_organization(&data);
            if organization.as_deref().is_some_and(allowed) {
                Ok(())
            } else {
                Err("The installer publisher does not match the expected publisher".into())
            }
        } else {
            Err(format!(
                "Windows could not verify the installer signature (0x{:08X})",
                status as u32
            ))
        };
        data.dwStateAction = WTD_STATEACTION_CLOSE;
        WinVerifyTrust(HWND::default(), &mut policy, (&mut data as *mut WINTRUST_DATA).cast());
        result
    }
}

unsafe fn signer_organization(data: &WINTRUST_DATA) -> Option<String> {
    let provider = unsafe { WTHelperProvDataFromStateData(data.hWVTStateData) };
    if provider.is_null() {
        return None;
    }
    let signer = unsafe { WTHelperGetProvSignerFromChain(provider, 0, false, 0) };
    if signer.is_null() {
        return None;
    }
    let leaf = unsafe { WTHelperGetProvCertFromChain(signer, 0).as_ref()? };
    if leaf.pCert.is_null() {
        return None;
    }
    let mut buffer = [0; 256];
    let length = unsafe {
        CertGetNameStringW(
            leaf.pCert,
            CERT_NAME_ATTR_TYPE,
            0,
            Some(c"2.5.4.10".as_ptr().cast()),
            Some(&mut buffer),
        )
    } as usize;
    (2..=buffer.len()).contains(&length).then(|| String::from_utf16_lossy(&buffer[..length - 1]))
}
