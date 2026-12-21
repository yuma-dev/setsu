use super::*;
use crate::plugins;
use openwave::builtin_dsp::{BuiltinEffectConfig, DetectorMode, EqPreset};
use std::sync::mpsc::{self, Receiver, TryRecvError};

type Reply<T> = Receiver<Result<T, String>>;

enum Pending {
    Copy(Reply<plugins::SavedEffect>),
    Import(Reply<Vec<plugins::SavedEffect>>),
    Export(Reply<()>),
}

#[derive(Default)]
pub(crate) struct RackActions {
    pending: Option<Pending>,
    clipboard: Option<plugins::SavedEffect>,
    error: Option<String>,
}

impl RackActions {
    pub(crate) fn poll(&mut self) -> Option<String> {
        if let Some(error) = self.error.take() {
            return Some(format!("Rack action failed. {error}"));
        }
        let result = match self.pending.as_ref()? {
            Pending::Copy(rx) => rx.try_recv().map(|r| {
                r.map(|effect| {
                    self.clipboard = Some(effect);
                    "Effect copied".to_owned()
                })
            }),
            Pending::Import(rx) => rx.try_recv().map(|r| r.map(|_| "Rack imported".to_owned())),
            Pending::Export(rx) => rx.try_recv().map(|r| r.map(|_| "Rack exported".to_owned())),
        };
        if matches!(result, Err(TryRecvError::Empty)) {
            return None;
        }
        self.pending = None;
        Some(
            result
                .unwrap_or_else(|_| Err("Rack disconnected".into()))
                .unwrap_or_else(|error| format!("Rack action failed. {error}")),
        )
    }
}

fn send(m: &mut Mixer, command: wave3::Control) {
    if let Err(error) = m.hardware.send(command) {
        m.rack_actions.pending = None;
        m.rack_actions.error = Some(error);
    }
}

pub(super) fn rack(m: &mut Mixer, command: RackCommand) {
    if let Some(id) = m.rack_virtual_target.clone() {
        if let Err(error) = m.virtual_rack(&id, command) {
            m.rack_actions.pending = None;
            m.rack_actions.error = Some(error);
        }
    } else {
        send(m, wave3::Control::Rack(m.rack_target, command));
    }
}

pub(super) fn select_channel(m: &mut Mixer, index: i32, id: &str) {
    m.rack_virtual_target = (!id.is_empty()).then(|| id.to_owned());
    if id.is_empty() {
        m.rack_target = (index as usize).min(driver_mix::CHANNELS.len() - 1);
    }
}

fn edit_channel_dsp(m: &mut Mixer, edit: impl FnOnce(&mut BuiltinEffectConfig)) {
    if let Some(id) = m.rack_virtual_target.clone() {
        edit_virtual_channel(m, &id, |mix| edit(&mut mix.dsp));
    } else {
        edit(&mut m.config.strips[m.rack_target].builtin_dsp);
        m.sync_builtin_dsp();
    }
}

impl EffectParam {
    fn apply_position(self, dsp: &mut BuiltinEffectConfig, position: f32) {
        let value = self.value(position);
        match self {
            Self::LowGain => dsp.eq.low_gain_db = value,
            Self::MidGain => dsp.eq.mid_gain_db = value,
            Self::HighGain => dsp.eq.high_gain_db = value,
            Self::GateThreshold => dsp.noise_gate.open_threshold_db = value,
            Self::GateAttack => dsp.noise_gate.attack_ms = value,
            Self::GateHold => dsp.noise_gate.hold_ms = value,
            Self::GateRelease => dsp.noise_gate.release_ms = value,
            Self::CompressorThreshold => dsp.compressor.threshold_db = value,
            Self::CompressorRatio => dsp.compressor.ratio = value,
            Self::CompressorMakeup => dsp.compressor.makeup_gain_db = value,
        }
        if matches!(self, Self::LowGain | Self::MidGain | Self::HighGain) {
            dsp.eq.enabled = true;
        }
    }

    fn range(self) -> (f32, f32) {
        match self {
            Self::LowGain | Self::MidGain | Self::HighGain => (-12.0, 12.0),
            Self::GateThreshold => (-70.0, -10.0),
            Self::GateAttack => (0.5, 50.0),
            Self::GateHold => (5.0, 300.0),
            Self::GateRelease => (20.0, 500.0),
            Self::CompressorThreshold => (-48.0, 0.0),
            Self::CompressorRatio => (1.0, 20.0),
            Self::CompressorMakeup => (0.0, 24.0),
        }
    }

    fn value(self, position: f32) -> f32 {
        let (min, max) = self.range();
        min + position.clamp(0.0, 1.0) * (max - min)
    }

    fn position(self, value: f32) -> f32 {
        let (min, max) = self.range();
        ((value - min) / (max - min)).clamp(0.0, 1.0)
    }
}

impl From<EffectBus> for Bus {
    fn from(bus: EffectBus) -> Self {
        match bus {
            EffectBus::Monitor => Self::Monitor,
            EffectBus::Stream => Self::Stream,
            EffectBus::MicrophoneFx => Self::MicrophoneFx,
        }
    }
}

fn selected_effect(mixer: &Mixer, index: i32) -> Option<&plugins::EffectInfo> {
    if let Some(id) = &mixer.rack_virtual_target {
        return mixer.virtual_hosts.get(id)?.info.get(index as usize);
    }
    mixer.device.as_ref()?.racks[mixer.rack_target].get(index as usize)
}

pub(super) fn wire_callbacks(window: &MainWindow, mixer: &Rc<RefCell<Mixer>>) {
    let fx = window.global::<EffectsState>();

    let m = mixer.clone();
    fx.on_select_channel(move |ch, id| {
        select_channel(&mut m.borrow_mut(), ch, id.as_str());
    });

    let m = mixer.clone();
    fx.on_toggle_bypass_all(move |bypass| {
        edit_channel_dsp(&mut m.borrow_mut(), |dsp| dsp.bypass = bypass);
    });

    let m = mixer.clone();
    fx.on_toggle_module(move |which, on| {
        edit_channel_dsp(&mut m.borrow_mut(), |dsp| match which {
            EffectModule::Gate => dsp.noise_gate.enabled = on,
            EffectModule::Equalizer => dsp.eq.enabled = on,
            EffectModule::Compressor => dsp.compressor.enabled = on,
            EffectModule::Voice | EffectModule::Vst => {}
        });
    });

    let m = mixer.clone();
    fx.on_set_eq_preset(move |idx| {
        if let Some(&p) = EqPreset::ALL.get(idx as usize) {
            edit_channel_dsp(&mut m.borrow_mut(), |dsp| {
                dsp.eq = p.config();
                dsp.eq.enabled = true;
            });
        }
    });

    let m = mixer.clone();
    fx.on_toggle_hpf(move |on| {
        edit_channel_dsp(&mut m.borrow_mut(), |dsp| dsp.eq.hpf_enabled = on);
    });

    let m = mixer.clone();
    fx.on_set_parameter(move |param, position| {
        edit_channel_dsp(&mut m.borrow_mut(), |dsp| param.apply_position(dsp, position));
    });

    let m = mixer.clone();
    fx.on_vst_add(move || match preset::dialog(false, preset::FileKind::VstEffect) {
        Ok(Some(path)) => {
            rack(&mut m.borrow_mut(), RackCommand::Add(plugins::SavedEffect::from_path(path)))
        }
        Ok(None) => (),
        Err(reason) => m.borrow_mut().rack_actions.error = Some(reason),
    });

    let m = mixer.clone();
    fx.on_vst_copy(move |idx| {
        let mut m = m.borrow_mut();
        if m.rack_actions.pending.is_some() {
            return;
        }
        if let Some(id) = selected_effect(&m, idx).map(|e| e.id) {
            let (reply, rx) = mpsc::channel();
            m.rack_actions.pending = Some(Pending::Copy(rx));
            rack(&mut m, RackCommand::Copy(id, reply));
        }
    });

    let m = mixer.clone();
    fx.on_vst_paste(move || {
        let mut m = m.borrow_mut();
        if m.rack_actions.pending.is_none()
            && let Some(effect) = m.rack_actions.clipboard.clone()
        {
            rack(&mut m, RackCommand::Add(effect));
        }
    });

    let m = mixer.clone();
    fx.on_vst_rename(move |idx, name| {
        let mut m = m.borrow_mut();
        if let Some(id) = selected_effect(&m, idx).map(|e| e.id) {
            rack(&mut m, RackCommand::Rename(id, name.to_string()));
        }
    });

    let m = mixer.clone();
    let weak = window.as_weak();
    fx.on_vst_move(move |idx, offset| {
        let mut m = m.borrow_mut();
        let Some(target) = idx.checked_add(offset) else { return };
        if let Some(id) = selected_effect(&m, idx).map(|e| e.id)
            && selected_effect(&m, target).is_some()
            && let Some(window) = weak.upgrade()
        {
            rack(&mut m, RackCommand::Move(id, offset as isize));
            window.global::<EffectsState>().set_selected_vst(target);
        }
    });

    let m = mixer.clone();
    fx.on_vst_preset(move |idx, save| {
        let Some(id) = selected_effect(&m.borrow(), idx).map(|e| e.id) else { return };
        match preset::dialog(save, preset::FileKind::VstPreset) {
            Ok(Some(path)) => rack(&mut m.borrow_mut(), RackCommand::Preset(id, path, save)),
            Ok(None) => (),
            Err(error) => m.borrow_mut().rack_actions.error = Some(error),
        }
    });

    let m = mixer.clone();
    fx.on_rack_file(move |save| {
        if m.borrow().rack_actions.pending.is_some() {
            return;
        }
        let path = match preset::dialog(save, preset::FileKind::WaveLinkRack) {
            Ok(Some(path)) => path,
            Ok(None) => return,
            Err(error) => {
                m.borrow_mut().rack_actions.error = Some(error);
                return;
            }
        };
        let mut m = m.borrow_mut();
        if let Some(id) = m.rack_virtual_target.clone() {
            if let Err(reason) = m.virtual_file(&id, path, save) {
                m.rack_actions.error = Some(reason);
            }
            return;
        }
        let channel = m.rack_target;
        let command = if save {
            let (reply, rx) = mpsc::channel();
            m.rack_actions.pending = Some(Pending::Export(rx));
            wave3::Control::ExportRack { channel, path, reply }
        } else {
            let (reply, rx) = mpsc::channel();
            m.rack_actions.pending = Some(Pending::Import(rx));
            wave3::Control::ImportRack { channel, path, reply, replace: false }
        };
        send(&mut m, command);
    });

    let m = mixer.clone();
    fx.on_vst_toggle(move |idx, on| {
        let mut m = m.borrow_mut();
        if let Some(effect) = selected_effect(&m, idx) {
            let command = RackCommand::SetEnabled(effect.id, on);
            rack(&mut m, command);
        }
    });

    let m = mixer.clone();
    fx.on_vst_open_editor(move |idx| {
        let mut m = m.borrow_mut();
        if let Some(effect) = selected_effect(&m, idx) {
            let command = RackCommand::Edit(effect.id, m.config.vst_auto_scale);
            rack(&mut m, command);
        }
    });

    let m = mixer.clone();
    fx.on_vst_remove(move |idx| {
        let mut m = m.borrow_mut();
        if let Some(id) = selected_effect(&m, idx).map(|effect| effect.id) {
            let ch = m.rack_target;
            if m.rack_virtual_target.is_none() {
                m.removing_effects.push((ch, id));
            }
            rack(&mut m, RackCommand::Remove(id));
        }
    });

    let m = mixer.clone();
    fx.on_vst_bus_toggle(move |idx, destination| {
        let mut m = m.borrow_mut();
        if let Some(effect) = selected_effect(&m, idx) {
            let bus = Bus::from(destination);
            let command = RackCommand::SetMix(effect.id, bus, !effect.mixes[bus as usize]);
            rack(&mut m, command);
        }
    });

    let m = mixer.clone();
    fx.on_set_comp_peak_mode(move |peak| {
        edit_channel_dsp(&mut m.borrow_mut(), |dsp| {
            dsp.compressor.detector = if peak { DetectorMode::Peak } else { DetectorMode::Rms };
        });
    });

    let m = mixer.clone();
    fx.on_set_virtual_voice(move |enabled, strength| {
        let mut m = m.borrow_mut();
        if let Some(id) = m.rack_virtual_target.clone() {
            edit_virtual_channel(&mut m, &id, |mix| {
                mix.voice_enabled = enabled;
                mix.voice_strength = crate::speech::sanitize_strength(strength);
            });
        }
    });

    let m = mixer.clone();
    fx.on_set_voice_tuning(move |dereverb, noise, auto_makeup| {
        let mut m = m.borrow_mut();
        m.config.speech_dereverb = dereverb.clamp(0.0, 1.0);
        m.config.speech_noise_suppression = noise.clamp(0.0, 1.0);
        m.config.speech_auto_makeup = auto_makeup;
        crate::apply_speech(&m.hardware, &m.config);
    });
}

pub(super) fn sync(window: &MainWindow, m: &Mixer, models: &UiModels, ch: usize) {
    let fx = window.global::<EffectsState>();
    let levels = m.audio_levels();
    let device_connected = m.device.as_ref().is_some_and(|report| report.settings.is_ok());
    let virtual_id = m.rack_virtual_target.as_deref();
    fx.set_virtual_channel(virtual_id.is_some());
    let default_mix = std::cell::LazyCell::new(crate::vdev_mixer::ChannelMix::default);
    let dsp = virtual_id.map_or(&m.config.strips[ch].builtin_dsp, |id| {
        &m.config.virtual_channel_mix.get(id).unwrap_or(&default_mix).dsp
    });
    if let Some(id) = virtual_id {
        let mix = m.config.virtual_channel_mix.get(id).unwrap_or(&default_mix);
        fx.set_virtual_voice(mix.voice_enabled);
        fx.set_virtual_strength(mix.voice_strength);
    }
    fx.set_bypass_all(dsp.bypass);
    fx.set_gate_on(dsp.noise_gate.enabled);
    fx.set_gate_thresh(EffectParam::GateThreshold.position(dsp.noise_gate.open_threshold_db));
    fx.set_gate_thresh_label(SharedString::from(format!(
        "{:.0} dB",
        dsp.noise_gate.open_threshold_db
    )));
    fx.set_gate_attack(EffectParam::GateAttack.position(dsp.noise_gate.attack_ms));
    fx.set_gate_attack_label(SharedString::from(format!("{:.1} ms", dsp.noise_gate.attack_ms)));
    fx.set_gate_hold(EffectParam::GateHold.position(dsp.noise_gate.hold_ms));
    fx.set_gate_hold_label(SharedString::from(format!("{:.0} ms", dsp.noise_gate.hold_ms)));
    fx.set_gate_release(EffectParam::GateRelease.position(dsp.noise_gate.release_ms));
    fx.set_gate_release_label(SharedString::from(format!("{:.0} ms", dsp.noise_gate.release_ms)));
    let [left, right] = virtual_id
        .and_then(|id| models.virtual_channels.get(id))
        .map_or(models.ch_meters[ch].levels, |channel| channel.meter.levels);
    fx.set_gate_input_l(left);
    fx.set_gate_input_r(right);

    let dsp_meters = if let Some(id) = virtual_id {
        virtual_reading(levels, id).map(|reading| reading.dsp_meters).unwrap_or_default()
    } else if device_connected {
        crate::asio::builtin_dsp_meters(ch)
    } else if let Some(l) = levels {
        l.builtin_meters[ch]
    } else {
        openwave::builtin_dsp::BuiltinEffectMeters::default()
    };
    fx.set_gate_open(dsp_meters.gate_open);
    let gr_db = dsp_meters.compressor_gain_reduction_db.max(0.0);
    const METER_RANGE_DB: f32 = 24.0;
    fx.set_comp_gr_norm((gr_db / METER_RANGE_DB).clamp(0.0, 1.0));
    fx.set_comp_gr_label(SharedString::from(format!("-{gr_db:.1} dB")));
    fx.set_comp_peak_mode(dsp.compressor.detector == DetectorMode::Peak);
    fx.set_voice_dereverb(m.config.speech_dereverb);
    fx.set_voice_noise(m.config.speech_noise_suppression);
    fx.set_voice_auto_makeup(m.config.speech_auto_makeup);

    fx.set_eq_on(dsp.eq.enabled);
    const PRESET_TOLERANCE_DB: f32 = 0.05;
    let eq_preset_idx = EqPreset::ALL
        .iter()
        .position(|preset| {
            let p = preset.config();
            (p.low_gain_db - dsp.eq.low_gain_db).abs() < PRESET_TOLERANCE_DB
                && (p.mid_gain_db - dsp.eq.mid_gain_db).abs() < PRESET_TOLERANCE_DB
                && (p.high_gain_db - dsp.eq.high_gain_db).abs() < PRESET_TOLERANCE_DB
                && p.hpf_enabled == dsp.eq.hpf_enabled
        })
        .map_or(-1, |i| i as i32);
    fx.set_eq_preset(eq_preset_idx);
    fx.set_hpf_on(dsp.eq.hpf_enabled);
    fx.set_low_gain(EffectParam::LowGain.position(dsp.eq.low_gain_db));
    fx.set_mid_gain(EffectParam::MidGain.position(dsp.eq.mid_gain_db));
    fx.set_high_gain(EffectParam::HighGain.position(dsp.eq.high_gain_db));
    fx.set_low_label(SharedString::from(format!("{:+.1} dB", dsp.eq.low_gain_db)));
    fx.set_mid_label(SharedString::from(format!("{:+.1} dB", dsp.eq.mid_gain_db)));
    fx.set_high_label(SharedString::from(format!("{:+.1} dB", dsp.eq.high_gain_db)));

    fx.set_comp_on(dsp.compressor.enabled);
    fx.set_comp_thresh(EffectParam::CompressorThreshold.position(dsp.compressor.threshold_db));
    fx.set_comp_thresh_label(SharedString::from(format!("{:.0} dB", dsp.compressor.threshold_db)));
    fx.set_comp_ratio(EffectParam::CompressorRatio.position(dsp.compressor.ratio));
    fx.set_comp_ratio_label(SharedString::from(format!("{:.1} : 1", dsp.compressor.ratio)));
    fx.set_comp_makeup(EffectParam::CompressorMakeup.position(dsp.compressor.makeup_gain_db));
    fx.set_comp_makeup_label(SharedString::from(format!(
        "+{:.1} dB",
        dsp.compressor.makeup_gain_db
    )));

    let effects = match virtual_id {
        Some(id) => m.virtual_hosts.get(id).map(|host| &host.info),
        None => m.device.as_ref().map(|rep| &rep.racks[ch]),
    };
    let vsts: Vec<VstRow> = effects
        .map(|effects| {
            effects
                .iter()
                .map(|e| VstRow {
                    id: e.id as i32,
                    vst3: e.class_id.is_some(),
                    name: SharedString::from(e.name.as_str()),
                    enabled: e.enabled,
                    in_monitor: e.mixes[Bus::Monitor as usize],
                    in_stream: e.mixes[Bus::Stream as usize],
                    in_micfx: e.mixes[Bus::MicrophoneFx as usize],
                })
                .collect()
        })
        .unwrap_or_default();
    fx.set_can_paste(m.rack_actions.clipboard.is_some() && vsts.len() < plugins::MAX_EFFECTS);
    fx.set_busy(m.rack_actions.pending.is_some());
    if fx.get_selected_vst() as usize >= vsts.len() {
        fx.set_selected_vst(vsts.len().saturating_sub(1) as i32);
    }
    if vsts.is_empty() && window.global::<Ui>().get_effects_module() == EffectModule::Vst {
        window.global::<Ui>().set_effects_module(EffectModule::Equalizer);
    }
    sync_vec_model(&models.vsts, &vsts);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effect_destinations_match_mixer_buses() {
        assert_eq!(Bus::from(EffectBus::Monitor), Bus::Monitor);
        assert_eq!(Bus::from(EffectBus::Stream), Bus::Stream);
        assert_eq!(Bus::from(EffectBus::MicrophoneFx), Bus::MicrophoneFx);
    }

    #[test]
    fn adjusting_eq_enables_it_without_changing_other_bands() {
        let mut dsp = BuiltinEffectConfig::default();
        dsp.eq.enabled = false;
        let before = dsp.eq.clone();
        EffectParam::MidGain.apply_position(&mut dsp, 0.75);
        assert!(dsp.eq.enabled);
        assert_eq!(dsp.eq.mid_gain_db, 6.0);
        assert_eq!(dsp.eq.low_gain_db, before.low_gain_db);
        assert_eq!(dsp.eq.high_gain_db, before.high_gain_db);
    }

    #[test]
    fn sliders_round_trip_and_clamp_at_their_limits() {
        use EffectParam::*;
        for param in [
            LowGain,
            MidGain,
            HighGain,
            GateThreshold,
            GateAttack,
            GateHold,
            GateRelease,
            CompressorThreshold,
            CompressorRatio,
            CompressorMakeup,
        ] {
            for position in [-1.0, 0.0, 0.25, 0.5, 1.0, 2.0] {
                let actual = param.position(param.value(position));
                assert!(
                    (actual - position.clamp(0.0, 1.0)).abs() < 1e-6,
                    "{param:?} at {position}"
                );
            }
        }
        assert_eq!(LowGain.value(0.5), 0.0);
        assert_eq!(GateAttack.value(0.0), 0.5);
        assert_eq!(CompressorRatio.value(1.0), 20.0);
    }
}
