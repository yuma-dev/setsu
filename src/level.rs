#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct Level {
    pub gain: f32,
    pub muted: bool,
}

impl Level {
    pub const fn new(gain: f32) -> Self {
        Self { gain, muted: false }
    }

    pub fn effective(self) -> f32 {
        if self.muted { 0.0 } else { self.gain }
    }

    pub fn sanitize(self) -> Self {
        let gain = if self.gain.is_finite() { self.gain.clamp(0.0, 1.0) } else { 0.0 };
        Self { gain, ..self }
    }

    pub fn follow(self, previous: Self, updated: Self) -> Self {
        Self {
            gain: self.gain + (updated.gain - previous.gain),
            muted: if updated.muted != previous.muted { updated.muted } else { self.muted },
        }
        .sanitize()
    }
}

#[cfg(test)]
mod tests {
    use super::Level;

    #[test]
    fn mute_preserves_the_fader_position() {
        let mut level = Level::new(0.4);
        level.muted = true;
        assert_eq!(level.effective(), 0.0);
        level.muted = false;
        assert_eq!(level.effective(), 0.4);
    }

    #[test]
    fn linked_change_preserves_gain_difference_and_leaves_existing_mutes() {
        let monitor = Level::new(0.25);
        let stream = Level { gain: 0.6, muted: true };
        let linked = stream.follow(monitor, Level::new(0.5));
        assert_eq!(linked.gain, 0.85);
        assert!(linked.muted);
        let linked = linked.follow(Level { gain: 0.5, muted: true }, Level::new(0.5));
        assert_eq!(linked, Level::new(0.85));
    }
}
