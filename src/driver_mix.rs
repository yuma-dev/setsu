use crate::level::Level;
use crate::wave3::Device;

const UNITY: u32 = 1 << 24;
pub const SUMMED_SCALE: u32 = CHANNELS.len() as u32 / Bus::ALL.len() as u32;
pub type SumGains = [[f32; CHANNELS.len()]; Bus::ALL.len()];
pub const CHANNELS: [&str; 9] =
    ["Mic In", "System", "Music", "Browser", "Voice Chat", "SFX", "Game", "Aux 1", "Aux 2"];
const WET_MIC: usize = CHANNELS.len() * 2;
const MASTER: usize = WET_MIC * 2;
const MIC_FX_LEFT_TO_RIGHT: usize = MASTER + 2;
const ROUTES: usize = MIC_FX_LEFT_TO_RIGHT + 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Bus {
    Stream,
    Monitor,
    MicrophoneFx,
}

impl Bus {
    pub const ALL: [Self; 3] = [Self::Stream, Self::Monitor, Self::MicrophoneFx];

    pub fn first_output(self) -> u8 {
        match self {
            Self::Stream => 0,
            Self::Monitor => 2,
            Self::MicrophoneFx => 20,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Stream => "Stream",
            Self::Monitor => "Monitor",
            Self::MicrophoneFx => "MicrophoneFX",
        }
    }
}

pub fn channel(name: &str) -> Option<usize> {
    CHANNELS.iter().position(|&channel| channel == name)
}

pub struct DriverMix {
    bus: Bus,
    pub levels: [Level; CHANNELS.len()],
    pub master: Level,
    pub error: Option<String>,
    enabled: bool,
    direct_headphones: bool,
    processing: bool,
    processed_channels: [bool; CHANNELS.len()],
    pub effects_enabled: [bool; CHANNELS.len()],
    routes: [Option<Lease>; ROUTES],
    headphones_routes: [Option<Lease>; MASTER],
}

impl DriverMix {
    pub fn new(bus: Bus) -> Self {
        let mut levels = [Level::new(1.0); CHANNELS.len()];
        match bus {
            Bus::Stream => {}
            Bus::Monitor => levels[0] = Level::new(0.0),
            Bus::MicrophoneFx => {
                levels.fill(Level::new(0.0));
                levels[0] = Level::new(1.0);
            }
        }
        Self {
            bus,
            levels,
            master: Level::new(1.0),
            error: None,
            enabled: false,
            direct_headphones: false,
            processing: false,
            processed_channels: [false; CHANNELS.len()],
            effects_enabled: [true; CHANNELS.len()],
            routes: [None; ROUTES],
            headphones_routes: [None; MASTER],
        }
    }
    pub fn enabled(&self) -> bool {
        self.enabled
    }

    pub fn direct_headphones(&self) -> bool {
        self.direct_headphones
    }

    pub fn set_enabled(&mut self, device: &Device, enabled: bool) {
        self.enabled = enabled;
        self.apply_levels(device);
    }

    pub fn set_direct_headphones(&mut self, device: &Device, enabled: bool) {
        if self.direct_headphones == enabled {
            return;
        }
        self.direct_headphones = enabled;
        if let Err(error) = self.reconcile_headphones(device) {
            self.direct_headphones = false;
            let _ = self.reconcile_headphones(device);
            self.error = Some(error);
        }
    }

    pub fn close(&mut self, device: &Device) -> Result<(), String> {
        self.enabled = false;
        self.direct_headphones = false;
        self.processing = false;
        let mut result = Ok(());
        for (index, route) in self.routes.iter_mut().enumerate() {
            if route.take().is_some() {
                result = result.and(set_route(device, self.bus, index, 0));
            }
        }
        result.and(self.reconcile_headphones(device))
    }

    pub fn apply_levels(&mut self, device: &Device) {
        self.error = self.update_routes(device).err();
    }

    pub fn set_processing(
        &mut self,
        device: &Device,
        processing: bool,
        processed_channels: [bool; CHANNELS.len()],
    ) -> Result<(), String> {
        self.processing = processing;
        self.processed_channels = processed_channels;
        self.update_routes(device)
    }

    pub fn summed_gains(&self) -> [f32; CHANNELS.len()] {
        std::array::from_fn(|channel| {
            if (self.enabled || self.direct_headphones)
                && self.processing
                && self.uses_effects(channel)
            {
                self.levels[channel].effective()
            } else {
                0.0
            }
        })
    }

    fn uses_effects(&self, channel: usize) -> bool {
        self.processed_channels[channel] && self.effects_enabled[channel]
    }

    fn update_routes(&mut self, device: &Device) -> Result<(), String> {
        if let Err(error) = self.reconcile(device) {
            self.enabled = false;
            self.direct_headphones = false;
            return match self.reconcile(device) {
                Ok(()) => Err(error),
                Err(restore) => Err(format!("{error}; restore failed: {restore}")),
            };
        }
        Ok(())
    }

    fn reconcile(&mut self, device: &Device) -> Result<(), String> {
        let mut result = Ok(());
        for index in 0..ROUTES {
            result = result.and(self.apply(device, index, self.desired(index)));
        }
        result.and(self.reconcile_headphones(device))
    }

    fn reconcile_headphones(&mut self, device: &Device) -> Result<(), String> {
        let mut result = Ok(());
        for index in 0..MASTER {
            result =
                result.and(self.apply_headphones(device, index, self.desired_headphones(index)));
        }
        result
    }

    fn desired_headphones(&self, index: usize) -> Option<u32> {
        if !self.direct_headphones {
            return None;
        }
        let base = self.desired_route(index, true).unwrap_or(0);
        Some((f64::from(base) * f64::from(self.master.effective())).round() as u32)
    }

    fn desired(&self, index: usize) -> Option<u32> {
        self.desired_route(index, self.enabled)
    }

    fn desired_route(&self, index: usize, enabled: bool) -> Option<u32> {
        if index == MIC_FX_LEFT_TO_RIGHT {
            return (self.bus == Bus::MicrophoneFx && (enabled || self.processing)).then_some(0);
        }
        if index >= MASTER {
            return enabled.then(|| (self.master.effective() * UNITY as f32).round() as u32);
        }
        let channel = (index % WET_MIC) / 2;
        let use_processed = self.processing && self.uses_effects(channel);
        let gain =
            |channel: usize| (self.levels[channel].effective() * UNITY as f32).round() as u32;
        if index >= WET_MIC {
            (enabled || self.processing).then(|| {
                let group = (channel / Bus::ALL.len()) * Bus::ALL.len();
                let group_active = (group..group + Bus::ALL.len())
                    .any(|ch| self.uses_effects(ch) && self.levels[ch].effective() > 0.0);
                if enabled
                    && self.processing
                    && channel % Bus::ALL.len() == self.bus as usize
                    && group_active
                {
                    UNITY * SUMMED_SCALE
                } else {
                    0
                }
            })
        } else if enabled {
            Some(if use_processed { 0 } else { gain(channel) })
        } else {
            None
        }
    }

    fn apply(&mut self, device: &Device, index: usize, desired: Option<u32>) -> Result<(), String> {
        let route = &mut self.routes[index];
        if let Some(desired) = desired {
            if route.is_none() {
                let original = route_level(device, self.bus, index)?;
                *route = Some(Lease { original, last: original });
            }
            if let Some(lease) = route.as_mut()
                && lease.last != desired
            {
                set_route(device, self.bus, index, desired)?;
                lease.last = desired;
            }
        } else if let Some(lease) = *route {
            if lease.last != lease.original && route_level(device, self.bus, index)? == lease.last {
                set_route(device, self.bus, index, lease.original)?;
            }
            *route = None;
        }
        Ok(())
    }

    fn apply_headphones(
        &mut self,
        device: &Device,
        index: usize,
        desired: Option<u32>,
    ) -> Result<(), String> {
        let route = &mut self.headphones_routes[index];
        if let Some(desired) = desired {
            if route.is_none() {
                let current = headphones_route_level(device, index)?;
                *route = Some(Lease { original: 0, last: current });
            }
            if let Some(lease) = route.as_mut()
                && lease.last != desired
            {
                set_headphones_route(device, index, desired)?;
                lease.last = desired;
            }
        } else if let Some(lease) = *route {
            if lease.last != 0 || headphones_route_level(device, index)? != 0 {
                set_headphones_route(device, index, 0)?;
            }
            *route = None;
        }
        Ok(())
    }
}

pub fn clear_headphones_routes(device: &Device) -> Result<(), String> {
    let mut result = Ok(());
    for index in 0..MASTER {
        result = result.and(match headphones_route_level(device, index) {
            Ok(0) => Ok(()),
            Ok(_) => set_headphones_route(device, index, 0),
            Err(error) => Err(error),
        });
    }
    result
}

pub fn apply_persisted_kernel_mix(config: &crate::config::MixerConfig) -> Result<(), String> {
    let device = Device::open()?;
    let virtual_enabled = config.virtual_outputs.unwrap_or([true, true, true]);
    let mut mixes = Bus::ALL.map(DriverMix::new);

    for bus in [Bus::Stream, Bus::Monitor] {
        mixes[bus as usize].master = config.masters[bus as usize].sanitize();
    }
    for (index, strip) in config.strips.iter().enumerate() {
        mixes[Bus::Monitor as usize].levels[index] = strip.monitor.sanitize();
        mixes[Bus::Stream as usize].levels[index] = strip.stream.sanitize();
    }
    if let Some(sfx) = channel("SFX") {
        mixes[Bus::MicrophoneFx as usize].levels[sfx] = config.sfx_send.sanitize();
    }
    for bus in Bus::ALL {
        if virtual_enabled[bus as usize] {
            mixes[bus as usize].set_enabled(&device, true);
            if let Some(err) = mixes[bus as usize].error.take() {
                return Err(err);
            }
        }
    }

    if config.listen {
        let hp_bus = if config.audition_stream { Bus::Stream } else { Bus::Monitor };
        if virtual_enabled[hp_bus as usize] {
            mixes[hp_bus as usize].set_direct_headphones(&device, true);
            if let Some(err) = mixes[hp_bus as usize].error.take() {
                return Err(err);
            }
        } else {
            clear_headphones_routes(&device)?;
        }
    } else {
        clear_headphones_routes(&device)?;
    }

    Ok(())
}

#[derive(Clone, Copy)]
struct Lease {
    original: u32,
    last: u32,
}

fn route_level(device: &Device, bus: Bus, index: usize) -> Result<u32, String> {
    let (mut packet, value) = property(bus, index, 0);
    device.dsp_property(&mut packet[..value + 4], false)?;
    Ok(u32::from_le_bytes(
        packet[value..value + 4].try_into().expect("route level with known width"),
    ))
}

fn set_route(device: &Device, bus: Bus, index: usize, level: u32) -> Result<(), String> {
    let (mut packet, value) = property(bus, index, level);
    device.dsp_property(&mut packet[..value + 4], true)
}

fn headphones_route_level(device: &Device, index: usize) -> Result<u32, String> {
    let mut packet = headphones_route_packet(index, 0);
    device.dsp_property(&mut packet, false)?;
    Ok(u32::from_le_bytes(packet[12..16].try_into().expect("route level with known width")))
}

fn set_headphones_route(device: &Device, index: usize, level: u32) -> Result<(), String> {
    let mut packet = headphones_route_packet(index, level);
    device.dsp_property(&mut packet, true)
}

fn headphones_route_packet(index: usize, level: u32) -> [u8; 16] {
    let (source_pin, source_index) = if index < 2 { (1, 0) } else { (2, (index - 2) as u8) };
    matrix_packet_to(source_pin, source_index, 1, (index % 2) as u8, level)
}

fn property(bus: Bus, index: usize, level: u32) -> ([u8; 16], usize) {
    if index == MIC_FX_LEFT_TO_RIGHT {
        return (matrix_packet(2, 16, bus.first_output() + 1, level), 12);
    }
    if index < MASTER {
        return (route_packet(bus, index, level), 12);
    }
    let mut bytes = [0; 16];
    bytes[..4].copy_from_slice(&0x4du32.to_le_bytes());
    bytes[4..8].copy_from_slice(&0xc9u32.to_le_bytes());
    bytes[8..10].copy_from_slice(&[2, bus.first_output() + (index % 2) as u8]);
    bytes[10..14].copy_from_slice(&level.to_le_bytes());
    (bytes, 10)
}

fn route_packet(bus: Bus, index: usize, level: u32) -> [u8; 16] {
    let (source_pin, source_index) = if index < 2 { (1, 0) } else { (2, (index - 2) as u8) };
    let destination = bus.first_output() + (index % 2) as u8;
    matrix_packet(source_pin, source_index, destination, level)
}

fn matrix_packet(source_pin: u8, source_index: u8, destination: u8, level: u32) -> [u8; 16] {
    matrix_packet_to(source_pin, source_index, 2, destination, level)
}

fn matrix_packet_to(
    source_pin: u8,
    source_index: u8,
    dest_pin: u8,
    destination: u8,
    level: u32,
) -> [u8; 16] {
    let mut bytes = [0; 16];
    bytes[..4].copy_from_slice(&0x4du32.to_le_bytes());
    bytes[4..8].copy_from_slice(&0xc8u32.to_le_bytes());
    bytes[8..12].copy_from_slice(&[source_pin, source_index, dest_pin, destination]);
    bytes[12..].copy_from_slice(&level.to_le_bytes());
    bytes
}

#[cfg(test)]
pub(crate) mod tests {
    use super::{
        Bus, Device, DriverMix, MASTER, UNITY, WET_MIC, channel, property, route_level,
        route_packet,
    };

    pub(crate) fn mic_routes(device: &Device, bus: Bus) -> Result<[u32; 2], String> {
        Ok([route_level(device, bus, 0)?, route_level(device, bus, WET_MIC + bus as usize * 2)?])
    }

    pub(crate) fn bus_routes(device: &Device, bus: Bus) -> Result<Vec<u32>, String> {
        let count =
            if bus == Bus::MicrophoneFx { super::ROUTES } else { super::MIC_FX_LEFT_TO_RIGHT };
        (0..count).map(|index| route_level(device, bus, index)).collect()
    }

    #[test]
    fn game_right_sets_the_stream_right_route_at_half_gain() {
        let game_right = channel("Game").unwrap() * 2 + 1;
        assert_eq!(
            route_packet(Bus::Stream, game_right, UNITY / 2),
            [0x4d, 0, 0, 0, 0xc8, 0, 0, 0, 2, 11, 2, 1, 0, 0, 0x80, 0]
        );
        assert_eq!(&route_packet(Bus::MicrophoneFx, 1, UNITY)[8..12], &[1, 0, 2, 21]);
    }

    #[test]
    fn processing_switches_the_mic_between_dry_and_wet_routes() {
        let mut bus = DriverMix::new(Bus::Stream);
        assert_eq!(bus.desired(WET_MIC), None);
        bus.processing = true;
        bus.processed_channels[0] = true;
        assert_eq!(bus.desired(WET_MIC), Some(0));
        bus.enabled = true;
        assert_eq!(bus.desired(0), Some(0));
        assert_eq!(bus.desired(WET_MIC), Some(UNITY * super::SUMMED_SCALE));
        assert_eq!(bus.summed_gains()[0], 1.0);
        bus.effects_enabled[0] = false;
        assert_eq!(bus.desired(0), Some(UNITY));
        assert_eq!(bus.summed_gains()[0], 0.0);
        assert_eq!(&route_packet(Bus::Stream, WET_MIC, UNITY)[8..12], &[2, 16, 2, 0]);
    }

    #[test]
    #[ignore = "requires a connected Wave:3 and temporarily changes Monitor and Stream routes"]
    fn live_mic_bypass_is_independent_per_mix() -> Result<(), String> {
        let device = Device::open()?;
        let game = channel("Game").expect("Game channel");
        let routes = |bus| -> Result<[u32; 4], String> {
            let wet_game = WET_MIC + game * 2;
            Ok([
                route_level(&device, bus, 0)?,
                route_level(&device, bus, WET_MIC)?,
                route_level(&device, bus, game * 2)?,
                route_level(&device, bus, wet_game)?,
            ])
        };
        let original = [routes(Bus::Monitor)?, routes(Bus::Stream)?];
        let mut monitor = DriverMix::new(Bus::Monitor);
        let mut stream = DriverMix::new(Bus::Stream);
        let result = (|| {
            for mix in [&mut monitor, &mut stream] {
                mix.levels[0] = crate::level::Level::new(0.5);
                mix.levels[game] = crate::level::Level::new(0.25);
                mix.set_enabled(&device, true);
                let mut channels = [false; super::CHANNELS.len()];
                channels[0] = true;
                channels[game] = true;
                mix.set_processing(&device, true, channels)?;
            }
            monitor.effects_enabled[0] = false;
            stream.effects_enabled[game] = false;
            monitor.apply_levels(&device);
            stream.apply_levels(&device);
            assert_eq!(monitor.summed_gains()[0], 0.0);
            assert_eq!(stream.summed_gains()[0], 0.5);
            assert_eq!(monitor.summed_gains()[game], 0.25);
            assert_eq!(stream.summed_gains()[game], 0.0);
            Ok::<_, String>([routes(Bus::Monitor)?, routes(Bus::Stream)?])
        })();
        let (monitor_restore, stream_restore) = (monitor.close(&device), stream.close(&device));
        monitor_restore?;
        stream_restore?;
        assert_eq!([routes(Bus::Monitor)?, routes(Bus::Stream)?], original);
        assert_eq!(
            result?,
            [
                [UNITY / 2, 0, 0, 0],
                [0, UNITY * super::SUMMED_SCALE, UNITY / 4, UNITY * super::SUMMED_SCALE]
            ]
        );
        Ok(())
    }

    #[test]
    #[ignore = "requires a connected Wave:3 and temporarily changes the Stream mix"]
    fn asio_reset_falls_back_to_dry_audio_and_recovers() -> Result<(), String> {
        use crate::wave3::{Control, Report};
        use std::time::{Duration, Instant};

        let levels = |controller: &crate::wave3::Controller| {
            let (send, receive) = std::sync::mpsc::channel();
            controller.send(Control::ReadMicRoutes(Bus::Stream, send))?;
            receive.recv_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())?
        };
        let original = mic_routes(&Device::open()?, Bus::Stream)?;
        let mut controller = crate::wave3::start();
        let activate = |controller: &crate::wave3::Controller| {
            for index in 0..super::CHANNELS.len() {
                let gain = if index == 0 { 0.125 } else { 0.0 };
                controller.send(Control::MixLevel(
                    Bus::Stream,
                    index,
                    crate::level::Level::new(gain),
                ))?;
            }
            controller.send(Control::LowCut(true, false))?;
            controller.send(Control::Mix(Bus::Stream, true))
        };
        let wait_for = |controller: &crate::wave3::Controller, condition: fn(&Report) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let report = controller
                    .reports
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|error| error.to_string())?;
                report.settings.as_ref().map_err(Clone::clone)?;
                if condition(&report) {
                    assert!(report.bus(Bus::Stream).error.is_none());
                    return Ok::<(), String>(());
                }
            }
        };
        activate(&controller)?;
        wait_for(&controller, |report| report.low_cut && report.bus(Bus::Stream).enabled)?;
        assert_eq!(levels(&controller)?, [0, UNITY * super::SUMMED_SCALE]);
        crate::asio::request_test_reset();
        wait_for(&controller, |report| report.processing_restart)?;
        assert_eq!(levels(&controller)?, [UNITY / 8, 0]);
        controller.restart_with_device(None);
        activate(&controller)?;
        wait_for(&controller, |report| report.low_cut && report.bus(Bus::Stream).enabled)?;
        assert_eq!(levels(&controller)?, [0, UNITY * super::SUMMED_SCALE]);
        drop(controller);
        assert_eq!(mic_routes(&Device::open()?, Bus::Stream)?, original);
        Ok(())
    }

    #[test]
    #[ignore = "requires a connected Wave:3 and temporarily changes all three mic mixes"]
    fn speech_keeps_the_monitor_mic_dry() -> Result<(), String> {
        use crate::wave3::{self, Control};
        use std::{sync::mpsc, time::Duration};

        let routes = || {
            let device = Device::open()?;
            Bus::ALL.map(|bus| mic_routes(&device, bus)).into_iter().collect::<Result<Vec<_>, _>>()
        };
        let original = routes()?;
        let controller = wave3::start();
        let read = |bus| {
            let (send, receive) = mpsc::channel();
            controller.send(Control::ReadMicRoutes(bus, send))?;
            receive.recv_timeout(Duration::from_secs(8)).map_err(|error| error.to_string())?
        };
        let result = (|| {
            for bus in Bus::ALL {
                for index in 0..super::CHANNELS.len() {
                    let gain = if index == 0 { 0.125 } else { 0.0 };
                    controller.send(Control::MixLevel(
                        bus,
                        index,
                        crate::level::Level::new(gain),
                    ))?;
                }
                controller.send(Control::Mix(bus, true))?;
            }
            controller.send(Control::Speech(0.95))?;
            let on = Bus::ALL.map(read).into_iter().collect::<Result<Vec<_>, _>>()?;
            controller.send(Control::Speech(0.0))?;
            let off = Bus::ALL.map(read).into_iter().collect::<Result<Vec<_>, _>>()?;
            Ok::<_, String>((on, off))
        })();
        drop(controller);
        assert_eq!(routes()?, original);
        let (on, off) = result?;
        let wet = [0, UNITY * super::SUMMED_SCALE];
        let dry = [UNITY / 8, 0];
        assert_eq!(on, [wet, dry, wet]);
        assert_eq!(off, [dry, dry, dry]);
        Ok(())
    }

    #[test]
    fn monitor_right_master_uses_the_fourteen_byte_output_property() {
        let (packet, offset) = property(Bus::Monitor, MASTER + 1, UNITY / 2);
        assert_eq!(offset + 4, 14);
        assert_eq!(&packet[..14], &[0x4d, 0, 0, 0, 0xc9, 0, 0, 0, 2, 3, 0, 0, 0x80, 0]);
    }

    #[test]
    fn direct_headphones_targets_hardware_pin_and_scales_by_master() {
        let mut bus = DriverMix::new(Bus::Monitor);
        bus.enabled = true;
        bus.direct_headphones = true;
        bus.master = crate::level::Level::new(0.5);
        assert_eq!(bus.desired_headphones(2), Some(UNITY / 2));
        assert_eq!(bus.desired_headphones(0), Some(0));
        let pkt = super::headphones_route_packet(2, UNITY / 2);
        assert_eq!(&pkt[8..12], &[2, 0, 1, 0]);
        assert_eq!(&pkt[12..16], &(UNITY / 2).to_le_bytes());
        bus.enabled = false;
        assert_eq!(bus.desired(2), None);
        assert_eq!(bus.desired_headphones(2), Some(UNITY / 2));
        assert!(bus.direct_headphones());
        bus.direct_headphones = false;
        assert_eq!(bus.desired_headphones(2), None);
    }

    #[test]
    #[ignore = "read-only probe of Wave:3 kernel Headphones DSP destination pin"]
    fn probe_headphones_dsp_routes() -> Result<(), String> {
        let device = Device::open()?;
        for dest_pin in [1u8, 0u8, 3u8] {
            for dest_idx in [0u8, 1u8] {
                let mut pkt = [0u8; 16];
                pkt[..4].copy_from_slice(&0x4du32.to_le_bytes());
                pkt[4..8].copy_from_slice(&0xc8u32.to_le_bytes());
                pkt[8..12].copy_from_slice(&[2, dest_idx, dest_pin, dest_idx]);
                let res = device.dsp_property(&mut pkt, false);
                let val = u32::from_le_bytes([pkt[12], pkt[13], pkt[14], pkt[15]]);
                println!(
                    "matrix (2,{dest_idx} -> {dest_pin},{dest_idx}): res={res:?}, val=0x{val:08x}"
                );

                let mut mpkt = [0u8; 14];
                mpkt[..4].copy_from_slice(&0x4du32.to_le_bytes());
                mpkt[4..8].copy_from_slice(&0xc9u32.to_le_bytes());
                mpkt[8..10].copy_from_slice(&[dest_pin, dest_idx]);
                let mres = device.dsp_property(&mut mpkt, false);
                let mval = u32::from_le_bytes([mpkt[10], mpkt[11], mpkt[12], mpkt[13]]);
                println!("master ({dest_pin},{dest_idx}): res={mres:?}, val=0x{mval:08x}");
            }
        }
        Ok(())
    }
}
