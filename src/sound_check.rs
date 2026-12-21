use crate::low_cut::LowCut;
use crate::plugins::{self, SavedEffect};
use crate::speech::SpeechEnhancer;
use openwave::builtin_dsp::{BuiltinEffectChain, BuiltinEffectConfig};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;

const MAX_SECONDS: usize = 30;
pub const WAVEFORM_BARS: usize = 48;
const CHUNKS_PER_SECOND: usize = 100;

fn peak_to_bar(peak: f32) -> f32 {
    if !peak.is_finite() || peak <= 0.002 {
        return 0.0;
    }
    let db = 20.0 * peak.clamp(0.002, 1.0).log10();
    ((db + 54.0) / 54.0).clamp(0.0, 1.0)
}

type Waveform = [f32; WAVEFORM_BARS];

fn waveform_bars(count: usize, mut peaks: impl Iterator<Item = f32>) -> Waveform {
    let mut bars = [0.0; WAVEFORM_BARS];
    let width = count.min(WAVEFORM_BARS);
    let mut start = 0;
    for (index, bar) in bars[..width].iter_mut().enumerate() {
        let end = (index + 1) * count / width;
        *bar = peak_to_bar(peaks.by_ref().take(end - start).fold(0.0, f32::max));
        start = end;
    }
    bars
}

pub(crate) struct Cutoff(bool, bool);

impl From<bool> for Cutoff {
    fn from(active: bool) -> Self {
        Self(active, false)
    }
}

pub(crate) fn render_effects(
    saved: &[SavedEffect],
    recording: &[[f32; 2]],
    sample_rate: u32,
    low_cut: impl Into<Cutoff>,
    builtin_dsp: Option<&BuiltinEffectConfig>,
    speech: f32,
    current: impl Fn() -> bool,
) -> Result<Vec<[f32; 2]>, String> {
    if !current() {
        return Ok(Vec::new());
    }
    let Cutoff(active, hz80) = low_cut.into();
    let mut filter = active.then(|| LowCut::at(f64::from(sample_rate), hz80));
    let mut chain = builtin_dsp
        .filter(|config| config.is_active())
        .map(|config| BuiltinEffectChain::new(f64::from(sample_rate), config.clone()));
    let chunk = (sample_rate as usize / CHUNKS_PER_SECOND).max(1);
    let frames = recording.chunks(chunk).take_while(|_| current()).flatten();
    let mono = frames.map(|[left, right]| {
        let mut sample = (left + right) * 0.5;
        if let Some(filter) = &mut filter {
            sample = filter.process(f64::from(sample)) as f32;
        }
        if let Some(chain) = &mut chain {
            sample = chain.process_frame(sample, sample).0;
        }
        sample
    });
    let mut processed = Vec::with_capacity(recording.len());
    if speech > 0.0 {
        processed.extend(SpeechEnhancer::render(sample_rate, speech, mono).map(|s| [s; 2]));
    } else {
        processed.extend(mono.map(|s| [s; 2]));
    }
    for effect in saved.iter().filter(|effect| effect.enabled) {
        if !current() {
            break;
        }
        plugins::render_preview(effect, &mut processed, sample_rate, &current)?;
    }
    Ok(processed)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Command {
    Record,
    Play,
    Stop,
    #[cfg(test)]
    Clear,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum State {
    Empty,
    Recording,
    Ready,
    Preparing,
    Playing,
}

#[derive(Default)]
pub struct Effects {
    pub low_cut: bool,
    pub low_cut_80: bool,
    pub builtin_dsp: Option<BuiltinEffectConfig>,
    pub speech: f32,
    pub vst: Vec<SavedEffect>,
}

type RenderResult = Result<(Vec<[f32; 2]>, Waveform), String>;

pub struct SoundCheck {
    pub state: State,
    sample_rate: usize,
    chunk_size: usize,
    recording: Vec<[f32; 2]>,
    take: Arc<Vec<[f32; 2]>>,
    take_waveform: Waveform,
    chunk_peaks: Vec<f32>,
    current_chunk_peak: f32,
    current_chunk_frames: usize,
    processed: Option<(Vec<[f32; 2]>, Waveform)>,
    rendered: usize,
    filter: [LowCut; 2],
    low_cut: bool,
    live_builtin_dsp: bool,
    job: Option<(Option<Arc<()>>, Receiver<RenderResult>)>,
    pending: Option<Effects>,
}

impl SoundCheck {
    pub fn resolve_toggle(&self, command: Command) -> Command {
        match (self.state, command) {
            (State::Recording, Command::Record) | (State::Playing, Command::Play) => Command::Stop,
            _ => command,
        }
    }

    pub fn new(sample_rate: usize) -> Self {
        let chunk_size = (sample_rate / CHUNKS_PER_SECOND).max(1);
        Self {
            state: State::Empty,
            sample_rate,
            chunk_size,
            recording: Vec::new(),
            take: Arc::default(),
            take_waveform: [0.0; WAVEFORM_BARS],
            chunk_peaks: Vec::new(),
            current_chunk_peak: 0.0,
            current_chunk_frames: 0,
            processed: None,
            rendered: 0,
            filter: std::array::from_fn(|_| LowCut::new(sample_rate as f64)),
            low_cut: false,
            live_builtin_dsp: true,
            job: None,
            pending: None,
        }
    }

    pub fn update(&mut self, command: Command) {
        self.clear_pending();
        self.processed = None;
        if self.state == State::Recording
            && matches!(command, Command::Play | Command::Stop)
            && !self.recording.is_empty()
        {
            self.finish_recording();
        }
        match command {
            Command::Record => {
                if !self.take.is_empty() {
                    self.recording =
                        Arc::into_inner(std::mem::take(&mut self.take)).unwrap_or_default();
                }
                self.recording.clear();
                self.take_waveform = [0.0; WAVEFORM_BARS];
                self.recording.reserve(self.sample_rate * MAX_SECONDS);
                self.chunk_peaks.clear();
                self.chunk_peaks.reserve(MAX_SECONDS * CHUNKS_PER_SECOND);
                self.current_chunk_peak = 0.0;
                self.current_chunk_frames = 0;
                self.state = State::Recording;
            }
            Command::Play if !self.take.is_empty() => {
                self.play();
            }
            #[cfg(test)]
            Command::Clear => {
                self.take = Arc::default();
                self.take_waveform = [0.0; WAVEFORM_BARS];
                self.recording = Vec::new();
                self.chunk_peaks = Vec::new();
                self.state = State::Empty;
            }
            Command::Stop => {
                self.state = if self.take.is_empty() { State::Empty } else { State::Ready };
            }
            Command::Play => {}
        }
    }

    fn finish_recording(&mut self) {
        self.take_waveform = self.waveform();
        self.take = Arc::new(std::mem::take(&mut self.recording));
        self.state = State::Ready;
    }

    fn play(&mut self) {
        if self.state != State::Playing {
            self.rendered = 0;
            for filter in &mut self.filter {
                filter.reset();
            }
            self.state = State::Playing;
        }
    }

    fn clear_pending(&mut self) {
        self.pending = None;
        if let Some((current, _)) = &mut self.job {
            *current = None;
        }
    }

    pub fn preview(&mut self, effects: Effects) {
        if !matches!(self.state, State::Ready | State::Preparing | State::Playing) {
            return;
        }
        self.clear_pending();
        self.low_cut = effects.low_cut;
        for filter in &mut self.filter {
            filter.select(effects.low_cut_80);
        }
        self.live_builtin_dsp = effects.builtin_dsp.is_some();
        if !effects.vst.iter().any(|effect| effect.enabled) && effects.speech == 0.0 {
            self.processed = None;
            self.play();
        } else {
            if self.state == State::Ready {
                self.state = State::Preparing;
            }
            self.pending = Some(effects);
        }
    }

    pub fn uses_live_builtin_dsp(&self) -> bool {
        self.processed.is_none() && self.live_builtin_dsp
    }

    pub fn poll(&mut self) -> Option<String> {
        let mut error = None;
        if let Some((current, result)) = &self.job {
            let result = result.try_recv();
            if matches!(result, Err(TryRecvError::Empty)) {
                return None;
            }
            if current.is_some() {
                match result.unwrap_or_else(|_| Err("The effect preview worker stopped".into())) {
                    Ok((samples, bars)) if samples.len() == self.take.len() => {
                        self.play();
                        self.processed = Some((samples, bars));
                    }
                    Ok(_) => {
                        error = Some("The effect preview changed the length of the take".into())
                    }
                    Err(message) => error = Some(message),
                }
                if error.is_some() && self.state == State::Preparing {
                    self.update(Command::Stop);
                }
            }
            self.job = None;
        }
        if let Some(effects) = self.pending.take() {
            let (send, receive) = mpsc::sync_channel(1);
            let recording = Arc::clone(&self.take);
            let chunk_size = self.chunk_size;
            let rate = self.sample_rate as u32;
            let token = Arc::new(());
            let active = Arc::downgrade(&token);
            self.job = Some((Some(token), receive));
            thread::spawn(move || {
                let current = || active.strong_count() != 0;
                let result = render_effects(
                    &effects.vst,
                    &recording,
                    rate,
                    Cutoff(effects.low_cut, effects.low_cut_80),
                    effects.builtin_dsp.as_ref(),
                    effects.speech,
                    current,
                );
                if !current() {
                    return;
                }
                let result = result.map(|samples| {
                    let peaks = samples.chunks(chunk_size).map(|chunk| {
                        chunk.iter().fold(0.0_f32, |peak, &[left, right]| {
                            peak.max(left.abs()).max(right.abs())
                        })
                    });
                    let bars = waveform_bars(peaks.len(), peaks);
                    (samples, bars)
                });
                let _ = send.send(result);
            });
        }
        error
    }

    pub fn rendering_effects(&self) -> bool {
        self.pending.is_some() || matches!(self.job, Some((Some(_), _)))
    }

    pub fn capture(&mut self, frame: [f32; 2]) {
        if self.state == State::Recording {
            self.recording.push(frame);
            self.current_chunk_peak =
                self.current_chunk_peak.max(frame[0].abs()).max(frame[1].abs());
            self.current_chunk_frames += 1;
            if self.current_chunk_frames >= self.chunk_size {
                self.chunk_peaks.push(self.current_chunk_peak);
                self.current_chunk_peak = 0.0;
                self.current_chunk_frames = 0;
            }
            if self.recording.len() == self.sample_rate * MAX_SECONDS {
                self.finish_recording();
            }
        }
    }

    pub fn waveform(&self) -> Waveform {
        if self.state != State::Recording {
            return self.processed.as_ref().map_or(self.take_waveform, |(_, bars)| *bars);
        }
        let tail = (self.current_chunk_frames > 0).then_some(self.current_chunk_peak);
        waveform_bars(
            self.chunk_peaks.len() + usize::from(tail.is_some()),
            self.chunk_peaks.iter().copied().chain(tail),
        )
    }

    pub fn progress(&self, queued: usize) -> f32 {
        match self.state {
            State::Playing if !self.take.is_empty() => {
                let played = self.rendered.saturating_sub(queued);
                (played % self.take.len()) as f32 / self.take.len() as f32
            }
            State::Recording => 1.0,
            _ => 0.0,
        }
    }

    pub fn render(&mut self, mut output: &mut [[f32; 2]]) {
        if output.is_empty() {
            return;
        }
        let recording = self.processed.as_ref().map_or(self.take.as_ref(), |(samples, _)| samples);
        let mut position = self.rendered % recording.len();
        self.rendered += output.len();
        while !output.is_empty() {
            let count = output.len().min(recording.len() - position);
            let samples = &recording[position..position + count];
            let (block, rest) = output.split_at_mut(count);
            if self.processed.is_some() {
                block.copy_from_slice(samples);
            } else {
                for (frame, sample) in block.iter_mut().zip(samples) {
                    *frame = std::array::from_fn(|channel| {
                        let filtered =
                            self.filter[channel].process(f64::from(sample[channel])) as f32;
                        if self.low_cut { filtered } else { sample[channel] }
                    });
                }
            }
            position = 0;
            output = rest;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consecutive_toggles_follow_the_worker_state() {
        let mut check = SoundCheck::new(48_000);
        check.update(check.resolve_toggle(Command::Record));
        check.capture([0.3; 2]);
        check.update(check.resolve_toggle(Command::Record));
        assert!(check.state == State::Ready);
        check.update(check.resolve_toggle(Command::Play));
        assert!(check.state == State::Playing);
        check.update(check.resolve_toggle(Command::Play));
        assert!(check.state == State::Ready);
        assert_eq!(check.take.as_slice(), &[[0.3; 2]]);
    }

    #[test]
    fn streamed_speech_preserves_alignment_and_partial_final_blocks() {
        let recording: Vec<_> = (0..5_003).map(|i| [(i as f32 * 0.051).sin() * 0.3; 2]).collect();
        for rate in [48_000, 96_000] {
            let result = render_effects(&[], &recording, rate, false, None, 0.6, || true).unwrap();
            let mut reference = SpeechEnhancer::new(rate, 0.6);
            let delay = reference.latency_samples();
            let expected: Vec<_> = recording
                .iter()
                .map(|frame| frame[0])
                .chain(std::iter::repeat_n(0.0, delay))
                .map(|sample| [reference.process(sample); 2])
                .collect();
            assert_eq!(result, expected[delay..]);
        }
    }

    #[test]
    fn superseded_render_stops_at_chunk_boundary_before_plugins() {
        let remaining = std::cell::Cell::new(3usize);
        let unavailable = SavedEffect::from_path("missing.vst3".into());
        let result = render_effects(
            &[unavailable],
            &vec![[0.1; 2]; 48_000],
            48_000,
            false,
            None,
            0.6,
            || remaining.replace(remaining.get().saturating_sub(1)) > 0,
        )
        .unwrap();
        assert_eq!(result.len(), 960);
    }

    #[test]
    fn disabled_plugins_keep_the_live_stereo_preview() {
        let mut check = SoundCheck::new(48_000);
        check.update(Command::Record);
        check.capture([0.1, -0.3]);
        check.update(Command::Stop);
        let mut effect = SavedEffect::from_path("disabled.vst3".into());
        effect.enabled = false;
        check.preview(Effects { vst: vec![effect], ..Default::default() });
        assert!(!check.rendering_effects());
        assert!(check.state == State::Playing);
        let mut output = [[0.0; 2]];
        check.render(&mut output);
        assert_eq!(output, [[0.1, -0.3]]);
    }

    #[test]
    fn preview_downmixes_in_order_and_keeps_the_raw_take() {
        let samples = [[0.5, -0.5], [0.25, 0.75], [-0.75, -0.25]];
        let dry = render_effects(&[], &samples, 48_000, false, None, 0.0, || true).unwrap();
        assert_eq!(dry, [[0.0; 2], [0.5; 2], [-0.5; 2]]);
        let filtered = render_effects(&[], &samples, 48_000, true, None, 0.0, || true).unwrap();
        let mut filter = LowCut::new(48_000.0);
        for (frame, input) in filtered.iter().zip(dry) {
            assert_eq!(*frame, [filter.process(f64::from(input[0])) as f32; 2]);
        }
    }

    #[test]
    fn recording_reuses_only_unshared_takes() {
        let mut check = SoundCheck::new(8_000);
        check.update(Command::Record);
        check.capture([0.25; 2]);
        let original = check.recording.as_ptr();
        let live_bars = check.waveform();
        check.update(Command::Stop);
        assert_eq!(check.take.as_ptr(), original);
        assert_eq!(check.waveform(), live_bars);
        check.update(Command::Record);
        assert_eq!(check.recording.as_ptr(), original);
        check.capture([0.5; 2]);
        check.update(Command::Stop);
        let worker_take = Arc::clone(&check.take);
        check.update(Command::Record);
        check.capture([0.75; 2]);
        check.update(Command::Play);
        assert_eq!(worker_take.as_slice(), &[[0.5; 2]]);
        assert_eq!(check.take.as_slice(), &[[0.75; 2]]);
        check.update(Command::Clear);
        assert_eq!(check.take.capacity() + check.recording.capacity(), 0);
    }

    #[test]
    fn loops_the_take_and_switches_the_preview_without_losing_position() {
        let mut check = SoundCheck::new(48_000);
        let samples = std::array::from_fn::<_, 8, _>(|index| [0.2 * index as f32, -0.5]);
        check.update(Command::Record);
        for frame in samples {
            check.capture(frame);
        }
        check.update(Command::Stop);
        check.update(Command::Play);
        let mut replay = [[0.0; 2]; 10];
        check.render(&mut replay);
        assert_eq!(replay[..8], samples);
        assert_eq!(replay[8..], samples[..2]);
        assert!(check.state == State::Playing);
        check.preview(Effects { low_cut: true, ..Default::default() });
        check.render(&mut replay[..1]);
        assert_ne!(replay[0], samples[2]);
        check.preview(Effects::default());
        check.render(&mut replay[..1]);
        assert_eq!(replay[0], samples[3]);
        check.update(Command::Stop);
        assert!(check.state == State::Ready);
        check.update(Command::Clear);
        check.update(Command::Play);
        assert!(check.state == State::Empty);
    }

    #[test]
    fn superseded_preview_result_does_not_replace_the_loop() {
        let mut check = SoundCheck::new(48_000);
        check.update(Command::Record);
        check.capture([0.1; 2]);
        check.capture([0.2; 2]);
        check.update(Command::Play);
        let (send, receive) = mpsc::sync_channel(1);
        check.job = Some((Some(Arc::new(())), receive));
        check.preview(Effects::default());
        send.send(Ok((vec![[0.9; 2]; 2], [1.0; WAVEFORM_BARS]))).unwrap();
        assert!(check.poll().is_none());
        let mut output = [[0.0; 2]; 3];
        check.render(&mut output);
        assert_eq!(output, [[0.1; 2], [0.2; 2], [0.1; 2]]);
    }

    #[test]
    fn playhead_excludes_queued_loops_and_tracks_processed_audio() {
        let mut check = SoundCheck::new(48_000);
        check.update(Command::Record);
        for i in 0..8 {
            check.capture([i as f32; 2]);
        }
        check.update(Command::Play);
        let mut buffer = [[0.0; 2]; 19];
        check.render(&mut buffer[..3]);
        assert_eq!(check.progress(19), 0.0);
        check.render(&mut buffer[3..]);
        assert_eq!(check.progress(19), 0.0);
        let processed: Vec<_> = (0..8).map(|i| [-(i as f32); 2]).collect();
        check.processed = Some((processed.clone(), [0.0; WAVEFORM_BARS]));
        check.render(&mut buffer);
        for (i, sample) in buffer.iter().enumerate() {
            assert_eq!(*sample, processed[(i + 3) % 8]);
        }
        assert_eq!(check.progress(19), 3.0 / 8.0);
        check.render(&mut buffer[..5]);
        assert_eq!(check.progress(19), 0.0);
        check.update(Command::Stop);
        check.update(Command::Play);
        assert_eq!(check.progress(0), 0.0);
    }

    #[test]
    fn waveform_and_progress_track_real_audio_amplitude_and_playhead() {
        let mut check = SoundCheck::new(48_000);
        assert_eq!(check.waveform(), [0.0; WAVEFORM_BARS]);
        assert_eq!(check.progress(0), 0.0);

        check.update(Command::Record);
        for _ in 0..24_000 {
            check.capture([0.0, 0.0]);
        }
        for _ in 0..24_000 {
            check.capture([0.8, -0.8]);
        }
        assert_eq!(check.progress(0), 1.0);
        check.update(Command::Stop);
        let wave = check.waveform();
        assert!(wave[..WAVEFORM_BARS / 2].iter().all(|&b| b == 0.0));
        assert!(wave[WAVEFORM_BARS / 2..].iter().all(|&b| b > 0.9));

        check.update(Command::Play);
        let mut out = vec![[0.0; 2]; 24_000];
        check.render(&mut out);
        assert!((check.progress(0) - 0.5).abs() < 0.01);
    }
}
