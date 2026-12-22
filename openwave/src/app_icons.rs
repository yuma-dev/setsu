use std::collections::HashMap;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, TryRecvError};

use slint::{Image, Rgba8Pixel, SharedPixelBuffer};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDIBits, GetObjectW, HGDIOBJ,
};
use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
use windows::Win32::UI::Shell::{SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGetFileInfoW};
use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};
use windows::core::PCWSTR;

const ICON_TRIM_THRESHOLD: usize = 64;
type Pixels = SharedPixelBuffer<Rgba8Pixel>;

#[derive(Default)]
pub struct AppIconCache {
    cache: HashMap<PathBuf, Option<Image>>,
    queued: Vec<PathBuf>,
    loading: Option<Receiver<(PathBuf, Pixels)>>,
    cleared: bool,
}

impl AppIconCache {
    pub fn get_or_queue(&mut self, path: &Path) -> Option<Image> {
        if let Some(cached) = self.cache.get(path) {
            return cached.clone();
        }
        self.cache.insert(path.to_owned(), None);
        self.queued.push(path.to_owned());
        None
    }

    pub fn poll(&mut self) -> bool {
        let mut changed = std::mem::take(&mut self.cleared);
        while let Some(rx) = &self.loading {
            match rx.try_recv() {
                Ok((path, pixels)) => {
                    if let Some(entry) = self.cache.get_mut(&path) {
                        *entry = Some(Image::from_rgba8(pixels));
                        changed = true;
                    }
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => self.loading = None,
            }
        }
        changed
    }

    fn retain_live(&mut self, live: &[crate::app_routing::Application]) {
        let paths: std::collections::HashSet<_> = live.iter().map(|app| app.exe_path()).collect();
        self.cache.retain(|path, _| paths.contains(path.as_path()));
        self.queued.retain(|path| paths.contains(path.as_path()));
    }

    pub fn load_queued(&mut self, live: &[crate::app_routing::Application]) {
        if self.cache.len() > ICON_TRIM_THRESHOLD && self.cache.len() > live.len() {
            self.retain_live(live);
        }
        if self.loading.is_some() || self.queued.is_empty() {
            return;
        }
        let paths = std::mem::take(&mut self.queued);
        let (tx, rx) = mpsc::channel();
        self.loading = Some(rx);
        std::thread::spawn(move || {
            if wasapi::initialize_mta().is_err() {
                return;
            }
            for path in paths {
                if let Some(pixels) = extract_exe_icon(&path)
                    && tx.send((path, pixels)).is_err()
                {
                    break;
                }
            }
            unsafe { wasapi::deinitialize() };
        });
    }

    pub fn on_hide(&mut self, live: &[crate::app_routing::Application]) {
        self.loading = None;
        self.queued.clear();
        let before = self.cache.len();
        self.cache.retain(|_, image| image.is_some());
        if !self.cache.is_empty() {
            self.retain_live(live);
        }
        self.cleared |= before != self.cache.len();
    }
}

/// 32 px rgba for the control socket (`app_icons`), the same lookup the panel uses. needs com on
/// the calling thread
pub fn rgba(path: &Path) -> Option<(u32, u32, Vec<u8>)> {
    let pixels = extract_exe_icon(path)?;
    Some((pixels.width(), pixels.height(), pixels.as_bytes().to_vec()))
}

fn extract_exe_icon(path: &Path) -> Option<Pixels> {
    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(std::iter::once(0)).collect();
    let mut info = SHFILEINFOW::default();
    let res = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut info),
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    };
    if res == 0 || info.hIcon.is_invalid() {
        return None;
    }
    let img = hicon_to_image(info.hIcon);
    unsafe {
        let _ = DestroyIcon(info.hIcon);
    }
    img
}

fn hicon_to_image(hicon: HICON) -> Option<Pixels> {
    let mut icon_info = ICONINFO::default();
    unsafe { GetIconInfo(hicon, &mut icon_info).ok()? };

    let result = (|| {
        if icon_info.hbmColor.is_invalid() {
            return None;
        }
        let mut bmp = BITMAP::default();
        let got = unsafe {
            GetObjectW(
                HGDIOBJ(icon_info.hbmColor.0),
                size_of::<BITMAP>() as i32,
                Some((&raw mut bmp).cast()),
            )
        };
        if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
            return None;
        }
        let width = bmp.bmWidth as u32;
        let height = bmp.bmHeight as u32;
        if width > 1024 || height > 1024 {
            return None;
        }
        let _ = width.checked_mul(height)?.checked_mul(4)?;
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: bmp.bmWidth,
                biHeight: -bmp.bmHeight,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut buf = SharedPixelBuffer::<Rgba8Pixel>::new(width, height);
        let hdc = unsafe { CreateCompatibleDC(None) };
        if hdc.is_invalid() {
            return None;
        }
        let lines = unsafe {
            GetDIBits(
                hdc,
                icon_info.hbmColor,
                0,
                height,
                Some(buf.make_mut_bytes().as_mut_ptr().cast()),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        unsafe {
            let _ = DeleteDC(hdc);
        }
        if lines == 0 {
            return None;
        }
        let dst = buf.make_mut_bytes();
        let mut has_alpha = false;
        for px in dst.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
            if px[3] != 0 {
                has_alpha = true;
            }
        }
        if !has_alpha {
            for px in dst.as_chunks_mut::<4>().0 {
                px[3] = 255;
            }
        }
        Some(buf)
    })();

    unsafe {
        if !icon_info.hbmColor.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(icon_info.hbmColor.0));
        }
        if !icon_info.hbmMask.is_invalid() {
            let _ = DeleteObject(HGDIOBJ(icon_info.hbmMask.0));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hiding_keeps_live_icons_and_cancels_outstanding_lookups() {
        let mut icons = AppIconCache::default();
        let path = Path::new("test.exe");
        assert!(icons.get_or_queue(path).is_none());
        assert!(icons.get_or_queue(path).is_none());
        assert_eq!(icons.queued.len(), 1);
        let (tx, rx) = mpsc::channel();
        icons.loading = Some(rx);
        assert!(!icons.poll());
        tx.send((icons.queued.pop().unwrap(), Pixels::new(1, 1))).unwrap();
        assert!(icons.poll());
        assert!(icons.get_or_queue(path).is_some());
        assert!(!icons.poll());
        let live = crate::app_routing::Application::new(1, "test.exe".into());
        let pending = Path::new("pending.exe");
        assert!(icons.get_or_queue(pending).is_none());
        icons.on_hide(&[live]);
        assert!(icons.poll());
        assert!(!icons.poll());
        assert!(tx.send((pending.into(), Pixels::new(1, 1))).is_err());
        assert!(icons.get_or_queue(path).is_some());
        assert!(icons.queued.is_empty());
        assert!(icons.get_or_queue(pending).is_none());
        assert_eq!(icons.queued.len(), 1);
        icons.on_hide(&[]);
        assert!(icons.get_or_queue(path).is_none());
    }

    #[test]
    fn shell_worker_loads_a_local_executable() {
        let mut icons = AppIconCache::default();
        let path = std::env::current_exe().unwrap();
        assert!(icons.get_or_queue(&path).is_none());
        icons.load_queued(&[]);
        let start = std::time::Instant::now();
        while !icons.poll() {
            assert!(icons.loading.is_some() && start.elapsed().as_secs() < 5);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(icons.get_or_queue(&path).is_some());
        assert!(icons.queued.is_empty());
    }
}
