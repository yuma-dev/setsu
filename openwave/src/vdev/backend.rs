use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VirtualDirection {
    Input,
    Output,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct VirtualDeviceSpec {
    pub id: String,
    pub name: String,
    pub direction: VirtualDirection,
    pub sample_rate: u32,
    pub channels: u16,
}

impl VirtualDeviceSpec {
    pub fn validate(&self) -> Result<(), String> {
        if !valid_virtual_id(&self.id) {
            return Err("Invalid virtual device UUID".into());
        }
        validate_name(&self.name)?;
        if !matches!(self.sample_rate, 48_000 | 96_000) || !matches!(self.channels, 1 | 2) {
            return Err("Virtual devices require mono or stereo at 48 or 96 kHz".into());
        }
        Ok(())
    }
}

pub fn valid_virtual_id(id: &str) -> bool {
    let uuid = id.as_bytes();
    uuid.len() == 36
        && uuid.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
}

pub(crate) fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name.encode_utf16().count() > 80
        || name.chars().any(char::is_control)
    {
        return Err("Enter a device name of 1–80 characters without control characters".into());
    }
    Ok(())
}

pub trait VirtualBackend {
    type Handle;

    fn list_devices(&self) -> Vec<VirtualDeviceSpec>;
    fn create_device(&mut self, spec: VirtualDeviceSpec) -> Result<Self::Handle, String>;
    fn rename_device(&mut self, id: &str, name: &str) -> Result<(), String>;
    fn remove_device(&mut self, id: &str) -> Result<(), String>;
}
