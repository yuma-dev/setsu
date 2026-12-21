use crate::plugin::PluginError;

const MARKER: &[u8; 8] = b"OWFXB\0\x01\0";
const BANK_HEADER: usize = 156;
const PROGRAM_HEADER: usize = 56;
const PROGRAM_OFFSET: usize = 12 + BANK_HEADER;

#[derive(Debug)]
pub(crate) struct ParameterBank {
    state: Vec<u8>,
    stride: usize,
    count: usize,
}

impl ParameterBank {
    pub(crate) fn decode(
        state: &[u8],
        plugin_id: i32,
        programs: i32,
        parameters: u32,
    ) -> Result<Option<Self>, PluginError> {
        if !state.starts_with(MARKER) {
            return Ok(None);
        }
        let invalid = || PluginError("invalid VST2 parameter bank".into());
        let bank = state.get(12..).ok_or_else(invalid)?;
        let records = bank.get(BANK_HEADER..).ok_or_else(invalid)?;
        let count = usize::try_from(programs).map_err(|_| invalid())?.max(1);
        let stride = PROGRAM_HEADER + parameters as usize * 4;
        if bank.get(..4) != Some(b"CcnK")
            || bank.get(8..12) != Some(b"FxBk")
            || bank.get(12..16) != Some(&1u32.to_be_bytes())
            || bank.get(16..20) != Some(&plugin_id.to_be_bytes())
            || bank.get(24..28) != Some(&programs.to_be_bytes())
            || count.checked_mul(stride) != Some(records.len())
        {
            return Err(invalid());
        }
        if !(-1..programs.max(1)).contains(&i32::from_le_bytes(state[8..12].try_into().unwrap())) {
            return Err(invalid());
        }
        for program in records.chunks_exact(stride) {
            if program.get(..4) != Some(b"CcnK")
                || program.get(8..12) != Some(b"FxCk")
                || program.get(12..16) != Some(&1u32.to_be_bytes())
                || program.get(16..20) != Some(&plugin_id.to_be_bytes())
                || program.get(24..28) != Some(&parameters.to_be_bytes())
                || program[PROGRAM_HEADER..]
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .any(|bytes| !(0.0..=1.0).contains(&f32::from_be_bytes(*bytes)))
            {
                return Err(invalid());
            }
        }
        Ok(Some(Self {
            state: state.to_vec(),
            stride,
            count,
        }))
    }

    pub(crate) fn selected(&self, default: usize) -> usize {
        let selected = i32::from_le_bytes(self.state[8..12].try_into().unwrap());
        usize::try_from(selected).unwrap_or(default)
    }

    pub(crate) fn count(&self) -> usize {
        self.count
    }

    pub(crate) fn program(&self, index: usize) -> ([u8; 25], impl Iterator<Item = f32> + '_) {
        let start = PROGRAM_OFFSET + index * self.stride;
        let program = &self.state[start..start + self.stride];
        let mut name = [0; 25];
        name[..24].copy_from_slice(&program[28..52]);
        let values = program[PROGRAM_HEADER..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|bytes| f32::from_be_bytes(*bytes));
        (name, values)
    }

    pub(crate) fn snapshot(
        &mut self,
        current: i32,
        parameters: &[u8],
    ) -> Result<Vec<u8>, PluginError> {
        let index = usize::try_from(current)
            .ok()
            .filter(|&index| index < self.count)
            .ok_or_else(|| PluginError("invalid VST2 bank program".into()))?;
        let start = PROGRAM_OFFSET + index * self.stride + PROGRAM_HEADER;
        let target = &mut self.state[start..start + self.stride - PROGRAM_HEADER];
        if target.len() != parameters.len() {
            return Err(PluginError("VST2 bank parameter count changed".into()));
        }
        for (target, bytes) in target
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(parameters.as_chunks::<4>().0)
        {
            *target = u32::from_le_bytes(*bytes).to_be_bytes();
        }
        self.state[8..12].copy_from_slice(&current.to_le_bytes());
        Ok(self.state.clone())
    }
}
