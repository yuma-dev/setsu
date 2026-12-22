use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;

use windows::Win32::UI::Controls::Dialogs::{
    CommDlgExtendedError, GetOpenFileNameW, GetSaveFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
    OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
};
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
use windows::core::{PWSTR, w};

pub fn plugin_folder() -> Result<Option<PathBuf>, String> {
    use windows::Win32::Foundation::ERROR_CANCELLED;
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree, CoUninitialize,
    };
    use windows::Win32::UI::Shell::{
        FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog, SIGDN_FILESYSPATH,
    };
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = (|| -> windows::core::Result<Option<PathBuf>> {
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM)?;
            if let Err(error) = dialog.Show(Some(GetForegroundWindow())) {
                if error.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(error);
            }
            let name = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = PathBuf::from(std::ffi::OsString::from_wide(name.as_wide()));
            CoTaskMemFree(Some(name.0.cast()));
            Ok(Some(path))
        })();
        if initialized {
            CoUninitialize();
        }
        result.map_err(|error| error.to_string())
    }
}

pub enum FileKind {
    Firmware,
    VstEffect,
    VstPreset,
    WaveLinkRack,
    OpenWaveBackup,
    StreamDeckProfile,
}

pub fn dialog(save: bool, kind: FileKind) -> Result<Option<PathBuf>, String> {
    let mut buffer = vec![0u16; 32_768];
    let common = OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
    let (filter, extension) = match kind {
        FileKind::VstPreset => (w!("VST3 preset\0*.vstpreset\0"), w!("vstpreset")),
        FileKind::WaveLinkRack => (w!("Wave Link rack\0*.wavelink\0"), w!("wavelink")),
        FileKind::Firmware => (w!("Elgato firmware\0*.dfu\0"), w!("dfu")),
        FileKind::VstEffect => (w!("VST effect\0*.vst3;*.dll\0"), w!("vst3")),
        FileKind::OpenWaveBackup => (w!("Setsu Mix backup\0*.setsumix;*.openwave\0"), w!("setsumix")),
        FileKind::StreamDeckProfile => {
            (w!("Stream Deck profile\0*.streamDeckProfile\0"), w!("streamDeckProfile"))
        }
    };
    let mut options = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: unsafe { GetForegroundWindow() },
        lpstrFilter: filter,
        lpstrFile: PWSTR(buffer.as_mut_ptr()),
        nMaxFile: buffer.len() as u32,
        lpstrDefExt: extension,
        Flags: if save { common | OFN_OVERWRITEPROMPT } else { common | OFN_FILEMUSTEXIST },
        ..Default::default()
    };
    let chosen = unsafe {
        if save { GetSaveFileNameW(&mut options) } else { GetOpenFileNameW(&mut options) }
    };
    if chosen.as_bool() {
        let length = buffer.iter().position(|&word| word == 0).unwrap_or(buffer.len());
        Ok(Some(std::ffi::OsString::from_wide(&buffer[..length]).into()))
    } else {
        let error = unsafe { CommDlgExtendedError() }.0;
        if error == 0 {
            Ok(None)
        } else {
            Err(format!("Windows file picker failed (0x{error:04X})"))
        }
    }
}

pub mod vst3 {
    use std::fs::File;
    use std::io::{Read, Write};
    use std::path::Path;

    const HEADER: usize = 48;
    const FILE_LIMIT: u64 = 2 * 1024 * 1024;
    const ENTRY: usize = 20;

    pub fn read(path: &Path, class: [u8; 16]) -> Result<Vec<u8>, String> {
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|file| file.take(FILE_LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|error| error.to_string())?;
        if bytes.len() as u64 > FILE_LIMIT {
            return Err("The preset exceeds 2 MiB".into());
        }
        decode(&bytes, class)
    }

    pub fn write(path: &Path, class: [u8; 16], state: &[u8]) -> Result<(), String> {
        let bytes = encode(class, state)?;
        let parent =
            path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let mut staging =
            tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
        staging
            .write_all(&bytes)
            .and_then(|()| staging.as_file().sync_all())
            .map_err(|error| error.to_string())?;
        staging.persist(path).map_err(|error| error.error.to_string())?;
        Ok(())
    }

    fn class_text(mut class: [u8; 16]) -> String {
        class[..4].reverse();
        class[4..6].reverse();
        class[6..8].reverse();
        class.iter().map(|byte| format!("{byte:02X}")).collect()
    }

    fn decode(bytes: &[u8], class: [u8; 16]) -> Result<Vec<u8>, String> {
        if bytes.get(..4) != Some(b"VST3") || bytes.get(4..8) != Some(&1u32.to_le_bytes()) {
            return Err("Invalid VST3 preset header".into());
        }
        if !bytes.get(8..40).is_some_and(|id| id.eq_ignore_ascii_case(class_text(class).as_bytes()))
        {
            return Err("This preset belongs to a different VST3 plugin".into());
        }
        let invalid = || "Invalid VST3 preset chunk list".to_owned();
        let list = position(bytes, 40).filter(|offset| *offset >= HEADER).ok_or_else(invalid)?;
        let chunks = bytes.get(list..).ok_or_else(invalid)?;
        if chunks.get(..4) != Some(b"List") {
            return Err(invalid());
        }
        let entries =
            u32::from_le_bytes(chunks.get(4..8).ok_or_else(invalid)?.try_into().unwrap()) as usize;
        let directory = chunks
            .get(8..)
            .and_then(|tail| tail.get(..entries.checked_mul(ENTRY)?))
            .ok_or_else(invalid)?;
        let mut component = None;
        let mut controller = None;
        for entry in directory.as_chunks::<ENTRY>().0 {
            let target = match &entry[..4] {
                b"Comp" => &mut component,
                b"Cont" => &mut controller,
                _ => continue,
            };
            let offset =
                position(entry, 4).filter(|offset| *offset >= HEADER).ok_or_else(invalid)?;
            let end = position(entry, 12)
                .and_then(|size| offset.checked_add(size))
                .filter(|end| *end <= list)
                .ok_or_else(invalid)?;
            if target.replace(&bytes[offset..end]).is_some() {
                return Err(invalid());
            }
        }
        let component = component.ok_or("The preset has no VST3 component state")?;
        vst_audio::state::encode(component, controller.unwrap_or_default())
            .map_err(|error| error.to_string())
    }

    fn position(bytes: &[u8], index: usize) -> Option<usize> {
        usize::try_from(u64::from_le_bytes(bytes.get(index..index + 8)?.try_into().ok()?)).ok()
    }

    fn encode(class: [u8; 16], state: &[u8]) -> Result<Vec<u8>, String> {
        let (component, controller) =
            vst_audio::state::decode(state).map_err(|error| error.to_string())?;
        let list = HEADER + component.len() + controller.len();
        if (list + 8 + ENTRY * 2) as u64 > FILE_LIMIT {
            return Err("The preset exceeds 2 MiB".into());
        }
        let mut bytes = b"VST3".to_vec();
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(class_text(class).as_bytes());
        bytes.extend((list as u64).to_le_bytes());
        bytes.extend(component);
        bytes.extend(controller);
        bytes.extend(b"List");
        bytes.extend(2u32.to_le_bytes());
        for (tag, offset, data) in
            [(b"Comp", HEADER, component), (b"Cont", HEADER + component.len(), controller)]
        {
            bytes.extend(tag);
            bytes.extend((offset as u64).to_le_bytes());
            bytes.extend((data.len() as u64).to_le_bytes());
        }
        Ok(bytes)
    }

    #[test]
    fn preset_roundtrip_preserves_state_and_checks_identity_and_offsets() {
        let class = std::array::from_fn(|index| index as u8);
        assert_eq!(class_text(class), "030201000504070608090A0B0C0D0E0F");
        let state = vst_audio::state::encode(b"processor", b"editor").unwrap();
        let mut bytes = encode(class, &state).unwrap();
        assert_eq!(decode(&bytes, class).unwrap(), state);
        assert!(decode(&bytes, [0; 16]).is_err());
        bytes[40..48].fill(0xff);
        assert!(decode(&bytes, class).is_err());
    }
}
