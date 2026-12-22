// windows keeps the name a device had the first time it was plugged in, on the device itself, and
// shows that one on every attach until the engine has renamed the endpoint. so a device from before
// a rename (or from the OpenWave days) came back under its old name for a few seconds. the service
// is system and may write it, before the attach
use windows::Win32::Devices::DeviceAndDriverInstallation::*;
use windows::Win32::Devices::Properties::{DEVPROP_TYPE_STRING, DEVPROPTYPE};
use windows::Win32::Foundation::DEVPROPKEY;
use windows::core::{GUID, HSTRING, PCWSTR};

use super::backend::VirtualDeviceSpec;

const FRIENDLY_NAME: DEVPROPKEY =
    DEVPROPKEY { fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0), pid: 14 };
// still there while the device is unplugged, the normal parent is not
const LAST_PARENT: DEVPROPKEY =
    DEVPROPKEY { fmtid: GUID::from_u128(0x83da6326_97a6_4088_9453_a1923f573b29), pid: 10 };

pub(super) fn label(name: &str) -> String {
    format!("{name} (Setsu Mix)")
}

/// a device windows has never seen has no node yet and takes the usb string, nothing to do then
pub(super) fn name_before_attach(spec: &VirtualDeviceSpec) {
    let want = label(&spec.name);
    for node in audio_nodes(&spec.id) {
        if text(node, &FRIENDLY_NAME).as_deref() == Some(want.as_str()) {
            continue;
        }
        let value: Vec<u8> = want.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect();
        let _ = unsafe {
            CM_Set_DevNode_PropertyW(node, &FRIENDLY_NAME, DEVPROP_TYPE_STRING, Some(&value), 0)
        };
    }
}

// the audio function sits under the usb device that carries our id
fn audio_nodes(id: &str) -> Vec<u32> {
    let filter = HSTRING::from(format!(r"USB\{}&MI_00", super::USB_VID_PID));
    let mut size = 0;
    let flags = CM_GETIDLIST_FILTER_ENUMERATOR;
    if unsafe { CM_Get_Device_ID_List_SizeW(&mut size, &filter, flags) } != CR_SUCCESS {
        return Vec::new();
    }
    let mut list = vec![0_u16; size as usize];
    if unsafe { CM_Get_Device_ID_ListW(&filter, &mut list, flags) } != CR_SUCCESS {
        return Vec::new();
    }
    list.split(|unit| *unit == 0)
        .filter(|path| !path.is_empty())
        .filter_map(|path| {
            let path: Vec<u16> = path.iter().copied().chain([0]).collect();
            let mut node = 0;
            let found = unsafe {
                CM_Locate_DevNodeW(&mut node, PCWSTR(path.as_ptr()), CM_LOCATE_DEVNODE_PHANTOM)
            };
            (found == CR_SUCCESS).then_some(node)
        })
        .filter(|node| {
            text(*node, &LAST_PARENT).is_some_and(|parent| {
                parent.rsplit('\\').next().is_some_and(|serial| serial.eq_ignore_ascii_case(id))
            })
        })
        .collect()
}

fn text(node: u32, key: &DEVPROPKEY) -> Option<String> {
    let mut kind = DEVPROPTYPE::default();
    let mut buffer = [0_u8; 1024];
    let mut size = buffer.len() as u32;
    let result = unsafe {
        CM_Get_DevNode_PropertyW(node, key, &mut kind, Some(buffer.as_mut_ptr()), &mut size, 0)
    };
    if result != CR_SUCCESS || kind != DEVPROP_TYPE_STRING {
        return None;
    }
    let units: Vec<u16> = buffer[..size as usize]
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .take_while(|unit| *unit != 0)
        .collect();
    Some(String::from_utf16_lossy(&units))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_device_has_no_node() {
        assert!(audio_nodes("2a5e0147-f90f-4bb3-96f8-34f299603f4f").is_empty());
    }

    #[test]
    #[ignore = "reads the devices of this pc, SETSU_DEVICE is one of their ids"]
    fn finds_a_known_device_plugged_in_or_not() {
        let nodes = audio_nodes(&std::env::var("SETSU_DEVICE").unwrap());
        assert_eq!(nodes.len(), 1);
        println!("{:?}", text(nodes[0], &FRIENDLY_NAME));
    }
}
