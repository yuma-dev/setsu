//! Discord local RPC transport: a Windows named pipe carrying length-prefixed
//! JSON frames. Wire format: LE `u32` opcode, LE `u32` payload length, then
//! that many bytes of UTF-8 JSON. Probes `\\.\pipe\discord-ipc-0` through
//! `-9` and uses the first that connects.

use std::fs::{File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use crossbeam_channel::{Receiver, Sender};
use parking_lot::Mutex;
use serde_json::Value;
use tracing::trace;
use windows::Win32::Foundation::{CloseHandle, ERROR_IO_PENDING, ERROR_MORE_DATA, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Storage::FileSystem::{ReadFile, WriteFile, FILE_FLAG_OVERLAPPED};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

/// RPC opcodes (outer frame type, distinct from `cmd` inside a `FRAME` payload).
pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

/// how often a parked read looks at the stop flag. Discord usually closes the pipe after our
/// OP_CLOSE, which ends the read right away
const STOP_CHECK_MS: u32 = 250;

/// One decoded inbound message: opcode and parsed JSON body.
pub type Frame = (u32, Value);

/// Live connection to the Discord client. A dedicated thread drains the read
/// half into `frames`; the write half is a mutex-guarded clone so any thread can send.
pub struct Connection {
    writer: Mutex<File>,
    pub frames: Receiver<Frame>,
    /// set on drop: the reader holds its own handle to the pipe, and Discord counts the
    /// connection as open until that one closes too. Leaked readers filled Discord up until it
    /// refused every new connection with 1006 "Server at capacity".
    stop: Arc<AtomicBool>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        // tell Discord we're leaving, as the protocol expects, before the handles close
        let _ = self.send(OP_CLOSE, &serde_json::json!({}));
        self.stop.store(true, Ordering::Relaxed);
    }
}

impl Connection {
    /// Probes `discord-ipc-0..9`, errors if none accept (Discord not running).
    pub fn connect() -> Result<Self> {
        for i in 0..10 {
            let path = format!(r"\\.\pipe\discord-ipc-{i}");
            // overlapped, so the reader can park in ReadFile while another thread writes. on a
            // synchronous handle the two serialize on the shared file object and deadlock.
            // std's read/write can't drive an overlapped handle, both go through `Event` below
            match OpenOptions::new()
                .read(true)
                .write(true)
                .custom_flags(FILE_FLAG_OVERLAPPED.0)
                .open(&path)
            {
                Ok(file) => {
                    let reader = file
                        .try_clone()
                        .map_err(|e| anyhow!("clone pipe handle: {e}"))?;
                    let (tx, rx) = crossbeam_channel::unbounded();
                    let stop = Arc::new(AtomicBool::new(false));
                    let reader_stop = Arc::clone(&stop);
                    std::thread::Builder::new()
                        .name("clipdip-discord-rx".into())
                        .spawn(move || read_loop(reader, tx, reader_stop))
                        .map_err(|e| anyhow!("spawn reader: {e}"))?;
                    return Ok(Self {
                        writer: Mutex::new(file),
                        frames: rx,
                        stop,
                    });
                }
                Err(_) => continue,
            }
        }
        Err(anyhow!("no Discord IPC pipe found (is Discord running?)"))
    }

    /// Serializes `payload` to JSON, framed with the opcode + length header.
    pub fn send(&self, op: u32, payload: &Value) -> Result<()> {
        let data = serde_json::to_vec(payload)?;
        // header and body in one write, the way other RPC clients send a frame
        let mut frame = Vec::with_capacity(8 + data.len());
        frame.extend_from_slice(&op.to_le_bytes());
        frame.extend_from_slice(&(data.len() as u32).to_le_bytes());
        frame.extend_from_slice(&data);
        let f = self.writer.lock();
        write_all(&f, &frame)
    }

    /// RPC `FRAME` shape `{cmd, args, nonce}`; nonce lets the caller match the response.
    pub fn send_command(&self, cmd: &str, args: Value, nonce: &str) -> Result<()> {
        self.send(
            OP_FRAME,
            &serde_json::json!({ "cmd": cmd, "args": args, "nonce": nonce }),
        )
    }

    /// Reply to a `PING` with the same payload as `PONG`, keeps idle connections alive.
    pub fn pong(&self, payload: &Value) -> Result<()> {
        self.send(OP_PONG, payload)
    }
}

/// manual-reset event for one OVERLAPPED, closed on drop
struct Event(HANDLE);

impl Event {
    fn new() -> Result<Self> {
        let h = unsafe { CreateEventW(None, true, false, None) }.map_err(|e| anyhow!("CreateEventW: {e}"))?;
        Ok(Self(h))
    }
}

impl Drop for Event {
    fn drop(&mut self) {
        // SAFETY: from CreateEventW, closed exactly once
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn pipe_handle(f: &File) -> HANDLE {
    HANDLE(f.as_raw_handle() as _)
}

fn write_all(file: &File, mut buf: &[u8]) -> Result<()> {
    let h = pipe_handle(file);
    let event = Event::new()?;
    while !buf.is_empty() {
        let mut ov = OVERLAPPED { hEvent: event.0, ..Default::default() };
        // SAFETY: buf and ov outlive the write, GetOverlappedResult waits for it to finish
        if let Err(e) = unsafe { WriteFile(h, Some(buf), None, Some(&mut ov)) } {
            if e.code() != ERROR_IO_PENDING.to_hresult() {
                return Err(anyhow!("pipe write: {e}"));
            }
        }
        let mut n = 0u32;
        unsafe { GetOverlappedResult(h, &ov, &mut n, true) }.map_err(|e| anyhow!("pipe write: {e}"))?;
        if n == 0 {
            return Err(anyhow!("pipe write: 0 bytes"));
        }
        buf = &buf[n as usize..];
    }
    Ok(())
}

/// Parks in an overlapped ReadFile until Discord sends something, waking only to check `stop`.
/// The old loop peeked every 5 ms, 200 wakeups a second per connection for a pipe that is
/// quiet nearly all the time.
fn read_loop(reader: File, tx: Sender<Frame>, stop: Arc<AtomicBool>) {
    let handle = pipe_handle(&reader);
    let Ok(event) = Event::new() else { return };
    let mut chunk = vec![0u8; 16 * 1024];
    let mut acc: Vec<u8> = Vec::new();
    loop {
        let mut ov = OVERLAPPED { hEvent: event.0, ..Default::default() };
        // SAFETY: chunk and ov stay put until the read completes or is cancelled and waited
        // out below, nothing touches chunk before that
        if let Err(e) = unsafe { ReadFile(handle, Some(&mut chunk), None, Some(&mut ov)) } {
            let c = e.code();
            if c != ERROR_IO_PENDING.to_hresult() && c != ERROR_MORE_DATA.to_hresult() {
                break; // pipe closed or broken
            }
        }
        let mut cancelled = false;
        loop {
            let w = unsafe { WaitForSingleObject(event.0, STOP_CHECK_MS) };
            if w == WAIT_OBJECT_0 {
                break;
            }
            if w != WAIT_TIMEOUT || stop.load(Ordering::Relaxed) {
                cancelled = true;
                break;
            }
        }
        let mut n = 0u32;
        if cancelled {
            // the connection was dropped: wait out the cancel so chunk is free, then returning
            // drops our handle, which closes the pipe
            unsafe {
                let _ = CancelIoEx(handle, Some(&ov));
                let _ = GetOverlappedResult(handle, &ov, &mut n, true);
            }
            break;
        }
        if let Err(e) = unsafe { GetOverlappedResult(handle, &ov, &mut n, false) } {
            // more data is a message-mode partial read, n bytes are still valid
            if e.code() != ERROR_MORE_DATA.to_hresult() {
                break;
            }
        }
        acc.extend_from_slice(&chunk[..n as usize]);
        // drain every complete frame currently buffered
        loop {
            if acc.len() < 8 {
                break;
            }
            let op = u32::from_le_bytes([acc[0], acc[1], acc[2], acc[3]]);
            let len = u32::from_le_bytes([acc[4], acc[5], acc[6], acc[7]]) as usize;
            if acc.len() < 8 + len {
                break;
            }
            let body = acc[8..8 + len].to_vec();
            acc.drain(0..8 + len);
            let val: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let preview: String = String::from_utf8_lossy(&body).chars().take(160).collect();
            // trace: the 2 s voice poll made these 86% of the log, a 256 KB tail held ~20 min
            trace!("discord: <- op={op} len={len} {preview}");
            if tx.send((op, val)).is_err() {
                return; // manager gone
            }
        }
        if stop.load(Ordering::Relaxed) {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs Discord running, takes about a minute. A reconnect from the same process gets READY
    /// only after Discord's ~30 s hold; this must still succeed, and dropped connections must
    /// not pile up into 1006 "Server at capacity".
    #[test]
    #[ignore]
    fn reconnects_wait_out_discords_hold() {
        for i in 0..3 {
            let t = std::time::Instant::now();
            let conn = Connection::connect().expect("Discord running");
            crate::handshake(&conn, crate::CLIENT_ID).unwrap_or_else(|e| panic!("round {i}: {e:#}"));
            eprintln!("round {i}: READY after {:?}", t.elapsed());
            drop(conn);
        }
    }

    /// Needs Discord running. An idle connection should cost next to nothing: the reader parks
    /// in ReadFile instead of peeking.
    #[test]
    #[ignore]
    fn idle_connection_is_quiet() {
        use windows::Win32::Foundation::FILETIME;
        use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
        fn cpu_ms() -> f64 {
            let (mut a, mut b, mut k, mut u) = (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            unsafe { GetProcessTimes(GetCurrentProcess(), &mut a, &mut b, &mut k, &mut u) }.unwrap();
            let t = |f: FILETIME| ((f.dwHighDateTime as u64) << 32 | f.dwLowDateTime as u64) as f64 / 10_000.0;
            t(k) + t(u)
        }
        let conn = Connection::connect().expect("Discord running");
        crate::handshake(&conn, crate::CLIENT_ID).expect("handshake");
        let c0 = cpu_ms();
        std::thread::sleep(std::time::Duration::from_secs(15));
        let spent = cpu_ms() - c0;
        eprintln!("idle 15 s: {spent:.1} ms cpu");
        // a ping round trip still works on the parked reader
        conn.send(OP_PING, &serde_json::json!({ "n": 1 })).expect("ping");
        drop(conn);
        assert!(spent < 50.0, "{spent} ms");
    }
}
