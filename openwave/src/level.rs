#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct Level {
    pub gain: f32,
    pub muted: bool,
}

// wave link's slider: 50% is -10.5 dB, 10% is -35 dB. more of the way goes to the quiet end, where
// 10% steps on a straight one were a jump from -20 dB to nothing
const SLOPE: f32 = 1.75;

pub fn gain_at(position: f32) -> f32 {
    position.clamp(0.0, 1.0).powf(SLOPE)
}

impl Level {
    pub const fn new(gain: f32) -> Self {
        Self { gain, muted: false }
    }

    /// where the slider stands, 0 to 1. the gain itself is what is stored
    pub fn position(self) -> f32 {
        if self.gain <= 0.0 { 0.0 } else { self.gain.powf(1.0 / SLOPE).min(1.0) }
    }

    pub fn percent(self) -> u32 {
        (self.position() * 100.0).round() as u32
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
            gain: gain_at(self.position() + (updated.position() - previous.position())),
            muted: if updated.muted != previous.muted { updated.muted } else { self.muted },
        }
        .sanitize()
    }
}

#[cfg(test)]
mod tests {
    use super::{Level, gain_at};

    #[test]
    fn mute_preserves_the_fader_position() {
        let mut level = Level::new(0.4);
        level.muted = true;
        assert_eq!(level.effective(), 0.0);
        level.muted = false;
        assert_eq!(level.effective(), 0.4);
    }

    #[test]
    fn a_linked_change_keeps_the_sliders_apart_and_leaves_existing_mutes() {
        let monitor = Level::new(gain_at(0.25));
        let stream = Level { gain: gain_at(0.6), muted: true };
        let linked = stream.follow(monitor, Level::new(gain_at(0.5)));
        assert_eq!(linked.percent(), 85);
        assert!(linked.muted);
        let half = Level::new(gain_at(0.5));
        let linked = linked.follow(Level { muted: true, ..half }, half);
        assert_eq!((linked.percent(), linked.muted), (85, false));
    }

    #[test]
    fn every_percent_comes_back_as_itself() {
        for percent in 0..=100 {
            assert_eq!(Level::new(gain_at(percent as f32 / 100.0)).percent(), percent);
        }
        let db = |percent: f32| 20.0 * gain_at(percent / 100.0).log10();
        assert!((db(50.0) + 10.5).abs() < 0.1);
        assert!((db(10.0) + 35.0).abs() < 0.1);
    }
}
