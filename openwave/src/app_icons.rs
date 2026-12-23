use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::Win32::Foundation::SIZE;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, GetDIBits, GetObjectW, HBITMAP, HGDIOBJ,
};
use windows::Win32::UI::Shell::{IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_ICONONLY};
use windows::core::PCWSTR;

// width, height, rgba
type Pixels = (u32, u32, Vec<u8>);

// the page draws them at up to 48 px. SHGetFileInfo stops at 32
const SIZE_PX: i32 = 64;

/// rgba for the control socket (`app_icons`). needs com on the calling thread
pub fn rgba(path: &Path) -> Option<Pixels> {
    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(std::iter::once(0)).collect();
    let bitmap = unsafe {
        let item: IShellItemImageFactory = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()?;
        item.GetImage(SIZE { cx: SIZE_PX, cy: SIZE_PX }, SIIGBF_ICONONLY).ok()?
    };
    let pixels = pixels(bitmap);
    unsafe {
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
    }
    pixels
}

fn pixels(bitmap: HBITMAP) -> Option<Pixels> {
    let mut bmp = BITMAP::default();
    let got = unsafe {
        GetObjectW(
            HGDIOBJ(bitmap.0),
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
    let mut buf = vec![0u8; (width * height * 4) as usize];
    let hdc = unsafe { CreateCompatibleDC(None) };
    if hdc.is_invalid() {
        return None;
    }
    let lines = unsafe {
        GetDIBits(
            hdc,
            bitmap,
            0,
            height,
            Some(buf.as_mut_ptr().cast()),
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
    // the shell hands out premultiplied bgra, the page wants plain rgba
    let opaque = buf.as_chunks::<4>().0.iter().all(|px| px[3] == 0);
    for px in buf.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
        if opaque {
            px[3] = 255;
        } else if px[3] != 0 {
            let alpha = u32::from(px[3]);
            for c in &mut px[..3] {
                *c = (u32::from(*c) * 255 / alpha).min(255) as u8;
            }
        }
    }
    Some((width, height, buf))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_shell_has_an_icon_for_a_local_exe() {
        let _ = wasapi::initialize_mta().ok();
        let (width, height, rgba) = super::rgba(&std::env::current_exe().unwrap()).unwrap();
        assert_eq!(rgba.len(), (width * height * 4) as usize);
    }

    // OW_ICONS="a.exe;b.exe" cargo test --profile fast icons_of_this_pc -- --ignored, writes raw rgba to temp
    #[test]
    #[ignore]
    fn icons_of_this_pc() {
        let _ = wasapi::initialize_mta().ok();
        for (i, path) in std::env::var("OW_ICONS").unwrap().split(';').enumerate() {
            let (width, height, rgba) = super::rgba(path.as_ref()).unwrap();
            println!("{path} {width}x{height}");
            std::fs::write(std::env::temp_dir().join(format!("icon{i}.rgba")), rgba).unwrap();
        }
    }
}
