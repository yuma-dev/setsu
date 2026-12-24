use crate::{
    Bus, Level, RackCommand, app_routing, apply_channel_level, apply_speech, audio, driver_mix,
    wave3,
};
use std::io::ErrorKind;
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::os::windows::io::AsRawSocket;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::protocol::WebSocketConfig;
use tungstenite::{Error, Message, accept_hdr_with_config};
use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Networking::WinSock::{
    FD_CLOSE, FD_READ, FD_WRITE, SOCKET, WSACreateEvent, WSAEVENT, WSAEnumNetworkEvents,
    WSAEventSelect, WSAGetLastError, WSASetEvent,
};
use windows::Win32::System::Threading::{INFINITE, WaitForSingleObject};
use windows_core::Owned;

const PORTS: std::ops::RangeInclusive<u16> = 1824..=1833;
const WL3_PORTS: std::ops::RangeInclusive<u16> = 1884..=1893;
type Subscribers = Arc<Mutex<Vec<Subscriber>>>;

struct Subscriber {
    active: Weak<Owned<WSAEVENT>>,
    subscription: Option<Arc<Mutex<Wl3Subscription>>>,
    updates: SyncSender<Message>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Protocol {
    WaveLink2,
    WaveLink3,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Wl3Topic {
    Channels,
    Mixes,
    InputDevices,
    OutputDevices,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
struct Wl3Subscription {
    channels: bool,
    mixes: bool,
    input_devices: bool,
    output_devices: bool,
}

impl Wl3Subscription {
    fn allows(self, topic: Wl3Topic) -> bool {
        match topic {
            Wl3Topic::Channels => self.channels,
            Wl3Topic::Mixes => self.mixes,
            Wl3Topic::InputDevices => self.input_devices,
            Wl3Topic::OutputDevices => self.output_devices,
        }
    }

    fn apply_params(&mut self, params: &Value) {
        let Some(map) = params.as_object() else {
            self.set_all(true);
            return;
        };
        if map.is_empty() {
            self.set_all(true);
            return;
        }
        if let Some(list) =
            map.get("subscriptions").or_else(|| map.get("events")).and_then(Value::as_array)
        {
            self.set_all(false);
            for item in list.iter().filter_map(Value::as_str) {
                self.set_topic(item, true);
            }
            return;
        }
        if let Some(enabled) = map
            .get("isEnabled")
            .or_else(|| map.get("enabled"))
            .or_else(|| map.get("value"))
            .and_then(Value::as_bool)
        {
            if let Some(topic) = map
                .get("event")
                .or_else(|| map.get("topic"))
                .or_else(|| map.get("type"))
                .or_else(|| map.get("name"))
                .and_then(Value::as_str)
            {
                self.set_topic(topic, enabled);
            } else {
                self.set_all(enabled);
            }
            return;
        }
        for (key, value) in map {
            if let Some(enabled) = value.as_bool() {
                self.set_topic(key, enabled);
            }
        }
    }

    fn set_all(&mut self, enabled: bool) {
        self.channels = enabled;
        self.mixes = enabled;
        self.input_devices = enabled;
        self.output_devices = enabled;
    }

    fn set_topic(&mut self, topic: &str, enabled: bool) {
        match topic.to_ascii_lowercase().as_str() {
            "*" | "all" => self.set_all(enabled),
            "channel" | "channels" | "channelchanged" | "channelschanged" => {
                self.channels = enabled;
            }
            "mix" | "mixes" | "mixchanged" | "mixeschanged" => {
                self.mixes = enabled;
            }
            "inputdevice"
            | "inputdevices"
            | "inputdevicechanged"
            | "inputdeviceschanged"
            | "microphone" => {
                self.input_devices = enabled;
            }
            "outputdevice" | "outputdevices" | "outputdevicechanged" | "outputdeviceschanged" => {
                self.output_devices = enabled;
            }
            _ => {}
        }
    }
}

pub(crate) type DeckLevels = [[Level; 2]; driver_mix::CHANNELS.len() + 1];

impl crate::config::MixerConfig {
    fn deck_mix(&self, bus: Bus) -> (&str, &str) {
        let (id, fallback) = if bus == Bus::Stream {
            (DECK_STREAM, "Stream Mix")
        } else {
            (DECK_LOCAL, crate::starter::MY_MIX)
        };
        (id, self.mix_names[bus as usize].as_deref().unwrap_or(fallback))
    }

    fn deck_mix_names(&self) -> impl Iterator<Item = (&str, &str)> {
        [Bus::Monitor, Bus::Stream].into_iter().map(|bus| self.deck_mix(bus)).chain(
            self.virtual_mixer.custom_outputs().map(|d| (d.spec.id.as_str(), d.spec.name.as_str())),
        )
    }

    pub fn deck_levels(&self) -> DeckLevels {
        std::array::from_fn(|index| {
            self.strips.get(index).map_or(self.masters, |s| [s.stream, s.monitor])
        })
    }
}

pub struct Bridge {
    pub requests: Receiver<Call>,
    pub port: u16,
    pub wl3_port: Option<u16>,
    active: Option<Arc<()>>,
    notifications: Subscribers,
    wl3_notifications: Subscribers,
}

pub struct Call {
    pub protocol: Protocol,
    pub method: String,
    pub params: Value,
    pub reply: SyncSender<Result<Value, (i32, &'static str)>>,
}

impl Bridge {
    pub fn open() -> std::io::Result<Self> {
        let (sender, requests) = mpsc::sync_channel(32);
        let active = Arc::new(());
        let notifications = Subscribers::default();
        let wl3_notifications = Subscribers::default();
        let listen = |ports: std::ops::RangeInclusive<u16>, protocol, subscribers: Subscribers| {
            let addresses =
                ports.map(|port| (Ipv4Addr::LOCALHOST, port).into()).collect::<Vec<_>>();
            let listener = TcpListener::bind(addresses.as_slice())?;
            let port = listener.local_addr()?.port();
            let sender = sender.clone();
            let running = Arc::downgrade(&active);
            let wake = (protocol == Protocol::WaveLink2)
                .then(|| watch_foreground(subscribers.clone(), running.clone()));
            thread::spawn(move || {
                let mut clients: Vec<thread::JoinHandle<()>> = Vec::new();
                while running.strong_count() > 0 {
                    let socket = match listener.accept() {
                        Ok((socket, _)) => socket,
                        Err(err)
                            if matches!(
                                err.kind(),
                                ErrorKind::Interrupted
                                    | ErrorKind::ConnectionAborted
                                    | ErrorKind::ConnectionReset
                            ) =>
                        {
                            continue;
                        }
                        Err(_) => break,
                    };
                    if running.strong_count() == 0 {
                        break;
                    }
                    clients.retain(|client| !client.is_finished());
                    if clients.len() < 8 {
                        let sender = sender.clone();
                        let running = running.clone();
                        let subscribers = subscribers.clone();
                        let wake = wake.clone();
                        clients.push(thread::spawn(move || {
                            let _ = serve(socket, sender, running, subscribers, protocol, wake);
                        }));
                    }
                }
            });
            Ok::<_, std::io::Error>(port)
        };
        let port = listen(PORTS, Protocol::WaveLink2, notifications.clone())?;
        let wl3_port = listen(WL3_PORTS, Protocol::WaveLink3, wl3_notifications.clone()).ok();
        Ok(Self {
            requests,
            port,
            wl3_port,
            active: Some(active),
            notifications,
            wl3_notifications,
        })
    }

    pub fn notify(&self, method: &str, params: Value) {
        broadcast(&self.notifications, None, method, params);
    }

    fn notify_wl3(&self, topic: Wl3Topic, method: &str, params: Value) {
        broadcast(&self.wl3_notifications, Some(topic), method, params);
    }

    fn notify_levels(&self, last: &mut Option<DeckLevels>, levels: DeckLevels) {
        if let Some(previous) = last.replace(levels) {
            for (index, (current, older)) in levels.into_iter().zip(previous).enumerate() {
                let name = driver_mix::CHANNELS.get(index);
                for (mix, (current, older)) in
                    [DECK_STREAM, DECK_LOCAL].into_iter().zip(current.into_iter().zip(older))
                {
                    if current == older {
                        continue;
                    }
                    let id = name.map_or_else(String::new, |name| deck_id(name));
                    let level = current.percent();
                    if current.gain != older.gain {
                        self.notify(
                            if name.is_some() { "inputVolumeChanged" } else { "outputVolumeChanged" },
                            json!({"identifier": id, "mixerID": mix, "value": level}),
                        );
                    }
                    if current.muted != older.muted {
                        self.notify(
                            if name.is_some() { "inputMuteChanged" } else { "outputMuteChanged" },
                            json!({"identifier": id, "mixerID": mix, "value": current.muted}),
                        );
                    }
                    if name.is_some() {
                        self.notify_wl3(
                            Wl3Topic::Channels,
                            "channelChanged",
                            json!({"id": id, "mixId": mix, "level": level, "isMuted": current.muted}),
                        );
                    } else {
                        self.notify_wl3(
                            Wl3Topic::Mixes,
                            "mixChanged",
                            json!({"id": mix, "level": level, "isMuted": current.muted}),
                        );
                    }
                }
            }
        }
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.active.take();
        for clients in [&self.notifications, &self.wl3_notifications] {
            let clients = clients.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            for event in clients.iter().filter_map(|client| client.active.upgrade()) {
                let _ = unsafe { WSASetEvent(**event) };
            }
        }
        for port in [Some(self.port), self.wl3_port].into_iter().flatten() {
            let address = (Ipv4Addr::LOCALHOST, port).into();
            let _ = TcpStream::connect_timeout(&address, Duration::from_millis(50));
        }
    }
}

fn watch_foreground(subscribers: Subscribers, running: Weak<()>) -> SyncSender<()> {
    let (wake, ready) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut last = app_routing::Foreground::default();
        while running.strong_count() > 0 {
            if !connected(&subscribers) && ready.recv().is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(300));
            if running.strong_count() == 0 || !connected(&subscribers) {
                continue;
            }
            let foreground = app_routing::foreground();
            if foreground.name != last.name {
                broadcast(
                    &subscribers,
                    None,
                    "foregroundAppNameChanged",
                    json!({"name": foreground.name, "value": foreground.name}),
                );
            }
            if foreground.channel != last.channel {
                let id = foreground.channel.as_deref().map(deck_id).unwrap_or_default();
                broadcast(
                    &subscribers,
                    None,
                    "foregroundAppIdentifierChanged",
                    json!({"identifier": id, "value": id}),
                );
            }
            last = foreground;
        }
    });
    wake
}

fn connected(subscribers: &Subscribers) -> bool {
    let mut clients = subscribers.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clients.retain(|client| client.active.strong_count() > 0);
    !clients.is_empty()
}

fn broadcast(subscribers: &Subscribers, topic: Option<Wl3Topic>, method: &str, params: Value) {
    let mut clients = subscribers.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut message = None;
    clients.retain(|client| {
        let Some(event) = client.active.upgrade() else {
            return false;
        };
        if let (Some(topic), Some(subscription)) = (topic, &client.subscription)
            && !subscription.lock().unwrap_or_else(std::sync::PoisonError::into_inner).allows(topic)
        {
            return true;
        }
        let update = message.get_or_insert_with(|| {
            #[derive(serde::Serialize)]
            struct Notification<'a> {
                jsonrpc: &'static str,
                method: &'a str,
                params: &'a Value,
            }
            Message::text(
                serde_json::to_string(&Notification { jsonrpc: "2.0", method, params: &params })
                    .unwrap(),
            )
        });
        match client.updates.try_send(update.clone()) {
            Ok(()) => unsafe { WSASetEvent(**event).is_ok() },
            Err(mpsc::TrySendError::Full(_)) => topic.is_some() || method == "realTimeChanges",
            Err(mpsc::TrySendError::Disconnected(_)) => false,
        }
    });
}

#[derive(Deserialize)]
struct Rpc {
    jsonrpc: String,
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

fn origin(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
    let remote_origin = request.headers().get("origin");
    if remote_origin
        .is_none_or(|value| value.to_str().is_ok_and(|value| value.starts_with("streamdeck://")))
    {
        Ok(response)
    } else {
        let mut denied = ErrorResponse::new(None);
        *denied.status_mut() = tungstenite::http::StatusCode::FORBIDDEN;
        Err(denied)
    }
}

fn serve(
    socket: TcpStream,
    commands: SyncSender<Call>,
    running: Weak<()>,
    subscribers: Subscribers,
    protocol: Protocol,
    wake: Option<SyncSender<()>>,
) -> Result<(), Error> {
    socket.set_nodelay(true)?;
    socket.set_read_timeout(Some(Duration::from_secs(2)))?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    let config = WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_message_size(Some(64 * 1024))
        .max_frame_size(Some(64 * 1024));
    let event = unsafe { WSACreateEvent() }.map_err(std::io::Error::other)?;
    let connected = Arc::new(unsafe { Owned::new(event) });
    let Ok(mut socket) = accept_hdr_with_config(socket, origin, Some(config)) else {
        return Ok(());
    };
    let raw = SOCKET(socket.get_ref().as_raw_socket() as usize);
    let mask = (FD_READ | FD_WRITE | FD_CLOSE) as i32;
    if unsafe { WSAEventSelect(raw, Some(event), mask) } != 0 {
        return Err(std::io::Error::from_raw_os_error(unsafe { WSAGetLastError() }.0).into());
    }
    let wait = |timeout| -> Result<(), Error> {
        if running.strong_count() == 0 {
            return Ok(());
        }
        match unsafe { WaitForSingleObject(HANDLE(event.0 as _), timeout) } {
            WAIT_OBJECT_0 => {}
            WAIT_TIMEOUT => return Err(std::io::Error::from(ErrorKind::TimedOut).into()),
            _ => return Err(std::io::Error::last_os_error().into()),
        }
        if unsafe { WSAEnumNetworkEvents(raw, event, &mut Default::default()) } != 0 {
            return Err(std::io::Error::from_raw_os_error(unsafe { WSAGetLastError() }.0).into());
        }
        Ok(())
    };
    let finish = |mut result: Result<(), Error>, socket: &mut tungstenite::WebSocket<TcpStream>| {
        if result.is_ok() {
            return result;
        }
        let start = Instant::now();
        while matches!(&result, Err(Error::Io(e)) if e.kind() == ErrorKind::WouldBlock) {
            let remaining = Duration::from_secs(2).saturating_sub(start.elapsed());
            if remaining.is_zero() || running.strong_count() == 0 {
                return Err(std::io::Error::from(ErrorKind::TimedOut).into());
            }
            wait(remaining.as_millis() as u32)?;
            result = socket.flush();
        }
        result
    };
    let (updates, notifications) = mpsc::sync_channel::<Message>(64);
    let subscription =
        (protocol == Protocol::WaveLink3).then(|| Arc::new(Mutex::new(Wl3Subscription::default())));
    {
        let mut subscribers = subscribers.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        subscribers.retain(|client| client.active.strong_count() > 0);
        subscribers.push(Subscriber {
            active: Arc::downgrade(&connected),
            subscription: subscription.clone(),
            updates,
        });
    }
    if let Some(wake) = wake {
        let _ = wake.try_send(());
    }
    while running.strong_count() > 0 {
        loop {
            match notifications.try_recv() {
                Ok(update) => finish(socket.send(update), &mut socket)?,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return socket.close(None),
            }
        }
        match socket.read() {
            Ok(Message::Text(data)) => {
                let reply = dispatch(data.as_str(), &commands, subscription.as_deref());
                finish(socket.send(Message::text(reply.to_string())), &mut socket)?;
            }
            Ok(Message::Close(_)) => return finish(socket.flush(), &mut socket),
            Ok(_) => finish(socket.flush(), &mut socket)?,
            Err(Error::Io(error)) if error.kind() == ErrorKind::WouldBlock => wait(INFINITE)?,
            Err(error) => return Err(error),
        }
    }
    socket.close(None)
}

fn dispatch(
    data: &str,
    commands: &SyncSender<Call>,
    subscription: Option<&Mutex<Wl3Subscription>>,
) -> Value {
    let request = match serde_json::from_str::<Rpc>(data) {
        Ok(request)
            if request.jsonrpc == "2.0" && (request.id.is_string() || request.id.is_number()) =>
        {
            request
        }
        Ok(_) => return error(Value::Null, -32600, "Invalid Request"),
        Err(failure) if failure.is_syntax() || failure.is_eof() => {
            return error(Value::Null, -32700, "Parse error");
        }
        Err(_) => return error(Value::Null, -32600, "Invalid Request"),
    };
    let protocol = if let Some(subscription) = subscription {
        if request.method == "setSubscription" {
            let mut sub = subscription.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            sub.apply_params(&request.params);
            return json!({
                "jsonrpc": "2.0",
                "id": request.id,
                "result": {
                    "channels": sub.channels,
                    "mixes": sub.mixes,
                    "inputDevices": sub.input_devices,
                    "outputDevices": sub.output_devices,
                }
            });
        }
        if request.method == "getApplicationInfo" {
            return json!({
                "jsonrpc": "2.0",
                "id": request.id,
                "result": wl3_application_info(),
            });
        }
        Protocol::WaveLink3
    } else {
        Protocol::WaveLink2
    };
    if request.method == "addInput" {
        let id = request.params["identifier"]
            .as_str()
            .or_else(|| request.params["id"].as_str())
            .unwrap_or_default();
        let channel = if protocol == Protocol::WaveLink3 && openwave::vdev::valid_virtual_id(id) {
            id
        } else if let Some(index) = input_channel(id).filter(|&i| i != 0) {
            driver_mix::CHANNELS[index]
        } else {
            return error(request.id, -32602, "Unknown playback channel");
        };
        return match app_routing::route_foreground(channel) {
            Ok(()) => json!({"jsonrpc": "2.0", "id": request.id, "result": {"value": true}}),
            Err(reason) => error(request.id, -32000, &reason),
        };
    }
    if request.method == "getForegroundAppGroupIdentifier" {
        let foreground = app_routing::foreground();
        let id = foreground.channel.as_deref().map(deck_id).unwrap_or_default();
        return json!({"jsonrpc": "2.0", "id": request.id, "result": {"identifier": id, "value": id}});
    }
    let (reply, result) = mpsc::sync_channel(1);
    if commands
        .try_send(Call {
            protocol,
            method: request.method,
            params: request.params,
            reply,
        })
        .is_err()
    {
        return error(request.id, -32000, "Setsu Mix is busy");
    }
    match result.recv_timeout(Duration::from_secs(2)) {
        Ok(Ok(value)) => json!({"jsonrpc": "2.0", "id": request.id, "result": value}),
        Ok(Err((code, message))) => error(request.id, code, message),
        Err(_) => error(request.id, -32000, "Setsu Mix did not respond"),
    }
}

// the plugin's "add to channel" key. runs on the caller's thread, it never touches the mixer
pub(crate) fn route_foreground(id: &str) -> Result<(), String> {
    let channel = if openwave::vdev::valid_virtual_id(id) {
        id
    } else if let Some(index) = input_channel(id).filter(|&i| i != 0) {
        driver_mix::CHANNELS[index]
    } else {
        return Err("Unknown playback channel".into());
    };
    app_routing::route_foreground(channel)
}

fn wl3_application_info() -> Value {
    json!({
        "name": "Wave Link",
        "appId": "EWL",
        "interfaceRevision": 1,
    })
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

pub(crate) const DECK_LOCAL: &str = "com.elgato.mix.local";
pub(crate) const DECK_STREAM: &str = "com.elgato.mix.stream";
const MIC_GAIN: &str = "Microphone Gain";
const MIC_MUTE: &str = "Microphone Mute";
const MIC_GUARD: &str = "Microphone ClipGuard";
const MIC_LOW_CUT: &str = "Microphone LowCut";
const MIC_GAIN_LOCK: &str = "Microphone GainLock";
const MIC_BALANCE: &str = "Microphone DirectMonitor Volume";
const MIC_OUTPUT: &str = "Microphone Output Volume";
const HEADPHONE_STEPS: u8 = 60;
const STREAM_ENDPOINT: &str = "PCM_IN_01_V_00_SD2";
const HEADPHONE_ENDPOINT: &str = "PCM_OUT_01_C_00_SD1";
const SPEECH_FILTER_ID: &str = crate::legacy_effects::VOICE_FOCUS_ID;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct MicState {
    muted: bool,
    clipguard: bool,
    low_cut: bool,
    gain_lock: bool,
    pc_mix: u8,
    gain: u16,
    gain_limit: u8,
    headphone_raw: i16,
}

#[derive(PartialEq, Eq)]
pub(super) struct InputState {
    name: String,
    available: bool,
    enabled: [bool; Bus::ALL.len()],
    rack: Vec<(u64, bool)>,
    speech: bool,
}

pub(super) struct MeterState {
    source: [[f32; 2]; driver_mix::CHANNELS.len()],
    output: [[f32; 2]; 2],
    sent: Instant,
}

impl MeterState {
    pub fn new() -> Self {
        Self {
            source: [[0.0; 2]; driver_mix::CHANNELS.len()],
            output: [[0.0; 2]; 2],
            sent: Instant::now(),
        }
    }

    fn update(
        &mut self,
        deck: &Bridge,
        levels: &audio::Levels,
        config: &crate::config::MixerConfig,
    ) {
        for reading in &levels.sources {
            if let Some(channel) = reading.channel {
                for (peak, actual) in self.source[channel].iter_mut().zip(reading.stereo_peak) {
                    *peak = peak.max(actual);
                }
            }
        }
        for (peak, actual) in
            self.output.iter_mut().flatten().zip(levels.mix_peak.into_iter().flatten())
        {
            *peak = peak.max(actual);
        }
        if self.sent.elapsed() < Duration::from_millis(32) {
            return;
        }
        let meter = |[left, right]: [f32; 2]| json!({"levelLeft": left.clamp(0.0, 1.0), "levelRight": right.clamp(0.0, 1.0)});
        let mixer_list: Vec<_> = driver_mix::CHANNELS
            .iter()
            .zip(&config.strips)
            .zip(self.source)
            .map(|((&name, strip), source)| {
                json!({
                    "identifier": deck_id(name),
                    "localMixer": meter(source.map(|peak| peak * strip.monitor.effective())),
                    "streamMixer": meter(source.map(|peak| peak * strip.stream.effective())),
                })
            })
            .collect();
        deck.notify(
            "realTimeChanges",
            json!({
                "identifier": STREAM_ENDPOINT,
                "mixerList": mixer_list,
                "localMixer": meter(self.output[Bus::Monitor as usize]),
                "streamMixer": meter(self.output[Bus::Stream as usize]),
                "microphoneLevel": meter(self.source[0]),
            }),
        );
        *self = Self::new();
    }
}
impl MicState {
    fn new(report: &wave3::Report, settings: &wave3::Settings, gain_lock: bool) -> Self {
        Self {
            muted: settings.muted,
            clipguard: settings.clipguard,
            low_cut: report.low_cut,
            gain_lock,
            pc_mix: settings.pc_mix,
            gain_limit: settings.model().gain_limit() as u8,
            gain: (settings.gain_db * wave3::FIXED_POINT_SCALE).round() as u16,
            headphone_raw: (settings.headphone_db * wave3::FIXED_POINT_SCALE).round() as i16,
        }
    }

    fn gain(&self) -> f32 {
        f32::from(self.gain) / (f32::from(self.gain_limit) * wave3::FIXED_POINT_SCALE)
    }

    fn balance(&self) -> f32 {
        f32::from(100u8.saturating_sub(self.pc_mix)) / 100.0
    }
}

fn headphone_volume(step: u8) -> f64 {
    if step == HEADPHONE_STEPS { 1.0 } else { f64::from(u16::from(step) * 167) / 10_000.0 }
}

#[derive(Clone, Copy)]
enum LevelChange {
    Gain(f32),
    Mute(bool),
}

fn deck_level(level: Level) -> [Value; 2] {
    [json!(level.muted), json!(level.percent())]
}

pub(crate) fn deck_id(name: &str) -> String {
    if openwave::vdev::valid_virtual_id(name) {
        return name.to_owned();
    }
    format!("Wave Link {}", if name == "Mic In" { "Mic In 1" } else { name })
}

fn input_channel(id: &str) -> Option<usize> {
    let name = match id {
        "PCM_IN_01_C_00_SD1" | "Wave Link Mic In 1" => "Mic In",
        "PCM_OUT_01_V_00_SD2" | "Wave Link Systems" => "System",
        "PCM_OUT_01_V_02_SD3" => "Music",
        "PCM_OUT_01_V_04_SD4" => "Browser",
        "PCM_OUT_01_V_06_SD5" => "Voice Chat",
        "PCM_OUT_01_V_08_SD6" => "SFX",
        "PCM_OUT_01_V_10_SD7" => "Game",
        "PCM_OUT_01_V_12_SD8" => "Aux 1",
        "PCM_OUT_01_V_14_SD9" => "Aux 2",
        id => id.strip_prefix("Wave Link ").unwrap_or(id),
    };
    driver_mix::channel(name)
}

const BAD_PARAMS: (i32, &str) = (-32602, "Invalid mixer parameters");

fn wl3_gain(params: &Value) -> Result<Option<f32>, (i32, &'static str)> {
    match params["level"].as_f64() {
        Some(value) if (0.0..=100.0).contains(&value) => Ok(Some(crate::level::gain_at((value / 100.0) as f32))),
        Some(_) => Err(BAD_PARAMS),
        None => Ok(None),
    }
}

fn wl3_bus(id: &str) -> Option<Bus> {
    match id.to_ascii_lowercase().as_str() {
        "com.elgato.mix.local" | "local" | "monitor" => Some(Bus::Monitor),
        "com.elgato.mix.stream" | "stream" => Some(Bus::Stream),
        _ => None,
    }
}

#[derive(PartialEq)]
pub(crate) struct VirtualState {
    id: String,
    name: String,
    available: bool,
    own: Level,
    levels: [Level; 2],
    bypass: bool,
}

impl VirtualState {
    fn json(&self) -> Value {
        let level = |bus: Bus| self.levels[bus as usize].percent();
        json!({
            "id": self.id, "name": self.name, "type": "virtual", "isAvailable": self.available,
            "level": self.own.percent(), "isMuted": self.own.muted,
            // level and isMuted are the source's own. before eval.28 they were the first mix, this tells
            // them apart
            "canMute": true,
            "isBypassed": self.bypass,
            "mixes": ([(Bus::Monitor, DECK_LOCAL), (Bus::Stream, DECK_STREAM)].map(|(bus,id)| json!({
                "id": id, "level": level(bus), "isMuted": self.levels[bus as usize].muted
            }))),
        })
    }
}

fn changed_level(mut level: Level, params: &Value) -> Result<Level, (i32, &'static str)> {
    let gain = wl3_gain(params)?;
    let mute = params["isMuted"].as_bool();
    if gain.is_none() && mute.is_none() {
        return Err(BAD_PARAMS);
    }
    if let Some(gain) = gain {
        level.gain = gain;
    }
    if let Some(mute) = mute {
        level.muted = mute;
    }
    Ok(level)
}

fn custom_mix_json(id: &str, name: &str, level: Level) -> Value {
    json!({"id": id, "name": name, "level": level.percent(), "isMuted": level.muted, "isSelected": false})
}

// the level in a change to one mix, for all of them. mutes stay with the mix they were for, that is
// what puts a source in or out of it
fn one_level<'a>(params: &Value, mixes: impl Iterator<Item = &'a str>) -> Value {
    let entries = params["mixes"].as_array().cloned().unwrap_or_default();
    let level = entries.iter().map(|entry| &entry["level"]).find(|level| level.is_number());
    let Some(level) = level.or_else(|| params.get("level").filter(|level| level.is_number()))
    else {
        return params.clone();
    };
    let key = |entry: &Value| entry["id"].as_str().or_else(|| entry["mixId"].as_str()).map(str::to_owned);
    let all: Vec<Value> = mixes
        .map(|mix| {
            let mut entry = entries
                .iter()
                .find(|entry| key(entry).is_some_and(|id| id == mix || same_bus(&id, mix)))
                .cloned()
                .unwrap_or_else(|| json!({ "id": mix }));
            entry["level"] = level.clone();
            entry
        })
        .collect();
    let mut spread = params.clone();
    // a mute next to the level belongs to its own mixId and stays there
    if let Some(fields) = spread.as_object_mut() {
        fields.remove("level");
        if !params["isMuted"].is_boolean() {
            fields.remove("mixId");
            fields.remove("mixerID");
        }
    }
    spread["mixes"] = json!(all);
    spread
}

// one of the tied sliders moved, the others go along and keep how far apart they are. counted from
// where they stood when they were tied, so one that hit the end comes back to its place
fn tied_levels(
    params: &Value,
    link: &std::collections::BTreeMap<String, f32>,
    there: impl Fn(&str) -> bool,
) -> Option<Value> {
    let link: Vec<(&str, f32)> =
        link.iter().filter(|(id, _)| there(id)).map(|(id, at)| (id.as_str(), at.clamp(0.01, 1.0))).collect();
    if link.len() < 2 {
        return None;
    }
    let find = |id: &str| link.iter().find(|(mix, _)| *mix == id || same_bus(mix, id)).copied();
    let mut entries = params["mixes"].as_array().cloned().unwrap_or_default();
    let key = |entry: &Value| entry["id"].as_str().or_else(|| entry["mixId"].as_str()).map(str::to_owned);
    let moved = entries
        .iter()
        .find_map(|entry| Some((find(&key(entry)?)?, entry["level"].as_f64()?)))
        .or_else(|| {
            let mix = params["mixId"].as_str().or_else(|| params["mixerID"].as_str())?;
            Some((find(mix)?, params["level"].as_f64()?))
        });
    let ((mix, at), level) = moved?;
    for (other, stood) in link.iter().filter(|(id, _)| *id != mix) {
        let level = (level * f64::from(stood / at)).clamp(0.0, 100.0);
        match entries.iter_mut().find(|entry| key(entry).is_some_and(|id| id == *other || same_bus(&id, other))) {
            Some(entry) => entry["level"] = json!(level),
            None => entries.push(json!({ "id": other, "level": level })),
        }
    }
    let mut spread = params.clone();
    spread["mixes"] = json!(entries);
    Some(spread)
}

fn same_bus(a: &str, b: &str) -> bool {
    wl3_bus(a).is_some_and(|bus| wl3_bus(b) == Some(bus))
}

fn virtual_changes(
    mut mix: crate::vdev_mixer::ChannelMix,
    params: &Value,
) -> Result<crate::vdev_mixer::ChannelMix, (i32, &'static str)> {
    let mut updated = false;
    let mut apply = |entry: &Value, target: Option<Bus>, follow: bool| {
        let gain = wl3_gain(entry)?;
        let mute = entry["isMuted"].as_bool();
        if gain.is_some() || mute.is_some() {
            let edit = |level: &mut Level| {
                if let Some(gain) = gain {
                    level.gain = gain;
                }
                if let Some(mute) = mute {
                    level.muted = mute;
                }
            };
            match target {
                Some(bus) if follow => mix.edit_level(bus, edit),
                Some(bus) => edit(&mut mix.levels[bus as usize]),
                None => mix.levels.iter_mut().for_each(edit),
            }
            updated = true;
        }
        Ok::<_, (i32, &'static str)>(())
    };
    if let Some(entries) = params["mixes"].as_array() {
        for entry in entries {
            let bus = entry["id"]
                .as_str()
                .or_else(|| entry["mixId"].as_str())
                .and_then(wl3_bus)
                .ok_or(BAD_PARAMS)?;
            if entry.get("isBypassed").is_some() {
                return Err(BAD_PARAMS);
            }
            apply(entry, Some(bus), false)?;
        }
    }
    let target = match params["mixId"].as_str().or_else(|| params["mixerID"].as_str()) {
        None => Some(Bus::Monitor),
        Some("com.elgato.mix.all") => None,
        Some(id) => Some(wl3_bus(id).ok_or(BAD_PARAMS)?),
    };
    apply(params, target, true)?;
    if let Some(bypass) = params["isBypassed"].as_bool() {
        mix.dsp.bypass = bypass;
        updated = true;
    }
    updated.then_some(mix).ok_or(BAD_PARAMS)
}

fn deck_output_id(output: &audio::AudioEndpoint) -> &str {
    if output.label == "Headphones (Elgato Wave:3)" { HEADPHONE_ENDPOINT } else { &output.id }
}

fn selected_outputs(levels: &audio::Levels, stream: Option<&str>) -> [String; 2] {
    let legacy_id = |id: &str| {
        levels
            .outputs
            .iter()
            .find(|output| output.matches(id))
            .map_or_else(|| id.to_owned(), |output| deck_output_id(output).to_owned())
    };
    [
        levels.selected_output.as_deref().map_or_else(String::new, legacy_id),
        stream.map_or_else(|| STREAM_ENDPOINT.to_owned(), legacy_id),
    ]
}

fn deck_microphone(report: &wave3::Report) -> Option<(&wave3::Report, &wave3::Settings)> {
    Some((report, report.settings.as_ref().ok()?))
}

impl super::Mixer {
    fn deck_input(&self, index: usize) -> (&str, bool) {
        let canonical = driver_mix::CHANNELS[index];
        let levels = self.audio_levels();
        let endpoint =
            levels.and_then(|levels| levels.wave_endpoints.get(index)).and_then(Option::as_ref);
        let name = self.config.strips[index]
            .alias
            .as_deref()
            .or_else(|| endpoint.map(crate::wave_endpoints::Endpoint::name))
            .unwrap_or(canonical);
        let available = endpoint.is_none_or(|endpoint| endpoint.visible)
            && levels.is_some_and(|levels| {
                levels
                    .sources
                    .iter()
                    .any(|source| source.name == canonical && source.error.is_none())
            });
        (name, available)
    }

    fn deck_gain_locked(&self) -> bool {
        self.audio_levels()
            .is_some_and(|levels| matches!(levels.gain_lock, audio::MonitorStatus::Active))
    }

    pub(super) fn serve_stream_deck(&mut self) -> Option<DeckLevels> {
        let mut before = None;
        for _ in 0..32 {
            let Some(call) = self.deck.as_ref().and_then(|deck| deck.requests.try_recv().ok())
            else {
                break;
            };
            if before.is_none() {
                let levels = self.config.deck_levels();
                before = Some(levels);
                self.deck_levels.get_or_insert(levels);
            }
            let result = match call.protocol {
                Protocol::WaveLink2 => self.deck_call(&call.method, &call.params),
                Protocol::WaveLink3 => self.wl3_call(&call.method, &call.params),
            };
            if let Some(deck) = &self.deck {
                deck.notify_levels(&mut self.deck_levels, self.config.deck_levels());
            }
            let _ = call.reply.send(result);
        }
        before
    }

    pub(super) fn notify_restored_mixes(&mut self) {
        self.deck_mixes = None;
        self.deck_virtual = None;
        if let Some(deck) = &self.deck {
            deck.notify_wl3(Wl3Topic::Mixes, "mixesChanged", json!({}));
            deck.notify_wl3(Wl3Topic::Channels, "channelsChanged", json!({}));
        }
    }

    pub(super) fn notify_stream_deck(&mut self) {
        let Some(deck) = &self.deck else { return };
        let wl2 = connected(&deck.notifications);
        let wl3 = connected(&deck.wl3_notifications);
        if wl3 {
            let outputs = || self.config.deck_mix_names();
            if self.deck_mixes.as_ref().is_none_or(|previous| {
                !previous.iter().map(|(id, name)| (id.as_str(), name.as_str())).eq(outputs())
            }) {
                if self.deck_mixes.is_some() {
                    deck.notify_wl3(Wl3Topic::Mixes, "mixesChanged", json!({}));
                    deck.notify_wl3(Wl3Topic::Channels, "channelsChanged", json!({}));
                }
                self.deck_mixes =
                    Some(outputs().map(|(id, name)| (id.to_owned(), name.to_owned())).collect());
            }
            let current = self.virtual_states().collect::<Vec<_>>();
            if self.deck_virtual.as_ref().is_some_and(|previous| previous != &current) {
                deck.notify_wl3(Wl3Topic::Channels, "channelsChanged", json!({}));
            }
            self.deck_virtual = Some(current);
        } else {
            self.deck_virtual = None;
            self.deck_mixes = None;
        }
        if !wl2 && !wl3 {
            self.deck_levels = None;
            if self.deck_inputs.take().is_some() {
                self.deck_meters = MeterState::new();
                self.deck_outputs = None;
                self.deck_mic = None;
            }
            return;
        }
        let inputs = std::array::from_fn(|index| {
            let (name, available) = self.deck_input(index);
            InputState {
                name: name.to_owned(),
                available,
                enabled: self.config.strips[index].effects_enabled,
                rack: self
                    .device
                    .as_ref()
                    .into_iter()
                    .flat_map(|report| &report.racks[index])
                    .map(|effect| (effect.id, effect.enabled))
                    .collect(),
                speech: index == 0 && self.config.speech_enabled,
            }
        });
        if self
            .deck_inputs
            .replace(inputs)
            .is_some_and(|previous| self.deck_inputs.as_ref() != Some(&previous))
        {
            deck.notify("inputsChanged", json!({}));
            deck.notify_wl3(Wl3Topic::Channels, "channelsChanged", json!({}));
        }
        deck.notify_levels(&mut self.deck_levels, self.config.deck_levels());
        if let Some(Ok(levels)) = &self.snapshot
            && self.deck_audition != levels.audition
        {
            self.deck_audition = levels.audition;
            let active_mix =
                if matches!(levels.audition, Bus::Stream) { DECK_STREAM } else { DECK_LOCAL };
            deck.notify("outputSwitched", json!({"value": active_mix}));
            deck.notify_wl3(
                Wl3Topic::Mixes,
                "mixChanged",
                json!({"id": active_mix, "isSelected": true}),
            );
        }
        if let Some(Ok(levels)) = &self.snapshot {
            if wl2 {
                self.deck_meters.update(deck, levels, &self.config);
            }
            let selected = selected_outputs(levels, self.config.stream_output.as_deref());
            let previous = self.deck_outputs.replace(selected);
            if let (Some(previous), Some(selected)) = (previous, &self.deck_outputs) {
                for (mix, (current, older)) in
                    [DECK_LOCAL, DECK_STREAM].into_iter().zip(selected.iter().zip(&previous))
                {
                    if current != older {
                        deck.notify(
                            "selectedOutputChanged",
                            json!({
                                "identifier": current, "mixerID": mix, "value": current,
                            }),
                        );
                        deck.notify_wl3(
                            Wl3Topic::OutputDevices,
                            "outputDeviceChanged",
                            json!({"id": current, "mixId": mix}),
                        );
                    }
                }
            }
        }
        if let Some(report) = &self.device
            && let Ok(settings) = &report.settings
        {
            let mic = MicState::new(report, settings, self.deck_gain_locked());
            if let Some(before) = self.deck_mic.replace(mic) {
                let mut any_mic_change = false;
                for (property, changed, value) in [
                    (MIC_GAIN, mic.gain != before.gain, json!(mic.gain())),
                    (MIC_MUTE, mic.muted != before.muted, json!(mic.muted)),
                    (MIC_GUARD, mic.clipguard != before.clipguard, json!(mic.clipguard)),
                    (MIC_LOW_CUT, mic.low_cut != before.low_cut, json!(mic.low_cut)),
                    (MIC_GAIN_LOCK, mic.gain_lock != before.gain_lock, json!(mic.gain_lock)),
                    (MIC_BALANCE, mic.pc_mix != before.pc_mix, json!(mic.balance())),
                    (
                        MIC_OUTPUT,
                        mic.headphone_raw != before.headphone_raw,
                        json!(wave3::legacy_headphone_volume(mic.headphone_raw)),
                    ),
                ] {
                    if changed {
                        any_mic_change = true;
                        deck.notify("microphoneConfigChanged", json!({
                            "identifier": settings.legacy_mic_id, "property": property, "value": value,
                        }));
                    }
                }
                if any_mic_change {
                    deck.notify_wl3(
                        Wl3Topic::InputDevices,
                        "inputDeviceChanged",
                        json!({
                            "id": settings.legacy_mic_id,
                            "isMuted": mic.muted,
                            "gain": mic.gain(),
                            "gainDb": settings.gain_db,
                            "isClipGuardOn": mic.clipguard,
                            "isLowCutOn": mic.low_cut,
                            "isGainLocked": mic.gain_lock,
                        }),
                    );
                }
            }
        }
    }

    fn deck_call(&mut self, method: &str, params: &Value) -> Result<Value, (i32, &'static str)> {
        let current = self.audio_levels();
        let mic = self.device.as_ref().and_then(deck_microphone);
        match method {
            "getApplicationInfo" => Ok(json!({
                "appID": "egwl", "appName": "Setsu Mix", "interfaceRevision": 7,
            })),
            "getSwitchState" => Ok(json!({"value": if self.config.audition_stream {
                DECK_STREAM
            } else {
                DECK_LOCAL
            }})),
            "switchOutput" => {
                let switch = self.config.toggle_audition();
                let _ = self.controls.send(audio::Control::Audition(switch));
                Ok(Value::Null)
            }
            "getInputConfigs" => {
                let inputs: Vec<_> = driver_mix::CHANNELS.iter().zip(&self.config.strips).enumerate().map(|(index, (&name, strip))| {
                    let (display_name, available) = self.deck_input(index);
                    let monitor = deck_level(strip.monitor);
                    let stream = deck_level(strip.stream);
                    let microphone = mic.filter(|_| name == "Mic In");
                    let mut filters: Vec<_> = self.device.as_ref().into_iter()
                        .flat_map(|report| &report.racks[index])
                        .map(|effect| json!({"filterID": effect.legacy_id.clone().unwrap_or_else(|| effect.id.to_string()), "name": effect.name, "isActive": effect.enabled, "pluginID": effect.name}))
                        .collect();
                    if microphone.is_some() {
                        filters.insert(0, json!({"filterID": SPEECH_FILTER_ID, "name": "Speech enhancement", "isActive": self.config.speech_enabled, "pluginID": SPEECH_FILTER_ID}));
                    }
                    json!({
                        "identifier": deck_id(name),
                        "name": display_name,
                        "inputType": if microphone.is_some() { 1 } else { 0 },
                        "isWaveMicInput": microphone.is_some(),
                        "isAvailable": available,
                        "inputs": microphone.map_or_else(|| json!([]), |(_, settings)| json!([{"identifier": settings.legacy_mic_id, "inputType": 1}])),
                        "filters": filters, "bgColor": "#1e4b46",
                        "localMixer": [monitor[0], monitor[1], !strip.effects_enabled[Bus::Monitor as usize]],
                        "streamMixer": [stream[0], stream[1], !strip.effects_enabled[Bus::Stream as usize]],
                    })
                }).collect();
                Ok(json!(inputs))
            }
            "getOutputConfig" => Ok(json!({
                "localMixer": deck_level(self.config.masters[Bus::Monitor as usize]),
                "streamMixer": deck_level(self.config.masters[Bus::Stream as usize]),
            })),
            "setFilterBypass" => {
                let channel =
                    params["identifier"].as_str().and_then(input_channel).ok_or(BAD_PARAMS)?;
                let enabled = !params["value"].as_bool().ok_or(BAD_PARAMS)?;
                let bus = match params["mixerID"].as_str() {
                    Some(DECK_LOCAL) => Bus::Monitor,
                    Some(DECK_STREAM) => Bus::Stream,
                    _ => return Err(BAD_PARAMS),
                };
                self.config.strips[channel].effects_enabled[bus as usize] = enabled;
                let _ = self.hardware.send(wave3::Control::EffectsEnabled(bus, channel, enabled));
                Ok(Value::Null)
            }
            "setFilter" => {
                let channel =
                    params["identifier"].as_str().and_then(input_channel).ok_or(BAD_PARAMS)?;
                let enabled = params["value"].as_bool().ok_or(BAD_PARAMS)?;
                let id = params["filterID"].as_str().ok_or(BAD_PARAMS)?;
                if channel == 0 && matches!(id, SPEECH_FILTER_ID | "openwave-speech-enhancement") {
                    self.config.speech_enabled = enabled;
                    apply_speech(&self.hardware, &self.config);
                } else {
                    let id = self
                        .device
                        .as_ref()
                        .and_then(|report| {
                            report.racks[channel].iter().find(|effect| {
                                effect.legacy_id.as_deref() == Some(id)
                                    || id.parse::<u64>() == Ok(effect.id)
                            })
                        })
                        .map(|effect| effect.id)
                        .ok_or(BAD_PARAMS)?;
                    let _ = self
                        .hardware
                        .send(wave3::Control::Rack(channel, RackCommand::SetEnabled(id, enabled)));
                }
                Ok(Value::Null)
            }
            "getMicrophoneConfig" => Ok(mic.map_or_else(
                || json!([]),
                |(report, settings)| {
                    let mic = MicState::new(report, settings, self.deck_gain_locked());
                    let gain_lookup: Vec<_> = (0..=settings.model().gain_limit() as u32)
                        .map(|db| {
                            [
                                f64::from(db) / f64::from(settings.model().gain_limit()),
                                f64::from(db),
                            ]
                        })
                        .collect();
                    let headphone_lookup: Vec<_> = (0..=HEADPHONE_STEPS)
                        .map(|step| {
                            [headphone_volume(step), f64::from(step) - f64::from(HEADPHONE_STEPS)]
                        })
                        .collect();
                    json!([{
                        "identifier": settings.legacy_mic_id,
                        "deviceType": 1,
                        "gain": mic.gain(),
                        "gainLookup": gain_lookup,
                        "isLowCutOn": mic.low_cut,
                        "isClipGuardOn": mic.clipguard,
                        "isMicMuted": mic.muted,
                        "isGainLocked": mic.gain_lock,
                        "balance": mic.balance(),
                        "outputVolume": wave3::legacy_headphone_volume(mic.headphone_raw),
                        "outputVolumeLookup": headphone_lookup,
                    }])
                },
            )),
            "setMicrophoneConfig" => {
                let (_, settings) = mic.ok_or((-32000, "The Wave:3 is unavailable"))?;
                if params["identifier"].as_str() != Some(&settings.legacy_mic_id) {
                    return Err(BAD_PARAMS);
                }
                let boolean = params["boolValue"]
                    .as_bool()
                    .or_else(|| params["value"].as_bool())
                    .or_else(|| match params["value"].as_u64() {
                        Some(0) => Some(false),
                        Some(1) => Some(true),
                        _ => None,
                    });
                if matches!(params["property"].as_str(), Some("isGainLocked" | MIC_GAIN_LOCK)) {
                    let locked = boolean.ok_or(BAD_PARAMS)?;
                    self.config.gain_lock = locked;
                    self.controls
                        .send(audio::Control::GainLock(locked))
                        .map_err(|_| (-32000, "Windows microphone controls are unavailable"))?;
                    return Ok(Value::Null);
                }
                let change = match params["property"].as_str() {
                    Some("gain" | MIC_GAIN) => params["value"]
                        .as_f64()
                        .filter(|value| (0.0..=1.0).contains(value))
                        .map(|value| {
                            wave3::Control::Gain(
                                (value * f64::from(settings.model().gain_limit())) as f32,
                            )
                        }),
                    Some("outputVolume" | MIC_OUTPUT) => params["value"]
                        .as_f64()
                        .and_then(wave3::legacy_headphone_db)
                        .map(wave3::Control::Headphones),
                    Some("balance" | MIC_BALANCE) => {
                        let scale = if params["property"].as_str() == Some("balance") {
                            100.0
                        } else {
                            1.0
                        };
                        params["value"].as_f64().filter(|value| (0.0..=scale).contains(value)).map(
                            |value| {
                                wave3::Control::PcMix(((1.0 - value / scale) * 100.0).round() as u8)
                            },
                        )
                    }
                    Some("isMicMuted" | MIC_MUTE) => boolean.map(wave3::Control::Mute),
                    Some("isClipGuardOn" | MIC_GUARD) => boolean.map(wave3::Control::Clipguard),
                    Some("isLowCutOn" | MIC_LOW_CUT) => boolean.map(|enabled| {
                        self.config.low_cut = enabled;
                        wave3::Control::LowCut(enabled, self.config.low_cut_80)
                    }),
                    _ => None,
                }
                .ok_or(BAD_PARAMS)?;
                self.hardware.send(change).map_err(|_| (-32000, "The Wave:3 is disconnected"))?;
                Ok(Value::Null)
            }
            "getOutputs" => {
                let mut local =
                    vec![json!({"identifier": audio::WINDOWS_DEFAULT, "name": "Windows default"})];
                let mut stream =
                    vec![json!({"identifier": STREAM_ENDPOINT, "name": "Stream Output"})];
                let mut selected = [String::new(), STREAM_ENDPOINT.to_owned()];
                if let Some(levels) = current {
                    for output in &*levels.outputs {
                        let option =
                            json!({"identifier": deck_output_id(output), "name": output.label});
                        local.push(option.clone());
                        stream.push(option);
                    }
                    selected = selected_outputs(levels, self.config.stream_output.as_deref());
                }
                Ok(json!({
                    "outputs": {"localMixer": local, "streamMixer": stream},
                    "selectedOutput": {"localMixer": selected[0], "streamMixer": selected[1]},
                }))
            }
            "setSelectedOutput" => {
                let id = params["identifier"].as_str().ok_or(BAD_PARAMS)?;
                let physical = current.and_then(|levels| {
                    levels
                        .outputs
                        .iter()
                        .find(|output| deck_output_id(output) == id || output.id == id)
                });
                match params["mixerID"].as_str() {
                    // nowhere, monitor_output stays so it can go back there
                    Some(DECK_LOCAL) if matches!(id, "" | "off") => {
                        self.config.listen = false;
                        self.apply_monitor_request();
                    }
                    Some(DECK_LOCAL) => {
                        let target = if id == audio::WINDOWS_DEFAULT {
                            audio::WINDOWS_DEFAULT.to_owned()
                        } else {
                            physical.ok_or(BAD_PARAMS)?.id.clone()
                        };
                        self.config.monitor_output = Some(target.clone());
                        let _ = self.controls.send(audio::Control::Output(target));
                        self.config.listen = true;
                        self.apply_monitor_request();
                    }
                    Some(DECK_STREAM) => {
                        let output = if id == STREAM_ENDPOINT {
                            None
                        } else {
                            Some(physical.ok_or(BAD_PARAMS)?.id.clone())
                        };
                        self.select_stream_output(output);
                        self.virtual_requested[Bus::Stream as usize] = true;
                        let _ = self.hardware.send(wave3::Control::Mix(Bus::Stream, true));
                    }
                    _ => return Err(BAD_PARAMS),
                }
                Ok(Value::Null)
            }
            "setInputConfig" | "setOutputConfig" => {
                let field = match params["property"].as_str() {
                    Some("Volume" | "Output Level") => params["value"]
                        .as_f64()
                        .filter(|value| (0.0..=100.0).contains(value))
                        .map(|value| LevelChange::Gain(crate::level::gain_at((value / 100.0) as f32))),
                    Some("Mute" | "Output Mute") => {
                        params["value"].as_bool().map(LevelChange::Mute)
                    }
                    _ => None,
                }
                .ok_or(BAD_PARAMS)?;
                let channel = if method == "setInputConfig" {
                    Some(params["identifier"].as_str().and_then(input_channel).ok_or(BAD_PARAMS)?)
                } else {
                    None
                };
                let mix = match params["mixerID"].as_str() {
                    Some(DECK_LOCAL) => Bus::Monitor,
                    Some(DECK_STREAM) => Bus::Stream,
                    Some("com.elgato.mix.all") if matches!(field, LevelChange::Mute(_)) => {
                        Bus::Monitor
                    }
                    _ => return Err(BAD_PARAMS),
                };
                let linked = params["forceLink"].as_bool() == Some(true)
                    || params["mixerID"].as_str() == Some("com.elgato.mix.all")
                    || channel.is_some_and(|index| self.config.strips[index].link_faders);
                self.apply_deck_change(Some(mix), channel, field, linked);
                Ok(Value::Null)
            }
            _ => Err((-32601, "Method not implemented")),
        }
    }

    fn virtual_states(&self) -> impl Iterator<Item = VirtualState> + '_ {
        self.config
            .virtual_mixer
            .devices
            .iter()
            .filter(|d| d.spec.direction == openwave::vdev::VirtualDirection::Input)
            .map(|d| {
                let id = &d.spec.id;
                let mix = self.config.virtual_channel_mix.get(id).cloned().unwrap_or_default();
                VirtualState {
                    id: id.clone(),
                    name: d.spec.name.clone(),
                    available: self
                        .virtual_graph
                        .as_ref()
                        .is_some_and(|graph| graph.pcm.iter().any(|(key, _)| key == id)),
                    own: self.source_volume(id),
                    levels: mix.levels,
                    bypass: mix.dsp.bypass,
                }
            })
    }

    fn with_custom_sends(&self, mut channel: Value, input: &str) -> Value {
        let config = &self.config.virtual_mixer;
        if let Some(mixes) = channel["mixes"].as_array_mut() {
            for output in config.custom_outputs() {
                let id = &output.spec.id;
                if let Some(level) = config.custom_level(id, input) {
                    mixes.push(json!({"id":id, "level": level.percent(), "isMuted": level.muted}));
                }
            }
        }
        channel
    }

    pub(super) fn notify_custom_level(&self, output: &str, input: &str, level: Level) {
        let Some(deck) = &self.deck else { return };
        let mut params =
            json!({"id":output,"level": level.percent(), "isMuted": level.muted});
        if input.is_empty() {
            deck.notify_wl3(Wl3Topic::Mixes, "mixChanged", params);
        } else {
            params["id"] = json!(deck_id(input));
            params["mixId"] = json!(output);
            deck.notify_wl3(Wl3Topic::Channels, "channelChanged", params);
        }
    }

    fn set_base_channel(&mut self, params: &Value) -> Result<Value, (i32, &'static str)> {
        let id =
            params["id"].as_str().or_else(|| params["identifier"].as_str()).ok_or(BAD_PARAMS)?;
        if self.virtual_states().any(|state| state.id == id) {
            let mix = self.config.virtual_channel_mix.get(id).cloned().unwrap_or_default();
            let next = virtual_changes(mix, params)?;
            crate::edit_virtual_channel(self, id, |mix| *mix = next);
            return self
                .virtual_states()
                .find(|state| state.id == id)
                .map(|state| state.json())
                .ok_or(BAD_PARAMS);
        }
        let channel = input_channel(id).ok_or(BAD_PARAMS)?;
        let mut updated = false;
        if let Some(mixes) = params["mixes"].as_array() {
            for entry in mixes {
                let bus = entry["id"]
                    .as_str()
                    .or_else(|| entry["mixId"].as_str())
                    .and_then(wl3_bus)
                    .ok_or(BAD_PARAMS)?;
                if let Some(gain) = wl3_gain(entry)? {
                    self.update_deck_level(bus, Some(channel), LevelChange::Gain(gain));
                    updated = true;
                }
                if let Some(muted) = entry["isMuted"].as_bool() {
                    self.update_deck_level(bus, Some(channel), LevelChange::Mute(muted));
                    updated = true;
                }
                if let Some(bypassed) = entry["isBypassed"].as_bool() {
                    let enabled = !bypassed;
                    self.config.strips[channel].effects_enabled[bus as usize] = enabled;
                    let _ =
                        self.hardware.send(wave3::Control::EffectsEnabled(bus, channel, enabled));
                    updated = true;
                }
            }
        }
        let target = match params["mixId"].as_str().or_else(|| params["mixerID"].as_str()) {
            None => Some(Bus::Monitor),
            Some("com.elgato.mix.all") => None,
            Some(id) => Some(wl3_bus(id).ok_or(BAD_PARAMS)?),
        };
        let linked = self.config.strips[channel].link_faders;
        if let Some(gain) = wl3_gain(params)? {
            self.apply_deck_change(target, Some(channel), LevelChange::Gain(gain), linked);
            updated = true;
        }
        if let Some(muted) = params["isMuted"].as_bool() {
            self.apply_deck_change(target, Some(channel), LevelChange::Mute(muted), linked);
            updated = true;
        }
        if !updated {
            return Err(BAD_PARAMS);
        }
        Ok(self.wl3_channel_json(channel))
    }

    fn set_wl3_channel(&mut self, params: &Value) -> Result<Value, (i32, &'static str)> {
        let id =
            params["id"].as_str().or_else(|| params["identifier"].as_str()).ok_or(BAD_PARAMS)?;
        let canonical = input_channel(id).map(|i| driver_mix::CHANNELS[i]);
        if canonical.is_none() && !self.virtual_states().any(|state| state.id == id) {
            return Err(BAD_PARAMS);
        }
        let input = canonical.unwrap_or(id);
        let mut own = None;
        if canonical.is_none() {
            let (rest, volume) = crate::source_volumes::for_source(params);
            if let Some(gain) = wl3_gain(&volume)? {
                self.edit_source_volume(id, |own| own.gain = gain);
            }
            if let Some(muted) = volume["isMuted"].as_bool() {
                self.edit_source_volume(id, |own| own.muted = muted);
            }
            if volume.as_object().is_some_and(|fields| !fields.is_empty())
                && crate::source_volumes::is_empty(&rest)
            {
                let channel = self.virtual_states().find(|state| state.id == id).ok_or(BAD_PARAMS)?.json();
                return Ok(self.with_custom_sends(channel, input));
            }
            own = Some(rest);
        }
        let params = own.as_ref().unwrap_or(params);
        // in here and not in the page, so a stream deck dial keeps them together too
        let look = self.config.looks.get(&deck_id(input));
        let custom = || self.config.virtual_mixer.custom_outputs().map(|o| o.spec.id.as_str());
        let spread = if look.is_some_and(|look| look.linked) {
            Some(one_level(params, [DECK_LOCAL, DECK_STREAM].into_iter().chain(custom())))
        } else {
            let there = |id: &str| [DECK_LOCAL, DECK_STREAM].contains(&id) || custom().any(|mix| mix == id);
            look.and_then(|look| tied_levels(params, &look.link, there))
        };
        let params = spread.as_ref().unwrap_or(params);
        let mut ordinary = params.clone();
        let mut updates = Vec::new();
        if let Some(entries) = ordinary["mixes"].as_array_mut() {
            let mut retained = Vec::new();
            for entry in std::mem::take(entries) {
                let key =
                    entry["id"].as_str().or_else(|| entry["mixId"].as_str()).ok_or(BAD_PARAMS)?;
                if let Some(level) = self.config.virtual_mixer.custom_level(key, input) {
                    updates.push((key.to_owned(), changed_level(level, &entry)?));
                } else {
                    retained.push(entry);
                }
            }
            *entries = retained;
        }
        if let Some(key) = params["mixId"].as_str().or_else(|| params["mixerID"].as_str())
            && let Some(level) = self.config.virtual_mixer.custom_level(key, input)
        {
            updates.push((key.to_owned(), changed_level(level, params)?));
            for field in ["mixId", "mixerID", "level", "isMuted"] {
                ordinary.as_object_mut().unwrap().remove(field);
            }
        }
        let channel = if updates.is_empty()
            || ordinary.get("level").is_some()
            || ordinary.get("isMuted").is_some()
            || ordinary.get("isBypassed").is_some()
            || ordinary["mixes"].as_array().is_some_and(|a| !a.is_empty())
        {
            self.set_base_channel(&ordinary)?
        } else if let Some(index) = input_channel(id) {
            self.wl3_channel_json(index)
        } else {
            self.virtual_states().find(|state| state.id == id).ok_or(BAD_PARAMS)?.json()
        };
        for (output, level) in updates {
            self.set_custom_level(&output, input, level);
        }
        Ok(self.with_custom_sends(channel, input))
    }

    fn wl3_channel_json(&self, index: usize) -> Value {
        let canonical = driver_mix::CHANNELS[index];
        let strip = &self.config.strips[index];
        let (display_name, available) = self.deck_input(index);
        let monitor_level = strip.monitor.percent();
        let stream_level = strip.stream.percent();
        json!({
            "id": deck_id(canonical),
            "name": display_name,
            "type": if index == 0 { "microphone" } else { "virtual" },
            "isAvailable": available,
            "level": monitor_level,
            "isMuted": strip.monitor.muted,
            // isMuted is its send into my mix, this is the mic itself
            "micMuted": strip.mic.muted,
            "mixes": [
                {
                    "id": DECK_LOCAL,
                    "level": monitor_level,
                    "isMuted": strip.monitor.muted,
                    "isBypassed": !strip.effects_enabled[Bus::Monitor as usize],
                },
                {
                    "id": DECK_STREAM,
                    "level": stream_level,
                    "isMuted": strip.stream.muted,
                    "isBypassed": !strip.effects_enabled[Bus::Stream as usize],
                },
            ],
        })
    }

    fn wl3_mix_json(&self, bus: Bus) -> Value {
        let bus = if bus == Bus::Stream { Bus::Stream } else { Bus::Monitor };
        let (id, name) = self.config.deck_mix(bus);
        let master = self.config.masters[bus as usize];
        json!({
            "id": id,
            "name": name,
            "level": master.percent(),
            "isMuted": master.muted,
            "isSelected": self.config.audition() == bus,
        })
    }

    fn wl3_call(&mut self, method: &str, params: &Value) -> Result<Value, (i32, &'static str)> {
        let current = self.audio_levels();
        let mic = self.device.as_ref().and_then(deck_microphone);
        match method {
            "getApplicationInfo" => Ok(wl3_application_info()),
            "setSubscription" => Ok(json!({})),
            "getChannels" => {
                let channels: Vec<_> = (0..driver_mix::CHANNELS.len())
                    .map(|index| {
                        self.with_custom_sends(
                            self.wl3_channel_json(index),
                            driver_mix::CHANNELS[index],
                        )
                    })
                    .chain(
                        self.virtual_states()
                            .map(|state| self.with_custom_sends(state.json(), &state.id)),
                    )
                    .collect();
                Ok(json!({ "channels": channels }))
            }
            "setChannel" => self.set_wl3_channel(params),
            "getMixes" => {
                let mut mixes = vec![self.wl3_mix_json(Bus::Monitor)];
                if !self.config.virtual_mixer.without_stream() {
                    mixes.push(self.wl3_mix_json(Bus::Stream));
                }
                for output in self.config.virtual_mixer.custom_outputs() {
                    let spec = &output.spec;
                    mixes.push(custom_mix_json(
                        &spec.id,
                        &spec.name,
                        output.master.unwrap().sanitize(),
                    ));
                }
                Ok(json!({"mixes":mixes}))
            }
            "setMix" => {
                let id = params["id"]
                    .as_str()
                    .or_else(|| params["mixId"].as_str())
                    .or_else(|| params["mixerID"].as_str())
                    .ok_or(BAD_PARAMS)?;
                if let Some(level) = self.config.virtual_mixer.custom_level(id, "") {
                    if params["isSelected"].as_bool() == Some(true) {
                        return Err(BAD_PARAMS);
                    }
                    let level = changed_level(level, params)?;
                    self.set_custom_level(id, "", level);
                    let endpoint = self
                        .config
                        .virtual_mixer
                        .custom_outputs()
                        .find(|d| d.spec.id == id)
                        .ok_or(BAD_PARAMS)?;
                    return Ok(custom_mix_json(id, &endpoint.spec.name, level));
                }
                let bus = wl3_bus(id).ok_or(BAD_PARAMS)?;
                let mut updated = false;
                if let Some(gain) = wl3_gain(params)? {
                    self.update_deck_level(bus, None, LevelChange::Gain(gain));
                    updated = true;
                }
                if let Some(muted) = params["isMuted"].as_bool() {
                    self.update_deck_level(bus, None, LevelChange::Mute(muted));
                    updated = true;
                }
                if params["isSelected"].as_bool() == Some(true) {
                    self.config.audition_stream = bus == Bus::Stream;
                    let _ = self.controls.send(audio::Control::Audition(bus));
                    updated = true;
                }
                if !updated {
                    return Err(BAD_PARAMS);
                }
                Ok(self.wl3_mix_json(bus))
            }
            "getInputDevices" => {
                let devices = mic.map_or_else(Vec::new, |(report, settings)| {
                    let mic_state = MicState::new(report, settings, self.deck_gain_locked());
                    vec![json!({
                        "id": settings.legacy_mic_id,
                        "name": settings.model().display_name(),
                        "isMuted": mic_state.muted,
                        "gain": mic_state.gain(),
                        "gainDb": settings.gain_db,
                        "isClipGuardOn": mic_state.clipguard,
                        "isLowCutOn": mic_state.low_cut,
                        "isGainLocked": mic_state.gain_lock,
                        "supportsHardwareControls": settings.supports_wave3_uac_controls() || settings.model().control_bytes().is_some() || settings.wave_fx.is_some(),
                    })]
                });
                Ok(json!({ "inputDevices": devices }))
            }
            "setInputDevice" => {
                let (_, settings) = mic.ok_or((-32000, "No input device is available"))?;
                if let Some(id) = params["id"].as_str().or_else(|| params["identifier"].as_str())
                    && id != settings.legacy_mic_id
                    && !id.eq_ignore_ascii_case(&settings.instance_id)
                {
                    return Err(BAD_PARAMS);
                }
                let mut updated = false;
                if let Some(muted) = params["isMuted"].as_bool() {
                    self.hardware
                        .send(wave3::Control::Mute(muted))
                        .map_err(|_| (-32000, "The Wave device is disconnected"))?;
                    updated = true;
                }
                if let Some(gain) = params["gain"].as_f64() {
                    let db = if (0.0..=1.0).contains(&gain) {
                        (gain * f64::from(settings.model().gain_limit())) as f32
                    } else if (0.0..=f64::from(settings.model().gain_limit())).contains(&gain) {
                        gain as f32
                    } else {
                        return Err(BAD_PARAMS);
                    };
                    self.hardware
                        .send(wave3::Control::Gain(db))
                        .map_err(|_| (-32000, "The Wave device is disconnected"))?;
                    updated = true;
                }
                if let Some(gain_db) = params["gainDb"].as_f64() {
                    if !(0.0..=f64::from(settings.model().gain_limit())).contains(&gain_db) {
                        return Err(BAD_PARAMS);
                    }
                    self.hardware
                        .send(wave3::Control::Gain(gain_db as f32))
                        .map_err(|_| (-32000, "The Wave device is disconnected"))?;
                    updated = true;
                }
                if let Some(clipguard) = params["isClipGuardOn"].as_bool() {
                    self.hardware
                        .send(wave3::Control::Clipguard(clipguard))
                        .map_err(|_| (-32000, "The Wave device is disconnected"))?;
                    updated = true;
                }
                if let Some(low_cut) = params["isLowCutOn"].as_bool() {
                    self.config.low_cut = low_cut;
                    self.hardware
                        .send(wave3::Control::LowCut(low_cut, self.config.low_cut_80))
                        .map_err(|_| (-32000, "The Wave device is disconnected"))?;
                    updated = true;
                }
                if let Some(locked) = params["isGainLocked"].as_bool() {
                    self.config.gain_lock = locked;
                    self.controls
                        .send(audio::Control::GainLock(locked))
                        .map_err(|_| (-32000, "Windows microphone controls are unavailable"))?;
                    updated = true;
                }
                if !updated {
                    return Err(BAD_PARAMS);
                }
                Ok(json!({ "id": settings.legacy_mic_id }))
            }
            "setOutputDevice" => {
                let id = params["id"]
                    .as_str()
                    .or_else(|| params["outputDeviceId"].as_str())
                    .ok_or(BAD_PARAMS)?;
                let bus = params["mixId"].as_str().unwrap_or(DECK_LOCAL);
                // custom mixes play to a device of their own or only feed their virtual device
                if self.config.virtual_mixer.custom_outputs().any(|d| d.spec.id == bus) {
                    let device = match id {
                        "" | "off" => None,
                        id => Some(
                            current
                                .and_then(|l| {
                                    l.outputs.iter().find(|o| deck_output_id(o) == id || o.id == id)
                                })
                                .ok_or(BAD_PARAMS)?
                                .id
                                .clone(),
                        ),
                    };
                    let bus = bus.to_owned();
                    self.set_custom_playback(&bus, device);
                    return Ok(json!({"id": id, "mixId": bus}));
                }
                let mixer = match wl3_bus(bus).ok_or(BAD_PARAMS)? {
                    Bus::Stream => DECK_STREAM,
                    _ => DECK_LOCAL,
                };
                self.deck_call("setSelectedOutput", &json!({"identifier":id,"mixerID":mixer}))?;
                Ok(json!({"id":id, "mixId":mixer}))
            }
            "getOutputDevices" => {
                let mut selected = [String::new(), STREAM_ENDPOINT.to_owned()];
                let mut devices = vec![json!({
                    "id": audio::WINDOWS_DEFAULT,
                    "name": "Windows default",
                    "isSelected": false,
                })];
                if let Some(levels) = current {
                    selected = selected_outputs(levels, self.config.stream_output.as_deref());
                    if selected[0].is_empty() || selected[0] == audio::WINDOWS_DEFAULT {
                        devices[0]["isSelected"] = json!(true);
                    }
                    for output in &*levels.outputs {
                        let id = deck_output_id(output);
                        devices.push(json!({
                            "id": id,
                            "name": output.label,
                            "isSelected": selected[0] == id || selected[0] == output.id,
                        }));
                    }
                }
                let mut chosen = json!({ "local": if self.config.listen { &selected[0] } else { "" }, "stream": selected[1] });
                for output in self.config.virtual_mixer.custom_outputs() {
                    chosen[&output.spec.id] = json!(output.playback.as_deref().unwrap_or_default());
                }
                Ok(json!({ "outputDevices": devices, "selectedOutput": chosen }))
            }
            _ => Err((-32601, "Method not implemented")),
        }
    }

    // setsu's own deck plugin uses the control socket with the same wl3 shapes, so it and elgato's
    // plugin share one implementation and see each other's changes
    pub(crate) fn control_deck(
        &mut self,
        method: &str,
        params: &Value,
    ) -> Result<Value, (i32, &'static str)> {
        if !matches!(
            method,
            "getChannels"
                | "getMixes"
                | "setChannel"
                | "setMix"
                | "getInputDevices"
                | "setInputDevice"
                | "getOutputDevices"
                | "setOutputDevice"
        ) {
            return Err((-32601, "Method not implemented"));
        }
        let before = self.config.deck_levels();
        self.deck_levels.get_or_insert(before);
        let result = self.wl3_call(method, params);
        if let Some(deck) = &self.deck {
            deck.notify_levels(&mut self.deck_levels, self.config.deck_levels());
        }
        result
    }

    pub(crate) fn deck_model(&mut self) -> Value {
        let mut get = |method| self.wl3_call(method, &Value::Null).unwrap_or(Value::Null);
        let channels = get("getChannels");
        let mixes = get("getMixes");
        let outputs = get("getOutputDevices");
        json!({
            "channels": channels["channels"],
            "mixes": mixes["mixes"],
            "outputs": outputs["outputDevices"],
            "selectedOutput": outputs["selectedOutput"],
            "effects": self.deck_effects(),
            "micMuted": self.mic_muted(),
        })
    }

    // virtual channel racks only, mic effects are edited on the mic page
    fn deck_effects(&self) -> Value {
        let mut out = serde_json::Map::new();
        for state in self.virtual_states() {
            let list: Vec<Value> = match self.virtual_hosts.get(&state.id).filter(|h| !h.info.is_empty()) {
                Some(host) => host
                    .info
                    .iter()
                    .map(|e| json!({ "id": e.id.to_string(), "name": e.name, "enabled": e.enabled }))
                    .collect(),
                None => self
                    .config
                    .virtual_racks
                    .get(&state.id)
                    .into_iter()
                    .flatten()
                    .map(|e| json!({ "id": e.id.to_string(), "name": e.label(), "enabled": e.enabled }))
                    .collect(),
            };
            if !list.is_empty() {
                out.insert(state.id, json!(list));
            }
        }
        Value::Object(out)
    }

    // ids go out as strings, u64 does not survive javascript
    pub(crate) fn set_deck_effect(
        &mut self,
        channel: &str,
        effect: &str,
        enabled: bool,
    ) -> Result<(), String> {
        let id: u64 = effect.parse().map_err(|_| "bad effect id")?;
        if !self.virtual_states().any(|s| s.id == channel) {
            return Err("Effects change live on virtual channels only".into());
        }
        self.virtual_rack(channel, crate::plugins::RackCommand::SetEnabled(id, enabled))?;
        if let Some(saved) = self.config.virtual_racks.get_mut(channel)
            && let Some(e) = saved.iter_mut().find(|e| e.id == id)
        {
            e.enabled = enabled;
        }
        Ok(())
    }

    fn apply_deck_change(
        &mut self,
        target: Option<Bus>,
        channel: Option<usize>,
        change: LevelChange,
        linked: bool,
    ) {
        let Some(bus) = target else {
            self.update_deck_level(Bus::Monitor, channel, change);
            self.update_deck_level(Bus::Stream, channel, change);
            return;
        };
        let previous = *self.deck_level(bus, channel);
        self.update_deck_level(bus, channel, change);
        if linked {
            let other = if bus == Bus::Monitor { Bus::Stream } else { Bus::Monitor };
            let follow = match change {
                LevelChange::Gain(gain) => LevelChange::Gain(
                    self.deck_level(other, channel).follow(previous, Level { gain, ..previous }).gain,
                ),
                LevelChange::Mute(_) => change,
            };
            self.update_deck_level(other, channel, follow);
        }
    }

    fn deck_level(&mut self, bus: Bus, channel: Option<usize>) -> &mut Level {
        if let Some(channel) = channel {
            let strip = &mut self.config.strips[channel];
            if bus == Bus::Monitor { &mut strip.monitor } else { &mut strip.stream }
        } else {
            &mut self.config.masters[bus as usize]
        }
    }

    fn update_deck_level(&mut self, bus: Bus, channel: Option<usize>, change: LevelChange) {
        let level = self.deck_level(bus, channel);
        match change {
            LevelChange::Gain(gain) => level.gain = gain.clamp(0.0, 1.0),
            LevelChange::Mute(mute) => level.muted = mute,
        }
        let level = *level;
        if let Some(channel) = channel {
            apply_channel_level(&self.controls, &self.hardware, bus, channel, level);
        } else {
            self.apply_master(bus);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_mixes_keep_their_protocol_ids_across_backups() {
        let mut config = crate::config::MixerConfig::default();
        assert_eq!(config.deck_mix(Bus::Monitor), (DECK_LOCAL, "My Mix"));
        assert_eq!(config.deck_mix(Bus::Stream), (DECK_STREAM, "Stream Mix"));
        config.rename_mix(Bus::Stream, "  Broadcast  ");
        config.rename_mix(Bus::Monitor, "Headphones");
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("names.setsumix");
        crate::config::save_backup(&file, &config, None).unwrap();
        let (mut restored, _) = crate::config::open_backup(&file).unwrap();
        assert_eq!(
            restored.deck_mix_names().collect::<Vec<_>>(),
            [(DECK_LOCAL, "Headphones"), (DECK_STREAM, "Broadcast")]
        );
        restored.rename_mix(Bus::Monitor, "  ");
        restored.rename_mix(Bus::Stream, "Stream");
        assert_eq!(restored.mix_names, [None, None]);
    }

    #[test]
    fn immediate_level_feedback_is_not_repeated_by_the_next_tick() {
        let bridge = Bridge::open().unwrap();
        let active = Arc::new(unsafe { Owned::new(WSACreateEvent().unwrap()) });
        let (updates, received) = mpsc::sync_channel(4);
        bridge.notifications.lock().unwrap().push(Subscriber {
            active: Arc::downgrade(&active),
            subscription: None,
            updates,
        });
        let mut config = crate::config::MixerConfig::default();
        let mut last = Some(config.deck_levels());
        config.strips[1].monitor = Level { gain: 0.37, muted: true };
        bridge.notify_levels(&mut last, config.deck_levels());
        for method in ["inputVolumeChanged", "inputMuteChanged"] {
            let message = received.try_recv().unwrap();
            let update: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(update["method"], method);
            assert_eq!(update["params"]["mixerID"], DECK_LOCAL);
        }
        bridge.notify_levels(&mut last, config.deck_levels());
        assert!(received.try_recv().is_err());
    }

    #[test]
    fn dropping_idle_bridge_releases_both_listeners_and_watcher() {
        let bridge = Bridge::open().unwrap();
        assert!(bridge.wl3_port.is_some());
        let clients = Arc::downgrade(&bridge.notifications);
        let wl3 = Arc::downgrade(&bridge.wl3_notifications);
        drop(bridge);
        let start = Instant::now();
        while clients.strong_count() + wl3.strong_count() > 0 {
            assert!(start.elapsed() < Duration::from_secs(2));
            thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn both_protocols_reject_invalid_rpc_before_forwarding() {
        let (commands, requests) = mpsc::sync_channel(1);
        let subscription = Mutex::new(Wl3Subscription::default());
        for sub in [None, Some(&subscription)] {
            for (data, code) in [("{", -32700), ("{}", -32600)] {
                let result = dispatch(data, &commands, sub);
                assert_eq!(result["error"]["code"], code);
                assert_eq!(result["id"], Value::Null);
            }
        }
        assert!(requests.try_recv().is_err());
    }

    #[test]
    fn headphone_volume_matches_wave_link_lookup() {
        assert_eq!(headphone_volume(0), 0.0);
        assert_eq!(headphone_volume(47), 0.7849);
        assert_eq!(headphone_volume(59), 0.9853);
        assert_eq!(headphone_volume(60), 1.0);
    }

    #[test]
    fn burst_is_ordered_and_shutdown_wakes_an_idle_socket() {
        let bridge = Bridge::open().unwrap();
        let port = bridge.wl3_port.unwrap();
        let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let (mut client, _) =
            tungstenite::client(format!("ws://127.0.0.1:{port}"), stream).unwrap();
        client.send(Message::Ping(Default::default())).unwrap();
        assert!(matches!(client.read().unwrap(), Message::Pong(_)));
        for value in 0..64 {
            broadcast(&bridge.wl3_notifications, None, "volume", json!(value));
        }
        for value in 0..64 {
            let message = client.read().unwrap();
            let update: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
            assert_eq!(update["params"], value);
        }
        drop(bridge);
        assert!(matches!(client.read().unwrap(), Message::Close(_)));
    }

    #[test]
    fn idle_client_receives_sequential_volume_updates() {
        let bridge = Bridge::open().unwrap();
        let url = format!("ws://127.0.0.1:{}", bridge.port);
        let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, bridge.port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let (mut client, _) = tungstenite::client(url.as_str(), stream).unwrap();
        client.send(Message::Ping(Default::default())).unwrap();
        while !matches!(client.read().unwrap(), Message::Pong(_)) {}
        let mut times = Vec::new();
        for value in 0..32 {
            thread::sleep(Duration::from_millis(3));
            let start = Instant::now();
            bridge.notify("inputVolumeChanged", json!({"value": value}));
            loop {
                let message = client.read().unwrap();
                let update: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
                if update["method"] == "inputVolumeChanged" {
                    times.push(start.elapsed().as_micros());
                    assert_eq!(update["params"]["value"], value);
                    break;
                }
            }
        }
        times.sort_unstable();
        eprintln!("Delivery in us: median {} p95 {} max {}", times[16], times[30], times[31]);
    }

    #[test]
    fn replies_to_loopback_calls_and_broadcasts_notifications() {
        let bridge = Bridge::open().unwrap();
        let url = format!("ws://127.0.0.1:{}", bridge.port);
        let (mut client, _) = tungstenite::connect(url.as_str()).unwrap();
        client
            .send(Message::Text(
                json!({"jsonrpc":"2.0","id":9,"method":"getInputConfigs"}).to_string().into(),
            ))
            .unwrap();
        let call = bridge.requests.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(call.method, "getInputConfigs");
        call.reply.send(Ok(json!(["Game"]))).unwrap();
        let response: Value =
            serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(response["result"], json!(["Game"]));
        assert_eq!(response["id"], 9);
        bridge.notify("inputVolumeChanged", json!({"value": 55}));
        let notification: Value =
            serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(notification["method"], "inputVolumeChanged");
        assert_eq!(notification["params"]["value"], 55);
    }

    #[test]
    fn wl3_listener_handles_handshake_subscriptions_and_rpc_methods() {
        let bridge = Bridge::open().unwrap();
        let wl3_port = bridge.wl3_port.expect("WL3 listener should bind on 1884..=1893");
        assert!(WL3_PORTS.contains(&wl3_port));
        let url = format!("ws://127.0.0.1:{wl3_port}");
        let (mut client, _) = tungstenite::connect(url.as_str()).unwrap();

        client
            .send(Message::Text(
                json!({"jsonrpc":"2.0","id":1,"method":"getApplicationInfo"}).to_string().into(),
            ))
            .unwrap();
        let app_info: Value =
            serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(app_info["id"], 1);
        assert_eq!(
            app_info["result"],
            json!({"name": "Wave Link", "appId": "EWL", "interfaceRevision": 1})
        );

        bridge.notify_wl3(Wl3Topic::Channels, "channelChanged", json!({"id": "Wave Link Game"}));
        client
            .send(Message::Text(
                json!({"jsonrpc":"2.0","id":2,"method":"setSubscription","params":{"channels":true,"mixes":false}})
                    .to_string()
                    .into(),
            ))
            .unwrap();
        let sub_resp: Value =
            serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(sub_resp["id"], 2);
        assert_eq!(sub_resp["result"]["channels"], true);
        assert_eq!(sub_resp["result"]["mixes"], false);

        bridge.notify_wl3(Wl3Topic::Mixes, "mixChanged", json!({"id": DECK_LOCAL}));
        bridge.notify_wl3(
            Wl3Topic::Channels,
            "channelChanged",
            json!({"id": "Wave Link Game", "level": 75, "isMuted": false}),
        );
        let notif: Value = serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(notif["method"], "channelChanged");
        assert_eq!(notif["params"]["id"], "Wave Link Game");
        assert_eq!(notif["params"]["level"], 75);

        for (id, method, params, reply_value) in [
            (3, "getChannels", json!({}), json!({"channels": []})),
            (
                4,
                "setChannel",
                json!({"id": "Wave Link Game", "level": 80, "isMuted": true}),
                json!({"id": "Wave Link Game", "level": 80, "isMuted": true}),
            ),
            (5, "getMixes", json!({}), json!({"mixes": []})),
            (
                6,
                "setMix",
                json!({"id": DECK_STREAM, "level": 90, "isMuted": false}),
                json!({"id": DECK_STREAM, "level": 90, "isMuted": false}),
            ),
            (7, "getInputDevices", json!({}), json!({"inputDevices": []})),
            (
                8,
                "setInputDevice",
                json!({"isMuted": true, "gain": 0.5}),
                json!({"id": "PCM_IN_01_C_00_SD1"}),
            ),
            (
                9,
                "getOutputDevices",
                json!({}),
                json!({"outputDevices": [], "selectedOutput": {"local": "", "stream": STREAM_ENDPOINT}}),
            ),
        ] {
            client
                .send(Message::Text(
                    json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
                        .to_string()
                        .into(),
                ))
                .unwrap();
            let call = bridge.requests.recv_timeout(Duration::from_secs(2)).unwrap();
            assert_eq!(call.protocol, Protocol::WaveLink3);
            assert_eq!(call.method, method);
            call.reply.send(Ok(reply_value.clone())).unwrap();
            let response: Value =
                serde_json::from_str(client.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(response["id"], id);
            assert_eq!(response["result"], reply_value);
        }
    }

    #[test]
    fn wl3_subscription_parses_all_param_shapes() {
        let mut sub = Wl3Subscription::default();
        sub.apply_params(&json!({}));
        assert!(sub.allows(Wl3Topic::Channels));
        assert!(sub.allows(Wl3Topic::Mixes));
        assert!(sub.allows(Wl3Topic::InputDevices));
        assert!(sub.allows(Wl3Topic::OutputDevices));

        sub.apply_params(&json!({"subscriptions": ["channelChanged", "outputDevices"]}));
        assert!(sub.allows(Wl3Topic::Channels));
        assert!(!sub.allows(Wl3Topic::Mixes));
        assert!(!sub.allows(Wl3Topic::InputDevices));
        assert!(sub.allows(Wl3Topic::OutputDevices));

        sub.apply_params(&json!({"event": "mix", "isEnabled": true}));
        assert!(sub.allows(Wl3Topic::Mixes));
    }

    #[test]
    fn wl3_gain_accepts_percentages_and_rejects_out_of_range_values() {
        assert_eq!(wl3_gain(&json!({})), Ok(None));
        for value in [0.0, 37.5, 100.0] {
            assert_eq!(wl3_gain(&json!({"level": value})), Ok(Some(crate::level::gain_at((value / 100.0) as f32))));
        }
        for value in [-0.1, 100.1] {
            assert_eq!(wl3_gain(&json!({"level": value})), Err(BAD_PARAMS));
        }
    }

    #[test]
    fn tied_sliders_keep_their_distance() {
        let link = [(DECK_LOCAL.to_owned(), 0.25), ("tv".to_owned(), 1.0), ("gone".to_owned(), 0.5)].into();
        let there = |id: &str| id != "gone";
        let moved = tied_levels(&json!({"id":"music","mixes":[{"id":DECK_LOCAL,"level":20}]}), &link, there).unwrap();
        assert_eq!(moved["mixes"], json!([{"id":DECK_LOCAL,"level":20},{"id":"tv","level":80.0}]));
        let past = tied_levels(&json!({"id":"music","mixId":"local","level":60}), &link, there).unwrap();
        assert_eq!(past["mixes"], json!([{"id":"tv","level":100.0}]));
        for untied in [json!({"id":"music","mixes":[{"id":DECK_STREAM,"level":20}]}), json!({"id":"music","mixes":[{"id":"tv","isMuted":true}]})] {
            assert!(tied_levels(&untied, &link, there).is_none());
        }
        let one = [("tv".to_owned(), 1.0)].into();
        assert!(tied_levels(&json!({"id":"music","mixes":[{"id":"tv","level":20}]}), &one, there).is_none());
    }

    #[test]
    fn one_level_reaches_every_mix_and_leaves_the_mutes() {
        let mixes = || [DECK_LOCAL, DECK_STREAM, "fx"].into_iter();
        let all = one_level(&json!({"id":"a","mixes":[{"id":"fx","level":40,"isMuted":false}]}), mixes());
        assert_eq!(
            all["mixes"],
            json!([{"id":DECK_LOCAL,"level":40},{"id":DECK_STREAM,"level":40},{"id":"fx","level":40,"isMuted":false}])
        );
        // the dial names one mix at the top level
        let dial = one_level(&json!({"id":"a","mixId":"stream","level":7}), mixes());
        assert!(dial.get("mixId").is_none() && dial.get("level").is_none());
        assert!(dial["mixes"].as_array().unwrap().iter().all(|m| m["level"] == 7));
        // in or out of one mix is not a level
        let out = json!({"id":"a","mixes":[{"id":"fx","isMuted":true}]});
        assert_eq!(one_level(&out, mixes()), out);
    }

    #[test]
    fn virtual_changes_distinguish_linked_faders_from_explicit_mix_levels() {
        let mix = crate::vdev_mixer::ChannelMix { linked: true, ..Default::default() };
        let mix = virtual_changes(mix, &json!({"level":50})).unwrap();
        assert_eq!(mix.levels.map(Level::percent), [50, 50]);
        let mix =
            virtual_changes(mix, &json!({"mixes":[{"id":"stream","level":20}], "isBypassed":true}))
                .unwrap();
        assert_eq!(mix.levels.map(Level::percent), [20, 50]);
        assert!(mix.dsp.bypass);
        assert!(virtual_changes(mix, &json!({"mixId":"unknown","level":50})).is_err());
    }

    #[test]
    fn wl3_bus_and_channel_helpers_resolve_cleanly() {
        assert!(matches!(wl3_bus(DECK_LOCAL), Some(Bus::Monitor)));
        assert!(matches!(wl3_bus("monitor"), Some(Bus::Monitor)));
        assert!(matches!(wl3_bus(DECK_STREAM), Some(Bus::Stream)));
        assert!(matches!(wl3_bus("stream"), Some(Bus::Stream)));
        assert!(wl3_bus("unknown").is_none());
        assert_eq!(input_channel("Wave Link Game"), driver_mix::channel("Game"));
        assert_eq!(input_channel("Game"), driver_mix::channel("Game"));
        assert_eq!(input_channel("Wave Link Mic In 1"), driver_mix::channel("Mic In"));
        assert_eq!(input_channel("Unknown Channel"), None);
    }
}
