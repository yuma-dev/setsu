use crate::sl_ui::{MainWindow, TrayCommand, WindowActions};
use raw_window_handle::RawWindowHandle;
use slint::ComponentHandle;
use std::cell::Cell;
use std::os::windows::ffi::OsStrExt;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, ERROR_FILE_NOT_FOUND, GetLastError, HANDLE, HINSTANCE, HWND,
    LPARAM, LRESULT, POINT, WPARAM,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{
    HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ, RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW,
};
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::Shell::{
    DefSubclassProc, NIF_ICON, NIF_MESSAGE, NIF_SHOWTIP, NIF_TIP, NIM_ADD, NIM_DELETE,
    NIM_SETFOCUS, NIM_SETVERSION, NIN_SELECT, NOTIFYICON_VERSION_4, NOTIFYICONDATAW,
    RemoveWindowSubclass, SetWindowSubclass, Shell_NotifyIconW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreatePopupMenu, DestroyMenu, FindWindowW, GetCursorPos, GetSystemMetrics, HICON,
    ICON_BIG, ICON_SMALL, IDI_APPLICATION, IMAGE_ICON, IsIconic, IsWindowVisible, LR_SHARED,
    LoadIconW, LoadImageW, MF_STRING, PBT_APMRESUMEAUTOMATIC, PostMessageW, RegisterWindowMessageW,
    SIZE_MINIMIZED, SM_CXICON, SM_CXSMICON, SM_CYICON, SM_CYSMICON, SW_HIDE, SW_RESTORE, SW_SHOW,
    SendMessageW, SetForegroundWindow, ShowWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu,
    WM_APP, WM_CONTEXTMENU, WM_LBUTTONDBLCLK, WM_NCDESTROY, WM_NULL, WM_POWERBROADCAST, WM_SETICON,
    WM_SIZE,
};
use windows::core::{PCWSTR, w};

const ID: usize = 1;
const APP_ICON_RESOURCE_ID: u16 = 1;
const CALLBACK: u32 = WM_APP + 31;
const NIN_KEYSELECT: u32 = NIN_SELECT | 1;
const STARTUP: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const STARTUP_APP: PCWSTR = w!("Setsu Mix");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartupMode {
    Off,
    Tray,
    MixOnly,
}

pub fn startup_mode() -> Result<StartupMode, String> {
    let mut size = 0u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            STARTUP,
            STARTUP_APP,
            RRF_RT_REG_SZ,
            None,
            None,
            Some(&mut size),
        )
    };
    if result == ERROR_FILE_NOT_FOUND {
        return Ok(StartupMode::Off);
    }
    result.ok().map_err(|error| error.to_string())?;
    let mut buf = vec![0u16; (size as usize).div_ceil(2).max(1)];
    let mut read_size = (buf.len() * 2) as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            STARTUP,
            STARTUP_APP,
            RRF_RT_REG_SZ,
            None,
            Some(buf.as_mut_ptr().cast()),
            Some(&mut read_size),
        )
    };
    result.ok().map_err(|error| error.to_string())?;
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    let value = String::from_utf16_lossy(&buf[..len]);
    if value.contains("--apply-routing") { Ok(StartupMode::MixOnly) } else { Ok(StartupMode::Tray) }
}

pub fn set_startup_mode(mode: StartupMode, stream_deck: bool) -> Result<(), String> {
    let result = match mode {
        StartupMode::Off => unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, STARTUP, STARTUP_APP) },
        StartupMode::Tray | StartupMode::MixOnly => {
            let exe = std::env::current_exe().map_err(|error| error.to_string())?;
            let mut command = vec![b'"' as u16];
            command.extend(exe.as_os_str().encode_wide());
            if mode == StartupMode::MixOnly {
                command.extend("\" --apply-routing".encode_utf16());
            } else {
                command.extend("\" --start-hidden".encode_utf16());
                if stream_deck {
                    command.extend(" --experimental-stream-deck".encode_utf16());
                }
            }
            command.push(0);
            if command.len() > 260 {
                return Err("The executable path is too long for Windows sign-in startup".into());
            }
            unsafe {
                RegSetKeyValueW(
                    HKEY_CURRENT_USER,
                    STARTUP,
                    STARTUP_APP,
                    REG_SZ.0,
                    Some(command.as_ptr().cast()),
                    size_of_val(command.as_slice()) as u32,
                )
            }
        }
    };
    if mode == StartupMode::Off && result == ERROR_FILE_NOT_FOUND {
        Ok(())
    } else {
        result.ok().map_err(|error| error.to_string())
    }
}

pub struct MixerInstance(HANDLE);

impl MixerInstance {
    pub fn open() -> windows::core::Result<Option<Self>> {
        let handle = unsafe { CreateMutexW(None, false, w!("Local\\OpenWaveMixer"))? };
        if unsafe { GetLastError() } != ERROR_ALREADY_EXISTS {
            return Ok(Some(Self(handle)));
        }
        let _ = unsafe { CloseHandle(handle) };
        if let Ok(window) = unsafe { FindWindowW(PCWSTR::null(), w!("Setsu Mix")) } {
            unsafe {
                let _ = ShowWindow(window, SW_RESTORE);
                let _ = SetForegroundWindow(window);
                let _ =
                    PostMessageW(Some(window), CALLBACK, WPARAM(1), LPARAM(NIN_SELECT as isize));
            }
        }
        Ok(None)
    }
}

impl Drop for MixerInstance {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub struct Tray {
    window: HWND,
    state: Box<State>,
}

struct State {
    ui: slint::Weak<MainWindow>,
    rebuild: u32,
    has_icon: Cell<bool>,
    resumed: Cell<bool>,
    minimized: Cell<bool>,
}

impl Tray {
    pub fn open_raw(raw: RawWindowHandle, ui: &MainWindow) -> Option<Self> {
        let RawWindowHandle::Win32(handle) = raw else {
            return None;
        };
        let window = HWND(handle.hwnd.get() as _);
        set_window_icon(window);
        let state = Box::new(State {
            ui: ui.as_weak(),
            rebuild: unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) },
            has_icon: Cell::new(false),
            resumed: Cell::new(false),
            minimized: Cell::new(unsafe { IsIconic(window) }.as_bool()),
        });
        if !unsafe {
            SetWindowSubclass(window, Some(event), ID, (&*state as *const State) as usize)
        }
        .as_bool()
        {
            return None;
        }
        state.has_icon.set(add_icon(window));
        Some(Self { window, state })
    }

    pub fn has_icon(&self) -> bool {
        self.state.has_icon.get()
    }

    pub fn apply_window_icon(&self) {
        set_window_icon(self.window);
    }

    pub fn take_resume(&self) -> bool {
        self.state.resumed.replace(false)
    }

    pub fn hide_window(&self) {
        unsafe {
            let _ = ShowWindow(self.window, SW_HIDE);
        }
    }

    pub fn show_window(&self) {
        unsafe {
            let _ = ShowWindow(self.window, SW_SHOW);
            let _ = ShowWindow(self.window, SW_RESTORE);
            let _ = SetForegroundWindow(self.window);
        }
    }

    pub fn begin_drag_move(&self) {
        drag_move_hwnd(self.window);
    }

    pub fn begin_drag_move_raw(raw: RawWindowHandle) {
        if let RawWindowHandle::Win32(handle) = raw {
            drag_move_hwnd(HWND(handle.hwnd.get() as _));
        }
    }

    pub fn is_visible(&self) -> bool {
        unsafe { IsWindowVisible(self.window).as_bool() && !IsIconic(self.window).as_bool() }
    }

    pub fn display_refresh_hz(&self) -> u32 {
        monitor_refresh_hz(Some(self.window))
    }
}

pub fn primary_refresh_hz() -> u32 {
    monitor_refresh_hz(None)
}

fn monitor_refresh_hz(hwnd: Option<HWND>) -> u32 {
    use windows::Win32::Graphics::Gdi::{
        DEVMODEW, ENUM_CURRENT_SETTINGS, EnumDisplaySettingsW, GetMonitorInfoW,
        MONITOR_DEFAULTTONEAREST, MONITORINFOEXW, MonitorFromWindow,
    };

    let device_name: Option<[u16; 32]> = hwnd.and_then(|w| {
        let monitor = unsafe { MonitorFromWindow(w, MONITOR_DEFAULTTONEAREST) };
        if monitor.is_invalid() {
            return None;
        }
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
            Some(info.szDevice)
        } else {
            None
        }
    });

    let mut dm = DEVMODEW { dmSize: size_of::<DEVMODEW>() as u16, ..Default::default() };
    let name_ptr = device_name.as_ref().map_or(PCWSTR::null(), |n| PCWSTR(n.as_ptr()));
    let ok = unsafe { EnumDisplaySettingsW(name_ptr, ENUM_CURRENT_SETTINGS, &mut dm) }.as_bool();
    if ok && dm.dmDisplayFrequency >= 30 && dm.dmDisplayFrequency <= 360 {
        dm.dmDisplayFrequency
    } else {
        60
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &icon_data(self.window));
            let _ = RemoveWindowSubclass(self.window, Some(event), ID);
        }
    }
}

fn drag_move_hwnd(window: HWND) {
    use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
    use windows::Win32::UI::WindowsAndMessaging::{
        HTCAPTION, SendMessageW, WM_LBUTTONUP, WM_NCLBUTTONDOWN,
    };
    unsafe {
        let _ = ReleaseCapture();
        let _ = SendMessageW(
            window,
            WM_NCLBUTTONDOWN,
            Some(WPARAM(HTCAPTION as usize)),
            Some(LPARAM(0)),
        );
        let _ = PostMessageW(Some(window), WM_LBUTTONUP, WPARAM(0), LPARAM(0));
    }
}

fn icon_data(window: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: window,
        uID: ID as u32,
        ..Default::default()
    }
}

fn load_app_icon(width: i32, height: i32) -> Option<HICON> {
    unsafe {
        if let Ok(module) = GetModuleHandleW(None) {
            let instance = Some(HINSTANCE(module.0));
            let resource = PCWSTR(APP_ICON_RESOURCE_ID as usize as *const u16);
            if let Ok(handle) = LoadImageW(instance, resource, IMAGE_ICON, width, height, LR_SHARED)
                && !handle.is_invalid()
            {
                return Some(HICON(handle.0));
            }
            if let Ok(icon) = LoadIconW(instance, resource) {
                return Some(icon);
            }
        }
        LoadIconW(None, IDI_APPLICATION).ok()
    }
}

fn load_tray_icon() -> Option<HICON> {
    unsafe { load_app_icon(GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON)) }
}

fn set_window_icon(window: HWND) {
    unsafe {
        if let Some(big) = load_app_icon(GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON)) {
            let _ = SendMessageW(
                window,
                WM_SETICON,
                Some(WPARAM(ICON_BIG as usize)),
                Some(LPARAM(big.0 as isize)),
            );
        }
        if let Some(small) = load_tray_icon() {
            let _ = SendMessageW(
                window,
                WM_SETICON,
                Some(WPARAM(ICON_SMALL as usize)),
                Some(LPARAM(small.0 as isize)),
            );
        }
    }
}

fn add_icon(window: HWND) -> bool {
    let Some(icon) = load_tray_icon() else {
        return false;
    };
    let mut data = icon_data(window);
    data.hIcon = icon;
    data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP;
    data.uCallbackMessage = CALLBACK;
    for (out, character) in data.szTip.iter_mut().zip("Setsu Mix".encode_utf16()) {
        *out = character;
    }
    unsafe {
        if !Shell_NotifyIconW(NIM_ADD, &data).as_bool() {
            return false;
        }
        data.Anonymous.uVersion = NOTIFYICON_VERSION_4;
        if Shell_NotifyIconW(NIM_SETVERSION, &data).as_bool() {
            return true;
        }
        let _ = Shell_NotifyIconW(NIM_DELETE, &data);
        false
    }
}

unsafe extern "system" fn event(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    let state = unsafe { &*(data as *const State) };
    if message == CALLBACK {
        let ui = state.ui.clone();
        let command = match lparam.0 as u32 & 0xFFFF {
            NIN_SELECT | NIN_KEYSELECT if wparam.0 == 1 => TrayCommand::Restore,
            WM_LBUTTONDBLCLK => TrayCommand::Restore,
            NIN_SELECT | NIN_KEYSELECT => TrayCommand::ToggleMiniMixer,
            WM_CONTEXTMENU => match menu(window) {
                1 => TrayCommand::Restore,
                2 => TrayCommand::ToggleMiniMixer,
                3 => TrayCommand::Quit,
                _ => return LRESULT(0),
            },
            _ => return LRESULT(0),
        };
        let _ = ui.upgrade_in_event_loop(move |win| {
            win.global::<WindowActions>().invoke_tick(command);
        });
        return LRESULT(0);
    }
    if message == WM_SIZE {
        let minimized = wparam.0 == SIZE_MINIMIZED as usize;
        if state.minimized.replace(minimized) && !minimized {
            let _ = state.ui.upgrade_in_event_loop(|win| {
                win.global::<WindowActions>().invoke_tick(TrayCommand::None);
            });
        }
    }
    if message == WM_POWERBROADCAST && wparam.0 == PBT_APMRESUMEAUTOMATIC as usize {
        state.resumed.set(true);
        return LRESULT(1);
    }
    if message == WM_NCDESTROY {
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &icon_data(window));
            let _ = RemoveWindowSubclass(window, Some(event), ID);
        }
    } else if message == state.rebuild && state.rebuild != 0 {
        state.has_icon.set(add_icon(window));
    }
    unsafe { DefSubclassProc(window, message, wparam, lparam) }
}

fn menu(window: HWND) -> i32 {
    unsafe {
        let Ok(menu) = CreatePopupMenu() else {
            return 0;
        };
        let mut point = POINT::default();
        let choice = if AppendMenuW(menu, MF_STRING, 1, w!("Show Setsu Mix")).is_ok()
            && AppendMenuW(menu, MF_STRING, 2, w!("Quick Mixer")).is_ok()
            && AppendMenuW(menu, MF_STRING, 3, w!("Quit")).is_ok()
            && GetCursorPos(&mut point).is_ok()
        {
            let _ = SetForegroundWindow(window);
            let result = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                point.x,
                point.y,
                None,
                window,
                None,
            );
            let _ = PostMessageW(Some(window), WM_NULL, WPARAM(0), LPARAM(0));
            result.0
        } else {
            0
        };
        let _ = DestroyMenu(menu);
        let _ = Shell_NotifyIconW(NIM_SETFOCUS, &icon_data(window));
        choice
    }
}
