// the volume keys, taken from windows while someone listens ("keys" on the control socket, the overlay).
// RegisterHotKey and no hook: it works in front of admin games too, and when the listener or the engine
// goes away the keys are windows' again by themselves
use std::io::{BufRead, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use windows::Win32::Foundation::{LPARAM, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, HOT_KEY_MODIFIERS, MOD_NOREPEAT, MOD_SHIFT, RegisterHotKey, UnregisterHotKey, VK_SHIFT,
    VK_VOLUME_DOWN, VK_VOLUME_MUTE, VK_VOLUME_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    MSG, MWMO_INPUTAVAILABLE, MsgWaitForMultipleObjectsEx, PM_REMOVE, PeekMessageW, PostThreadMessageW, QS_ALLINPUT,
    WM_HOTKEY, WM_QUIT,
};

static HELD: AtomicBool = AtomicBool::new(false);
// the thread that has the keys, 0 without one
static THREAD: AtomicU32 = AtomicU32::new(0);
// the keys drawn on the setup page. mute and shift can be held there with the mouse
static DRAWN_MUTE: AtomicBool = AtomicBool::new(false);
static DRAWN_SHIFT: AtomicBool = AtomicBool::new(false);
// the setup is on screen, the app in front is the one behind it
static SETUP: AtomicBool = AtomicBool::new(false);

/// setsu has the keys, windows' volume of a source is nobody's slider then
pub(crate) fn held() -> bool {
    HELD.load(Ordering::Relaxed)
}

/// a key pressed on the setup page counts like the one on the keyboard
pub(crate) fn press(body: &Value) -> Value {
    if let Some(shift) = body["shift"].as_bool() {
        DRAWN_SHIFT.store(shift, Ordering::Relaxed);
    }
    let Some((vk, name)) = KEYS.iter().find(|(_, name)| body["key"] == *name) else {
        return json!({ "ok": true });
    };
    if *name == "mute" {
        DRAWN_MUTE.store(body["up"] != true, Ordering::Relaxed);
    }
    let thread = THREAD.load(Ordering::Relaxed);
    if thread == 0 {
        return json!({ "error": "Setsu does not have the volume keys" });
    }
    if body["up"] != true {
        let shift = if DRAWN_SHIFT.load(Ordering::Relaxed) || down(VK_SHIFT.0) { MOD_SHIFT.0 } else { 0 };
        let lparam = LPARAM(((u32::from(*vk) << 16) | shift) as isize);
        let _ = unsafe { PostThreadMessageW(thread, WM_HOTKEY, WPARAM(0), lparam) };
    }
    json!({ "ok": true })
}

const KEYS: [(u16, &str); 3] = [(VK_VOLUME_UP.0, "up"), (VK_VOLUME_DOWN.0, "down"), (VK_VOLUME_MUTE.0, "mute")];
// shift let go while the overlay is up is a choice too, nobody cares after this
const FOLLOW_SHIFT: Duration = Duration::from_secs(4);
// presses closer than this are one go, the overlay knows already what is loud and in front
const SAME_GO: Duration = Duration::from_millis(1200);

struct Hotkeys;

impl Hotkeys {
    // a hotkey fits its modifiers exactly, without all of them windows gets the key while someone
    // crouches with ctrl
    fn take() -> Option<Self> {
        let mut taken = Some(Self);
        for (key, (vk, _)) in KEYS.iter().enumerate() {
            for mods in 0..16_u32 {
                let once = if *vk == VK_VOLUME_MUTE.0 { MOD_NOREPEAT } else { HOT_KEY_MODIFIERS(0) };
                let id = (key as i32) * 16 + mods as i32 + 1;
                let ok = unsafe { RegisterHotKey(None, id, HOT_KEY_MODIFIERS(mods) | once, u32::from(*vk)) };
                if ok.is_err() && mods == 0 {
                    taken = None;
                }
            }
        }
        if taken.is_none() {
            drop(Self);
        }
        taken
    }
}

impl Drop for Hotkeys {
    fn drop(&mut self) {
        for id in 1..=48 {
            let _ = unsafe { UnregisterHotKey(None, id) };
        }
    }
}

fn down(vk: u16) -> bool {
    unsafe { GetAsyncKeyState(i32::from(vk)) < 0 }
}

/// runs until the client hangs up. `loud` asks the mixer how loud each source has been
pub(crate) fn serve(mut reader: impl BufRead + Send, mut writer: TcpStream, id: &Value, loud: impl Fn() -> Value) {
    let Some(_keys) = Hotkeys::take() else {
        let _ = writeln!(writer, "{}", json!({ "error": "Another program has the volume keys", "id": id }));
        return;
    };
    if writeln!(writer, "{}", json!({ "ok": true, "id": id })).is_err() {
        return;
    }
    HELD.store(true, Ordering::Relaxed);
    let thread = unsafe { GetCurrentThreadId() };
    THREAD.store(thread, Ordering::Relaxed);
    std::thread::scope(|scope| {
        scope.spawn(move || {
            let mut line = String::new();
            while reader.read_line(&mut line).is_ok_and(|read| read > 0) {
                if let Some(on) = serde_json::from_str::<Value>(&line).ok().and_then(|line| line["setup"].as_bool()) {
                    SETUP.store(on, Ordering::Relaxed);
                }
                line.clear();
            }
            let _ = unsafe { PostThreadMessageW(thread, WM_QUIT, WPARAM(0), LPARAM(0)) };
        });
        listen(&mut writer, &loud);
        // the reader sits on the socket when it was the writer that failed
        let _ = writer.shutdown(std::net::Shutdown::Both);
    });
    THREAD.store(0, Ordering::Relaxed);
    for flag in [&HELD, &SETUP, &DRAWN_MUTE, &DRAWN_SHIFT] {
        flag.store(false, Ordering::Relaxed);
    }
}

fn listen(writer: &mut TcpStream, loud: &impl Fn() -> Value) {
    let mut say = |event: Value| writeln!(writer, "{event}").is_ok();
    let mut last: Option<Instant> = None;
    let mut mute_held = false;
    let mut shift = false;
    loop {
        let mut message = MSG::default();
        while unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
            if message.message == WM_QUIT {
                return;
            }
            if message.message != WM_HOTKEY {
                continue;
            }
            let (mods, vk) = (message.lParam.0 as u32 & 0xffff, (message.lParam.0 as u32 >> 16) as u16);
            let Some((_, key)) = KEYS.iter().find(|(known, _)| *known == vk) else { continue };
            shift = mods & MOD_SHIFT.0 != 0;
            let fresh = last.is_none_or(|at| at.elapsed() > SAME_GO);
            last = Some(Instant::now());
            let mut event = json!({ "key": key, "shift": shift });
            if fresh {
                event["loud"] = loud();
                // a com walk of a few ms, only waited for when it is what gets moved
                if shift {
                    event["front"] = front();
                }
            }
            if !say(event) || (fresh && !shift && !say(json!({ "front": front() }))) {
                return;
            }
            mute_held |= *key == "mute";
        }
        if mute_held && !down(VK_VOLUME_MUTE.0) && !DRAWN_MUTE.load(Ordering::Relaxed) {
            mute_held = false;
            if !say(json!({ "key": "mute", "up": true })) {
                return;
            }
        }
        let follow = last.is_some_and(|at| at.elapsed() < FOLLOW_SHIFT);
        let now = down(VK_SHIFT.0) || DRAWN_SHIFT.load(Ordering::Relaxed);
        if follow && now != shift {
            shift = now;
            if !say(json!({ "shift": shift })) {
                return;
            }
        }
        let wait = if mute_held { 10 } else if follow { 40 } else { u32::MAX };
        unsafe { MsgWaitForMultipleObjectsEx(None, wait, QS_ALLINPUT, MWMO_INPUTAVAILABLE) };
    }
}

fn front() -> Value {
    let front = if SETUP.load(Ordering::Relaxed) {
        crate::app_routing::foreground_behind("Setsu")
    } else {
        crate::app_routing::foreground()
    };
    json!({ "source": front.channel, "name": front.name })
}
