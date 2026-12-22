use super::backend::{VirtualDeviceSpec, VirtualDirection};

pub const VID: u16 = 0x1209;
pub const PID: u16 = 0x0001;
pub const INTERFACES: [u8; 8] = [1, 1, 0x20, 0, 1, 2, 0x20, 0];
const DEVICE: [u8; 18] = [
    18,
    1,
    0,
    2,
    0xef,
    2,
    1,
    64,
    VID as u8,
    (VID >> 8) as u8,
    PID as u8,
    (PID >> 8) as u8,
    0,
    1,
    1,
    2,
    3,
    1,
];
// what windows draws the mic's volume slider over, in 1/256 db. without a range of its own windows
// makes one from -96 to +30, then 100% is 30 db too loud and nothing changed sits at 54%
const VOLUME_MIN: i16 = -96 * 256;
const VOLUME_MAX: i16 = 0;
const FEATURE_UNIT: u8 = 3;
const QUALIFIER: [u8; 10] = [10, 6, 0, 2, 0xef, 2, 1, 64, 1, 0];

pub struct Device {
    spec: VirtualDeviceSpec,
    configuration: u8,
    alternate: u8,
    // only remembered. the mix fader is the volume, the engine puts this one back to 0 db
    volume: i16,
}

impl Device {
    pub fn new(spec: VirtualDeviceSpec) -> Self {
        Self { spec, configuration: 0, alternate: 0, volume: VOLUME_MAX }
    }

    pub fn is_streaming(&self) -> bool {
        self.configuration == 1 && self.alternate == 1
    }

    pub fn control(&mut self, setup: &[u8; 8], data: &[u8]) -> Option<Vec<u8>> {
        let [kind, request, low, high, index_lo, index_hi, length_lo, length_hi] = *setup;
        let value = u16::from_le_bytes([low, high]);
        let index = u16::from_le_bytes([index_lo, index_hi]);
        let mut reply = match (kind, request) {
            (0x80, 6) => match (high, low) {
                (1, 0) => DEVICE.to_vec(),
                (2 | 7, 0) => configuration(&self.spec, high == 7),
                (3, 0) => vec![4, 3, 9, 4],
                (3, 1) => string("Setsu Mix"),
                (3, 2) => string(&format!("{} (Setsu Mix)", self.spec.name)),
                (3, 3) => string(&self.spec.id),
                (6, 0) => QUALIFIER.to_vec(),
                _ => return None,
            },
            (0x80..=0x82, 0) => vec![0, 0],
            (0x80, 8) => vec![self.configuration],
            (0, 9) if value <= 1 => {
                self.configuration = low;
                self.alternate = 0;
                Vec::new()
            }
            (0x81, 10) if index <= 1 => vec![if index == 1 { self.alternate } else { 0 }],
            (1, 11) if self.configuration == 1 && index == 1 && value <= 1 => {
                self.alternate = low;
                Vec::new()
            }
            (0xa1, 1) if index == 0x1000 && value == 0x0100 => {
                self.spec.sample_rate.to_le_bytes().to_vec()
            }
            (0xa1, 2) if index == 0x1000 && value == 0x0100 => {
                let mut range = vec![1, 0];
                range.extend(self.spec.sample_rate.to_le_bytes());
                range.extend(self.spec.sample_rate.to_le_bytes());
                range.extend([0; 4]);
                range
            }
            (0xa1, 1) if index == 0x1000 && value == 0x0200 => vec![1],
            (0xa1, 1) if self.is_volume(index, value) => self.volume.to_le_bytes().to_vec(),
            (0xa1, 2) if self.is_volume(index, value) => {
                let mut range = vec![1, 0];
                for part in [VOLUME_MIN, VOLUME_MAX, 128] {
                    range.extend(part.to_le_bytes());
                }
                range
            }
            (0x21, 1) if self.is_volume(index, value) => {
                self.volume =
                    i16::from_le_bytes([*data.first()?, *data.get(1)?]).clamp(VOLUME_MIN, VOLUME_MAX);
                Vec::new()
            }
            _ => return None,
        };
        reply.truncate(usize::from(u16::from_le_bytes([length_lo, length_hi])));
        Some(reply)
    }

    fn is_volume(&self, index: u16, value: u16) -> bool {
        self.spec.direction == VirtualDirection::Output
            && index == u16::from(FEATURE_UNIT) << 8
            && value == 0x0200
    }
}

pub fn configuration(spec: &VirtualDeviceSpec, full_speed: bool) -> Vec<u8> {
    let input = spec.direction == VirtualDirection::Input;
    let channels = spec.channels as u8;
    let channel_mask = if channels == 2 { 3 } else { 0 };
    let period_hz = if full_speed { 1_000 } else { 8_000 };
    let packet_bytes = (spec.sample_rate / period_hz * u32::from(channels) * 2) as u16;
    let packet_bytes = packet_bytes.to_le_bytes();
    let mut config = vec![9, if full_speed { 7 } else { 2 }, 0, 0, 2, 1, 0, 0x80, 50];
    config.extend([8, 11, 0, 2, 1, 0, 0x20, 2]);
    config.extend([9, 4, 0, 0, 0, 1, 1, 0x20, 0]);
    let feature = if input { 0 } else { 6 + 4 * (channels + 1) };
    config.extend([9, 0x24, 1, 0, 2, if input { 1 } else { 3 }, 46 + feature, 0, 0]);
    config.extend([8, 0x24, 0x0a, 0x10, 3, 5, 0, 0]);
    let it = if input { [1, 1] } else { [1, 2] };
    let ot = if input { [1, 3] } else { [1, 1] };
    config.extend([
        17,
        0x24,
        2,
        1,
        it[0],
        it[1],
        0,
        0x10,
        channels,
        channel_mask,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
    ]);
    let mut source = 1;
    if !input {
        // master volume only. mute stays with windows, claiming it here and not muting would leave
        // the mic open
        source = FEATURE_UNIT;
        config.extend([feature, 0x24, 6, FEATURE_UNIT, 1, 0x0c, 0, 0, 0]);
        config.extend(std::iter::repeat_n(0, 4 * usize::from(channels) + 1));
    }
    config.extend([12, 0x24, 3, 2, ot[0], ot[1], 0, source, 0x10, 0, 0, 0]);
    config.extend([9, 4, 1, 0, 0, 1, 2, 0x20, 0]);
    config.extend([9, 4, 1, 1, 1, 1, 2, 0x20, 0]);
    config.extend([
        16,
        0x24,
        1,
        if input { 1 } else { 2 },
        0,
        1,
        1,
        0,
        0,
        0,
        channels,
        channel_mask,
        0,
        0,
        0,
        0,
    ]);
    config.extend([6, 0x24, 2, 1, 2, 16]);
    config.extend([7, 5, if input { 1 } else { 0x81 }, 0x0d, packet_bytes[0], packet_bytes[1], 1]);
    config.extend([8, 0x25, 1, 0, 0, 0, 0, 0]);
    let total = (config.len() as u16).to_le_bytes();
    config[2..4].copy_from_slice(&total);
    config
}

fn string(value: &str) -> Vec<u8> {
    let mut bytes = vec![0, 3];
    for unit in value.encode_utf16() {
        bytes.extend(unit.to_le_bytes());
    }
    bytes[0] = bytes.len() as u8;
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(direction: VirtualDirection) -> VirtualDeviceSpec {
        VirtualDeviceSpec {
            id: "2a5e0147-f90f-4bb3-96f8-34f299603f4f".into(),
            name: "Test".into(),
            direction,
            sample_rate: 48_000,
            channels: 2,
        }
    }

    #[test]
    fn config_lengths_and_stream_directions() {
        for (direction, address) in [(VirtualDirection::Input, 1), (VirtualDirection::Output, 0x81)]
        {
            let config = configuration(&spec(direction), false);
            assert_eq!(usize::from(u16::from_le_bytes([config[2], config[3]])), config.len());
            let mut cursor = 0;
            let mut endpoint_seen = false;
            while cursor < config.len() {
                let length = usize::from(config[cursor]);
                assert!(length >= 2 && cursor + length <= config.len());
                if config[cursor + 1] == 5 {
                    assert_eq!(&config[cursor..cursor + length], &[7, 5, address, 0x0d, 24, 0, 1]);
                    endpoint_seen = true;
                }
                cursor += length;
            }
            assert!(endpoint_seen);
        }
    }

    #[test]
    fn a_mic_has_a_volume_that_ends_at_0_db() {
        let config = configuration(&spec(VirtualDirection::Output), false);
        // the control header's total covers the feature unit
        let header = config.windows(3).position(|w| w == [9, 0x24, 1]).unwrap();
        let total = usize::from(config[header + 6]);
        let end = config[header + total..].starts_with(&[9, 4, 1]);
        assert!(end, "the audio control block is {total} bytes");
        assert!(config.windows(6).any(|w| w == [18, 0x24, 6, 3, 1, 0x0c]));

        let mut mic = Device::new(spec(VirtualDirection::Output));
        assert_eq!(mic.control(&[0xa1, 2, 0, 2, 0, 3, 8, 0], &[]), Some(vec![1, 0, 0, 0xa0, 0, 0, 128, 0]));
        assert_eq!(mic.control(&[0x21, 1, 0, 2, 0, 3, 2, 0], &[0, 0xfa]), Some(vec![]));
        assert_eq!(mic.control(&[0xa1, 1, 0, 2, 0, 3, 2, 0], &[]), Some(vec![0, 0xfa]));
        assert_eq!(mic.control(&[0x21, 1, 0, 2, 0, 3, 2, 0], &[]), None);
        let mut speaker = Device::new(spec(VirtualDirection::Input));
        assert_eq!(speaker.control(&[0xa1, 2, 0, 2, 0, 3, 8, 0], &[]), None);
    }

    #[test]
    fn clock_range_and_stream_activation() {
        let mut device = Device::new(spec(VirtualDirection::Input));
        assert_eq!(device.control(&[0xa1, 2, 0, 1, 0, 16, 2, 0], &[]), Some(vec![1, 0]));
        assert_eq!(
            device.control(&[0xa1, 1, 0, 1, 0, 16, 4, 0], &[]),
            Some(48_000_u32.to_le_bytes().to_vec())
        );
        assert!(!device.is_streaming());
        device.control(&[0, 9, 1, 0, 0, 0, 0, 0], &[]);
        device.control(&[1, 11, 1, 0, 1, 0, 0, 0], &[]);
        assert!(device.is_streaming());
        device.control(&[0, 9, 0, 0, 0, 0, 0, 0], &[]);
        assert!(!device.is_streaming());
    }
}
