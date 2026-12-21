// named sections for the device rings, so a ring outlives the engine that writes into it
use std::io;
use std::ptr::NonNull;

use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Memory::{
    CreateFileMappingW, FILE_MAP_ALL_ACCESS, FILE_MAP_READ, FILE_MAP_WRITE,
    MEMORY_BASIC_INFORMATION, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile, OpenFileMappingW,
    PAGE_READWRITE, UnmapViewOfFile, VirtualQuery,
};
use windows::core::HSTRING;

pub(crate) struct Section {
    handle: HANDLE,
    view: NonNull<u8>,
}

// the view is plain memory shared through atomics only
unsafe impl Send for Section {}
unsafe impl Sync for Section {}

impl Section {
    /// `owner` is the account sid that may map it read/write besides system and admins
    pub(crate) fn create(name: &str, size: usize, owner: Option<&str>) -> io::Result<Self> {
        let descriptor = match owner {
            // 0x6 is SECTION_MAP_WRITE | SECTION_MAP_READ, enough for MapViewOfFile and no more
            Some(sid) => Some(Descriptor::new(&format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x6;;;{sid})"))?),
            None => None,
        };
        let attributes = descriptor.as_ref().map(|d| SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: d.0.0,
            ..Default::default()
        });
        let handle = unsafe {
            CreateFileMappingW(
                HANDLE(-1_isize as _),
                attributes.as_ref().map(std::ptr::from_ref),
                PAGE_READWRITE,
                0,
                size as u32,
                &HSTRING::from(name),
            )
        }?;
        // someone else made it first, never adopt a section we did not create
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            let _ = unsafe { CloseHandle(handle) };
            return Err(io::Error::new(io::ErrorKind::AlreadyExists, "device ring name is taken"));
        }
        Self::map(handle, size, FILE_MAP_ALL_ACCESS.0)
    }

    pub(crate) fn open(name: &str, size: usize) -> io::Result<Self> {
        let access = FILE_MAP_READ.0 | FILE_MAP_WRITE.0;
        let handle = unsafe {
            OpenFileMappingW(access, false, &HSTRING::from(name))
        }?;
        Self::map(handle, size, access)
    }

    fn map(handle: HANDLE, size: usize, access: u32) -> io::Result<Self> {
        let view = unsafe {
            MapViewOfFile(handle, windows::Win32::System::Memory::FILE_MAP(access), 0, 0, size)
        };
        let Some(view) = NonNull::new(view.Value.cast::<u8>()) else {
            let error = io::Error::last_os_error();
            let _ = unsafe { CloseHandle(handle) };
            return Err(error);
        };
        let section = Self { handle, view };
        // a section made smaller than ours would fault on the first ring access
        let mut info = MEMORY_BASIC_INFORMATION::default();
        let queried = unsafe {
            VirtualQuery(Some(view.as_ptr().cast()), &mut info, size_of::<MEMORY_BASIC_INFORMATION>())
        };
        if queried == 0 || info.RegionSize < size {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "device ring is too small"));
        }
        Ok(section)
    }

    pub(crate) fn as_ptr(&self) -> NonNull<u8> {
        self.view
    }
}

impl Drop for Section {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(MEMORY_MAPPED_VIEW_ADDRESS { Value: self.view.as_ptr().cast() });
            let _ = CloseHandle(self.handle);
        }
    }
}

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Descriptor {
    fn new(sddl: &str) -> io::Result<Self> {
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &HSTRING::from(sddl),
                1,
                &mut descriptor,
                None,
            )
        }?;
        Ok(Self(descriptor))
    }
}

impl Drop for Descriptor {
    fn drop(&mut self) {
        let _ = unsafe { LocalFree(Some(HLOCAL(self.0.0))) };
    }
}
