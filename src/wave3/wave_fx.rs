use super::*;
use nusb::{
    Interface, MaybeFuture,
    transfer::{ControlIn, ControlOut, ControlType, Recipient},
};

const TIMEOUT: Duration = Duration::from_millis(500);
const LED: u16 = 0x16;

#[derive(Debug)]
pub struct Dsp {
    pub low_cut: bool,
    pub expander: bool,
    pub voice_tune: bool,
    pub strength: u8,
    pub compressor: bool,
    pub lights: Option<Lights>,
}

#[derive(Debug)]
pub struct Lights {
    pub ring: u8,
    pub meter: u8,
    pub colors: [String; 3],
}

pub enum DspChange {
    LowCut(bool),
    Expander(bool),
    VoiceTune(bool),
    Strength(u8),
    Compressor(bool),
    Ring(u8),
    Meter(u8),
    Color(usize, u32),
}

trait Transport {
    fn read(&self, bank: u16, block: u16, length: u16) -> Result<Vec<u8>, String>;
    fn write(&self, bank: u16, block: u16, data: &[u8]) -> Result<(), String>;
}

impl Transport for Interface {
    fn read(&self, index: u16, value: u16, length: u16) -> Result<Vec<u8>, String> {
        self.control_in(
            ControlIn {
                control_type: ControlType::Vendor,
                recipient: Recipient::Interface,
                request: 1,
                value,
                index,
                length,
            },
            TIMEOUT,
        )
        .wait()
        .map_err(|e| e.to_string())
    }
    fn write(&self, index: u16, value: u16, data: &[u8]) -> Result<(), String> {
        self.control_out(
            ControlOut {
                control_type: ControlType::Vendor,
                recipient: Recipient::Interface,
                request: 1,
                value,
                index,
                data,
            },
            TIMEOUT,
        )
        .wait()
        .map_err(|e| e.to_string())
    }
}

fn devices() -> impl Iterator<Item = (DeviceSummary, nusb::DeviceInfo)> {
    nusb::list_devices().wait().into_iter().flatten().filter_map(|d| {
        let model = DeviceModel::from_pid(d.product_id())?;
        if d.vendor_id() != 0x0fd9 || !model.is_wave_fx() {
            return None;
        }
        Some((
            DeviceSummary {
                model,
                name: model.to_string(),
                instance_id: d.instance_id().to_string_lossy().into_owned(),
            },
            d,
        ))
    })
}

pub(super) fn enumerate() -> impl Iterator<Item = DeviceSummary> {
    devices().map(|(summary, _)| summary)
}

struct Unit<T> {
    io: T,
    model: DeviceModel,
    id: String,
    bank: u16,
    version: [u8; 3],
}

fn open(device: &DeviceSummary) -> Result<Unit<Interface>, String> {
    let (_, info) = devices().find(|(d, _)| d == device).ok_or("Wave device disconnected")?;
    let io = info
        .open()
        .wait()
        .and_then(|d| d.claim_interface(3).wait())
        .map_err(|e| format!("{} controls require WinUSB on interface 3: {e}", device.name))?;
    Unit::connect(device, io)
}

fn flag(b: &mut u8, mask: u8, on: bool) {
    if on { *b |= mask } else { *b &= !mask }
}

impl<T: Transport> Unit<T> {
    fn connect(device: &DeviceSummary, io: T) -> Result<Self, String> {
        let model = device.model;
        let banks: &[u16] = match model {
            DeviceModel::WaveXlrMk2 => &[0x0203],
            DeviceModel::XlrDockMk2 => &[0x0103, 0x0203],
            DeviceModel::Wave3Mk2 | DeviceModel::WaveXlrPro => &[0x0103],
            _ => return Err("Unsupported Wave FX device".into()),
        };
        let mut unit = Self {
            io,
            model,
            id: device.instance_id.clone(),
            bank: 0,
            version: [0; 3],
        };
        for &bank in banks {
            unit.bank = bank;
            let Ok(identity) = unit.io.read(bank, 0, 117) else { continue };
            let Some(version) = identity.get(5..8) else { continue };
            if version == [0; 3] || version == [255; 3] {
                continue;
            }
            unit.version.copy_from_slice(version);
            if unit.snapshot().is_ok() {
                return Ok(unit);
            }
        }
        Err(format!("{} did not return valid Wave FX settings", device.name))
    }
    fn pro(&self) -> bool {
        self.model == DeviceModel::WaveXlrPro
    }
    fn xlr(&self) -> bool {
        self.model != DeviceModel::Wave3Mk2
    }
    fn limiter(&self) -> bool {
        self.xlr() && !self.pro() && self.version >= [1, 0, 15]
    }
    fn low_cut(&self) -> u8 {
        if self.xlr() { 16 } else { 2 }
    }
    fn block(&self, block: u16) -> Result<Vec<u8>, String> {
        let length = match block {
            1 if !self.pro() => 6,
            4 => {
                if self.pro() {
                    80
                } else {
                    38
                }
            }
            5 => {
                if self.pro() {
                    8
                } else {
                    2
                }
            }
            LED if self.model == DeviceModel::WaveXlrMk2 && self.limiter() => 61,
            _ => return Err("Unsupported Wave FX block".into()),
        };
        let bytes = self.io.read(self.bank, block, length)?;
        if bytes.len() != usize::from(length)
            || match block {
                1 => bytes[0] > 200,
                4 => f32::from(bytes[0]) > self.model.gain_limit() || bytes[10] > 100,
                5 => bytes[0] > 240,
                _ => false,
            }
        {
            return Err(format!("Unexpected Wave FX block {block}"));
        }
        Ok(bytes)
    }
    fn snapshot(&self) -> Result<Settings, String> {
        let s = self.block(4)?;
        let hp = self.block(5)?;
        let pc_mix = if self.pro() {
            0
        } else {
            let raw = self.block(1)?[0];
            (if self.xlr() { 200 - raw } else { raw }) / 2
        };
        let lights = self.block(LED).ok().map(|b| Lights {
            ring: b[0],
            meter: b[2],
            colors: [11usize, 19, 27].map(|i| {
                let [r, g, blue] =
                    [2, 1, 0].map(|offset: usize| b[i + offset].saturating_add(b[i + 3]));
                format!("#{r:02x}{g:02x}{blue:02x}")
            }),
        });
        Ok(Settings {
            instance_id: self.id.clone(),
            legacy_mic_id: self.id.clone(),
            firmware: Some(self.version),
            muted: s[1] & 1 != 0,
            clipguard: s[2] & if self.limiter() { 16 } else { 4 } == 0,
            gain_db: s[0].into(),
            headphone_db: -f32::from(hp[0]) / 4.,
            headphones_muted: false,
            pc_mix,
            phantom: self.xlr().then_some(s[1] & 2 != 0),
            low_impedance: self.xlr().then_some(hp[1] & 2 != 0),
            brightness: None,
            dial: None,
            led_flipped: None,
            sample_rate: None,
            supported_sample_rates: vec![],
            wave_fx: Some(Dsp {
                low_cut: s[1] & self.low_cut() != 0,
                expander: s[1] & 32 != 0,
                voice_tune: s[1] & 64 != 0,
                compressor: s[1] & 128 != 0,
                strength: s[10],
                lights,
            }),
        })
    }
    fn change(&self, change: Control) -> Result<(), String> {
        use DspChange::*;
        let block = match change {
            Control::Headphones(_) | Control::LowImpedance(_) => 5,
            Control::PcMix(_) => 1,
            Control::WaveFx(Ring(_) | Meter(_) | Color(..)) => LED,
            _ => 4,
        };
        let before = self.block(block)?;
        let mut b = before.clone();
        match change {
            Control::Mute(on) => flag(&mut b[1], 1, on),
            Control::Gain(db) if db.is_finite() => {
                b[0] = db.round().clamp(0., self.model.gain_limit()) as u8
            }
            Control::Headphones(db) if db.is_finite() => {
                b[0] = (-4. * db).round().clamp(0., 240.) as u8
            }
            Control::LowImpedance(on) if self.xlr() => flag(&mut b[1], 2, on),
            Control::Phantom(on) if self.xlr() => flag(&mut b[1], 2, on),
            Control::Clipguard(on) if self.limiter() => {
                b[2] = (b[2] & !0x18) | if on { 0 } else { 0x10 }
            }
            Control::Clipguard(on) => flag(&mut b[2], 4, !on),
            Control::PcMix(v) if v <= 100 => b[0] = if self.xlr() { 200 - v * 2 } else { v * 2 },
            Control::WaveFx(LowCut(on)) => flag(&mut b[1], self.low_cut(), on),
            Control::WaveFx(Expander(on)) => flag(&mut b[1], 32, on),
            Control::WaveFx(VoiceTune(on)) => flag(&mut b[1], 64, on),
            Control::WaveFx(Compressor(on)) => flag(&mut b[1], 128, on),
            Control::WaveFx(Strength(v)) if v <= 100 => b[10] = v,
            Control::WaveFx(Ring(v)) => b[0] = v.max(8),
            Control::WaveFx(Meter(v)) => b[2] = v.max(8),
            Control::WaveFx(Color(slot, rgb)) if slot < 3 && rgb <= 0xffffff => {
                let i = 11 + slot * 8;
                b[i..i + 4].copy_from_slice(&if rgb == 0xffffff {
                    [0, 0, 0, 255]
                } else {
                    rgb.to_le_bytes()
                });
            }
            _ => return Err("Unsupported Wave FX control".into()),
        }
        if b == before {
            return Ok(());
        }
        self.io.write(self.bank, block, &b)?;
        if self.pro() && block == 4 {
            let mut commit = [0; 12];
            commit[0] = 4;
            self.io.write(self.bank, 3, &commit)?;
        }
        let after = self.block(block)?;
        if (0..b.len()).any(|i| before[i] != b[i] && after[i] != b[i]) {
            return Err("Wave FX change was not confirmed".into());
        }
        Ok(())
    }
}

pub(super) fn probe(device: &DeviceSummary) -> Result<Settings, String> {
    open(device)?.snapshot()
}

pub(super) fn run(
    device: &DeviceSummary,
    controls: Receiver<Control>,
    available: &Arc<[DeviceSummary]>,
    publish: impl Fn(Report) -> bool,
) {
    let mixes = Bus::ALL.map(DriverMix::new);
    let mut mic = Microphone::default();
    let unit = match open(device) {
        Ok(unit) => unit,
        Err(e) => {
            publish(Report::new(Err(e), &mixes, &mic, available.clone()));
            return;
        }
    };
    let mut revisions = Revisions::default();
    let mut error = None;
    loop {
        let mut report = Report::new(unit.snapshot(), &mixes, &mic, available.clone());
        report.revisions = revisions;
        report.processing_error = error.take();
        if !publish(report) {
            break;
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline {
            let cmd =
                match controls.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Err(RecvTimeoutError::Disconnected) => return,
                    Err(RecvTimeoutError::Timeout) => break,
                    Ok(cmd) => cmd,
                };
            if let Some(field) = cmd.field() {
                let rev = &mut revisions[field as usize];
                *rev = rev.wrapping_add(1);
                error = unit.change(cmd).err();
                break;
            }
            let unsupported = "Legacy driver command unavailable on Wave FX";
            match cmd {
                Control::LowCut(on, _) => mic.low_cut = on,
                Control::RestoreHardware(_, reply) | Control::ExportRack { reply, .. } => {
                    let _ = reply.send(Err(unsupported.into()));
                }
                Control::ImportRack { reply, .. } => {
                    let _ = reply.send(Err(unsupported.into()));
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        collections::HashMap,
    };

    #[derive(Default)]
    struct Mock {
        blocks: RefCell<HashMap<u16, Vec<u8>>>,
        writes: RefCell<Vec<u16>>,
        reject: Cell<bool>,
    }
    impl Transport for Mock {
        fn read(&self, bank: u16, block: u16, length: u16) -> Result<Vec<u8>, String> {
            if bank == 0x0103 && self.blocks.borrow()[&0][0] == 1 {
                return Err("wrong bank".into());
            }
            let b = self.blocks.borrow().get(&block).cloned().ok_or("unsupported")?;
            if b.len() > length as usize {
                return Err("short request".into());
            }
            Ok(b)
        }
        fn write(&self, _: u16, block: u16, data: &[u8]) -> Result<(), String> {
            self.writes.borrow_mut().push(block);
            if !self.reject.get() {
                self.blocks.borrow_mut().insert(block, data.to_vec());
            }
            Ok(())
        }
    }

    fn unit(model: DeviceModel, version: [u8; 3]) -> Unit<Mock> {
        let io = Mock::default();
        let mut identity = vec![0; 117];
        identity[0] = u8::from(model == DeviceModel::XlrDockMk2);
        identity[5..8].copy_from_slice(&version);
        let pro = model == DeviceModel::WaveXlrPro;
        io.blocks.borrow_mut().extend([
            (0, identity),
            (1, vec![0; 6]),
            (4, vec![0; if pro { 80 } else { 38 }]),
            (5, vec![0; if pro { 8 } else { 2 }]),
            (LED, vec![0; 61]),
        ]);
        Unit::connect(
            &DeviceSummary { model, name: model.to_string(), instance_id: String::new() },
            io,
        )
        .unwrap()
    }
    #[test]
    fn firmware_selects_limiter_without_overwriting_gain_lock() {
        for (version, initial, expected) in [([1, 0, 14], 0x80, 0x84), ([1, 0, 15], 0x84, 0x94)] {
            let u = unit(DeviceModel::XlrDockMk2, version);
            assert_eq!(u.bank, 0x0203);
            u.io.blocks.borrow_mut().get_mut(&4).unwrap()[2] = initial;
            assert!(u.snapshot().unwrap().clipguard);
            assert!(u.io.writes.borrow().is_empty());
            u.change(Control::Clipguard(false)).unwrap();
            assert_eq!(u.block(4).unwrap()[2], expected);
            u.change(Control::Clipguard(true)).unwrap();
            assert_eq!(u.block(4).unwrap()[2], initial);
        }
    }
    #[test]
    fn capsule_never_exposes_phantom_and_preserves_flags() {
        let u = unit(DeviceModel::Wave3Mk2, [0, 2, 3]);
        assert!(u.change(Control::Phantom(true)).is_err());
        u.change(Control::Mute(false)).unwrap();
        assert!(u.io.writes.borrow().is_empty());
        u.change(Control::Mute(true)).unwrap();
        u.change(Control::WaveFx(DspChange::LowCut(true))).unwrap();
        assert_eq!(u.block(4).unwrap()[1], 3);
        assert!(u.snapshot().unwrap().phantom.is_none());
        u.change(Control::PcMix(25)).unwrap();
        assert_eq!(u.block(1).unwrap()[0], 50);
    }
    #[test]
    fn pro_commits_input_only() {
        let u = unit(DeviceModel::WaveXlrPro, [1, 0, 14]);
        assert!(u.change(Control::PcMix(75)).is_err());
        u.change(Control::WaveFx(DspChange::VoiceTune(true))).unwrap();
        u.change(Control::Headphones(-6.)).unwrap();
        assert_eq!(*u.io.writes.borrow(), [4, 3, 5]);
        assert_eq!(u.io.blocks.borrow()[&3], [4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(u.snapshot().unwrap().headphone_db, -6.);
    }
    #[test]
    fn ring_colors_are_version_gated_and_use_white_channel() {
        let old = unit(DeviceModel::WaveXlrMk2, [1, 0, 14]);
        assert!(old.change(Control::WaveFx(DspChange::Ring(50))).is_err());
        let u = unit(DeviceModel::WaveXlrMk2, [1, 0, 15]);
        for (slot, color) in [(0, 0x112233), (1, 0xffffff)] {
            u.change(Control::WaveFx(DspChange::Color(slot, color))).unwrap();
        }
        let leds = u.block(LED).unwrap();
        assert_eq!(&leds[11..15], &[51, 34, 17, 0]);
        assert_eq!(&leds[19..23], &[0, 0, 0, 255]);
        u.io.blocks.borrow_mut().get_mut(&LED).unwrap()[27..31].copy_from_slice(&[0, 1, 254, 8]);
        assert_eq!(u.snapshot().unwrap().wave_fx.unwrap().lights.unwrap().colors[2], "#ff0908");
        assert_eq!(u.snapshot().unwrap().wave_fx.unwrap().lights.unwrap().colors[0], "#112233");
    }
    #[test]
    fn failed_readback_and_short_blocks_reject_edits() {
        let u = unit(DeviceModel::WaveXlrMk2, [1, 0, 15]);
        u.io.reject.set(true);
        assert!(u.change(Control::Mute(true)).is_err());
        u.io.blocks.borrow_mut().get_mut(&4).unwrap().truncate(1);
        assert!(u.change(Control::Phantom(true)).is_err());
        assert_eq!(*u.io.writes.borrow(), [4]);
    }
}
