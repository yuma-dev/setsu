use super::*;

#[test]
fn buffer_durations_scale_with_sample_rate_and_round_up_partial_frames() {
    for (rate, target, capacity) in [(48_000, 192, 2880), (96_000, 384, 5760)] {
        let format = StreamFormat::new(Buffers::default(), rate);
        assert_eq!(format.capture_capacity(), capacity);
        assert_eq!(frames_for_hns(rate, 40_000), target);
        assert_eq!(frames_for_hns(rate, 40_001), target + 1);
        let mut queue = DriftBuffer::new(capacity);
        queue.reset_monitor(true, format);
        assert_eq!(queue.prime_frames, target);
        assert_eq!(queue.hard_limit, rate / 50);
    }
}

#[test]
fn audio_poll_accounts_for_processing_and_yields_after_overruns() {
    for (low_latency, interval) in [(true, 1000), (false, 2000)] {
        for work in [0, 100, 500, interval - 250, interval, 50_000] {
            let elapsed = Duration::from_micros(work);
            let delay = audio_poll_delay(low_latency, elapsed);
            assert_eq!(delay.as_micros() as u64 + work, interval.max(work + 250));
        }
    }
}

#[test]
fn snapshot_cadence_handles_worker_jitter_and_stalls() {
    let start = Instant::now();
    let mut last = None;
    for hz in [60, 120, 144, 240] {
        let interval = Duration::from_micros(1_000_000 / hz);
        last = Some(start);
        let count = (1..=250)
            .filter(|i| {
                snapshot_due(&mut last, start + Duration::from_millis(i * 4), interval, false)
            })
            .count();
        assert_eq!(count, hz as usize);
    }
    let resumed = start + Duration::from_secs(5);
    let interval = Duration::from_millis(16);
    assert!(snapshot_due(&mut last, resumed, interval, false));
    let next = resumed + Duration::from_millis(1);
    assert!(!snapshot_due(&mut last, next, interval, false));
    assert!(snapshot_due(&mut last, next, interval, true));
    assert!(!snapshot_due(&mut last, resumed + interval, interval, false));
}

#[test]
fn latency_label_tracks_mode_period_rate_and_asio() {
    let mut latency = Latency::current(false, None, None, 48_000);
    latency.asio_frames = 0;
    assert_eq!(latency.to_string(), "Monitor off");
    latency.label = "Shared ULL";
    latency.frames = Some(144);
    assert_eq!(latency.to_string(), "Shared ULL (3.0 ms)");
    let previous = latency;
    latency.sample_rate = 96_000;
    latency.asio_frames = 128;
    assert!(previous != latency);
    assert_eq!(latency.to_string(), "Shared ULL (1.5 ms), ASIO 128f (1.3 ms)");
    let mut direct = Latency::current(true, None, None, 48_000);
    direct.asio_frames = 0;
    assert_eq!(direct.to_string(), "Direct Kernel (~2.7 ms)");
}

#[test]
fn delayed_ui_receives_newest_state_and_all_meter_peaks() {
    use MonitorStatus::Off;
    let (publish, readings) = Latest::channel_with(merge_peaks);
    for i in 0..100 {
        let peak = if i == 2 { [0.8, 0.1] } else { [0.2, 0.6] };
        let mut source = Reading::new("Music", "Music", None);
        source.stereo_peak = peak;
        source.peak = peak[0].max(peak[1]);
        let mut virtual_readings = vec![
            VirtualReading {
                id: "a".into(),
                peak,
                after: peak,
                dsp_meters: Default::default(),
                tap: Default::default(),
            },
            VirtualReading {
                id: "b".into(),
                peak: [0.0; 2],
                after: [0.0; 2],
                dsp_meters: Default::default(),
                tap: Default::default(),
            },
        ];
        if i % 2 == 1 {
            virtual_readings.reverse();
        }
        assert!(publish(Ok(Levels {
            sources: vec![source],
            virtual_readings,
            monitor: Off,
            audition: Bus::Monitor,
            outputs: Default::default(),
            selected_output: Some(i.to_string().into()),
            monitor_is_wave_headphones: false,
            fallback_active: false,
            gain_lock: Off,
            stream_playback: Off,
            sound_check: sound_check::State::Empty,
            sound_check_rendering: false,
            sound_check_error: None,
            sound_check_waveform: [0.0; sound_check::WAVEFORM_BARS],
            sound_check_progress: 0.0,
            external_inputs: Default::default(),
            external_status: std::array::from_fn(|_| Off),
            topology_changed: false,
            mix_peak: [peak; 2],
            custom_peak: Vec::new(),
            wave_endpoints: Default::default(),
            endpoint_error: None,
            builtin_meters: Default::default(),
            universal_mode: false,
            latency: Latency::current(false, None, None, SAMPLE_RATE),
        })));
    }
    assert!(readings.has_pending());
    let last = readings.take().unwrap().unwrap();
    assert!(!readings.has_pending());
    assert_eq!(last.selected_output.as_deref(), Some("99"));
    assert_eq!(last.sources[0].peak, 0.8);
    assert_eq!(last.sources[0].stereo_peak, [0.8, 0.6]);
    assert_eq!(last.virtual_readings[0].peak, [0.0; 2]);
    assert_eq!(last.virtual_readings[1].peak, [0.8, 0.6]);
    assert_eq!(last.mix_peak, [[0.8, 0.6]; 2]);
    assert!(readings.take().is_none());
    assert!(publish(Err("offline".into())));
    assert!(matches!(readings.take(), Some(Err(message)) if message == "offline"));
    assert!(publish(Err("pending".into())));
    drop(readings);
    assert!(!publish(Err("disconnected".into())));
}

#[test]
fn restore_wakes_idle_audio_once_without_restarting_devices() {
    let (controls, commands) = Controls::channel();
    let visible = Duration::from_micros(1_000_000 / 60);
    controls.set_ui_interval(None, || panic!("hidden"));
    assert!(commands.try_recv().is_err());
    let (ready, waiting) = std::sync::mpsc::sync_channel(0);
    let worker = thread::spawn(move || {
        ready.send(()).unwrap();
        let first = commands.recv_timeout(HIDDEN_SNAPSHOT_INTERVAL);
        (first, Instant::now(), commands)
    });
    waiting.recv().unwrap();
    thread::sleep(Duration::from_millis(5));
    let start = Instant::now();
    controls.set_ui_interval(Some(visible), || {});
    controls.set_ui_interval(Some(Duration::from_millis(7)), || panic!("rate change"));
    controls.set_ui_interval(Some(visible), || panic!("rate change"));
    controls.send(Control::Monitor(true)).unwrap();
    let (first, woke, commands) = worker.join().unwrap();
    let Ok(Control::RequestSnapshot(notify)) = first else { panic!("missing restore request") };
    notify();
    assert!(matches!(commands.try_recv(), Ok(Control::Monitor(true))));
    assert!(commands.try_recv().is_err());
    eprintln!("Idle audio restore wake: {:?}", woke.duration_since(start));
}

#[test]
fn audio_commands_wake_the_timer_once_and_preserve_order() {
    let (controls, commands) = Controls::channel();
    let event = controls.wake.as_ref().unwrap().0.as_handle();
    let timer = HighResTimer::new();
    controls.send(Control::Monitor(true)).unwrap();
    controls.send(Control::Monitor(false)).unwrap();
    let start = Instant::now();
    timer.sleep_or_event(Duration::from_secs(1), Some(event));
    assert!(start.elapsed() < Duration::from_millis(500));
    assert!(matches!(commands.try_recv(), Ok(Control::Monitor(true))));
    assert!(matches!(commands.try_recv(), Ok(Control::Monitor(false))));
    let start = Instant::now();
    timer.sleep_or_event(Duration::from_millis(4), Some(event));
    assert!(start.elapsed() >= Duration::from_millis(2));
    drop(commands);
    assert!(controls.send(Control::Monitor(true)).is_err());
}

#[test]
#[ignore = "timing probe for the audio command channel"]
fn audio_command_wake_latency() {
    let (controls, commands) = Controls::channel();
    let wake = controls.wake.clone().unwrap();
    let (ready, start) = mpsc::sync_channel(0);
    let producer = thread::spawn(move || {
        let timer = HighResTimer::new();
        let mut delays = Vec::new();
        while start.recv().is_ok() {
            timer.sleep(Duration::from_micros(500));
            let (reply, ack) = mpsc::channel();
            let now = Instant::now();
            controls.send(Control::PauseGainLock(reply)).unwrap();
            ack.recv_timeout(Duration::from_secs(1)).unwrap();
            delays.push(now.elapsed().as_micros());
        }
        delays
    });
    let timer = HighResTimer::new();
    for interrupt in [false, true] {
        for _ in 0..50 {
            ready.send(()).unwrap();
            timer.sleep_or_event(Duration::from_millis(4), interrupt.then(|| wake.0.as_handle()));
            let Control::PauseGainLock(reply) = commands.recv().unwrap() else { unreachable!() };
            reply.send(()).unwrap();
        }
        timer.sleep_or_event(Duration::from_millis(4), Some(wake.0.as_handle()));
    }
    drop(ready);
    for samples in producer.join().unwrap().chunks_mut(50) {
        samples.sort_unstable();
        eprintln!("Command round trip: median {} us, p95 {} us", samples[25], samples[47]);
    }
}

#[test]
fn monitor_reset_retunes_equal_capacity_and_clears_old_audio() {
    for rate in [48_000, 96_000] {
        let format = StreamFormat::new(Buffers::from_millis(10, 20), rate);
        let mut queue = DriftBuffer::new(rate / 50);
        for low in [true, false, true] {
            queue.push([0.5; 2]);
            queue.reset_monitor(low, format);
            assert!(queue.needs_priming());
            assert_eq!(queue.prime_frames, if low { rate / 250 } else { rate / 100 });
            assert_eq!(queue.soft_low, queue.prime_frames / 3);
        }
    }
}

#[test]
fn bridge_meter_follows_audition_and_restores_polling_on_fallback() {
    let both = [true, true];
    assert_eq!(polling_meters(both, Some(Bus::Monitor)), [true, false]);
    assert_eq!(polling_meters(both, Some(Bus::Stream)), [false, true]);
    assert_eq!(polling_meters(both, None), both);
    assert_eq!(polling_meters([false, true], Some(Bus::Monitor)), [false; 2]);
}

#[test]
fn bridge_holds_capture_peaks_and_reports_worker_failure_once() {
    let (tx, rx) = mpsc::channel();
    let mut bridge = EventBridge {
        stop: Arc::new(AudioEvent::new(true).unwrap()),
        worker: Some(thread::spawn(move || rx.recv_timeout(Duration::from_secs(2)).ok())),
        peak: Arc::new([AtomicU32::new(0), AtomicU32::new(0)]),
        mode_label: "test",
        period_frames: 48,
    };
    assert!(bridge.take_error().is_none());
    publish_bridge_peak(&bridge.peak, [0.8, 0.1]);
    publish_bridge_peak(&bridge.peak, [0.3, 0.9]);
    assert_eq!(bridge.take_peak(), [0.8, 0.9]);
    assert_eq!(bridge.take_peak(), [0.0; 2]);
    tx.send(BridgeError { message: "lost device".into(), invalidated: true }).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let error = loop {
        if let Some(error) = bridge.take_error() {
            break error;
        }
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(1));
    };
    assert!(error.invalidated);
    assert!(bridge.take_error().is_none());
}

#[test]
fn driver_capture_survives_audition_changes_and_retries_failed_opens() {
    let mut meters = [None, None];
    let mut opens = 0;
    for index in [0, 1, 0, 1, 1, 0] {
        sync_driver_capture(&mut meters[index], true, || {
            opens += 1;
            Ok(index)
        })
        .unwrap();
        assert_eq!(meters[index], Some(index));
    }
    assert_eq!(opens, 2);
    sync_driver_capture(&mut meters[0], false, || unreachable!()).unwrap();
    assert_eq!(meters, [None, Some(1)]);
    assert!(sync_driver_capture(&mut meters[0], true, || Err("offline".into())).is_err());
    assert_eq!(meters[0], None);
    sync_driver_capture(&mut meters[0], true, || Ok(2)).unwrap();
    assert_eq!(meters[0], Some(2));
}

#[test]
fn forwarding_off_and_missing_devices_skip_open() {
    let buffers = StreamFormat::new(Buffers::default(), 48_000);
    for enabled in [false, true] {
        let (pair, status) = switch_forward((None, None), enabled, None, None, buffers, true);
        assert!(pair.is_none());
        assert!(matches!(
            (enabled, status),
            (false, MonitorStatus::Off) | (true, MonitorStatus::Unavailable(_))
        ));
    }
}

#[test]
fn external_switch_reuses_only_unchanged_endpoints() {
    let mut route = ForwardRoute { selected: Some("mic".into()), pending: None };
    assert_eq!(route.external_reuse(true), (true, false));
    route.pending = Some(Some("mic".into()));
    assert_eq!(route.external_reuse(true), (true, false));
    route.pending = Some(Some("line".into()));
    assert_eq!(route.external_reuse(false), (false, true));
    assert_eq!(route.external_reuse(true), (false, false));
    assert_eq!(route.take_change(true, true), Some(Some("line")));
    assert_eq!(route.take_change(true, false), None);
}

#[test]
fn forwarding_applies_only_the_final_choice_per_channel() {
    let [mut mic, mut game] = [ForwardRoute::default(), ForwardRoute::default()];
    mic.pending = Some(Some("first".into()));
    game.pending = Some(Some("second".into()));
    mic.pending = Some(None);
    mic.pending = Some(Some("third".into()));
    assert_eq!(mic.take_change(false, false), Some(Some("third")));
    assert_eq!(game.take_change(false, false), Some(Some("second")));
    assert_eq!(mic.take_change(true, false), None);
    mic.pending = Some(Some("first".into()));
    mic.pending = Some(Some("third".into()));
    assert_eq!(mic.take_change(true, false), None);
    game.pending = Some(None);
    assert_eq!(game.take_change(true, false), Some(None));
    game.pending = Some(None);
    assert_eq!(game.take_change(false, false), None);
}

#[test]
fn failed_forwarding_retries_only_on_explicit_selection() {
    let mut route = ForwardRoute { pending: Some(Some("headset".into())), ..Default::default() };
    assert_eq!(route.take_change(false, false), Some(Some("headset")));
    assert_eq!(route.take_change(false, false), None);
    route.pending = Some(Some("headset".into()));
    assert_eq!(route.take_change(false, false), Some(Some("headset")));
    route.pending = Some(Some("headset".into()));
    assert_eq!(route.take_change(true, false), None);
    route.pending = Some(None);
    assert_eq!(route.take_change(false, false), Some(None));
}

#[test]
fn latency_changes_reopen_active_routes_once_and_keep_the_final_selection() {
    let mut route = ForwardRoute::default();
    assert_eq!(route.take_change(false, true), None);
    route.pending = Some(Some("first".into()));
    assert_eq!(route.take_change(false, false), Some(Some("first")));
    assert_eq!(route.take_change(true, true), Some(Some("first")));
    assert_eq!(route.take_change(true, false), None);
    route.pending = Some(Some("second".into()));
    assert_eq!(route.take_change(true, true), Some(Some("second")));
    assert_eq!(route.take_change(false, true), None);
    route.pending = Some(None);
    assert_eq!(route.take_change(true, true), Some(None));
}

#[test]
fn forwarding_reuses_storage_and_discards_only_stale_startup_audio() {
    let mut queue = DriftBuffer::new(60 * 48);
    let storage = queue.frames.capacity();
    for (capture, target) in [(Some(480), 16), (None, 30), (Some(48), 7)] {
        queue.reset_forward(48_000, capture, 192);
        assert!(queue.needs_priming());
        assert_eq!(queue.prime_frames, target * 48);
        for tick in 1..=50 {
            queue.queue_forward(&[[tick as f32; 2]; 48], 192);
        }
        assert_eq!(queue.len(), target * 48);
        assert_eq!(queue.frames[0], [(51 - target) as f32; 2]);
        queue.read_into(&mut [[0.0; 2]; 192]);
        queue.queue_forward(&[[1.0; 2]; 480], 192);
        assert_eq!(queue.len(), target * 48 - 192 + 480);
        assert_eq!(queue.frames.capacity(), storage);
    }
}

#[test]
fn forwarding_stall_returns_to_live_audio_in_one_refill() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        let render = 4 * ms;
        let mut queue = DriftBuffer::new(60 * ms);
        queue.reset_forward(rate, Some(ms), render);
        let mut out = vec![[0.0; 2]; render];
        let mut packet = vec![[0.25, -0.25]; ms];
        for tick in 0..=300 {
            if tick == 50 {
                packet.fill([-0.25, 0.25]);
            }
            for _ in 0..if tick == 50 { 30 } else { 4 } {
                queue.queue_forward(&packet, render);
            }
            queue.catch_up_forward(ms, render);
            queue.read_into(&mut out);
            if tick == 50 {
                assert!(out[0][0] > 0.2 && out[0][1] < -0.2);
                assert!(out.windows(2).all(|p| (p[0][0] - p[1][0]).abs() < 0.04));
                assert!(out[FADE_FRAMES..].iter().all(|s| *s == packet[0]));
            }
            if tick > 0 {
                assert_eq!(queue.len(), 3 * ms);
                assert!(!queue.priming);
            }
        }
    }
}

#[test]
fn forwarding_target_covers_both_clocks_and_late_packets() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        for (capture, render, target) in [(1, 4, 7), (3, 5, 10), (10, 4, 16), (10, 20, 30)] {
            let mut queue = DriftBuffer::new(60 * ms);
            queue.reset_forward(rate, Some(capture * ms), render * ms);
            assert_eq!(queue.prime_frames, target * ms);
            let packet = vec![[0.5; 2]; capture * ms];
            let mut output = vec![[0.0; 2]; render * ms];
            let mut started = false;
            let late = 100 / capture * capture;
            for tick in 0..250 {
                if tick % capture == 0 && tick != late {
                    queue.queue_forward(&packet, render * ms);
                }
                if tick == late + 1 {
                    queue.queue_forward(&packet, render * ms);
                }
                let queued = queue.len();
                queue.catch_up_forward(packet.len(), output.len());
                assert_eq!(queue.len(), queued, "unexpected trim at tick {tick}");
                if tick % render == 0 {
                    queue.read_into(&mut output);
                    started |= output[0][0] > 0.0;
                    if started {
                        assert!(output.iter().all(|s| s[0] > 0.0));
                    }
                }
            }
            assert!(started);
        }
    }
}

#[test]
fn monitor_target_preserves_explicit_outputs_and_resolves_fallback() {
    use MonitorTarget::{self, Default, Selected};
    for fallback in [false, true] {
        assert_eq!(MonitorTarget::resolve(Some(2), false, fallback), Selected(Some(2)));
        assert_eq!(MonitorTarget::resolve(Some(2), true, fallback), Default);
        assert_eq!(MonitorTarget::resolve(None, true, fallback), Default);
    }
    assert_eq!(MonitorTarget::resolve(None, false, false), Selected(None));
    assert_eq!(MonitorTarget::resolve(None, false, true), Default);
}

#[test]
fn event_render_keeps_one_spare_period_within_device_capacity() {
    for period in [48, 96, 128, 480, 960] {
        for capacity in [period, period + 1, period * 2, period * 8] {
            let target = event_render_target(capacity, period);
            assert!(target <= capacity);
            assert_eq!(target - period, (capacity - period).min(period));
        }
    }
}

#[test]
fn capture_batches_match_scalar_decoding_bit_for_bit() {
    let input = [
        [f32::NAN, -0.0],
        [f32::INFINITY, f32::NEG_INFINITY],
        [f32::MAX, -f32::MAX],
        [f32::from_bits(1), -0.25],
        [2.5, f32::from_bits(0xff80_0001)],
    ];
    for count in 0..=input.len() {
        let mut packet = input[..count].to_vec();
        let peak = scan_capture::<true>(&mut packet, [0.0; 2]);
        let mut raw = input[..count].to_vec();
        assert_eq!(scan_capture::<false>(&mut raw, [0.0; 2]), peak);
        assert_eq!(
            bytemuck::cast_slice::<_, u8>(&raw),
            bytemuck::cast_slice::<_, u8>(&input[..count])
        );
        let expected = pcm_frames(bytemuck::cast_slice(&input[..count]));
        for (actual, expected) in packet.into_iter().zip(expected) {
            assert_eq!(actual.map(f32::to_bits), expected.map(f32::to_bits));
        }
    }
}

#[test]
fn meter_matches_capture_for_unaligned_partial_packets() {
    let mut bytes = vec![0];
    for sample in
        [f32::NAN, -0.5, -0.75, f32::INFINITY, f32::NEG_INFINITY, -1.5, 2.0, 0.0, -3.0, 4.0]
    {
        bytes.extend(sample.to_le_bytes());
    }
    for end in 1..=bytes.len() {
        let packet = &bytes[1..end];
        let mut peak = [0.25_f32, 0.125];
        for [left, right] in pcm_frames(packet) {
            peak[0] = peak[0].max(left.abs());
            peak[1] = peak[1].max(right.abs());
        }
        let mut frames: Vec<_> = packet
            .as_chunks::<8>()
            .0
            .iter()
            .map(|bytes| bytemuck::pod_read_unaligned(bytes))
            .collect();
        assert_eq!(scan_capture::<false>(&mut frames, [0.25, 0.125]), peak);
    }
}

#[test]
fn monitor_fallback_distinguishes_direct_missing_and_disabled_outputs() {
    let buffers = StreamFormat::new(Buffers::default(), SAMPLE_RATE);
    let mut mode = MonitorMode { enabled: true, exclusive: true, low_latency: true };
    assert!(!is_wave_headphones(None, None));
    assert!(!is_wave_headphones(Some("speakers"), Some("headphones")));
    let direct = is_wave_headphones(Some("headphones"), Some("headphones"));
    assert!(matches!(
        open_monitor_or_direct(mode, None, direct, buffers),
        (None, MonitorStatus::Active)
    ));
    assert!(matches!(
        open_monitor_or_direct(mode, None, false, buffers),
        (None, MonitorStatus::Unavailable(_))
    ));
    mode.enabled = false;
    assert!(matches!(
        open_monitor_or_direct(mode, None, direct, buffers),
        (None, MonitorStatus::Off)
    ));
}

#[test]
#[ignore = "requires the Wave:3 headphone endpoint"]
fn wave_headphones_never_open_a_second_legacy_render() -> Result<(), Box<dyn std::error::Error>> {
    wasapi::initialize_mta().ok()?;
    let endpoints = DeviceEnumerator::new()?.get_device_collection(Direction::Render)?;
    let headphones = (&endpoints)
        .into_iter()
        .flatten()
        .find(|device| crate::wave_endpoints::channel_name(device) == Some("Headphones"))
        .ok_or("Wave headphones unavailable")?;
    let id = headphones.get_id()?;
    let (render, status) = open_monitor_or_direct(
        MonitorMode { enabled: true, ..Default::default() },
        Some(&headphones),
        is_wave_headphones(Some(&headphones.get_id()?), Some(&id)),
        StreamFormat::new(Buffers::default(), SAMPLE_RATE),
    );
    assert!(render.is_none());
    assert!(matches!(status, MonitorStatus::Active));
    Ok(())
}

#[test]
fn polling_render_keeps_two_engine_periods_queued() {
    assert_eq!(shared_render_buffer_hns(100_000, 100_000), 200_000);
    assert_eq!(shared_render_buffer_hns(300_000, 100_000), 300_000);
    assert_eq!(shared_render_buffer_hns(100_000, 30_000), 100_000);
}

#[test]
fn exclusive_formats_preserve_priority_and_frame_width() {
    use RenderFormat::*;
    for rate in [48_000, 96_000] {
        let formats = exclusive_formats(rate);
        assert_eq!(
            formats.each_ref().map(|(format, _)| *format),
            [Float32, Int32, Int32, Int24Packed, Int16]
        );
        for (format, wave) in formats {
            assert_eq!(wave.get_samplespersec() as usize, rate);
            assert_eq!(wave.get_nchannels(), 2);
            assert_eq!(usize::from(wave.get_bitspersample()) * 2, format.frame_bytes() * 8);
        }
    }
}

#[test]
fn in_place_render_matches_individual_frames_across_packed_boundaries() {
    use RenderFormat::*;

    let input = [[-1.6, 0.1], [0.7, -0.0], [-0.3, 0.9], [0.4, -0.2], [0.1, 0.8]];
    for format in [Float32, Int32, Int24Packed, Int16] {
        let mut block = input;
        assert_eq!(format.encode(&mut block, 0.75), [1.0, 0.9 * 0.75]);
        let bytes = format.bytes(&block);
        assert_eq!(bytes.len(), input.len() * format.frame_bytes());
        for (frame, encoded) in input.into_iter().zip(bytes.chunks_exact(format.frame_bytes())) {
            let mut single = [frame];
            format.encode(&mut single, 0.75);
            assert_eq!(encoded, format.bytes(&single));
        }
    }
}

#[test]
fn render_format_encodes_float32_int32_int24_and_int16_samples() {
    let mix = [[0.5, -1.0]];
    let mut data = mix;
    let peak = RenderFormat::Float32.encode(&mut data, 1.0);
    let f32_buf = RenderFormat::Float32.bytes(&data);
    assert_eq!(peak, [0.5, 1.0]);
    assert_eq!(&f32_buf[0..4], &0.5_f32.to_le_bytes());
    assert_eq!(&f32_buf[4..8], &(-1.0_f32).to_le_bytes());

    let mut data = mix;
    RenderFormat::Int16.encode(&mut data, 1.0);
    let i16_buf = RenderFormat::Int16.bytes(&data);
    assert_eq!(i16::from_le_bytes([i16_buf[0], i16_buf[1]]), 16384);
    assert_eq!(i16::from_le_bytes([i16_buf[2], i16_buf[3]]), -32767);

    let mut data = mix;
    RenderFormat::Int24Packed.encode(&mut data, 1.0);
    let i24_buf = RenderFormat::Int24Packed.bytes(&data);
    assert_eq!(i24_buf[2], 0x40);
    assert_eq!(i24_buf[5], 0x80);

    let mut data = mix;
    RenderFormat::Int32.encode(&mut data, 0.5);
    let i32_buf = RenderFormat::Int32.bytes(&data);
    assert!(i32::from_le_bytes(i32_buf[0..4].try_into().unwrap()) > 500_000_000);
}

#[test]
fn mixes_partial_stereo_sources_without_crossing_channels() {
    let bytes = [f32::NAN, 0.25, -0.75, 0.5].map(f32::to_le_bytes).concat();
    let mut mix = [[0.0; 2]; 2];
    mix_channel(&mut mix, &pcm_frames(&bytes).collect::<Vec<_>>(), 0.5);
    mix_channel(&mut mix, &[[0.25, 0.5]], 1.0);
    mix_channel(&mut mix, &[[1.0, 1.0]; 2], 0.0);
    assert_eq!(mix, [[0.25, 0.625], [-0.375, 0.25]]);
}

#[test]
fn direct_reads_overwrite_stale_frames_through_fades_wrap_and_underrun() {
    let mut direct = DriftBuffer::new(192);
    let mut mixed = DriftBuffer::new(192);
    for (size, count) in [(0, 17), (96, 7), (80, 51), (30, 97), (90, 83), (1, 150), (5, 64)] {
        let packet: Vec<_> = (0..size).map(|i| [i as f32, -(i as f32)]).collect();
        direct.queue_playback(&packet, true);
        mixed.queue_playback(&packet, true);
        let mut output = vec![[f32::NAN; 2]; count];
        let mut expected = vec![[0.0; 2]; count];
        direct.read_into(&mut output);
        mixed.mix_into(&mut expected, 1.0);
        assert_eq!(output, expected);
        assert_eq!(direct.frames, mixed.frames);
        assert_eq!(direct.last_frame, mixed.last_frame);
    }
}

#[test]
fn stereo_mix_handles_odd_lengths_unaligned_starts_and_partial_sources() {
    let source: Vec<_> = (0..34).map(|i| [i as f32 * 0.17, -(i as f32)]).collect();
    for count in 0..=33 {
        for gain in [0.0, 0.37, 1.0, -0.75] {
            let mut expected = [[0.25, -0.75]; 32];
            let mut actual = expected;
            for (out, frame) in expected[1..].iter_mut().zip(&source[1..=count]) {
                out[0] += frame[0] * gain;
                out[1] += frame[1] * gain;
            }
            mix_channel(&mut actual[1..], &source[1..=count], gain);
            assert_eq!(actual, expected);
        }
    }
}

#[test]
fn wrapped_mix_consumes_muted_frames_and_preserves_channel_order() {
    let mut queue = DriftBuffer::new(32);
    queue.priming = false;
    queue.frames.extend([[1.0, -1.0]; 29]);
    queue.frames.drain(..28);
    queue.frames.extend((2..=16).map(|i| [i as f32, -(i as f32)]));
    assert_eq!(queue.frames.as_slices().0.len(), 4);
    let mut mix = [[1.0; 2]; 6];
    queue.mix_into(&mut mix[..2], 0.0);
    assert_eq!(mix, [[1.0; 2]; 6]);
    queue.mix_into(&mut mix, 0.5);
    for (frame, i) in mix.iter().zip(3..=8) {
        let value = i as f32 * 0.5;
        assert_eq!(*frame, [1.0 + value, 1.0 - value]);
    }
    assert_eq!(queue.last_frame, [8.0, -8.0]);
    assert_eq!(queue.frames[0], [9.0, -9.0]);
}

#[test]
fn universal_fallback_places_default_capture_device_first_as_mic_in() {
    let endpoints = vec![
        AudioEndpoint { id: "cap-1".into(), label: "Line In".into() },
        AudioEndpoint { id: "cap-2".into(), label: "USB Podcast Mic".into() },
        AudioEndpoint { id: "cap-3".into(), label: "Webcam Mic".into() },
    ];
    let plan = plan_universal_sources(&endpoints, Some("cap-2"));
    assert!(plan.eq([(1, "Mic In"), (0, "Aux 1"), (2, "Aux 2")]));
    let fallback = plan_universal_sources(&endpoints, Some("missing-id"));
    assert!(fallback.eq([(0, "Mic In"), (1, "Aux 1"), (2, "Aux 2")]));
    assert_eq!(plan_universal_sources(&[], None).next(), None);
}

#[test]
fn drift_buffer_preserves_normal_frames_and_gently_trims_overflow() {
    let mut buf = DriftBuffer::new(100);
    for i in 0..50 {
        buf.push([i as f32, -(i as f32)]);
    }
    assert_eq!(buf.len(), 50);
    let drained: Vec<_> = buf.drain(50).collect();
    assert_eq!(drained[0], [0.0, 0.0]);
    assert_eq!(drained[49], [49.0, -49.0]);

    for i in 0..200 {
        buf.push([i as f32, i as f32]);
    }
    assert!(buf.len() <= 100);
}

#[test]
fn forwarded_packets_preserve_drift_correction_and_wraparound() {
    let mut scalar = DriftBuffer::new(192);
    let mut batch = DriftBuffer::new(192);
    for size in [48, 96, 7, 67, 128, 1, 257, 48, 18, 59] {
        let mut packet: Vec<_> = (0..size).map(|i| [i as f32, -(i as f32)]).collect();
        packet[0][1] = f32::NAN;
        for frame in pcm_frames(bytemuck::cast_slice(&packet)) {
            scalar.push(frame);
        }
        scan_capture::<true>(&mut packet, [0.0; 2]);
        batch.queue_playback(&packet, true);
        assert_eq!(batch.frames, scalar.frames);
        assert_eq!(batch.trim_phase, scalar.trim_phase);
        let mut expected = [[0.0; 2]; 53];
        let mut actual = expected;
        scalar.mix_into(&mut expected, 0.75);
        batch.mix_into(&mut actual, 0.75);
        assert_eq!(actual, expected);
    }
}

#[test]
fn virtual_tap_switches_live_without_gaps_or_stale_backlog() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        for period in [1, 2, 3, 4, 5, 10, 20] {
            let mut tap = VirtualTap::new(rate);
            let packet = vec![[0.5, -0.5]; period * ms];
            let late = 160 / period * period;
            for tick in 0..300 {
                if tick == 101 || tick == 201 {
                    tap.set_latency(rate, tick == 101);
                }
                if tick % period == 0 && tick != late {
                    tap.queue(&packet);
                }
                if tick == late + 1 {
                    tap.queue(&packet);
                }
                tap.read(ms);
                if tick >= 50 {
                    assert!(
                        tap.samples[..ms].iter().all(|s| *s == [0.5, -0.5]),
                        "rate={rate} period={period} tick={tick}"
                    );
                }
                if tick == 150 {
                    assert!(tap.pending.len() <= (period + 2).max(4) * ms);
                }
            }
        }
    }
}

#[test]
fn virtual_tap_starts_early_and_covers_capture_jitter() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        for period in [1, 2, 3, 4, 5, 10, 20] {
            let packet = vec![[0.5, -0.5]; period * ms];
            for low in [false, true] {
                let mut tap = VirtualTap::new(rate);
                tap.set_latency(rate, low);
                let mut first = None;
                let mut next = 0;
                for tick in 0..150 {
                    if tick == next {
                        tap.queue(&packet);
                        next += period + usize::from(low && tick == 0);
                    }
                    if tick == 50 {
                        tap.set_latency(rate, low);
                    }
                    tap.read(ms);
                    let out = &tap.samples[..ms];
                    if first.is_none() && out[0][0] > 0.0 {
                        first = Some(tick);
                        assert_eq!(out[0][0], 0.5 / FADE_FRAMES as f32);
                    }
                    if first.is_some() {
                        assert!(
                            out.iter().all(|s| s[0] > 0.0 && s[1] < 0.0),
                            "rate={rate} period={period} low={low} tick={tick}"
                        );
                    }
                }
                let expected = if low {
                    if period >= 4 { 2 } else { (3 / period) * period + 1 }
                } else {
                    (19 / period) * period
                };
                assert_eq!(first, Some(expected), "period={period} low={low}");
            }
        }
    }
}

#[test]
fn virtual_input_preserves_fade_and_reserve_under_transfer_jitter() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        for period in [1, 2, 4, 8, 10, 20, 32] {
            let mut queue = DriftBuffer::new(rate / 25);
            let packet = vec![[0.5; 2]; period * ms];
            let mut delay = queue.prepare_virtual_input(rate, Some(packet.len()), 0);
            let mut output = vec![[0.0; 2]; ms];
            let mut started = false;
            let mut next = 0;
            for tick in 0..200 {
                if tick == next {
                    queue.queue_playback(&packet, true);
                    next += period + usize::from(tick == 0);
                }
                queue.read_virtual_input(&mut output, &mut delay);
                if !started && output[0][0] > 0.0 {
                    assert_eq!(output[0][0], 0.5 / FADE_FRAMES as f32);
                    started = true;
                }
                if started {
                    assert!(output.iter().all(|s| s[0] > 0.0));
                }
            }
            assert!(started);
        }
    }
}

#[test]
fn virtual_stall_preserves_input_reserve_and_independent_playback_targets() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        let mut input = DriftBuffer::new(rate / 25);
        let mut delay = input.prepare_virtual_input(rate, Some(ms), 0);
        input.queue_playback(&vec![[0.25; 2]; 16 * ms], true);
        input.queue_playback(&vec![[-0.25; 2]; 14 * ms], true);
        let mut block = vec![[0.0; 2]; 10 * ms];
        input.read_virtual_input(&mut block, &mut delay);
        assert_eq!(input.len(), 4 * ms);
        assert!(block.iter().all(|s| s[0] < 0.0));

        for (period, reserve) in [(Some(4 * ms), 5), (Some(8 * ms), 9), (None, 19)] {
            let mut queue = DriftBuffer::new(rate / 25);
            queue.set_virtual_target(rate, period);
            let mut out = vec![[0.0; 2]; ms];
            queue.queue_playback(&vec![[0.25; 2]; (reserve + 1) * ms], true);
            queue.mix_virtual(&mut out, 1.0);
            queue.queue_playback(&block, true);
            out.fill([0.0; 2]);
            queue.mix_virtual(&mut out, 1.0);
            if reserve == 5 {
                assert_eq!(queue.len(), reserve * ms);
                assert_eq!(out[ms - 1], [-0.25; 2]);
            } else {
                assert_eq!(queue.len(), (reserve + 9) * ms);
                assert_eq!(out[ms - 1], [0.25; 2]);
            }
        }
    }
}

#[test]
fn virtual_monitor_tracks_output_period_and_restores_normal_buffering() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        let mut queue = DriftBuffer::new(rate / 25);
        let packet = vec![[0.5, -0.5]; ms];
        for (period, target) in [(1, 4), (4, 6), (10, 12), (20, 20)] {
            queue.clear();
            queue.set_virtual_target(rate, Some(period * ms));
            assert_eq!(queue.prime_frames, target * ms);
            assert_eq!(queue.len(), 0);
            for tick in 1..=target {
                queue.queue_playback(&packet, true);
                let mut out = vec![[0.0; 2]; ms];
                queue.mix_virtual(&mut out, 1.0);
                assert_eq!(out[0][0] > 0.0, tick == target);
            }
            let mut out = vec![[0.0; 2]; period * ms];
            for tick in 0..100 {
                let elapsed = if period > 1 { period - 1 + (tick % 2) * 2 } else { 1 };
                for _ in 0..elapsed {
                    queue.queue_playback(&packet, true);
                }
                out.fill([0.0; 2]);
                queue.mix_virtual(&mut out, 1.0);
                assert!(out.iter().all(|&s| s == [0.5, -0.5]));
            }
        }
        queue.clear();
        queue.set_virtual_target(rate, None);
        assert_eq!(queue.prime_frames, 20 * ms);
        assert_eq!(queue.len(), 0);
    }
}

#[test]
fn direct_monitor_recovers_from_a_stall_without_disturbing_other_channels() {
    for rate in [48_000, 96_000] {
        let ms = rate / 1000;
        let mut queue = DriftBuffer::new(rate / 50);
        queue.reset_monitor(true, StreamFormat::new(Buffers::default(), rate));
        let mut packet = vec![[0.25, 0.0]; ms];
        let mut mix = packet.clone();
        for tick in 0..=1050 {
            if tick == 50 {
                packet.fill([-0.25, 0.0]);
            }
            for _ in 0..if tick == 50 { 15 } else { 1 } {
                queue.queue_forward(&packet, 4 * ms);
            }
            queue.catch_up_forward(ms, 4 * ms);
            mix.fill([0.0, 0.5]);
            queue.mix_into(&mut mix, 0.5);
            if tick >= 50 {
                assert_eq!(queue.len(), 4 * ms);
                assert_eq!(mix[ms - 1], [-0.125, 0.5]);
                assert!(mix.iter().all(|frame| frame[1] == 0.5));
            }
        }
    }
}

#[test]
fn low_latency_handles_ten_ms_packets_without_extending_startup() {
    for rate in [48_000, 96_000] {
        let format = StreamFormat::new(Buffers::default(), rate);
        let mut queue = DriftBuffer::new(rate / 50);
        queue.reset_monitor(true, format);
        let packet = vec![[0.5; 2]; rate / 1000];
        let mut output = vec![[0.0; 2]; packet.len()];
        for tick in 1..=4 {
            queue.queue_forward(&packet, 4 * packet.len());
            queue.catch_up_forward(packet.len(), 4 * packet.len());
            queue.mix_into(&mut output, 1.0);
            assert_eq!(output[0][0] > 0.0, tick == 4);
        }
        let burst = vec![[0.5; 2]; rate / 100];
        for pull_ms in 1..=10 {
            queue.clear();
            output.resize(rate * pull_ms / 1000, [0.0; 2]);
            let mut started = false;
            for tick in 0..100 {
                if tick * pull_ms % 10 < pull_ms {
                    queue.queue_forward(&burst, output.len());
                    queue.catch_up_forward(burst.len(), output.len());
                }
                output.fill([0.0; 2]);
                queue.mix_into(&mut output, 1.0);
                for frame in &output {
                    started |= frame[0] > 0.0;
                    assert!(!started || frame[0] > 0.0);
                }
                assert!(started);
            }
        }
    }
}

#[test]
fn inactive_playback_discards_stale_audio() {
    let mut queue = DriftBuffer::new(128);
    queue.queue_playback(&[[1.0; 2]; 64], true);
    queue.mix_into(&mut [[0.0; 2]; 16], 1.0);
    queue.queue_playback(&[[1.0; 2]; 64], false);
    assert_eq!(queue.len(), 0);
    queue.queue_playback(&[[-1.0; 2]; 64], true);
    let mut output = [[0.0; 2]; 64];
    queue.mix_into(&mut output, 1.0);
    assert!(output.iter().all(|frame| frame[0] < 0.0));
}

#[test]
fn drift_buffer_primes_and_eliminates_phase_jitter_dropouts() {
    let mut buf = DriftBuffer::new(1920);

    for _ in 0..480 {
        buf.push([0.5, -0.5]);
    }
    let mut out = [[0.0; 2]; 192];
    buf.mix_into(&mut out, 1.0);
    assert!(out.iter().all(|&s| s == [0.0, 0.0]));
    assert_eq!(buf.len(), 480);

    let mut capture_accum = 0usize;
    for tick in 0..500 {
        capture_accum += 192;
        while capture_accum >= 480 {
            capture_accum -= 480;
            for _ in 0..480 {
                buf.push([0.5, -0.5]);
            }
        }
        out.fill([0.0; 2]);
        buf.mix_into(&mut out, 1.0);
        if tick >= 5 {
            assert!(
                out.iter().all(|&[l, r]| l > 0.0 && r < 0.0),
                "unexpected silence dropout at tick {tick}"
            );
        }
    }
}

#[test]
fn drift_buffer_stretches_slow_capture_clock_without_underrun() {
    let mut buf = DriftBuffer::new(1920);
    for _ in 0..960 {
        buf.push([0.5, 0.5]);
    }
    let mut out = [[0.0; 2]; 192];
    for tick in 0..400 {
        for _ in 0..191 {
            buf.push([0.5, 0.5]);
        }
        out.fill([0.0; 2]);
        buf.mix_into(&mut out, 1.0);
        assert!(
            out.iter().all(|&[l, r]| l > 0.0 && r > 0.0),
            "slow capture clock caused underrun at tick {tick}"
        );
    }
}

#[test]
fn drift_buffer_fades_out_and_reprimes_on_true_underrun() {
    let mut buf = DriftBuffer::new(100);
    for _ in 0..60 {
        buf.push([1.0, 1.0]);
    }
    let mut out = [[0.0; 2]; 50];
    buf.mix_into(&mut out, 1.0);
    assert_eq!(buf.len(), 10);

    let mut tail = [[0.0; 2]; 32];
    buf.mix_into(&mut tail, 1.0);
    assert!(tail[0][0] > tail[9][0]);
    assert_eq!(tail[9], [0.0, 0.0]);
    assert_eq!(tail[10], [0.0, 0.0]);
    assert_eq!(buf.len(), 0);

    for _ in 0..20 {
        buf.push([1.0, 1.0]);
    }
    let mut silent = [[0.0; 2]; 16];
    buf.mix_into(&mut silent, 1.0);
    assert!(silent.iter().all(|&s| s == [0.0, 0.0]));
}

#[test]
fn shared_preview_starts_with_audio_and_retries_without_skipping_frames() {
    use crate::sound_check::Command;

    for rate in [48_000, 96_000] {
        let frames = rate * Buffers::default().output as usize / 1000;
        let mut check = SoundCheck::new(rate);
        check.update(Command::Record);
        check.capture([1.5, -1.5]);
        for i in 1..=frames {
            check.capture([i as f32 / frames as f32, 0.25]);
        }
        check.update(Command::Play);
        let mut dsp = BuiltinEffectChain::new(rate as f64, BuiltinEffectConfig::default());
        let mut preview = (&mut check, &mut dsp);
        let mut mix = Vec::new();
        prime_shared(&mut mix, frames, Some(&mut preview));
        assert_eq!(mix[0], [1.0, -1.0]);
        let first = mix.clone();
        assert_eq!(prime_shared(&mut mix, frames, Some(&mut preview)), first);
        prime_shared(&mut mix, frames + 1, Some(&mut preview));
        assert_eq!(&mix[..frames], first);
        assert_eq!(mix[frames], [1.0, 0.25]);
        let smaller = frames / 4;
        let allocation = mix.as_ptr();
        let mut cursor = smaller;
        assert_eq!(prime_shared(&mut mix, smaller, Some(&mut preview)), &first[..smaller]);
        for block in first.chunks_exact(smaller).skip(1) {
            assert!(preview_refill(&mut mix, &mut cursor, smaller).is_empty());
            assert_eq!(&mix[..smaller], block);
        }
        assert_eq!(check.progress(0), 0.0);
        let queued = smaller + (mix.len() - cursor);
        assert_eq!(check.progress(queued), (frames - smaller) as f32 / (frames + 1) as f32);
        let fresh = preview_refill(&mut mix, &mut cursor, smaller);
        assert_eq!(fresh.len(), smaller - 1);
        render_sound_check_preview(&mut check, &mut dsp, fresh);
        scale_float(&mut mix[..smaller], 1.0);
        assert_eq!(mix[0], [1.0, 0.25]);
        assert_eq!(&mix[1..smaller], &first[..smaller - 1]);
        assert_eq!(preview_refill(&mut mix, &mut cursor, smaller).len(), smaller);
        assert_eq!(mix.as_ptr(), allocation);
        let mut normal = Vec::new();
        prime_shared(&mut normal, frames, None);
        assert_eq!(normal, vec![[0.0; 2]; frames]);
    }
}

#[test]
fn sound_check_preview_supports_live_builtin_dsp_ab_toggle() {
    use crate::sound_check::Command;

    let mut check = SoundCheck::new(48_000);
    check.update(Command::Record);
    for _ in 0..64 {
        check.capture([0.5, 0.5]);
    }
    check.update(Command::Play);

    let mut dsp = BuiltinEffectChain::new(48_000.0, BuiltinEffectConfig::default());
    let mut dry = [[0.0; 2]; 16];
    render_sound_check_preview(&mut check, &mut dsp, &mut dry);
    assert_eq!(dry[0], [0.5, 0.5]);

    let mut cfg = BuiltinEffectConfig::default();
    cfg.noise_gate.enabled = true;
    cfg.noise_gate.open_threshold_db = -1.0;
    cfg.noise_gate.range_db = -60.0;
    dsp.apply_config(&cfg);
    let mut gated = [[0.0; 2]; 16];
    render_sound_check_preview(&mut check, &mut dsp, &mut gated);
    assert!(gated[0][0].abs() < 0.05);

    cfg.bypass = true;
    dsp.apply_config(&cfg);
    let mut bypassed = [[0.0; 2]; 300];
    render_sound_check_preview(&mut check, &mut dsp, &mut bypassed);
    assert_eq!(bypassed[299], [0.5, 0.5]);
}

#[test]
#[ignore = "requires an idle Wave Link Game endpoint"]
fn wasapi_round_trips_a_tone_at_both_wave3_rates() -> Result<(), Box<dyn std::error::Error>> {
    wasapi::initialize_mta().ok()?;
    let result = (|| {
        let enumerator = DeviceEnumerator::new()?;
        let game = enumerator
            .get_device_collection(Direction::Render)?
            .into_iter()
            .flatten()
            .find(|device| crate::wave_endpoints::channel_name(device) == Some("Game"))
            .ok_or("Wave Link Game endpoint missing")?;
        for rate in [48_000, 96_000] {
            let format = StreamFormat::new(Buffers::default(), rate);
            let mut capture = Capture::open(&game, format)?;
            let mut render = Render::open(&game, format)?;
            let deadline = Instant::now() + Duration::from_millis(450);
            let mut written = 0;
            let mut received = Vec::new();
            while Instant::now() < deadline {
                let frames = render.available()?;
                for sample in &mut render.mix[..frames] {
                    let phase =
                        std::f32::consts::TAU * (written % rate) as f32 * 1000.0 / rate as f32;
                    *sample = [0.1 * phase.sin(); 2];
                    written += 1;
                }
                if frames != 0 {
                    render.write_mix(frames, 1.0)?;
                }
                capture.read(Some(render.target_frames), None, None, None, None)?;
                let count = capture.pending.len();
                received.extend(capture.pending.drain(count).map(|[left, _]| left));
                thread::sleep(Duration::from_millis(4));
            }
            let body = &received[received.len() / 4..received.len() * 3 / 4];
            let period = rate / 1000;
            let crossings = body
                .windows(2)
                .enumerate()
                .filter(|(_, samples)| samples[0] <= 0.0 && samples[1] > 0.0)
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            assert!(crossings.len() > 25, "insufficient tone at {rate} Hz");
            let mut measured_periods =
                crossings.windows(2).map(|w| w[1] - w[0]).collect::<Vec<_>>();
            measured_periods.sort_unstable();
            let median = measured_periods[measured_periods.len() / 2];
            assert!(
                median.abs_diff(period) <= 1,
                "measured {median} frames per cycle at {rate} Hz"
            );
            println!("{rate} Hz: {median} frames per 1 kHz cycle");
        }
        Ok(())
    })();
    unsafe { wasapi::deinitialize() };
    result
}

fn run_mixer(
    rate: usize,
    timeout: Duration,
) -> Result<(usize, Option<u32>), Box<dyn std::error::Error>> {
    let format = StreamFormat::new(Buffers::default(), rate);
    let (reports, controls, worker) = start_worker(format, None);
    let snapshot = reports.recv_timeout(timeout)??;
    let mut hardware = crate::wave3::start();
    let hw = hardware.reports.recv_timeout(timeout)?.settings?;
    drop((controls, reports));
    worker.join().map_err(|_| "Windows audio worker panicked")?;
    hardware.detach_worker().unwrap().join().map_err(|_| "Wave:3 worker panicked")??;
    Ok((snapshot.sources.len(), hw.sample_rate))
}

#[test]
#[ignore = "requires a Wave:3 whose firmware matches the installed Wave Link image"]
fn reconnects_mixer_after_firmware_check() -> Result<(), Box<dyn std::error::Error>> {
    use crate::{wave3, wave3_firmware};

    let settings = wave3::probe()?;
    let installed = wave3_firmware::installed_version(settings.model())?;
    assert_eq!(settings.firmware, Some(installed.0));
    let format = StreamFormat::new(Buffers::default(), SAMPLE_RATE);
    let (baseline_sources, _) = run_mixer(SAMPLE_RATE, Duration::from_secs(5))?;

    let mut result = String::new();
    wave3::update_firmware(&installed.to_string(), Some(&settings.instance_id), |message| {
        result = message;
    })?;
    assert!(result.contains("already on firmware"));

    let (reports, controls, worker) = start_worker(format, None);
    let reopened = reports.recv_timeout(Duration::from_secs(5))??;
    drop((controls, reports));
    worker.join().map_err(|_| "Windows audio worker panicked")?;
    assert_eq!(reopened.sources.len(), baseline_sources);
    assert_eq!(wave3::probe()?.firmware, settings.firmware);
    Ok(())
}

#[test]
#[ignore = "requires a connected Wave:3 and temporarily switches sample rate 48 -> 96 -> 48 kHz"]
fn round_trips_wave3_sample_rate_and_recovers_mixer() -> Result<(), Box<dyn std::error::Error>> {
    use crate::{app_routing, wave_endpoints, wave3};
    use std::collections::BTreeMap;

    fn wave_endpoint_ids() -> Result<BTreeMap<String, String>, Box<dyn std::error::Error>> {
        wasapi::initialize_mta().ok()?;
        let result = (|| -> Result<BTreeMap<String, String>, Box<dyn std::error::Error>> {
            let enumerator = DeviceEnumerator::new()?;
            let mut ids = BTreeMap::new();
            for (prefix, direction) in
                [("render", Direction::Render), ("capture", Direction::Capture)]
            {
                for device in enumerator.get_device_collection(direction)?.into_iter().flatten() {
                    if let Some(channel) = wave_endpoints::channel_name(&device) {
                        ids.insert(format!("{prefix}:{channel}"), device.get_id()?);
                    }
                }
            }
            Ok(ids)
        })();
        unsafe { wasapi::deinitialize() };
        result
    }

    struct RestoreRate {
        rate: u32,
        instance_id: String,
        active: bool,
    }

    impl Drop for RestoreRate {
        fn drop(&mut self) {
            if self.active {
                let _ = wave3::change_sample_rate(self.rate, Some(&self.instance_id));
            }
        }
    }

    let before = wave3::probe()?;
    let initial_rate = before.sample_rate.ok_or("Wave:3 sample rate unavailable")?;
    let target_rate = if initial_rate == 48_000 { 96_000 } else { 48_000 };
    assert!(
        before.supported_sample_rates.contains(&48_000)
            && before.supported_sample_rates.contains(&96_000),
        "expected Wave:3 to support 48 and 96 kHz, got {:?}",
        before.supported_sample_rates
    );
    let before_endpoints = wave_endpoint_ids()?;
    let before_routes = app_routing::snapshot_wave_routes()?;
    println!(
        "baseline: rate={initial_rate} Hz, endpoints={}, app_routes={}",
        before_endpoints.len(),
        before_routes.len()
    );

    let mut guard = RestoreRate {
        rate: initial_rate,
        instance_id: before.instance_id.clone(),
        active: true,
    };

    let wait_for_endpoints =
        |expected: usize| -> Result<(BTreeMap<String, String>, u128), Box<dyn std::error::Error>> {
            let start = Instant::now();
            let deadline = start + Duration::from_secs(10);
            loop {
                let endpoints = wave_endpoint_ids()?;
                if endpoints.len() >= expected {
                    return Ok((endpoints, start.elapsed().as_millis()));
                }
                if Instant::now() >= deadline {
                    return Err(format!(
                        "timed out waiting for {expected} Wave endpoints; only {} available: {:?}",
                        endpoints.len(),
                        endpoints.keys().collect::<Vec<_>>()
                    )
                    .into());
                }
                thread::sleep(Duration::from_millis(100));
            }
        };

    let (baseline_sources, baseline_hw_rate) =
        run_mixer(initial_rate as usize, Duration::from_secs(10))?;
    assert_eq!(baseline_hw_rate, Some(initial_rate));

    let t0 = Instant::now();
    wave3::change_sample_rate(target_rate, Some(&before.instance_id))?;
    let to_target_ms = t0.elapsed().as_millis();
    let mid = wave3::probe()?;
    assert_eq!(mid.sample_rate, Some(target_rate));
    assert_eq!(mid.instance_id, before.instance_id);
    let immediate_mid = wave_endpoint_ids()?;
    let (mid_endpoints, mid_settle_ms) = wait_for_endpoints(before_endpoints.len())?;
    let mid_changed =
        before_endpoints.iter().filter(|(k, v)| mid_endpoints.get(*k) != Some(*v)).count();
    let mid_routes = app_routing::snapshot_wave_routes()?;
    let (mid_sources, mid_hw_rate) = run_mixer(target_rate as usize, Duration::from_secs(10))?;
    assert_eq!(mid_hw_rate, Some(target_rate));
    assert_eq!(mid_sources, baseline_sources);
    println!(
        "switched to {target_rate} Hz in {to_target_ms} ms (immediate_endpoints={}, settled {} endpoints in +{mid_settle_ms} ms, changed_ids={mid_changed}): sources={mid_sources}, app_routes={}",
        immediate_mid.len(),
        mid_endpoints.len(),
        mid_routes.len()
    );

    let t1 = Instant::now();
    wave3::change_sample_rate(initial_rate, Some(&before.instance_id))?;
    let to_initial_ms = t1.elapsed().as_millis();
    guard.active = false;
    let after = wave3::probe()?;
    assert_eq!(after.sample_rate, Some(initial_rate));
    assert_eq!(after.instance_id, before.instance_id);
    let immediate_after = wave_endpoint_ids()?;
    let (after_endpoints, after_settle_ms) = wait_for_endpoints(before_endpoints.len())?;
    let after_changed =
        before_endpoints.iter().filter(|(k, v)| after_endpoints.get(*k) != Some(*v)).count();
    let (after_sources, after_hw_rate) = run_mixer(initial_rate as usize, Duration::from_secs(10))?;
    assert_eq!(after_hw_rate, Some(initial_rate));
    assert_eq!(after_sources, baseline_sources);
    println!(
        "restored to {initial_rate} Hz in {to_initial_ms} ms (immediate_endpoints={}, settled {} endpoints in +{after_settle_ms} ms, changed_ids={after_changed}): sources={after_sources}",
        immediate_after.len(),
        after_endpoints.len()
    );

    if !before_routes.is_empty() {
        let restore = app_routing::restore_saved(before_routes.clone(), Vec::new(), Vec::new());
        let pending = restore.result.recv_timeout(Duration::from_secs(10))??.pending;
        println!("app route restore: {} saved, {} pending", before_routes.len(), pending.len());
    }
    Ok(())
}

#[test]
#[ignore = "requires a Wave:3 and an isolated playback endpoint supplied by OPENWAVE_TEST_PREVIEW_OUTPUT"]
fn sound_check_replays_the_take_after_wasapi_refresh() -> Result<(), Box<dyn std::error::Error>> {
    use crate::sound_check::{Command, Effects, State};

    let label = std::env::var("OPENWAVE_TEST_PREVIEW_OUTPUT")?;
    let (reports, controls) = start();
    let initial = reports.recv_timeout(Duration::from_secs(5))??;
    let output = initial
        .outputs
        .iter()
        .find(|output| output.label == label)
        .ok_or("Sound Check test output not found")?;
    let wait_for = |state| -> Result<Levels, Box<dyn std::error::Error>> {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let report =
                reports.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
            if let Some(error) = report.sound_check_error {
                return Err(error.into());
            }
            if report.sound_check == state {
                return Ok(report);
            }
        }
    };
    controls.send(Control::Output(output.id.clone()))?;
    controls.send(Control::SoundCheck(Command::Record))?;
    wait_for(State::Recording)?;
    thread::sleep(Duration::from_millis(180));
    controls.send(Control::SoundCheck(Command::Stop))?;
    wait_for(State::Ready)?;
    controls.send(Control::SoundCheckPreview(Effects::default()))?;
    wait_for(State::Playing)?;
    let end = Instant::now() + Duration::from_millis(550);
    while Instant::now() < end {
        let report = reports.recv_timeout(Duration::from_millis(100))??;
        assert!(report.sound_check == State::Playing);
    }
    controls.send(Control::SoundCheckPreview(Effects {
        speech: 1.0,
        vst: std::env::var_os("OPENWAVE_TEST_VST")
            .map(|path| crate::plugins::SavedEffect::from_path(path.into()))
            .into_iter()
            .collect(),
        ..Effects::default()
    }))?;
    let deadline = Instant::now() + Duration::from_secs(8);
    let mut rendering = false;
    loop {
        let report = reports.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
        assert!(report.sound_check == State::Playing);
        if let Some(error) = report.sound_check_error {
            return Err(error.into());
        }
        if rendering && !report.sound_check_rendering {
            break;
        }
        rendering |= report.sound_check_rendering;
    }
    controls.send(Control::Refresh(StreamFormat::new(Buffers::default(), SAMPLE_RATE), None))?;
    controls.send(Control::Output(output.id.clone()))?;
    let refreshed = wait_for(State::Ready)?;
    assert_eq!(refreshed.selected_output.as_deref(), Some(output.id.as_str()));
    controls.send(Control::SoundCheckPreview(Effects::default()))?;
    wait_for(State::Playing)?;
    controls.send(Control::SoundCheck(Command::Clear))?;
    wait_for(State::Empty)?;
    Ok(())
}

#[test]
#[ignore = "requires the Wave:3 and temporarily uses its Stream and Monitor mixes for test pulses"]
fn measures_game_routing_latency() -> Result<(), Box<dyn std::error::Error>> {
    use crate::{driver_mix, wave_endpoints, wave3};

    fn read_edges(capture: &mut Capture, edges: &mut Vec<u64>) -> Result<(), wasapi::WasapiError> {
        loop {
            let (packet, info) = read_packet(&capture.capture, &mut capture.buffer)?;
            if packet.is_empty() {
                return Ok(());
            }
            if info.flags.timestamp_error {
                continue;
            }
            scan_capture::<true>(packet, [0.0; 2]);
            for (offset, sample) in packet.iter().enumerate() {
                if sample[0].abs() < 0.006 {
                    continue;
                }
                let timestamp = info.timestamp + offset as u64 * 10_000_000 / SAMPLE_RATE as u64;
                if edges.last().is_none_or(|&earlier| timestamp > earlier + 400_000) {
                    edges.push(timestamp);
                }
            }
        }
    }

    wasapi::initialize_mta().ok()?;
    let result = (|| {
        let enumerator = DeviceEnumerator::new()?;
        let find = |direction, name| {
            enumerator.get_device_collection(direction).ok().and_then(|devices| {
                (&devices)
                    .into_iter()
                    .flatten()
                    .find(|device| wave_endpoints::channel_name(device) == Some(name))
            })
        };
        let game = find(Direction::Render, "Game").ok_or("Wave:3 Game endpoint missing")?;
        let stream = find(Direction::Capture, "Wave Link Stream")
            .ok_or("Wave Link Stream endpoint missing")?;
        let monitor = find(Direction::Capture, "Wave Link Monitor")
            .ok_or("Wave Link Monitor endpoint missing")?;
        let headphones =
            find(Direction::Render, "Headphones").ok_or("Wave:3 headphones missing")?;
        let buffers = Buffers::default();
        let output_ms = std::env::var("OPENWAVE_TEST_OUTPUT_BUFFER")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(buffers.output);
        let monitor_buffers = Buffers::from_millis(buffers.input, output_ms);
        let buffers = StreamFormat::new(buffers, SAMPLE_RATE);
        let mut reference = Capture::open(&game, buffers)?;
        let mut destinations = [
            ("Stream", Capture::open(&stream, buffers)?, Vec::new()),
            ("Monitor", Capture::open(&monitor, buffers)?, Vec::new()),
            ("headphones (Windows loopback)", Capture::open(&headphones, buffers)?, Vec::new()),
        ];
        let mut output = Render::open(&game, buffers)?;
        let mixer = wave3::start();
        for bus in [Bus::Stream, Bus::Monitor] {
            mixer.send(wave3::Control::Master(bus, Level::new(1.0)))?;
            for (index, &name) in driver_mix::CHANNELS.iter().enumerate() {
                mixer.send(wave3::Control::MixLevel(
                    bus,
                    index,
                    Level::new(if name == "Game" { 0.5 } else { 0.0 }),
                ))?;
            }
            mixer.send(wave3::Control::Mix(bus, true))?;
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let report =
                mixer.reports.recv_timeout(deadline.saturating_duration_since(Instant::now()))?;
            report.settings.as_ref().map_err(Clone::clone)?;
            for bus in [Bus::Stream, Bus::Monitor] {
                if let Some(error) = &report.bus(bus).error {
                    return Err(error.clone().into());
                }
            }
            if report.bus(Bus::Stream).enabled && report.bus(Bus::Monitor).enabled {
                break;
            }
        }
        let (readings, controls) = start_with_buffers(monitor_buffers);
        controls.send(Control::Output(headphones.get_id()?))?;
        controls.send(Control::DriverMixActive(Bus::Monitor, true))?;
        controls.send(Control::Monitor(true))?;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let report =
                readings.recv_timeout(deadline.saturating_duration_since(Instant::now()))??;
            match report.monitor {
                MonitorStatus::Active => break,
                MonitorStatus::Unavailable(error) => return Err(error.into()),
                MonitorStatus::Off => {}
            }
        }

        let mut sent = 0;
        let mut source_edges = Vec::new();
        let end = Instant::now() + Duration::from_millis(2200);
        while Instant::now() < end {
            let count = output.available()?;
            for (offset, frame) in output.mix[..count].iter_mut().enumerate() {
                let index = sent + offset;
                let pulse =
                    (24_000..24_000 + 8 * 8_640).contains(&index) && (index - 24_000) % 8_640 < 240;
                *frame = if pulse { [0.025; 2] } else { [0.0; 2] };
            }
            if count != 0 {
                output.write_mix(count, 1.0)?;
            }
            sent += count;
            read_edges(&mut reference, &mut source_edges)?;
            for (_, capture, edges) in &mut destinations {
                read_edges(capture, edges)?;
            }
            thread::sleep(Duration::from_millis(3));
        }
        assert_eq!(source_edges.len(), 8, "Game reference pulses");
        for (name, _, edges) in destinations {
            assert_eq!(edges.len(), 8, "{name} received pulses");
            let mut delays: Vec<f64> = source_edges
                .iter()
                .zip(edges)
                .map(|(&source, destination)| (destination as f64 - source as f64) / 10_000.0)
                .collect();
            delays.sort_by(f64::total_cmp);
            println!("Game to {name}, ms: {delays:.2?}");
            assert!(delays[0] >= -5.0 && delays[7] < 100.0 + f64::from(monitor_buffers.output));
        }
        Ok(())
    })();
    unsafe { wasapi::deinitialize() };
    result
}

#[test]
#[ignore = "requires a Wave:3, OPENWAVE_TEST_FLAT_VST and OPENWAVE_TEST_RACK_PRESET"]
fn live_effect_sums_keep_independent_faders() -> Result<(), Box<dyn std::error::Error>> {
    use crate::driver_mix::{Bus, CHANNELS, tests::bus_routes};
    use crate::plugins::{RackCommand, SavedEffect};
    use crate::wave3::{self, Control};

    const SOURCES: [(&str, f64); 3] = [("Music", 400.0), ("SFX", 200.0), ("Game", 800.0)];
    const GAINS: [[f32; 3]; 3] = [[0.5, 0.5, 0.25], [0.25, 0.5, 0.0], [0.0, 0.75, 0.0]];
    const MASTERS: [f32; 3] = [1.0, 0.75, 0.5];
    const PEAK: f64 = 0.02;
    let plugin = std::env::var_os("OPENWAVE_TEST_FLAT_VST").ok_or("Missing flat VST")?;
    let preset = std::env::var_os("OPENWAVE_TEST_RACK_PRESET").ok_or("Missing rack preset")?;
    let mut effects = crate::legacy_effects::load_rack_preset(std::path::Path::new(&preset))?;
    assert_eq!(effects.len(), 2);
    effects[0].mixes = [true, false, false];
    effects[1].mixes = [true, true, false];
    let sfx_phase = std::f64::consts::TAU * SOURCES[1].1 / SAMPLE_RATE as f64;
    let sfx: Vec<_> = (0..SAMPLE_RATE)
        .map(|index| [(PEAK * (sfx_phase * index as f64).sin()) as f32; 2])
        .collect();
    let mut sfx_peaks = [PEAK; Bus::ALL.len()];
    for (bus, peak) in sfx_peaks.iter_mut().enumerate() {
        let mut reference = sfx.clone();
        for effect in effects.iter().filter(|effect| effect.mixes[bus]) {
            crate::plugins::render_preview(effect, &mut reference, SAMPLE_RATE as u32, || true)?;
        }
        *peak = reference[SAMPLE_RATE / 2..]
            .iter()
            .map(|frame| f64::from(frame[0].abs()))
            .fold(0.0, f64::max);
    }
    assert!((sfx_peaks[0] - sfx_peaks[1]).abs() > 0.003, "{sfx_peaks:?}");
    let read_routes = || {
        let device = wave3::Device::open()?;
        Bus::ALL.map(|bus| bus_routes(&device, bus)).into_iter().collect::<Result<Vec<_>, _>>()
    };
    let original = read_routes()?;
    wasapi::initialize_mta().ok()?;
    let result = (|| {
        let controller = wave3::start();
        controller.send(Control::Rack(
            crate::driver_mix::channel("Music").unwrap(),
            RackCommand::Add(SavedEffect::from_path(plugin.into())),
        ))?;
        controller.send(Control::Rack(
            crate::driver_mix::channel("SFX").unwrap(),
            RackCommand::Import(effects, true),
        ))?;
        for (bus, kind) in Bus::ALL.into_iter().enumerate() {
            for (index, label) in CHANNELS.iter().enumerate() {
                let gain = SOURCES
                    .iter()
                    .position(|(name, _)| name == label)
                    .map_or(0.0, |source| GAINS[bus][source]);
                controller.send(Control::MixLevel(kind, index, Level::new(gain)))?;
            }
            controller.send(Control::Master(kind, Level::new(MASTERS[bus])))?;
            controller.send(Control::Mix(kind, true))?;
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        let effects = loop {
            let report = controller
                .reports
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))?;
            report.settings.as_ref().map_err(Clone::clone)?;
            if let Some(error) = report.processing_error {
                return Err(error.into());
            }
            if Bus::ALL.iter().all(|&bus| report.bus(bus).enabled) {
                break report.racks.iter().flatten().cloned().collect::<Vec<_>>();
            }
        };
        assert_eq!(effects.len(), 3);
        let enumerator = DeviceEnumerator::new()?;
        let find = |direction, name| -> Result<_, Box<dyn std::error::Error>> {
            enumerator
                .get_device_collection(direction)?
                .into_iter()
                .flatten()
                .find(|device| crate::wave_endpoints::channel_name(device) == Some(name))
                .ok_or_else(|| format!("{name} endpoint missing").into())
        };
        let buffers = StreamFormat::new(Buffers::default(), SAMPLE_RATE);
        let mut outputs = SOURCES
            .map(|(name, _)| {
                Ok::<_, Box<dyn std::error::Error>>((
                    Render::open(&find(Direction::Render, name)?, buffers)?,
                    0,
                ))
            })
            .into_iter()
            .collect::<Result<Vec<_>, _>>()?;
        let mut inputs = ["Wave Link Stream", "Wave Link Monitor", "Wave Link MicrophoneFX"]
            .map(|name| {
                Ok::<_, Box<dyn std::error::Error>>((
                    Capture::open(&find(Direction::Capture, name)?, buffers)?,
                    Vec::new(),
                ))
            })
            .into_iter()
            .collect::<Result<Vec<_>, _>>()?;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(1) {
            for ((output, rendered), (_, hz)) in outputs.iter_mut().zip(SOURCES) {
                let count = output.available()?;
                let phase = std::f64::consts::TAU * hz / SAMPLE_RATE as f64;
                for (offset, frame) in output.mix[..count].iter_mut().enumerate() {
                    *frame = [(PEAK * (phase * (*rendered + offset) as f64).sin()) as f32; 2];
                }
                if count != 0 {
                    output.write_mix(count, 1.0)?;
                }
                *rendered += count;
            }
            for (capture, input) in &mut inputs {
                loop {
                    let (packet, info) = read_packet(&capture.capture, &mut capture.buffer)?;
                    if packet.is_empty() {
                        break;
                    }
                    if start.elapsed() >= Duration::from_millis(300)
                        && !info.flags.data_discontinuity
                    {
                        scan_capture::<true>(packet, [0.0; 2]);
                        input.extend(
                            packet
                                .iter()
                                .copied()
                                .enumerate()
                                .map(|(offset, sample)| (info.index + offset as u64, sample)),
                        );
                    }
                }
            }
            thread::sleep(Duration::from_millis(3));
        }
        assert!(effects.iter().all(|effect| effect.processed() > 0));
        Ok::<_, Box<dyn std::error::Error>>(
            inputs.into_iter().map(|(_, input)| input).collect::<Vec<_>>(),
        )
    })();
    unsafe { wasapi::deinitialize() };
    assert_eq!(read_routes()?, original, "all three route tables restored");
    for (bus, input) in result?.into_iter().enumerate() {
        assert!(input.len() >= SAMPLE_RATE / 2);
        for (source, (_, hz)) in SOURCES.into_iter().enumerate() {
            let (mut real, mut imaginary) = ([0.0; 2], [0.0; 2]);
            for &(index, frame) in &input {
                let time = (index % SAMPLE_RATE as u64) as f64 / SAMPLE_RATE as f64;
                let (sin, cos) = (std::f64::consts::TAU * hz * time).sin_cos();
                for (side, sample) in frame.into_iter().enumerate() {
                    real[side] += f64::from(sample) * cos;
                    imaginary[side] += f64::from(sample) * sin;
                }
            }
            let name = Bus::ALL[bus].name();
            let source_peak = if source == 1 { sfx_peaks[bus] } else { PEAK };
            let expected = source_peak * f64::from(GAINS[bus][source] * MASTERS[bus]);
            for side in 0..2 {
                let peak = 2.0 * real[side].hypot(imaginary[side]) / input.len() as f64;
                println!("{name} side {side} at {hz} Hz: {peak:.5}");
                assert!(
                    (peak - expected).abs() <= 0.0007,
                    "{name} at {hz} Hz expected {expected:.5}, got {peak:.5}"
                );
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires a connected Wave:3 and uses the existing Windows default output"]
fn monitor_keeps_its_choice_when_fallback_is_enabled() {
    let (reports, commands) = start();
    let initial = reports.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    let headphones =
        initial.outputs.iter().find(|output| output.label == "Headphones (Elgato Wave:3)").unwrap();
    let wait_for = |predicate: &dyn Fn(&Levels) -> bool| {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let report = reports
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap()
                .unwrap();
            if predicate(&report) {
                return report;
            }
        }
    };
    commands.send(Control::Output("missing-output".into())).unwrap();
    commands.send(Control::Monitor(true)).unwrap();
    wait_for(&|report| {
        report.selected_output.as_deref() == Some("missing-output")
            && matches!(report.monitor, MonitorStatus::Unavailable(_))
    });

    commands.send(Control::FallbackOutput(true)).unwrap();
    wasapi::initialize_mta().ok().unwrap();
    let safe_default = default_monitor_device(&wasapi::DeviceEnumerator::new().unwrap()).is_some();
    unsafe { wasapi::deinitialize() };
    commands.send(Control::Output("still-missing".into())).unwrap();
    let fallback = wait_for(&|report| report.selected_output.as_deref() == Some("still-missing"));
    assert_eq!(fallback.fallback_active, safe_default);
    if !safe_default {
        assert!(matches!(fallback.monitor, MonitorStatus::Unavailable(_)));
    }
    commands.send(Control::Output(headphones.id.clone())).unwrap();
    wait_for(&|report| {
        report.selected_output.as_deref() == Some(headphones.id.as_str())
            && matches!(report.monitor, MonitorStatus::Active)
            && !report.fallback_active
    });
}

#[test]
#[ignore = "requires live audio endpoints to probe Ultra-Low Latency mode"]
fn probe_ultra_low_latency_modes() -> Result<(), Box<dyn std::error::Error>> {
    wasapi::initialize_mta().ok()?;
    let res = (|| -> Result<(), Box<dyn std::error::Error>> {
        let enumerator = DeviceEnumerator::new()?;
        let cap = enumerator
            .get_device_collection(Direction::Capture)?
            .into_iter()
            .flatten()
            .find(|d| crate::wave_endpoints::channel_name(d) == Some("Wave Link Monitor"))
            .ok_or("Wave Link Monitor capture endpoint missing")?;
        let ren = enumerator
            .get_device_collection(Direction::Render)?
            .into_iter()
            .flatten()
            .find(|d| {
                let ch = crate::wave_endpoints::channel_name(d);
                ch.is_none() || ch == Some("Headphones")
            })
            .ok_or("No playback endpoint found")?;
        println!("Capture device: {:?}", cap.get_friendlyname());
        println!("Render device:  {:?}", ren.get_friendlyname());

        {
            let (c, _s, _e, period) = open_ull_capture(&cap, SAMPLE_RATE)?;
            println!(
                "open_ull_capture OK: period={period} frames ({:.2} ms), buf={}",
                period as f64 * 1000.0 / SAMPLE_RATE as f64,
                c.get_buffer_size().unwrap_or(0)
            );
        }
        for exc in [false, true] {
            match open_ull_render(&ren, SAMPLE_RATE, exc) {
                Ok(r) => println!(
                    "open_ull_render(exclusive={exc}) OK: mode={}, exclusive={}, period={}f ({:.2} ms), target={}f",
                    r.mode_label,
                    r.exclusive,
                    r.period_frames,
                    r.period_frames as f64 * 1000.0 / SAMPLE_RATE as f64,
                    r.mix.len()
                ),
                Err(e) => println!("open_ull_render(exclusive={exc}) ERR: {e}"),
            }
        }

        let mut bridge = EventBridge::start(cap.get_id()?, ren.get_id()?, SAMPLE_RATE, false)?;
        println!(
            "EventBridge started: mode={}, period={}f ({:.2} ms)",
            bridge.mode_label,
            bridge.period_frames,
            bridge.period_frames as f64 * 1000.0 / SAMPLE_RATE as f64
        );
        thread::sleep(Duration::from_millis(300));
        if let Some(err) = bridge.take_error() {
            return Err(format!("EventBridge runtime error: {}", err.message).into());
        }
        drop(bridge);

        let (readings, commands) = start();
        commands.send(Control::Output(ren.get_id()?))?;
        commands.send(Control::DriverMixActive(Bus::Monitor, true))?;
        commands.send(Control::Monitor(true))?;
        commands.send(Control::UltraLowLatency(true))?;
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut last_summary = String::new();
        let mut last_sources_err = Vec::new();
        while Instant::now() < deadline {
            if let Ok(Ok(report)) = readings.recv_timeout(Duration::from_millis(100)) {
                last_summary = report.latency.to_string();
                last_sources_err = report
                    .sources
                    .iter()
                    .filter_map(|s| s.error.as_ref().map(|e| (s.name.clone(), e.clone())))
                    .collect();
                if matches!(report.monitor, MonitorStatus::Active) && last_summary.contains("ULL") {
                    println!("End-to-end audio::start() ULL ACTIVE: {last_summary}");
                    println!("Source errors: {:?}", last_sources_err);
                    return Ok(());
                }
            }
        }
        Err(format!(
            "Timed out waiting for ULL in audio::start(); last latency_summary={last_summary:?}, source_errors={last_sources_err:?}"
        )
        .into())
    })();
    unsafe { wasapi::deinitialize() };
    res
}

#[test]
fn adaptive_buffer_grows_after_a_late_source_and_not_after_a_stop() {
    let ms = SAMPLE_RATE / 1000;
    let mut queue = DriftBuffer::new(queue_capacity(SAMPLE_RATE)).adaptive();
    queue.set_virtual_target(SAMPLE_RATE, None);
    let base = queue.prime_frames;
    let packet = vec![[0.5; 2]; base];
    queue.queue_playback(&packet, true);
    let mut out = vec![[0.0; 2]; base + ms];
    queue.mix_virtual(&mut out, 1.0);
    queue.queue_playback(&packet[..ms], true);
    assert_eq!(queue.prime_frames, base + 5 * ms);

    let mut plain = DriftBuffer::new(queue_capacity(SAMPLE_RATE));
    plain.set_virtual_target(SAMPLE_RATE, None);
    let plain_base = plain.prime_frames;
    plain.queue_playback(&packet, true);
    plain.mix_virtual(&mut out, 1.0);
    plain.queue_playback(&packet[..ms], true);
    assert_eq!(plain.prime_frames, plain_base);
}

// plays a quiet tone on the device named in OW_TEST_RENDER and records this process the way discord
// and parsec record a pc. pick an output nobody listens to
#[test]
#[ignore]
fn what_the_engine_plays_is_hidden_from_a_screen_share() -> Result<(), Box<dyn std::error::Error>> {
    wasapi::initialize_mta().ok()?;
    let name = std::env::var("OW_TEST_RENDER")?;
    let devices = DeviceEnumerator::new()?.get_device_collection(Direction::Render)?;
    let device = devices
        .into_iter()
        .flatten()
        .find(|d| d.get_friendlyname().is_ok_and(|label| label.contains(&name)))
        .ok_or("no such output")?;
    let heard = |flags: u32| -> Result<f32, Box<dyn std::error::Error>> {
        let (client, _) = audio_client_with(&device, Direction::Render, SAMPLE_RATE, 20, flags)?;
        let render = client.get_audiorenderclient()?;
        client.start_stream()?;
        let mut recorder =
            wasapi::AudioClient::new_application_loopback_client(std::process::id(), true)?;
        recorder.initialize_client(
            &WaveFormat::new(32, 32, SampleType::Float, SAMPLE_RATE, 2, None),
            Direction::Capture,
            StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 },
            None,
        )?;
        let _event = recorder.set_get_eventhandle()?;
        let capture = recorder.get_audiocaptureclient()?;
        recorder.start_stream()?;
        let (mut at, mut peak) = (0usize, 0.0_f32);
        let mut buffer = vec![[0.0_f32; 2]; SAMPLE_RATE];
        let started = Instant::now();
        while started.elapsed() < Duration::from_millis(700) {
            let free = client.get_available_space_in_frames()? as usize;
            let tone: Vec<[f32; 2]> = (at..at + free)
                .map(|i| [(i as f32 * 0.13).sin() * 0.004; 2])
                .collect();
            at += free;
            render.write_to_device(bytemuck::cast_slice(&tone), None)?;
            while let Ok((packet, _)) = read_packet(&capture, &mut buffer)
                && !packet.is_empty()
            {
                peak = packet.iter().fold(peak, |peak, frame| peak.max(frame[0].abs()));
            }
            thread::sleep(Duration::from_millis(5));
        }
        Ok(peak)
    };
    let (open, hidden) = (heard(0)?, heard(HIDE_FROM_CAPTURE)?);
    assert!(open > 0.003, "the recording hears a normal stream: {open}");
    assert!(hidden < 0.00001, "and not the engine: {hidden}");
    Ok(())
}

#[test]
fn a_source_plays_one_packet_and_a_margin_after_it_arrived() {
    let ms = SAMPLE_RATE / 1000;
    let mut queue = DriftBuffer::new(queue_capacity(SAMPLE_RATE)).adaptive();
    let packet = vec![[0.5; 2]; 10 * ms];
    let mut out = vec![[0.0; 2]; 2 * ms];
    let mut delay = queue.prepare_virtual_input(SAMPLE_RATE, Some(packet.len()), 0);
    for tick in 0..500 {
        if tick % 5 == 0 {
            queue.queue_playback(&packet, true);
        }
        queue.read_virtual_input(&mut out, &mut delay);
        assert_eq!(out[ms][0] > 0.0, tick >= 2, "{tick}");
        assert!(queue.len() <= 14 * ms);
    }
}

#[test]
fn a_source_that_starts_with_two_packets_loses_the_extra_one_softly() {
    let ms = SAMPLE_RATE / 1000;
    let mut queue = DriftBuffer::new(queue_capacity(SAMPLE_RATE)).adaptive();
    let tone = |from: usize, n: usize| (from..from + n).map(|i| [(i as f32 * 0.05).sin(); 2]).collect::<Vec<_>>();
    let mut out = vec![[0.0; 2]; 2 * ms];
    let mut delay = queue.prepare_virtual_input(SAMPLE_RATE, Some(10 * ms), 0);
    queue.queue_playback(&tone(0, 10 * ms), true);
    let (mut sent, mut last, mut most) = (10 * ms, 0.0_f32, 0);
    for tick in 0..2000 {
        if tick % 5 == 0 {
            queue.queue_playback(&tone(sent, 10 * ms), true);
            sent += 10 * ms;
        }
        queue.read_virtual_input(&mut out, &mut delay);
        for sample in &out {
            assert!((sample[0] - last).abs() < 0.12, "click at {tick}");
            last = sample[0];
        }
        if tick > 1500 {
            most = most.max(queue.len());
        }
    }
    assert!(most <= 14 * ms, "{most}");
}

// a clean 1 khz tone follows from its last two samples, this is how far off the worst one is
fn roughness(heard: &[f64]) -> f64 {
    let turn = std::f64::consts::TAU / 48.0;
    heard.windows(3).map(|w| (w[2] - 2.0 * turn.cos() * w[1] + w[0]).abs() / 0.5).fold(0.0, f64::max)
}

fn tone(from: usize, frames: usize) -> Vec<[f32; 2]> {
    let turn = std::f64::consts::TAU / 48.0;
    (from..from + frames).map(|i| [(i as f64 * turn).sin() as f32 * 0.5; 2]).collect()
}

#[test]
fn a_tone_to_headphones_with_another_clock_stays_whole() {
    let ms = SAMPLE_RATE / 1000;
    for ppm in [-300_i64, -40, 0, 40, 300] {
        let mut queue = DriftBuffer::new(queue_capacity(SAMPLE_RATE)).adaptive();
        queue.set_virtual_target(SAMPLE_RATE, Some(10 * ms));
        let (mut sent, mut heard, mut due) = (0, Vec::new(), 0_i64);
        for tick in 0..30_000_i64 {
            queue.queue_playback(&tone(sent, 2 * ms), true);
            sent += 2 * ms;
            // now and then a busy pc gets there a tick later
            let held = tick % 235 == 0;
            due += 2_000_000 + 2 * ppm;
            if due >= 10_000_000 && !held {
                due -= 10_000_000;
                let mut out = vec![[0.0; 2]; 10 * ms];
                queue.mix_virtual(&mut out, 1.0);
                heard.extend(out.iter().map(|f| f64::from(f[0])));
            }
        }
        let worst = roughness(&heard[SAMPLE_RATE / 5..]);
        assert!(worst < 0.002, "{ppm} ppm: {worst}");
        assert!(queue.len() < 25 * ms, "{ppm} ppm: {}", queue.len());
    }
}

#[test]
fn a_tone_that_starts_with_two_packets_stays_whole() {
    let ms = SAMPLE_RATE / 1000;
    let mut queue = DriftBuffer::new(queue_capacity(SAMPLE_RATE)).adaptive();
    let mut out = vec![[0.0; 2]; 2 * ms];
    let mut delay = queue.prepare_virtual_input(SAMPLE_RATE, Some(10 * ms), 0);
    queue.queue_playback(&tone(0, 10 * ms), true);
    let (mut sent, mut heard) = (10 * ms, Vec::new());
    for tick in 0..5_000 {
        if tick % 5 == 0 {
            queue.queue_playback(&tone(sent, 10 * ms), true);
            sent += 10 * ms;
        }
        queue.prepare_virtual_input(SAMPLE_RATE, Some(10 * ms), 0);
        queue.read_virtual_input(&mut out, &mut delay);
        heard.extend(out.iter().map(|f| f64::from(f[0])));
    }
    let worst = roughness(&heard[20 * ms..]);
    assert!(worst < 0.002, "{worst}");
    assert!(queue.len() <= 14 * ms, "{}", queue.len());
}
