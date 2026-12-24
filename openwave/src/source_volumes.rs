// the volume of a source is the windows volume of its device. windows takes it off before anything
// records the device, so the mixes, obs on the source and our recorder all get it. nobody knew they had
// it next to the sliders in the mixes, so it stays at full and only a mute uses it. without the volume
// keys (keys.rs) windows still moves it, and the page then says so
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, PoisonError, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use wasapi::{DeviceEnumerator, Direction};
use windows::Win32::Media::Audio::AUDIO_VOLUME_NOTIFICATION_DATA;
use windows::Win32::Media::Audio::Endpoints::{
    IAudioEndpointVolume, IAudioEndpointVolumeCallback, IAudioEndpointVolumeCallback_Impl,
};
use windows::Win32::System::Com::CLSCTX_ALL;
use windows::core::GUID;

use crate::Mixer;
use crate::config::Settings;
use crate::driver_mix::Bus;
use crate::level::{Level, gain_at};

const OURS: GUID = GUID::from_u128(0x5d0c4f0e_8a5b_4f7e_9d0e_2b1f6a7c3e91);
// a slider dragged in windows is left alone this long, setting it then would pull on the user's hand
const HANDS_OFF: Duration = Duration::from_millis(400);
// from setting it in windows until the mixer hears it, with room. a move from old settings waits for
// it, else the source is far too loud for that long
const ARRIVED: Duration = Duration::from_millis(250);

// for a source without a device. looking lists every device, so less and less often
const FIRST_WAIT: Duration = Duration::from_secs(1);
const LAST_WAIT: Duration = Duration::from_secs(60);

enum Heard {
    /// a device came up, this is what windows had
    Found(String, Level),
    /// someone else moved it: the volume keys, windows' own mixer, another app
    Moved(String, Level),
}

// windows' slider has the same curve as ours, 50% is -10.5 dB there too
fn level_at(scalar: f32, muted: bool) -> Level {
    Level { gain: gain_at(scalar), muted }.sanitize()
}

#[windows::core::implement(IAudioEndpointVolumeCallback)]
struct Changes(String, mpsc::Sender<Heard>, Arc<Mutex<Option<Level>>>, std::thread::Thread);

impl IAudioEndpointVolumeCallback_Impl for Changes_Impl {
    fn OnNotify(&self, data: *mut AUDIO_VOLUME_NOTIFICATION_DATA) -> windows::core::Result<()> {
        if let Some(change) = unsafe { data.as_ref() }
            && change.guidEventContext != OURS
        {
            let level = level_at(change.fMasterVolume, change.bMuted.as_bool());
            *self.2.lock().unwrap_or_else(PoisonError::into_inner) = Some(level);
            self.3.unpark();
            let _ = self.1.send(Heard::Moved(self.0.clone(), level));
        }
        Ok(())
    }
}

struct Speaker {
    endpoint: String,
    id: String,
    volume: IAudioEndpointVolume,
    callback: IAudioEndpointVolumeCallback,
    moved: Arc<Mutex<Option<Level>>>,
    now: Level,
}

impl Speaker {
    fn open(
        device: &wasapi::Device,
        endpoint: String,
        id: String,
        heard: &mpsc::Sender<Heard>,
    ) -> windows::core::Result<Self> {
        let volume: IAudioEndpointVolume =
            unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None)? };
        let moved = Arc::new(Mutex::new(None));
        let callback =
            Changes(id.clone(), heard.clone(), moved.clone(), std::thread::current()).into();
        unsafe { volume.RegisterControlChangeNotify(&callback)? };
        let now = unsafe {
            level_at(volume.GetMasterVolumeLevelScalar()?, volume.GetMute()?.as_bool())
        };
        let _ = heard.send(Heard::Found(id.clone(), now));
        Ok(Self { endpoint, id, volume, callback, moved, now })
    }

    fn follow(&mut self, wanted: &mut HashMap<String, Level>) -> windows::core::Result<()> {
        if let Some(level) = self.moved.lock().unwrap_or_else(PoisonError::into_inner).take() {
            self.now = level;
            // the mixer hears of it too and asks again
            wanted.remove(&self.id);
        }
        let Some(wanted) = wanted.get(&self.id) else { return Ok(()) };
        // a loopback does not hear a windows mute, obs would go on recording it. it does hear a volume of 0
        let gain = wanted.effective();
        if self.now.gain != gain {
            unsafe { self.volume.SetMasterVolumeLevelScalar(Level::new(gain).position(), &OURS)? };
            self.now.gain = gain;
        }
        if self.now.muted != wanted.muted {
            unsafe { self.volume.SetMute(wanted.muted, &OURS)? };
            self.now.muted = wanted.muted;
        }
        Ok(())
    }
}

impl Drop for Speaker {
    fn drop(&mut self) {
        let _ = unsafe { self.volume.UnregisterControlChangeNotify(&self.callback) };
    }
}

fn find(
    speakers: &mut Vec<Speaker>,
    heard: &mpsc::Sender<Heard>,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut seen = Vec::new();
    for device in &DeviceEnumerator::new()?.get_device_collection(Direction::Render)? {
        let device = device?;
        let endpoint = device.get_id()?;
        if !speakers.iter().any(|s| s.endpoint == endpoint) {
            let Some(id) = crate::wave_endpoints::virtual_serial_from_id(&endpoint) else { continue };
            speakers.push(Speaker::open(&device, endpoint.clone(), id, heard)?);
        }
        seen.push(endpoint);
    }
    speakers.retain(|s| seen.contains(&s.endpoint));
    crate::clip_gain::endpoints(speakers.iter().map(|s| (s.id.clone(), s.endpoint.clone())));
    Ok(())
}

pub(crate) struct SourceVolumes {
    want: mpsc::Sender<(String, Level)>,
    heard: mpsc::Receiver<Heard>,
    thread: std::thread::Thread,
    asked: HashMap<String, Level>,
    moved: HashMap<String, Instant>,
    /// from settings that had no own volume yet. None until the first look
    old: Option<HashSet<String>>,
    moving_over: HashMap<String, (Instant, f32, Level)>,
    keys: bool,
}

impl SourceVolumes {
    pub fn start() -> std::io::Result<Self> {
        let (want, wanted) = mpsc::channel();
        let (tx, heard) = mpsc::channel();
        let thread = std::thread::Builder::new()
            .name("source volumes".into())
            .spawn(move || run(&wanted, &tx))?
            .thread()
            .clone();
        Ok(Self {
            want,
            heard,
            thread,
            asked: HashMap::new(),
            moved: HashMap::new(),
            old: None,
            moving_over: HashMap::new(),
            keys: false,
        })
    }

    fn ask(&mut self, id: &str, wanted: Level) {
        if self.asked.get(id) == Some(&wanted) {
            return;
        }
        self.asked.insert(id.to_owned(), wanted);
        let _ = self.want.send((id.to_owned(), wanted));
        self.thread.unpark();
    }
}

fn run(asked: &mpsc::Receiver<(String, Level)>, heard: &mpsc::Sender<Heard>) {
    let _ = wasapi::initialize_mta().ok();
    let mut watch = crate::wave_endpoints::DeviceWatch::new();
    let mut speakers: Vec<Speaker> = Vec::new();
    // kept for a device that is not up yet or comes back
    let mut wanted = HashMap::new();
    let mut wait = FIRST_WAIT;
    let mut look = false;
    loop {
        let mut retry = !watch.listen();
        if watch.changed() {
            // a device that was gone for a moment comes back under the same name, the old handle is dead
            speakers.clear();
            wait = FIRST_WAIT;
            look = true;
        }
        if std::mem::take(&mut look)
            && let Err(error) = find(&mut speakers, heard)
        {
            eprintln!("source volumes: {error}");
            watch.look_again();
            retry = true;
        }
        wanted.extend(asked.try_iter());
        speakers.retain_mut(|speaker: &mut Speaker| match speaker.follow(&mut wanted) {
            Ok(()) => true,
            Err(error) => {
                eprintln!("source volumes: {error}");
                watch.look_again();
                retry = true;
                false
            }
        });
        if retry {
            std::thread::park_timeout(Duration::from_secs(1));
        } else if wanted.keys().any(|id| !speakers.iter().any(|s| s.id == *id)) {
            // windows can say a device is there before it can be told whose it is, and says nothing after
            let asleep = Instant::now();
            std::thread::park_timeout(wait);
            look = asleep.elapsed() >= wait;
            if look {
                wait = (wait * 2).min(LAST_WAIT);
            }
        } else {
            std::thread::park();
        }
    }
}

// the loudest it is in any mix, 0 for one that is in none
fn loudest(settings: &Settings, id: &str) -> f32 {
    let mix = settings.virtual_channel_mix.get(id).cloned().unwrap_or_default();
    let mixer = &settings.virtual_mixer;
    let custom = mixer.custom_outputs().filter_map(|out| mixer.custom_level(&out.spec.id, id));
    [Bus::Monitor, Bus::Stream]
        .into_iter()
        // the engine keeps a level for a stream mix that was never made
        .filter(|bus| *bus != Bus::Stream || !mixer.without_stream())
        .map(|bus| mix.levels[bus as usize].sanitize())
        .chain(custom)
        .map(Level::effective)
        .fold(0.0, f32::max)
}

// a mute puts windows at 0 as well, so an unmute there comes back with 0, or one step of the volume keys.
// the volume from before the mute is meant then
fn only_mute(was_muted: bool, now: Level) -> bool {
    now.position() < 0.03 && (was_muted || now.muted)
}

/// what a deck change says about the source itself, and what is left for the mixes
pub(crate) fn for_source(params: &Value) -> (Value, Value) {
    let mut rest = params.clone();
    let mut own = json!({});
    let named = params["mixId"].as_str().or_else(|| params["mixerID"].as_str());
    if named.is_none_or(|mix| mix == "com.elgato.mix.all")
        && let Some(fields) = rest.as_object_mut()
    {
        for key in ["level", "isMuted"] {
            if let Some(value) = fields.remove(key) {
                own[key] = value;
            }
        }
    }
    (rest, own)
}

/// true when there is nothing in it but the names
pub(crate) fn is_empty(params: &Value) -> bool {
    !["level", "isMuted", "isBypassed"].iter().any(|key| params.get(key).is_some())
        && params["mixes"].as_array().is_none_or(Vec::is_empty)
}

impl Mixer {
    pub(crate) fn source_volume(&self, id: &str) -> Level {
        self.config.source_volumes.get(id).copied().unwrap_or(Level::new(1.0)).sanitize()
    }

    pub(crate) fn edit_source_volume(&mut self, id: &str, edit: impl FnOnce(&mut Level)) {
        let mut level = self.source_volume(id);
        edit(&mut level);
        self.config.source_volumes.insert(id.to_owned(), level.sanitize());
    }

    // up to eval.27 a source had no volume of its own. it gets the loudest one it had in a mix and the
    // mixes keep their share of it, so nothing sounds different
    fn move_over(&mut self, id: &str, share: f32, own: Level) {
        let up = |level: Level| Level { gain: (level.gain / share).min(1.0), ..level };
        crate::edit_virtual_channel(self, id, |mix| mix.levels = mix.levels.map(up));
        let mixer = &self.config.virtual_mixer;
        let custom: Vec<_> = mixer
            .custom_outputs()
            .filter(|out| mixer.routes.iter().any(|r| r.input == id && r.output == out.spec.id))
            .filter_map(|out| Some((out.spec.id.clone(), mixer.custom_level(&out.spec.id, id)?)))
            .collect();
        for (mix, level) in custom {
            self.set_custom_level(&mix, id, up(level));
        }
        self.config.source_volumes.insert(id.to_owned(), own);
    }

    // its own volume goes into the sliders of the mixes, sounds the same
    fn to_full(&mut self, id: &str) {
        let own = self.source_volume(id);
        if own.gain > 0.995 {
            return;
        }
        let down = |level: Level| Level { gain: level.gain * own.gain, ..level };
        crate::edit_virtual_channel(self, id, |mix| mix.levels = mix.levels.map(down));
        let mixer = &self.config.virtual_mixer;
        let custom: Vec<_> = mixer
            .custom_outputs()
            .filter(|out| mixer.routes.iter().any(|r| r.input == id && r.output == out.spec.id))
            .filter_map(|out| Some((out.spec.id.clone(), mixer.custom_level(&out.spec.id, id)?)))
            .collect();
        for (mix, level) in custom {
            self.set_custom_level(&mix, id, down(level));
        }
        self.config.source_volumes.insert(id.to_owned(), Level { gain: 1.0, ..own });
        self.finish_autosave();
    }

    /// a source that is not in My Mix was still picked for the clip, it goes in as loud as it came
    pub(crate) fn tell_recorder(&mut self) {
        let Some(mut gains) = self.clip_gains.take() else { return };
        gains.set(|id| {
            let heard = self.config.virtual_channel_mix.get(id).map(|mix| mix.levels[Bus::Monitor as usize].sanitize());
            heard.filter(|level| !level.muted).map_or(1.0, |level| level.gain)
        });
        self.clip_gains = Some(gains);
    }

    /// runs every tick, windows follows the sliders and the sliders follow windows
    pub(crate) fn follow_source_volumes(&mut self) {
        let Some(mut volumes) = self.source_volumes.take() else { return };
        let ids: Vec<String> = self
            .config
            .virtual_mixer
            .devices
            .iter()
            .filter(|d| d.spec.direction == openwave::vdev::VirtualDirection::Input)
            .map(|d| d.spec.id.clone())
            .collect();
        let known = |id: &String| self.config.source_volumes.contains_key(id);
        let mut old = volumes.old.take().unwrap_or_else(|| ids.iter().filter(|id| !known(id)).cloned().collect());
        let new: Vec<_> = ids.iter().filter(|id| !known(id) && !old.contains(*id)).cloned().collect();
        for id in new {
            self.config.source_volumes.insert(id, Level::new(1.0));
        }
        while let Ok(heard) = volumes.heard.try_recv() {
            match heard {
                Heard::Found(id, level) if old.contains(&id) && !volumes.moving_over.contains_key(&id) => {
                    let loudest = loudest(&self.config, &id);
                    let share = if loudest > 0.0 { loudest } else { 1.0 };
                    let own = Level { gain: level.gain * share, muted: level.muted };
                    volumes.ask(&id, own);
                    volumes.moving_over.insert(id, (Instant::now(), share, own));
                }
                Heard::Found(..) => {}
                Heard::Moved(id, level) => {
                    if !ids.contains(&id) || old.contains(&id) {
                        continue;
                    }
                    // windows is not where it was asked to be any more
                    volumes.asked.remove(&id);
                    volumes.moved.insert(id.clone(), Instant::now());
                    let was = self.source_volume(&id);
                    let full = crate::keys::held();
                    self.edit_source_volume(&id, |own| {
                        own.muted = level.muted;
                        if full {
                            return;
                        }
                        // windows rounds, that is not a move
                        if !only_mute(was.muted, level) && (level.position() - was.position()).abs() > 0.004 {
                            own.gain = level.gain;
                        }
                    });
                }
            }
        }
        let arrived: Vec<_> = volumes
            .moving_over
            .iter()
            .filter(|(_, (since, ..))| since.elapsed() >= ARRIVED)
            .map(|(id, (_, share, own))| (id.clone(), *share, *own))
            .collect();
        for (id, share, own) in &arrived {
            volumes.moving_over.remove(id);
            old.remove(id);
            self.move_over(id, *share, *own);
        }
        if !arrived.is_empty() {
            // half of it on disk would be the wrong volume on the next start
            self.finish_autosave();
        }
        // windows moved them until now
        let took_keys = crate::keys::held() && !volumes.keys;
        volumes.keys = crate::keys::held();
        if old.is_empty() && !ids.is_empty() && (!self.config.sources_at_full || took_keys) {
            for id in &ids {
                self.to_full(id);
            }
            self.config.sources_at_full = true;
        }
        volumes.moved.retain(|_, at| at.elapsed() < HANDS_OFF);
        for id in ids.iter().filter(|id| !volumes.moved.contains_key(*id) && !old.contains(*id)).cloned().collect::<Vec<_>>() {
            volumes.ask(&id, self.source_volume(&id));
        }
        volumes.old = Some(old);
        self.source_volumes = Some(volumes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_without_a_mix_is_for_the_source_itself() {
        let (rest, own) = for_source(&json!({"id":"s","level":30,"isMuted":true}));
        assert_eq!(own, json!({"level":30,"isMuted":true}));
        assert!(is_empty(&rest));
        for params in [json!({"id":"s","mixId":"stream","level":7}), json!({"id":"s","mixes":[{"id":"fx","level":40}]})] {
            assert_eq!(for_source(&params), (params.clone(), json!({})));
        }
    }

    #[test]
    fn an_old_source_starts_at_the_loudest_mix_it_is_in() {
        let mut config = Settings::default();
        let id = "music";
        let mix = config.virtual_channel_mix.entry(id.into()).or_default();
        mix.levels[Bus::Monitor as usize] = Level::new(0.1);
        mix.levels[Bus::Stream as usize] = Level { gain: 1.0, muted: true };
        assert_eq!(loudest(&config, id), 0.1);
        config.virtual_channel_mix.get_mut(id).unwrap().levels = [Level { gain: 1.0, muted: true }; 2];
        assert_eq!(loudest(&config, id), 0.0);
    }

    #[test]
    fn an_unmute_in_windows_is_not_a_volume_of_zero() {
        assert!(only_mute(true, level_at(0.0, false)) && only_mute(true, level_at(0.02, false)));
        assert!(!only_mute(true, level_at(0.6, false)));
        assert!(!only_mute(false, level_at(0.0, false)));
        assert_eq!(level_at(0.27, false).percent(), 27);
    }

    #[test]
    #[ignore = "moves the windows volume of the Effects source and puts it back, needs the devices up"]
    fn a_volume_goes_to_windows_and_one_set_elsewhere_comes_back() {
        wasapi::initialize_mta().ok().unwrap();
        let mut volumes = SourceVolumes::start().unwrap();
        let device = (&DeviceEnumerator::new().unwrap().get_device_collection(Direction::Render).unwrap())
            .into_iter()
            .flatten()
            .find(|d| d.get_friendlyname().is_ok_and(|name| name.contains("Effects (Setsu Mix)")))
            .unwrap();
        let id = crate::wave_endpoints::virtual_serial(&device).unwrap();
        let volume: IAudioEndpointVolume =
            unsafe { device.as_immdevice().Activate(CLSCTX_ALL, None).unwrap() };
        let read = || unsafe {
            (volume.GetMasterVolumeLevelScalar().unwrap(), volume.GetMute().unwrap().as_bool())
        };
        let was = read();
        let settle = || std::thread::sleep(Duration::from_millis(300));
        volumes.ask(&id, Level::new(gain_at(0.27)));
        settle();
        let set = read();
        while volumes.heard.try_recv().is_ok() {}
        unsafe { volume.SetMasterVolumeLevelScalar(0.6, std::ptr::null()).unwrap() };
        let moved = volumes.heard.recv_timeout(Duration::from_secs(2));
        volumes.ask(&id, Level { gain: gain_at(0.6), muted: true });
        settle();
        let muted = read();
        volumes.ask(&id, Level { gain: gain_at(was.0), muted: was.1 });
        settle();
        let back = read();
        println!("27%: {set:?}, muted {muted:?}, back to {back:?}");
        assert!((set.0 - 0.27).abs() < 0.005);
        assert!(matches!(moved, Ok(Heard::Moved(moved, level)) if moved == id && level.percent() == 60));
        assert_eq!(muted, (0.0, true));
        assert!((back.0 - was.0).abs() < 0.005 && back.1 == was.1);
    }
}
