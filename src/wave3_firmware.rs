use crate::wave3::DeviceModel;
use std::io::Read;
use std::path::PathBuf;

const MAX_IMAGE_BYTES: usize = 1024 * 1024;
const HEADER_BYTES: usize = 64;
const SUFFIX_BYTES: usize = 16;

const IMAGES: [(DeviceModel, u16, &str); 4] = [
    (DeviceModel::Wave3Mk1, 0x0070, "wave_3_firmware.dfu"),
    (DeviceModel::Wave1, 0x006e, "wave_1_firmware.dfu"),
    (DeviceModel::WaveXlr, 0x007d, "wave_xlr_firmware.dfu"),
    (DeviceModel::XlrDock, 0x00a6, "xlr_dock_main_V4_ELGATO_firmware.dfu"),
];

fn descriptor(model: DeviceModel) -> Result<(u16, &'static str), String> {
    IMAGES
        .iter()
        .find(|(device, _, _)| *device == model)
        .map(|(_, pid, name)| (*pid, *name))
        .ok_or_else(|| format!("No supported firmware image for {}", model.display_name()))
}

pub fn supported(model: DeviceModel) -> bool {
    descriptor(model).is_ok()
}

pub fn inventory() -> Vec<std::sync::Arc<Image>> {
    IMAGES
        .iter()
        .filter_map(|(model, _, _)| read_installed(*model).ok().map(std::sync::Arc::new))
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(pub [u8; 3]);

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let [major, minor, patch] = self.0;
        write!(f, "{major}.{minor}.{patch}")
    }
}

pub fn installed_directory() -> Result<PathBuf, String> {
    let root = std::env::var_os("ProgramW6432")
        .or_else(|| std::env::var_os("ProgramFiles"))
        .ok_or("Windows Program Files is unavailable")?;
    Ok(PathBuf::from(root).join(r"Elgato\WaveLink\Firmware"))
}

pub fn installed_version(model: DeviceModel) -> Result<Version, String> {
    Ok(read_installed(model)?.version)
}

pub struct Image {
    pub model: DeviceModel,
    pub version: Version,
    pub transfer_bytes: Vec<u8>,
}

pub fn read_installed(model: DeviceModel) -> Result<Image, String> {
    read(&installed_directory()?.join(descriptor(model)?.1), model)
}

pub fn read(path: &std::path::Path, model: DeviceModel) -> Result<Image, String> {
    let mut image = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take((MAX_IMAGE_BYTES + 1) as u64).read_to_end(&mut image))
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let version = image_version(&image, model)?;
    image.truncate(image.len() - SUFFIX_BYTES);
    Ok(Image { model, version, transfer_bytes: image })
}

fn image_version(image: &[u8], model: DeviceModel) -> Result<Version, String> {
    let pid = descriptor(model)?.0;
    if !(HEADER_BYTES + SUFFIX_BYTES + 1..=MAX_IMAGE_BYTES).contains(&image.len()) {
        return Err("Invalid Wave firmware image size".into());
    }
    let (body, suffix) = image.split_at(image.len() - SUFFIX_BYTES);
    if &body[..6] != b"DFU@\x04\x00" || &suffix[6..12] != b"\x00\x01UFD\x10" {
        return Err("Unsupported Wave firmware image format".into());
    }
    if body[15..17] != [0x0f, 0xd9]
        || body[17..19] != pid.to_be_bytes()
        || suffix[2..4] != pid.to_le_bytes()
        || suffix[4..6] != [0xd9, 0x0f]
    {
        return Err("The firmware image is for a different USB device".into());
    }
    let payload_size = u32::from_be_bytes(body[25..29].try_into().unwrap()) as usize;
    if payload_size != body.len() - HEADER_BYTES {
        return Err("The firmware header does not match the payload size".into());
    }
    let crc = !crc32fast::hash(&image[..image.len() - 4]);
    if suffix[12..] != crc.to_le_bytes() {
        return Err("The firmware image failed its checksum".into());
    }
    if [body[7], body[9], body[11]] != [0; 3] {
        return Err("Unsupported Wave firmware version encoding".into());
    }
    Ok(Version([body[6], body[8], body[10]]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installed_images_only_match_their_own_product() {
        for (model, _, name) in IMAGES {
            let Ok(dir) = installed_directory() else { continue };
            let path = dir.join(name);
            if !path.is_file() {
                continue;
            }
            let image = std::fs::read(path).unwrap();
            for (other, _, _) in IMAGES {
                assert_eq!(image_version(&image, other).is_ok(), model == other);
            }
        }
        assert!(!supported(DeviceModel::WaveNeo));
    }

    #[test]
    fn firmware_image_requires_matching_device_and_checksum() {
        let image_version = |image: &[u8]| super::image_version(image, DeviceModel::Wave3Mk1);
        let mut image = [0; 96];
        image[..12].copy_from_slice(b"DFU@\x04\x00\x01\x00\x02\x00\x02\x00");
        image[15..19].copy_from_slice(&[0x0f, 0xd9, 0, 0x70]);
        image[25..29].copy_from_slice(&16_u32.to_be_bytes());
        image[82..86].copy_from_slice(&[0x70, 0, 0xd9, 0x0f]);
        image[86..92].copy_from_slice(b"\x00\x01UFD\x10");
        let crc = !crc32fast::hash(&image[..92]);
        image[92..].copy_from_slice(&crc.to_le_bytes());
        assert_eq!(image_version(&image).unwrap().to_string(), "1.2.2");

        image[28] ^= 1;
        assert_eq!(
            image_version(&image).unwrap_err(),
            "The firmware header does not match the payload size"
        );
        image[28] ^= 1;
        image[64] ^= 1;
        assert_eq!(image_version(&image).unwrap_err(), "The firmware image failed its checksum");
        image[18] = 0x6e;
        assert_eq!(
            image_version(&image).unwrap_err(),
            "The firmware image is for a different USB device"
        );
        assert!(image_version(&image[..80]).is_err());
    }
}
