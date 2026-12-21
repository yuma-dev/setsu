use super::{Control, Device, DeviceModel, FIXED_POINT_SCALE, READ_CONFIG, Settings, WRITE_CONFIG};

impl DeviceModel {
    pub fn control_bytes(self) -> Option<usize> {
        match self {
            Self::WaveXlr => Some(34),
            Self::XlrDock => Some(64),
            Self::WaveNeo => Some(19),
            Self::Wave1 => Some(16),
            _ => None,
        }
    }

    pub fn gain_limit(self) -> f32 {
        match self {
            Self::Wave3Mk2 => 40.,
            Self::WaveXlr
            | Self::XlrDock
            | Self::WaveXlrMk2
            | Self::XlrDockMk2
            | Self::WaveXlrPro => 80.,
            Self::WaveNeo => 30.,
            _ => super::MAX_GAIN_DB,
        }
    }

    fn xlr(self) -> bool {
        matches!(self, Self::WaveXlr | Self::XlrDock)
    }

    fn validate_block(self, b: &[u8]) -> Result<(), String> {
        let length_ok =
            Some(b.len()) == self.control_bytes() || (self == Self::XlrDock && b.len() == 34);
        if !length_ok
            || b[4] > 1
            || (self.xlr() && b[6] > 1)
            || (b.len() == 34 && b[33] > 1)
            || f32::from(u16::from_le_bytes([b[0], b[1]])) > self.gain_limit() * FIXED_POINT_SCALE
        {
            return Err(format!("Unexpected {} control block", self.display_name()));
        }
        Ok(())
    }

    fn patch(self, b: &mut [u8], change: Control) -> Result<(), String> {
        self.validate_block(b)?;
        match change {
            Control::Mute(on) => b[4] = on.into(),
            Control::Gain(db) if db.is_finite() => {
                let db = if self == Self::WaveNeo { db.round() } else { db };
                b[..2].copy_from_slice(
                    &((db.clamp(0., self.gain_limit()) * FIXED_POINT_SCALE).round() as u16)
                        .to_le_bytes(),
                );
            }
            Control::Headphones(db) if db.is_finite() => {
                let offset = if self.xlr() { 9 } else { 7 };
                let raw = (db.clamp(-128., 0.) * FIXED_POINT_SCALE).round() as i16;
                b[offset..offset + 2].copy_from_slice(&raw.to_le_bytes());
            }
            Control::HeadphoneMute(on) if !self.xlr() => b[9] = on.into(),
            Control::Clipguard(on) if self != Self::WaveNeo => b[5] = on.into(),
            Control::PcMix(percent) if self != Self::WaveNeo => {
                let offset = if self.xlr() { 12 } else { 10 };
                b[offset..offset + 2]
                    .copy_from_slice(&(u16::from(percent.min(100)) << 8).to_le_bytes());
            }
            Control::Phantom(on) if self.xlr() => b[6] = on.into(),
            Control::LowImpedance(on) if b.len() == 34 => b[33] = on.into(),
            Control::Brightness(value) if self == Self::WaveNeo => b[16..18].fill(value),
            _ => return Err(format!("Control unavailable on {}", self.display_name())),
        }
        Ok(())
    }
}

impl Device {
    fn extended_block(&self) -> Result<Vec<u8>, String> {
        let mut bytes = vec![0; self.model.control_bytes().ok_or("Unsupported device")?];
        let size = self.transfer(self.read, READ_CONFIG, 0, &mut bytes)? as usize;
        if size > bytes.len() {
            return Err("Invalid control response size".into());
        }
        bytes.truncate(size);
        self.model.validate_block(&bytes)?;
        Ok(bytes)
    }

    pub(super) fn read_extended(&self) -> Result<Settings, String> {
        let b = self.extended_block()?;
        Ok(self.decode_extended(&b))
    }

    fn decode_extended(&self, b: &[u8]) -> Settings {
        let mut s = self.non_uac_settings();
        let xlr = self.model.xlr();
        let hp = if xlr { 9 } else { 7 };
        s.gain_db = f32::from(u16::from_le_bytes([b[0], b[1]])) / FIXED_POINT_SCALE;
        s.muted = b[4] != 0;
        s.headphone_db = f32::from(i16::from_le_bytes([b[hp], b[hp + 1]])) / FIXED_POINT_SCALE;
        s.headphones_muted = !xlr && b[9] != 0;
        if self.model == DeviceModel::WaveNeo {
            s.brightness = Some(b[16]);
        } else {
            s.clipguard = b[5] != 0;
            s.pc_mix = b[if xlr { 13 } else { 11 }].min(100);
        }
        s.phantom = xlr.then_some(b[6] != 0);
        s.low_impedance = (b.len() == 34).then(|| b[33] != 0);
        s
    }

    pub(super) fn update_extended(&self, changes: &mut Vec<Control>) -> Result<Settings, String> {
        let before = self.extended_block()?;
        let mut next = before.clone();
        for change in changes.drain(..) {
            self.model.patch(&mut next, change)?;
        }
        if before == next {
            return Ok(self.decode_extended(&before));
        }
        let mut payload = next.clone();
        self.transfer(self.write, WRITE_CONFIG, 0, &mut payload)?;
        let after = self.extended_block()?;
        if after.len() != before.len()
            || (0..next.len()).any(|i| before[i] != next[i] && next[i] != after[i])
        {
            return Err("Device did not accept the requested change".into());
        }
        Ok(self.decode_extended(&after))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_specific_controls_preserve_reserved_bytes() {
        for (model, len) in
            [(DeviceModel::WaveXlr, 34), (DeviceModel::XlrDock, 34), (DeviceModel::XlrDock, 64)]
        {
            let mut b = vec![0; len];
            b[20] = 123;
            model.patch(&mut b, Control::Phantom(true)).unwrap();
            assert_eq!(b[6], 1);
            assert_eq!(b[20], 123);
            assert_eq!(model.patch(&mut b, Control::LowImpedance(true)).is_ok(), len == 34);
            assert_eq!(b[33], u8::from(len == 34));
            assert!(model.patch(&mut b[..16], Control::Phantom(true)).is_err());
        }
        let mut neo = [0; 19];
        DeviceModel::WaveNeo.patch(&mut neo, Control::Brightness(97)).unwrap();
        assert_eq!(&neo[16..], &[97, 97, 0]);
        for model in [DeviceModel::Wave1, DeviceModel::WaveNeo, DeviceModel::Wave3Mk1] {
            let mut b = vec![0; model.control_bytes().unwrap_or(16)];
            assert!(model.patch(&mut b, Control::Phantom(true)).is_err());
            assert!(b.iter().all(|v| *v == 0));
        }
    }
}
