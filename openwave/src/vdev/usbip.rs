use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use super::backend::{VirtualDeviceSpec, VirtualDirection};
use super::uac2;

const VERSION: u16 = 0x0111;
const DEVLIST: u16 = 5;
const IMPORT: u16 = 3;
const SUBMIT: u32 = 1;
const UNLINK: u32 = 2;
const HEADER_BYTES: usize = 48;
const MAX_CONNECTIONS: usize = 64;
const MAX_TRANSFER: usize = 128 * 1024;
const MAX_ISO_PACKETS: usize = 1024;
const RING_FRAMES: u32 = 4096;

// the ring as it sits in a section shared by the service and the engine. atomics only, either
// side may die mid write and the other just sees an old or missing frame
#[repr(C)]
pub struct PcmShared {
    slots: [AtomicU64; RING_FRAMES as usize],
    published: AtomicU32,
    transfer_frames: AtomicU32,
    low_latency: AtomicU32,
    // urbs a full period or more behind schedule, kept here so the engine can log what the
    // service saw
    late: AtomicU32,
    late_max_us: AtomicU32,
}

pub const PCM_BYTES: usize = size_of::<PcmShared>();

pub struct Pcm {
    shared: std::ptr::NonNull<PcmShared>,
    _backing: Backing,
}

enum Backing {
    Heap(#[allow(dead_code)] Box<PcmShared>),
    Section(#[allow(dead_code)] super::shm::Section),
}

// PcmShared is atomics only
unsafe impl Send for Pcm {}
unsafe impl Sync for Pcm {}

impl std::ops::Deref for Pcm {
    type Target = PcmShared;
    fn deref(&self) -> &PcmShared {
        unsafe { self.shared.as_ref() }
    }
}

impl Default for Pcm {
    fn default() -> Self {
        // all zero is a valid PcmShared, and 32 KB is too much for the stack in a test thread
        let mut heap: Box<PcmShared> = unsafe { Box::new_zeroed().assume_init() };
        let shared = std::ptr::NonNull::from(&mut *heap);
        let pcm = Self { shared, _backing: Backing::Heap(heap) };
        pcm.clear();
        pcm
    }
}

impl Pcm {
    /// a new ring in a named section, for the service
    pub(crate) fn create_section(name: &str, owner: Option<&str>) -> io::Result<Self> {
        let section = super::shm::Section::create(name, PCM_BYTES, owner)?;
        let pcm =
            Self { shared: section.as_ptr().cast(), _backing: Backing::Section(section) };
        pcm.clear();
        Ok(pcm)
    }

    /// a ring the service already made, for the engine
    pub(crate) fn open_section(name: &str) -> io::Result<Self> {
        let section = super::shm::Section::open(name, PCM_BYTES)?;
        Ok(Self { shared: section.as_ptr().cast(), _backing: Backing::Section(section) })
    }

    fn clear(&self) {
        for slot in &self.slots {
            slot.store(u64::MAX, Ordering::Relaxed);
        }
    }

    pub fn set_low_latency(&self, enabled: bool) {
        self.low_latency.store(u32::from(enabled), Ordering::Relaxed);
    }

    /// late urbs and the worst lateness in microseconds seen on this device
    pub fn lateness(&self) -> (u32, u32) {
        (self.late.load(Ordering::Relaxed), self.late_max_us.load(Ordering::Relaxed))
    }

    pub fn transfer_frames(&self) -> Option<usize> {
        let frames = self.transfer_frames.load(Ordering::Relaxed);
        (frames != 0).then_some(frames as usize)
    }

    pub fn cursor(&self) -> u32 {
        self.published.load(Ordering::Acquire)
    }

    pub fn push(&self, frame: [i16; 2]) {
        self.push_frames([frame]);
    }

    pub fn push_frames(&self, frames: impl IntoIterator<Item = [i16; 2]>) {
        let mut sequence = self.published.load(Ordering::Relaxed);
        for frame in frames {
            self.write_frame(&mut sequence, frame);
        }
        self.published.store(sequence, Ordering::Release);
    }

    #[inline]
    fn write_frame(&self, sequence: &mut u32, [left, right]: [i16; 2]) {
        let packed = u32::from(left as u16) | (u32::from(right as u16) << 16);
        self.slots[(*sequence % RING_FRAMES) as usize]
            .store((u64::from(*sequence) << 32) | u64::from(packed), Ordering::Release);
        *sequence = sequence.wrapping_add(1);
    }

    pub fn push_mix(&self, samples: &[[f32; 2]], ratio: usize, gain: f32, master: f32) -> [f32; 2] {
        assert!(matches!(ratio, 1 | 2));
        let mut sequence = self.published.load(Ordering::Relaxed);
        #[cfg(not(target_arch = "x86_64"))]
        let mut peak = [0.0_f32; 2];
        #[cfg(target_arch = "x86_64")]
        let (samples, mut peak) = {
            use std::arch::x86_64::*;
            let mut pairs = samples.chunks_exact(2 * ratio);
            let mut lanes = [0.0; 4];
            unsafe {
                let mut max = _mm_setzero_ps();
                for pair in &mut pairs {
                    let ptr = pair.as_ptr().cast::<f32>();
                    let mut x = _mm_loadu_ps(ptr);
                    if ratio == 2 {
                        x = _mm_movelh_ps(x, _mm_loadu_ps(ptr.add(4)));
                    }
                    x = _mm_mul_ps(_mm_mul_ps(x, _mm_set1_ps(gain)), _mm_set1_ps(master));
                    x = _mm_and_ps(x, _mm_cmpord_ps(x, x));
                    max = _mm_max_ps(max, _mm_andnot_ps(_mm_set1_ps(-0.0), x));
                    x = _mm_max_ps(_mm_set1_ps(-1.0), _mm_min_ps(x, _mm_set1_ps(1.0)));
                    let ints = _mm_cvttps_epi32(_mm_mul_ps(x, _mm_set1_ps(32768.0)));
                    let packed = _mm_cvtsi128_si64(_mm_packs_epi32(ints, ints));
                    for frame in bytemuck::cast::<_, [[i16; 2]; 2]>(packed) {
                        self.write_frame(&mut sequence, frame);
                    }
                }
                _mm_storeu_ps(lanes.as_mut_ptr(), max);
            }
            (pairs.remainder(), [lanes[0].max(lanes[2]), lanes[1].max(lanes[3])])
        };
        for frame in samples.chunks_exact(ratio) {
            let scaled = frame[0].map(|s| s * gain * master);
            peak = [peak[0].max(scaled[0].abs()), peak[1].max(scaled[1].abs())];
            self.write_frame(&mut sequence, scaled.map(|s| (s * 32768.0) as i16));
        }
        self.published.store(sequence, Ordering::Release);
        peak
    }

    pub fn pop(&self, cursor: &mut u32) -> Option<[i16; 2]> {
        self.pop_before(cursor, self.cursor())
    }

    #[inline]
    pub fn pop_before(&self, cursor: &mut u32, end: u32) -> Option<[i16; 2]> {
        let count = end.wrapping_sub(*cursor);
        if count == 0 {
            return None;
        }
        if count > RING_FRAMES {
            *cursor = end.wrapping_sub(RING_FRAMES);
        }
        let frame = self.frame(*cursor);
        *cursor = cursor.wrapping_add(1);
        frame.map(|data| [data as i16, (data >> 16) as i16])
    }

    #[inline]
    fn frame(&self, sequence: u32) -> Option<u32> {
        let data = self.slots[(sequence % RING_FRAMES) as usize].load(Ordering::Acquire);
        ((data >> 32) as u32 == sequence).then_some(data as u32)
    }

    pub fn read_mix(
        &self,
        cursor: &mut u32,
        end: u32,
        out: &mut [[f32; 2]],
        ratio: usize,
    ) -> usize {
        match ratio {
            1 => self.decode::<1>(cursor, end, out),
            2 => self.decode::<2>(cursor, end, out),
            _ => unreachable!(),
        }
    }

    fn decode<const N: usize>(&self, cursor: &mut u32, end: u32, out: &mut [[f32; 2]]) -> usize {
        let available = end.wrapping_sub(*cursor).min(RING_FRAMES);
        let start = end.wrapping_sub(available);
        let blocks = out.as_chunks_mut::<N>().0;
        let count = (available as usize).min(blocks.len());
        if count == 0 {
            return 0;
        }
        for (i, block) in blocks[..count].iter_mut().enumerate() {
            let seq = start.wrapping_add(i as u32);
            let Some(frame) = self.frame(seq) else {
                *cursor = seq.wrapping_add(1);
                return i * N;
            };
            let sample = [frame as i16, (frame >> 16) as i16].map(|s| f32::from(s) / 32768.0);
            *block = [sample; N];
        }
        *cursor = start.wrapping_add(count as u32);
        count * N
    }

    fn read_capture<const N: usize>(
        &self,
        capture: &mut CaptureCursor,
        out: &mut [[u8; N]],
        rate: u32,
    ) {
        let end = self.cursor();
        let block = if self.low_latency.load(Ordering::Relaxed) != 0 { rate / 250 } else { rate / 100 };
        let requested = out.len() as u32;
        let mut available = end.wrapping_sub(capture.next);
        if available > requested + 4 * block {
            available = requested + block;
        }
        available = available.min(RING_FRAMES);
        let mut start = end.wrapping_sub(available);
        let count = available.min(requested);
        let skip = capture.unused(available, requested, rate);
        for (frame, i) in out.iter_mut().zip(0..count) {
            let packed = if skip == 0 {
                self.frame(start.wrapping_add(i)).unwrap_or_default()
            } else {
                // the last one lands on a whole frame again, so the next block goes on from there
                let at = (i + 1) * (count + skip);
                let near = |by: u32| {
                    let at = start.wrapping_add(at / count).wrapping_add(by).wrapping_sub(2);
                    self.frame(at).unwrap_or_default()
                };
                squeezed([near(0), near(1), near(2), near(3)], (at % count) as f32 / count as f32)
            };
            frame.copy_from_slice(&packed.to_le_bytes()[..N]);
        }
        start = start.wrapping_add(count + skip);
        capture.next = start;
    }
}

// where a recording app reads. every late block leaves some sound standing behind for good, that is
// delay, so what was not needed for a while is taken out, a little faster and never as a cut
struct CaptureCursor {
    next: u32,
    extra: u32,
    spare: u32,
    seen: u32,
    wait: u32,
    running: bool,
}

const CAPTURE_SPARE_US: u32 = 1500;
// one frame in this many, 0.4 %
const CAPTURE_GLIDE: u32 = 240;
const CAPTURE_SETTLE_SECS: u32 = 5;
// it ran dry, so the spare was needed. trying again soon would be a gap every time
const CAPTURE_HOLD_SECS: u32 = 1800;

impl CaptureCursor {
    fn new(next: u32) -> Self {
        Self { next, extra: 0, spare: u32::MAX, seen: 0, wait: CAPTURE_SETTLE_SECS, running: false }
    }

    fn unused(&mut self, available: u32, requested: u32, rate: u32) -> u32 {
        if available < requested {
            // the first ones after the start always come up short
            if self.running {
                self.wait = CAPTURE_HOLD_SECS;
            }
            (self.extra, self.spare, self.seen) = (0, u32::MAX, 0);
            return 0;
        }
        if self.extra > 0 {
            let skip = self.extra.min((requested / CAPTURE_GLIDE).max(1)).min(available - requested);
            self.extra -= skip;
            return skip;
        }
        self.spare = self.spare.min(available - requested);
        self.seen = self.seen.saturating_add(requested);
        self.running |= self.seen > rate;
        if self.seen / rate < self.wait {
            return 0;
        }
        let keep = rate / 1000 * CAPTURE_SPARE_US / 1000;
        let extra = self.spare.saturating_sub(keep);
        (self.spare, self.seen) = (u32::MAX, 0);
        // under half a millisecond is not worth it
        self.extra = if extra < rate / 2000 { 0 } else { extra };
        0
    }
}

fn squeezed(near: [u32; 4], t: f32) -> u32 {
    let side = |shift: u32| {
        let sample = crate::glide::between(near.map(|frame| f32::from((frame >> shift) as i16)), t);
        u32::from(sample.round() as i16 as u16) << shift
    };
    side(0) | side(16)
}

pub(crate) struct Export {
    pub bus: u16,
    pub spec: Mutex<VirtualDeviceSpec>,
    pub pcm: Arc<Pcm>,
    connection: Mutex<Option<TcpStream>>,
    removed: AtomicBool,
}

impl Export {
    pub fn new(bus: u16, spec: VirtualDeviceSpec) -> Self {
        Self::with_pcm(bus, spec, Arc::new(Pcm::default()))
    }

    pub fn with_pcm(bus: u16, spec: VirtualDeviceSpec, pcm: Arc<Pcm>) -> Self {
        Self {
            bus,
            spec: Mutex::new(spec),
            pcm,
            connection: Mutex::new(None),
            removed: AtomicBool::new(false),
        }
    }

    /// windows has the device, its usbip connection is up
    pub fn is_connected(&self) -> bool {
        self.connection.lock().is_ok_and(|connection| connection.is_some())
    }

    pub fn bus_id(&self) -> String {
        format!("1-{}", self.bus)
    }

    pub fn disconnect(&self) {
        self.removed.store(true, Ordering::Release);
        if let Ok(connection) = self.connection.lock()
            && let Some(stream) = &*connection
        {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

pub(crate) type Exports = Arc<Mutex<Vec<Arc<Export>>>>;

pub(crate) struct Server {
    pub exports: Exports,
    pub port: u16,
    stopping: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start() -> io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        let exports = Exports::default();
        let stopping = Arc::new(AtomicBool::new(false));
        let active = Arc::new(AtomicUsize::new(0));
        let worker = thread::Builder::new().name("openwave-usbip".into()).spawn({
            let shared = exports.clone();
            let stopping = stopping.clone();
            move || {
                for socket in listener.incoming() {
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    let Ok(socket) = socket else { break };
                    if active.load(Ordering::Relaxed) >= MAX_CONNECTIONS {
                        continue;
                    }
                    active.fetch_add(1, Ordering::Relaxed);
                    let count = active.clone();
                    let exports = shared.clone();
                    if thread::Builder::new()
                        .name("openwave-usbip-connection".into())
                        .spawn(move || {
                            // these carry every app's audio, a normal priority thread got
                            // starved under load and the playback buffers ran dry
                            let _audio = crate::realtime::AudioThreadGuard::enter();
                            let _ = serve(socket, &exports);
                            count.fetch_sub(1, Ordering::Relaxed);
                        })
                        .is_err()
                    {
                        active.fetch_sub(1, Ordering::Relaxed);
                    }
                }
            }
        })?;
        Ok(Self { exports, port, stopping, worker: Some(worker) })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        if let Ok(exports) = self.exports.lock() {
            for export in &*exports {
                export.disconnect();
            }
        }
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

fn serve(mut socket: TcpStream, exports: &Exports) -> io::Result<()> {
    let timeout = Some(Duration::from_secs(3));
    socket.set_nodelay(true)?;
    socket.set_read_timeout(timeout)?;
    socket.set_write_timeout(timeout)?;
    let mut request = [0; 8];
    socket.read_exact(&mut request)?;
    if u16::from_be_bytes([request[0], request[1]]) != VERSION || get_u32(&request[4..]) != 0 {
        return Err(invalid("Invalid USB/IP operation header"));
    }
    match u16::from_be_bytes([request[2], request[3]]) {
        code if code == (0x8000 | DEVLIST) => {
            let devices = exports.lock().map_err(|_| invalid("USB/IP exports unavailable"))?;
            let mut response = op_reply(DEVLIST, 0).to_vec();
            response.extend((devices.len() as u32).to_be_bytes());
            for device in &*devices {
                response.extend(export_descriptor(device));
                response.extend(uac2::INTERFACES);
            }
            drop(devices);
            socket.write_all(&response)
        }
        code if code == (0x8000 | IMPORT) => {
            let mut bus_id = [0; 32];
            socket.read_exact(&mut bus_id)?;
            let export = exports
                .lock()
                .map_err(|_| invalid("USB/IP exports unavailable"))?
                .iter()
                .find(|export| {
                    let mut expected = [0; 32];
                    let id = export.bus_id();
                    expected[..id.len()].copy_from_slice(id.as_bytes());
                    bus_id == expected
                })
                .cloned();
            let Some(export) = export else {
                return socket.write_all(&op_reply(IMPORT, 1));
            };
            let mut connection =
                export.connection.lock().map_err(|_| invalid("USB/IP device unavailable"))?;
            if connection.is_some() || export.removed.load(Ordering::Acquire) {
                return socket.write_all(&op_reply(IMPORT, 2));
            }
            let clone = socket.try_clone()?;
            socket.set_read_timeout(None)?;
            *connection = Some(clone);
            drop(connection);
            let result = (|| {
                let mut reply = op_reply(IMPORT, 0).to_vec();
                reply.extend(export_descriptor(&export));
                socket.write_all(&reply)?;
                let spec =
                    export.spec.lock().map_err(|_| invalid("USB/IP device unavailable"))?.clone();
                let requests = socket.try_clone()?;
                transfers(requests, &mut socket, &spec, &export.pcm, |socket| {
                    let _ = socket.shutdown(Shutdown::Both);
                })
            })();
            if let Ok(mut connection) = export.connection.lock() {
                connection.take();
            }
            result
        }
        _ => Err(invalid("Unsupported USB/IP operation")),
    }
}

fn op_reply(code: u16, status: u32) -> [u8; 8] {
    let mut reply = [0; 8];
    reply[..2].copy_from_slice(&VERSION.to_be_bytes());
    reply[2..4].copy_from_slice(&code.to_be_bytes());
    reply[4..].copy_from_slice(&status.to_be_bytes());
    reply
}

fn export_descriptor(export: &Export) -> [u8; 312] {
    let mut bytes = [0; 312];
    let id = export.bus_id();
    let path = format!("/openwave/{id}");
    bytes[..path.len()].copy_from_slice(path.as_bytes());
    bytes[256..256 + id.len()].copy_from_slice(id.as_bytes());
    put_u32(&mut bytes[288..], 1);
    put_u32(&mut bytes[292..], u32::from(export.bus));
    put_u32(&mut bytes[296..], 3);
    bytes[300..302].copy_from_slice(&uac2::VID.to_be_bytes());
    bytes[302..304].copy_from_slice(&uac2::PID.to_be_bytes());
    bytes[304..312].copy_from_slice(&[1, 0, 0xef, 2, 1, 1, 1, 2]);
    bytes
}

struct Reply {
    bytes: Vec<u8>,
    packets: Vec<u8>,
    kind: ReplyKind,
}

enum ReplyKind {
    Now,
    // the streaming interface went on or off
    Streaming(bool),
    // answered when a real device would be done with it
    Playback(Duration),
    Capture(Duration),
}

// windows keeps the next urb queued while one is still playing. its sound is already in there, so
// it goes into the ring as it arrives and only the answer waits for its time
const MAX_WAITING: usize = 256;

fn transfers<W: Write>(
    requests: impl Read + Send,
    socket: &mut W,
    spec: &VirtualDeviceSpec,
    pcm: &Pcm,
    hang_up: impl FnOnce(&mut W),
) -> io::Result<()> {
    let (send, waiting) = std::sync::mpsc::sync_channel(MAX_WAITING);
    thread::scope(|scope| {
        let reader = thread::Builder::new().name("openwave-usbip-requests".into()).spawn_scoped(
            scope,
            move || {
                let _audio = crate::realtime::AudioThreadGuard::enter();
                read_requests(requests, spec, pcm, &send)
            },
        )?;
        let sent = send_replies(socket, spec, pcm, waiting);
        if sent.is_err() {
            hang_up(socket);
        }
        let read = reader.join().map_err(|_| invalid("USB/IP request thread panicked"))?;
        sent.and(read)
    })
}

fn read_requests(
    mut socket: impl Read,
    spec: &VirtualDeviceSpec,
    pcm: &Pcm,
    replies: &std::sync::mpsc::SyncSender<Reply>,
) -> io::Result<()> {
    let mut device = uac2::Device::new(spec.clone());
    let mut buffer = Vec::new();
    loop {
        let mut request = [0; HEADER_BYTES];
        socket.read_exact(&mut request)?;
        let mut reply = vec![0; HEADER_BYTES];
        reply[4..8].copy_from_slice(&request[4..8]);
        let mut packets = Vec::new();
        let mut kind = ReplyKind::Now;
        match get_u32(&request) {
            // answers go out in order, so the urb it is about is done by then
            UNLINK => {
                put_u32(&mut reply, 4);
                if replies.send(Reply { bytes: reply, packets, kind }).is_err() {
                    return Ok(());
                }
                continue;
            }
            SUBMIT => put_u32(&mut reply, 3),
            _ => return Err(invalid("Unsupported USB/IP transfer operation")),
        }
        let direction = get_u32(&request[12..]);
        let endpoint = get_u32(&request[16..]);
        let transfer_len = get_u32(&request[24..]) as usize;
        let packet_count = get_u32(&request[32..]);
        let is_iso = packet_count != u32::MAX && packet_count != 0;
        let packet_bytes = if is_iso { packet_count as usize * 16 } else { 0 };
        if direction > 1 || transfer_len > MAX_TRANSFER || packet_bytes > MAX_ISO_PACKETS * 16 {
            return Err(invalid("USB/IP transfer exceeds bounds"));
        }
        buffer.resize(if direction == 0 { transfer_len } else { 0 }, 0);
        packets.resize(packet_bytes, 0);
        socket.read_exact(&mut buffer)?;
        socket.read_exact(&mut packets)?;
        if endpoint == 0 && !is_iso {
            let streaming = device.is_streaming();
            let mut setup = [0; 8];
            setup.copy_from_slice(&request[40..48]);
            let control =
                (u32::from(setup[0] >> 7) == direction).then(|| device.control(&setup, &buffer)).flatten();
            if device.is_streaming() != streaming {
                kind = ReplyKind::Streaming(!streaming);
            }
            if let Some(mut control) = control {
                control.truncate(transfer_len);
                put_u32(
                    &mut reply[24..],
                    if direction == 0 { transfer_len as u32 } else { control.len() as u32 },
                );
                if direction == 1 {
                    reply.extend(control);
                }
            } else {
                put_u32(&mut reply[20..], (-32_i32) as u32);
            }
            put_u32(&mut reply[32..], packet_count);
        } else if endpoint == 1
            && is_iso
            && device.is_streaming()
            && (direction == 1) == (spec.direction == VirtualDirection::Output)
        {
            let period = Duration::from_micros(u64::from(packet_count) * 125);
            let bytes = usize::from(spec.channels) * 2;
            let nominal = spec.sample_rate as usize / 8000 * bytes;
            let mut actual = 0;
            for packet in packets.as_chunks_mut::<16>().0 {
                let offset = get_u32(packet) as usize;
                let length = get_u32(&packet[4..]) as usize;
                if offset > transfer_len
                    || length > transfer_len - offset
                    || !length.is_multiple_of(bytes)
                {
                    return Err(invalid("Invalid USB/IP isochronous packet"));
                }
                let length = if direction == 1 { length.min(nominal) } else { length };
                put_u32(&mut packet[8..], length as u32);
                put_u32(&mut packet[12..], 0);
                actual += length;
                if actual > transfer_len {
                    return Err(invalid("Invalid USB/IP total transfer length"));
                }
            }
            put_u32(&mut reply[24..], actual as u32);
            reply[28..36].copy_from_slice(&request[28..36]);
            if direction == 0 {
                pcm.transfer_frames
                    .store(packet_count * (spec.sample_rate / 8000), Ordering::Relaxed);
                pcm.push_frames(buffer[..actual].chunks_exact(bytes).map(|frame| {
                    let left = i16::from_le_bytes([frame[0], frame[1]]);
                    let right =
                        if bytes == 4 { i16::from_le_bytes([frame[2], frame[3]]) } else { left };
                    [left, right]
                }));
                kind = ReplyKind::Playback(period);
            } else {
                reply.resize(HEADER_BYTES + actual, 0);
                kind = ReplyKind::Capture(period);
            }
        } else {
            put_u32(&mut reply[20..], (-32_i32) as u32);
            put_u32(&mut reply[32..], packet_count);
            for packet in packets.as_chunks_mut::<16>().0 {
                put_u32(&mut packet[8..], 0);
                put_u32(&mut packet[12..], (-32_i32) as u32);
            }
        }
        if replies.send(Reply { bytes: reply, packets, kind }).is_err() {
            return Ok(());
        }
    }
}

fn send_replies(
    socket: &mut impl Write,
    spec: &VirtualDeviceSpec,
    pcm: &Pcm,
    waiting: std::sync::mpsc::Receiver<Reply>,
) -> io::Result<()> {
    let mut capture = CaptureCursor::new(pcm.cursor());
    let mut deadline = None;
    let timer = crate::realtime::HighResTimer::new();
    for Reply { mut bytes, packets, kind } in waiting {
        match kind {
            ReplyKind::Now => {}
            ReplyKind::Streaming(on) => {
                deadline = None;
                if on {
                    capture = CaptureCursor::new(pcm.cursor());
                }
            }
            ReplyKind::Playback(period) | ReplyKind::Capture(period) => {
                let next = next_iso_deadline(deadline, Instant::now(), period, Some(pcm));
                deadline = Some(next);
                timer.sleep(next.saturating_duration_since(Instant::now()));
                if matches!(kind, ReplyKind::Capture(_)) {
                    let data = &mut bytes[HEADER_BYTES..];
                    if spec.channels == 2 {
                        pcm.read_capture(&mut capture, data.as_chunks_mut::<4>().0, spec.sample_rate);
                    } else {
                        pcm.read_capture(&mut capture, data.as_chunks_mut::<2>().0, spec.sample_rate);
                    }
                }
            }
        }
        bytes.extend_from_slice(&packets);
        socket.write_all(&bytes)?;
    }
    Ok(())
}

fn get_u32(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

// a real device clock never slips. resetting to now after every late wakeup dropped that time
// for good, so windows sent less audio than the output played and the app buffers drained.
// late by less than this keeps the schedule and the next urbs catch up, longer is a real pause
const ISO_RESYNC: Duration = Duration::from_millis(100);

fn next_iso_deadline(
    previous: Option<Instant>,
    now: Instant,
    period: Duration,
    pcm: Option<&Pcm>,
) -> Instant {
    let Some(deadline) = previous else { return now + period };
    let late = now.saturating_duration_since(deadline);
    if late >= period {
        if let Some(pcm) = pcm {
            pcm.late.fetch_add(1, Ordering::Relaxed);
            pcm.late_max_us.fetch_max(late.as_micros() as u32, Ordering::Relaxed);
        }
    }
    if late < ISO_RESYNC.max(period) { deadline + period } else { now + period }
}

fn put_u32(bytes: &mut [u8], value: u32) {
    bytes[..4].copy_from_slice(&value.to_be_bytes());
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isochronous_deadline_catches_up_after_a_stall_and_restarts_after_a_pause() {
        let start = Instant::now();
        let period = Duration::from_millis(1);
        let first = next_iso_deadline(None, start, period, None);
        assert_eq!(first, start + period);

        let late = first + Duration::from_micros(300);
        let second = next_iso_deadline(Some(first), late, period, None);
        assert_eq!(second, first + period);

        let stalled = second + Duration::from_millis(25);
        assert_eq!(next_iso_deadline(Some(second), stalled, period, None), second + period);

        let resumed = second + Duration::from_millis(250);
        assert_eq!(next_iso_deadline(Some(second), resumed, period, None), resumed + period);
    }

    #[test]
    fn lists_imports_and_serves_device_descriptor_over_tcp() -> io::Result<()> {
        let server = Server::start()?;
        let device = Arc::new(Export::new(
            1,
            VirtualDeviceSpec {
                id: "2a5e0147-f90f-4bb3-96f8-34f299603f4f".into(),
                name: "Device".into(),
                direction: VirtualDirection::Input,
                sample_rate: 48_000,
                channels: 2,
            },
        ));
        server.exports.lock().map_err(|_| invalid("exports"))?.push(device);
        let connect = || TcpStream::connect((Ipv4Addr::LOCALHOST, server.port));
        let mut list = connect()?;
        list.write_all(&op_reply(0x8000 | DEVLIST, 0))?;
        let mut reply = [0; 332];
        list.read_exact(&mut reply)?;
        assert_eq!(&reply[..8], &op_reply(DEVLIST, 0));
        assert_eq!(get_u32(&reply[8..]), 1);
        assert_eq!(&reply[268..272], b"1-1\0");
        let mut import = connect()?;
        let mut bus = [0; 32];
        bus[..3].copy_from_slice(b"1-1");
        import.write_all(&op_reply(0x8000 | IMPORT, 0))?;
        import.write_all(&bus)?;
        import.read_exact(&mut reply[..320])?;
        assert_eq!(&reply[..8], &op_reply(IMPORT, 0));
        let mut submit = [0; HEADER_BYTES];
        put_u32(&mut submit, SUBMIT);
        put_u32(&mut submit[4..], 12);
        put_u32(&mut submit[12..], 1);
        put_u32(&mut submit[24..], 18);
        put_u32(&mut submit[32..], u32::MAX);
        submit[40..].copy_from_slice(&[0x80, 6, 0, 1, 0, 0, 18, 0]);
        import.write_all(&submit)?;
        import.read_exact(&mut reply[..66])?;
        assert_eq!(get_u32(&reply), 3);
        assert_eq!(get_u32(&reply[4..]), 12);
        assert_eq!(get_u32(&reply[24..]), 18);
        assert_eq!(&reply[48..50], &[18, 1]);
        Ok(())
    }

    struct Stream<F>(F);

    impl<F: FnMut(&[u8])> Write for Stream<F> {
        fn write(&mut self, data: &[u8]) -> io::Result<usize> {
            (self.0)(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn control(setup: [u8; 8]) -> [u8; HEADER_BYTES] {
        let mut urb = [0; HEADER_BYTES];
        put_u32(&mut urb, SUBMIT);
        put_u32(&mut urb[32..], u32::MAX);
        urb[40..].copy_from_slice(&setup);
        urb
    }

    #[test]
    fn capture_resumes_with_fresh_samples_and_recovers_from_a_stall() {
        let pcm = Pcm::default();
        let spec = VirtualDeviceSpec {
            id: "capture".into(),
            name: "Capture".into(),
            direction: VirtualDirection::Output,
            sample_rate: 48_000,
            channels: 2,
        };
        let start = control([1, 11, 1, 0, 1, 0, 0, 0]);
        let stop = control([1, 11, 0, 0, 1, 0, 0, 0]);
        let mut capture = [0; HEADER_BYTES + 16];
        put_u32(&mut capture, SUBMIT);
        put_u32(&mut capture[12..], 1);
        put_u32(&mut capture[16..], 1);
        put_u32(&mut capture[24..], 24);
        put_u32(&mut capture[32..], 1);
        put_u32(&mut capture[HEADER_BYTES + 4..], 24);
        let mut requests = control([0, 9, 1, 0, 0, 0, 0, 0]).to_vec();
        requests.extend(start);
        requests.extend(capture);
        requests.extend(stop);
        requests.extend(start);
        requests.extend(capture);
        requests.extend(capture);
        let mut replies = 0;
        let mut stream = Stream(|reply: &[u8]| {
            replies += 1;
            match replies {
                1 | 4 => pcm.push([-1, -1]),
                2 | 5 => {
                    for _ in 0..12 {
                        pcm.push([replies, -replies]);
                    }
                }
                3 | 6 | 7 => {
                    assert_eq!(reply.len(), HEADER_BYTES + 24 + 16);
                    let value: i16 = match replies {
                        3 => 2,
                        6 => 5,
                        _ => 3000 - 480 - 6,
                    };
                    assert_eq!(
                        &reply[HEADER_BYTES..HEADER_BYTES + 4],
                        bytemuck::bytes_of(&[value, -value])
                    );
                    if replies == 6 {
                        for i in 0..3000 {
                            pcm.push([i, -i]);
                        }
                    }
                }
                _ => panic!("unexpected write"),
            }
        });
        assert_eq!(
            transfers(io::Cursor::new(requests), &mut stream, &spec, &pcm, |_| {}).unwrap_err().kind(),
            io::ErrorKind::UnexpectedEof
        );
        assert_eq!(replies, 7);
    }

    #[test]
    fn capture_limits_stale_audio_only_above_the_selected_threshold() {
        for rate in [48_000, 96_000] {
            let ms = rate / 1000;
            let pcm = Pcm::default();
            pcm.push_frames((0..42 * ms).map(|i| [i as i16, 0]));
            for low in [false, true, false] {
                pcm.set_low_latency(low);
                let reserve = if low { 4 * ms } else { 10 * ms };
                for excess in [0, 1] {
                    let mut cursor = CaptureCursor::new(pcm.cursor() - (ms + 4 * reserve + excess));
                    let first = if excess == 0 { cursor.next } else { pcm.cursor() - ms - reserve };
                    let mut out = vec![[0; 2]; ms as usize];
                    pcm.read_capture(&mut cursor, &mut out, rate);
                    assert_eq!(cursor.next, first + ms);
                    assert_eq!(i16::from_le_bytes(out[0]), first as i16);
                }
            }
        }
    }

    #[test]
    fn capture_reads_complete_frames_and_preserves_late_samples() {
        let pcm = Pcm::default();
        pcm.published.store(u32::MAX, Ordering::Relaxed);
        let mut cursor = CaptureCursor::new(pcm.cursor());
        let mut mono = CaptureCursor::new(pcm.cursor());
        pcm.push_frames([[i16::MIN, i16::MAX], [-1, 2]]);
        let mut stereo = [[0; 4]; 3];
        pcm.read_capture(&mut cursor, &mut stereo, 48_000);
        assert_eq!(stereo, [[0, 128, 255, 127], [255, 255, 2, 0], [0; 4]]);
        let mut left = [[0; 2]; 3];
        pcm.read_capture(&mut mono, &mut left, 48_000);
        assert_eq!(left, [[0, 128], [255, 255], [0; 2]]);
        assert_eq!((cursor.next, mono.next), (1, 1));
        pcm.push([3, -4]);
        pcm.read_capture(&mut cursor, &mut stereo[..1], 48_000);
        assert_eq!(stereo[0], [3, 0, 252, 255]);
        assert_eq!(cursor.next, pcm.cursor());
    }

    #[test]
    fn capture_drops_the_sound_that_only_stands_behind_and_not_after_a_gap() {
        let pcm = Pcm::default();
        let mut capture = CaptureCursor::new(pcm.cursor());
        let mut out = [[0; 4]; 480];
        let mut last = 0;
        pcm.push_frames((0..384).map(|_| [1000, -1000]));
        let mut step = |frames: i32, capture: &mut CaptureCursor| {
            pcm.push_frames((0..frames).map(|_| [1000, -1000]));
            pcm.read_capture(capture, &mut out, 48_000);
            assert!(out.iter().all(|f| i16::from_le_bytes([f[0], f[1]]) == 1000 || frames < 480));
            last = pcm.cursor().wrapping_sub(capture.next);
            last
        };
        for _ in 0..499 {
            assert_eq!(step(480, &mut capture), 384);
        }
        for _ in 0..156 {
            step(480, &mut capture);
        }
        assert_eq!(step(480, &mut capture), 72);
        assert_eq!(step(0, &mut capture), 0);
        step(480 + 384, &mut capture);
        for _ in 0..10_000 {
            assert_eq!(step(480, &mut capture), 384);
        }
    }

    #[test]
    fn a_recorded_tone_stays_whole_while_the_extra_delay_goes() {
        let pcm = Pcm::default();
        let mut capture = CaptureCursor::new(pcm.cursor());
        let turn = std::f64::consts::TAU / 48.0;
        let (mut sent, mut heard) = (0, Vec::new());
        let mut tone = |n: usize| {
            sent += n;
            pcm.push_frames((sent - n..sent).map(|i| [((i as f64 * turn).sin() * 16000.0) as i16; 2]));
        };
        tone(384);
        for _ in 0..1000 {
            tone(480);
            let mut out = [[0; 4]; 480];
            pcm.read_capture(&mut capture, &mut out, 48_000);
            heard.extend(out.iter().map(|f| f64::from(i16::from_le_bytes([f[0], f[1]]))));
        }
        assert_eq!(pcm.cursor().wrapping_sub(capture.next), 72);
        let off = |w: &[f64]| (w[2] - 2.0 * turn.cos() * w[1] + w[0]).abs() / 16000.0;
        let worst = heard[48..].windows(3).map(off).fold(0.0, f64::max);
        assert!(worst < 0.002, "{worst}");
    }

    #[test]
    fn playback_urb_delivers_isochronous_pcm() -> io::Result<()> {
        let mut requests = Vec::new();
        for setup in [[0, 9, 1, 0, 0, 0, 0, 0], [1, 11, 1, 0, 1, 0, 0, 0]] {
            requests.extend(control(setup));
        }
        let mut urb = [0; HEADER_BYTES];
        put_u32(&mut urb, SUBMIT);
        put_u32(&mut urb[16..], 1);
        put_u32(&mut urb[24..], 48);
        put_u32(&mut urb[32..], 2);
        requests.extend(urb);
        for sample in 0..12_i16 {
            requests.extend(sample.to_le_bytes());
            requests.extend((-sample).to_le_bytes());
        }
        let mut packet = [0; 16];
        put_u32(&mut packet[4..], 24);
        requests.extend(packet);
        put_u32(&mut packet, 24);
        requests.extend(packet);
        let mut replies = Vec::new();
        let mut stream =
            Stream(|data: &[u8]| replies.extend_from_slice(data));
        let pcm = Pcm::default();
        let spec = VirtualDeviceSpec {
            id: "2a5e0147-f90f-4bb3-96f8-34f299603f4f".into(),
            name: "Device".into(),
            direction: VirtualDirection::Input,
            sample_rate: 48_000,
            channels: 2,
        };
        let result = transfers(io::Cursor::new(requests), &mut stream, &spec, &pcm, |_| {});
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
        assert_eq!(replies.len(), 3 * HEADER_BYTES + 32);
        assert_eq!(get_u32(&replies[2 * HEADER_BYTES + 24..]), 48);
        assert_eq!(get_u32(&replies[3 * HEADER_BYTES + 8..]), 24);
        assert_eq!(get_u32(&replies[3 * HEADER_BYTES + 24..]), 24);
        assert_eq!(pcm.transfer_frames(), Some(12));
        let mut cursor = 0;
        for sample in 0..12_i16 {
            assert_eq!(pcm.pop(&mut cursor), Some([sample, -sample]));
        }
        Ok(())
    }

    #[test]
    fn pcm_mix_matches_scalar_gain_clipping_peaks_and_wrapping() {
        let pcm = Pcm::default();
        let mut cursor = u32::MAX - 3;
        pcm.published.store(cursor, Ordering::Relaxed);
        let values = [
            0.0,
            -0.0,
            0.1234,
            -0.5678,
            1.0,
            -1.0,
            1.5,
            -12.0,
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            32767.0 / 32768.0,
            0.00003,
        ];
        let frames: Vec<_> =
            (0..1001).map(|i| [values[i % 13], values[(i * 3 + 5) % 13]]).collect();
        for ratio in [1, 2] {
            for (gain, master) in [(0.7, 0.8), (1.0, 1.0), (0.0, 1.0)] {
                for count in [0, 1, 2, 3, 5, 48, 97, 960] {
                    let input = &frames[1..=count];
                    let peak = pcm.push_mix(input, ratio, gain, master);
                    let mut expected = [0.0_f32; 2];
                    for chunk in input.chunks_exact(ratio) {
                        let scaled = chunk[0].map(|s| s * gain * master);
                        for ch in 0..2 {
                            expected[ch] = expected[ch].max(scaled[ch].abs());
                        }
                        assert_eq!(
                            pcm.pop(&mut cursor),
                            Some(scaled.map(|s| (s * 32768.0) as i16))
                        );
                    }
                    assert_eq!(peak, expected);
                    assert_eq!(cursor, pcm.cursor());
                }
            }
        }
    }

    #[test]
    fn pcm_block_reads_match_single_frames_across_wrap_and_overwrite() {
        let pcm = Pcm::default();
        let start = u32::MAX - 63;
        pcm.published.store(start, Ordering::Relaxed);
        pcm.push_frames((0..RING_FRAMES).map(|i| [i as i16 + i16::MIN, i16::MAX - i as i16]));
        let end = pcm.cursor();
        for advance in [0, 3] {
            pcm.push_frames((0..advance).map(|_| [7, 8]));
            for ratio in [1, 2] {
                for size in [0, 1, 3, 48, 97, 960] {
                    for offset in [0, 3, 59, RING_FRAMES - 2, RING_FRAMES, u32::MAX] {
                        let mut cursor = start.wrapping_add(offset);
                        let mut reference = cursor;
                        let mut out = vec![[2.0; 2]; size];
                        let mut expected = out.clone();
                        let mut used = 0;
                        for block in expected.chunks_exact_mut(ratio) {
                            let Some(frame) = pcm.pop_before(&mut reference, end) else { break };
                            block.fill(frame.map(|s| f32::from(s) / 32768.0));
                            used += ratio;
                        }
                        assert_eq!(pcm.read_mix(&mut cursor, end, &mut out, ratio), used);
                        assert_eq!(cursor, reference);
                        assert_eq!(out, expected);
                    }
                }
            }
        }
    }

    #[test]
    fn pcm_snapshot_stops_at_wrapped_boundary_while_writer_advances() {
        let pcm = Pcm::default();
        pcm.published.store(u32::MAX - 1, Ordering::Relaxed);
        let mut cursor = pcm.cursor();
        let frames = [[i16::MIN, i16::MAX], [i16::MAX, i16::MIN]];
        pcm.push_frames(frames.into_iter().inspect(|_| assert_eq!(pcm.cursor(), cursor)));
        let end = pcm.cursor();
        pcm.push([5, 6]);
        assert_eq!(pcm.pop_before(&mut cursor, end), Some(frames[0]));
        assert_eq!(pcm.pop_before(&mut cursor, end), Some(frames[1]));
        assert_eq!(pcm.pop_before(&mut cursor, end), None);
        assert_eq!(pcm.pop(&mut cursor), Some([5, 6]));
    }

    #[test]
    fn pcm_drops_oldest_frames_on_overrun() {
        let pcm = Pcm::default();
        let mut cursor = 0;
        assert_eq!(pcm.pop(&mut cursor), None);
        pcm.push_frames((0..RING_FRAMES + 3).map(|frame| [frame as i16, -(frame as i16)]));
        assert_eq!(pcm.pop(&mut cursor), Some([3, -3]));
    }
}
