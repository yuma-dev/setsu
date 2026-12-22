use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE};
use windows::Win32::System::Threading::CreateMutexW;
use windows::core::w;

// one engine per session. upstream openwave holds the same name, two of them would fight over the devices
pub struct MixerInstance(HANDLE);

impl MixerInstance {
    pub fn open() -> windows::core::Result<Option<Self>> {
        let handle = unsafe { CreateMutexW(None, false, w!("Local\\OpenWaveMixer"))? };
        if unsafe { GetLastError() } != ERROR_ALREADY_EXISTS {
            return Ok(Some(Self(handle)));
        }
        let _ = unsafe { CloseHandle(handle) };
        Ok(None)
    }
}

impl Drop for MixerInstance {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}
