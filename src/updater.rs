use serde::Deserialize;
use std::fs::File;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc::{self, Receiver};
use std::thread;

use windows::Win32::Networking::WinHttp::{
    URL_COMPONENTS, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
    WINHTTP_OPEN_REQUEST_FLAGS, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER,
    WINHTTP_QUERY_STATUS_CODE, WinHttpCloseHandle, WinHttpConnect, WinHttpCrackUrl, WinHttpOpen,
    WinHttpOpenRequest, WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData,
    WinHttpReceiveResponse, WinHttpSendRequest,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{PCWSTR, PWSTR};

pub const REPO_URL: &str = "https://github.com/heyngra/openwave";
pub const DEFAULT_FEED: &str = "https://api.github.com/repos/heyngra/openwave";
pub const NOTE_LINES: usize = 4;

const MAX_RELEASE_JSON_BYTES: usize = 1 << 20;
const MAX_DOWNLOAD_BYTES: u64 = 512 << 20;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssetKind {
    Msi,
    Zip,
    Exe,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub kind: AssetKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub version: String,
    pub notes: String,
    pub published: String,
    pub html_url: String,
    pub asset: Option<ReleaseAsset>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum Phase {
    #[default]
    Unchecked,
    Checking,
    UpToDate,
    Available,
    Downloading {
        done: u64,
        total: u64,
    },
    Ready {
        path: PathBuf,
        kind: AssetKind,
    },
    Failed(String),
}

enum Event {
    Checked(Result<Release, String>),
    Progress { done: u64, total: u64 },
    Downloaded(Result<(PathBuf, AssetKind), String>),
}

pub struct Updater {
    pub phase: Phase,
    pub release: Option<Release>,
    pub running: String,
    rx: Option<Receiver<Event>>,
}

impl Default for Updater {
    fn default() -> Self {
        Self::new()
    }
}

impl Updater {
    pub fn new() -> Self {
        Self {
            phase: Phase::Unchecked,
            release: None,
            running: env!("CARGO_PKG_VERSION").to_owned(),
            rx: None,
        }
    }

    pub fn busy(&self) -> bool {
        matches!(self.phase, Phase::Checking | Phase::Downloading { .. })
    }

    pub fn check(&mut self) {
        if self.busy() {
            return;
        }
        let feed = feed_base();
        let prefer_msi = running_from_msi_install();
        let (tx, rx) = mpsc::channel();
        self.rx = Some(rx);
        self.phase = Phase::Checking;
        thread::spawn(move || {
            let result = fetch_latest_release(&feed, prefer_msi);
            let _ = tx.send(Event::Checked(result));
        });
    }

    pub fn download(&mut self) {
        if self.busy() {
            return;
        }
        let Some(release) = self.release.clone() else {
            return;
        };
        let Some(asset) = release.asset.clone() else {
            let url =
                if release.html_url.is_empty() { REPO_URL.to_owned() } else { release.html_url };
            if let Err(err) = open_url(&url) {
                self.phase = Phase::Failed(err);
            }
            return;
        };

        let (tx, rx) = mpsc::channel();
        self.rx = Some(rx);
        self.phase = Phase::Downloading { done: 0, total: asset.size };
        let version = release.version;
        thread::spawn(move || {
            let result = download_asset(&version, &asset, |done, total| {
                let _ = tx.send(Event::Progress { done, total });
            });
            let _ = tx.send(Event::Downloaded(result.map(|path| (path, asset.kind))));
        });
    }

    pub fn poll(&mut self) -> bool {
        let Some(rx) = self.rx.as_ref() else {
            return false;
        };
        let mut changed = false;
        let mut finished = false;
        while let Ok(event) = rx.try_recv() {
            changed = true;
            match event {
                Event::Checked(Ok(release)) => {
                    finished = true;
                    if is_newer(&release.version, &self.running) {
                        self.release = Some(release);
                        self.phase = Phase::Available;
                    } else {
                        self.release = Some(release);
                        self.phase = Phase::UpToDate;
                    }
                }
                Event::Checked(Err(err)) => {
                    finished = true;
                    self.phase = Phase::Failed(err);
                }
                Event::Progress { done, total } => {
                    self.phase = Phase::Downloading { done, total };
                }
                Event::Downloaded(Ok((path, kind))) => {
                    finished = true;
                    self.phase = Phase::Ready { path, kind };
                }
                Event::Downloaded(Err(err)) => {
                    finished = true;
                    self.phase = Phase::Failed(err);
                }
            }
        }
        if finished {
            self.rx = None;
        }
        changed
    }

    pub fn launch_installer(&mut self) -> Result<bool, String> {
        let Phase::Ready { path, kind } = &self.phase else {
            return Ok(false);
        };
        if !path.is_file() {
            let msg = "Downloaded update file is no longer present".to_owned();
            self.phase = Phase::Failed(msg.clone());
            return Err(msg);
        }
        match *kind {
            AssetKind::Msi | AssetKind::Zip | AssetKind::Exe => {
                spawn_update_helper(path, *kind)?;
                Ok(true)
            }
        }
    }

    pub fn release_notes_bullets(&self) -> Vec<String> {
        self.release.as_ref().map(|r| first_lines(&r.notes, NOTE_LINES)).unwrap_or_default()
    }

    pub fn release_url(&self) -> Option<&str> {
        self.release.as_ref().map(|r| r.html_url.as_str()).filter(|url| !url.is_empty())
    }
}

fn feed_base() -> String {
    std::env::var("OPENWAVE_UPDATE_FEED")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_FEED.to_owned())
}

fn running_from_msi_install() -> bool {
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let lower = exe.to_string_lossy().to_ascii_lowercase();
    lower.contains("\\program files\\") || lower.contains("\\appdata\\local\\programs\\")
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    size: u64,
    browser_download_url: String,
}

#[derive(Deserialize)]
struct GhLatest {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

pub fn parse_release(json: &[u8], prefer_msi: bool) -> Result<Release, String> {
    let latest: GhLatest =
        serde_json::from_slice(json).map_err(|_| "The release feed is not valid".to_owned())?;
    let version = latest.tag_name.trim().trim_start_matches(['v', 'V']).trim().to_owned();
    if version.is_empty() {
        return Err("The release tag is empty".to_owned());
    }
    let asset = pick_asset(&latest.assets, prefer_msi);
    Ok(Release {
        version,
        notes: latest.body.unwrap_or_default().replace("\r\n", "\n"),
        published: latest.published_at.unwrap_or_default().get(..10).unwrap_or_default().to_owned(),
        html_url: latest.html_url.unwrap_or_default(),
        asset,
    })
}

fn pick_asset(assets: &[GhAsset], prefer_msi: bool) -> Option<ReleaseAsset> {
    let mut best: Option<(i32, ReleaseAsset)> = None;
    for asset in assets {
        let lower = asset.name.to_ascii_lowercase();
        let kind = if lower.ends_with(".msi") {
            AssetKind::Msi
        } else if lower.ends_with(".zip") {
            AssetKind::Zip
        } else if lower.ends_with(".exe") {
            AssetKind::Exe
        } else {
            continue;
        };
        let arm = lower.contains("arm64") || lower.contains("aarch64");
        if arm != cfg!(target_arch = "aarch64")
            || lower.contains("linux")
            || lower.contains("macos")
            || lower.contains("darwin")
        {
            continue;
        }
        let mut score = match (kind, prefer_msi) {
            (AssetKind::Msi, true) => 30,
            (AssetKind::Zip, false) => 30,
            (AssetKind::Zip, true) => 20,
            (AssetKind::Msi, false) => 20,
            (AssetKind::Exe, _) => 10,
        };
        if arm || lower.contains("x64") || lower.contains("x86_64") || lower.contains("amd64") {
            score += 5;
        }
        if lower.contains("windows") || lower.contains("win") {
            score += 2;
        }
        let candidate = ReleaseAsset {
            name: asset.name.clone(),
            url: asset.browser_download_url.clone(),
            size: asset.size,
            kind,
        };
        if best.as_ref().is_none_or(|(best_score, _)| score > *best_score) {
            best = Some((score, candidate));
        }
    }
    best.map(|(_, asset)| asset)
}

pub fn first_lines(notes: &str, max: usize) -> Vec<String> {
    notes
        .lines()
        .map(|l| l.trim().trim_start_matches(['-', '*', '•']).trim())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .take(max)
        .map(str::to_owned)
        .collect()
}

pub fn format_bytes(bytes: u64) -> String {
    const MIB: f64 = 1024.0 * 1024.0;
    const KIB: f64 = 1024.0;
    if bytes as f64 >= MIB {
        format!("{:.1} MB", bytes as f64 / MIB)
    } else if bytes >= 1024 {
        format!("{:.0} KB", bytes as f64 / KIB)
    } else {
        format!("{bytes} B")
    }
}

#[derive(Debug, PartialEq, Eq)]
struct SemVer<'a> {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<&'a str>,
}

fn parse_semver(raw: &str) -> Option<SemVer<'_>> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let without_build = trimmed.split('+').next()?;
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, p.split('.').collect()),
        None => (without_build, Vec::new()),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer { major, minor, patch, pre })
}

fn cmp_semver(a: &SemVer<'_>, b: &SemVer<'_>) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch)) {
        Ordering::Equal => {}
        ord => return ord,
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => {
            for (pa, pb) in a.pre.iter().zip(b.pre.iter()) {
                let ord = match (pa.parse::<u64>(), pb.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => pa.cmp(pb),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            a.pre.len().cmp(&b.pre.len())
        }
    }
}

pub fn is_newer(candidate: &str, running: &str) -> bool {
    let Some(new) = parse_semver(candidate) else {
        return false;
    };
    match parse_semver(running) {
        Some(now) => cmp_semver(&new, &now).is_gt(),
        None => true,
    }
}

pub fn open_url(url: &str) -> Result<(), String> {
    if !url.starts_with("https://") {
        return Err("Refusing to open a non-HTTPS URL".to_owned());
    }
    let op = wide("open");
    let target = wide(url);
    let rc = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(target.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if (rc.0 as isize) <= 32 {
        return Err("Could not open link in default browser".to_owned());
    }
    Ok(())
}

fn wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

struct WinHttpHandle(*mut core::ffi::c_void);

impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

struct ParsedUrl {
    host: String,
    port: u16,
    path: String,
    https: bool,
}

fn parse_url(url: &str) -> Result<ParsedUrl, String> {
    let url_w = wide(url);
    let mut host_buf = vec![0u16; 256];
    let mut path_buf = vec![0u16; 2048];
    let mut extra_buf = vec![0u16; 1024];
    let mut parts = URL_COMPONENTS {
        dwStructSize: size_of::<URL_COMPONENTS>() as u32,
        lpszHostName: PWSTR(host_buf.as_mut_ptr()),
        dwHostNameLength: host_buf.len() as u32,
        lpszUrlPath: PWSTR(path_buf.as_mut_ptr()),
        dwUrlPathLength: path_buf.len() as u32,
        lpszExtraInfo: PWSTR(extra_buf.as_mut_ptr()),
        dwExtraInfoLength: extra_buf.len() as u32,
        ..Default::default()
    };
    unsafe { WinHttpCrackUrl(&url_w[..url_w.len() - 1], 0, &mut parts) }
        .map_err(|_| "Invalid update URL".to_owned())?;
    let host = String::from_utf16_lossy(&host_buf[..parts.dwHostNameLength as usize]);
    let mut path = String::from_utf16_lossy(&path_buf[..parts.dwUrlPathLength as usize]);
    let extra = String::from_utf16_lossy(&extra_buf[..parts.dwExtraInfoLength as usize]);
    path.push_str(&extra);
    if path.is_empty() {
        path.push('/');
    }
    let https = parts.nScheme.0 == 2;
    if !https && host != "127.0.0.1" && host != "localhost" {
        return Err("Update URL must use HTTPS".to_owned());
    }
    Ok(ParsedUrl { host, port: parts.nPort, path, https })
}

pub(crate) fn download_pinned_https(
    url: &str,
    destination: &mut File,
    limit: u64,
    allow_https_redirects: bool,
) -> Result<(), String> {
    let mut written = 0;
    winhttp_get_with_redirects(url, None, Some(allow_https_redirects), |chunk, total| {
        written += chunk.len() as u64;
        if total > limit || written > limit {
            return Err("The installer download exceeds the size limit".into());
        }
        destination.write_all(chunk).map_err(|error| error.to_string())
    })?;
    destination.flush().map_err(|error| error.to_string())
}

fn winhttp_get(
    url: &str,
    extra_headers: Option<&str>,
    on_chunk: impl FnMut(&[u8], u64) -> Result<(), String>,
) -> Result<(), String> {
    winhttp_get_with_redirects(url, extra_headers, None, on_chunk)
}

fn winhttp_get_with_redirects(
    url: &str,
    extra_headers: Option<&str>,
    installer_redirects: Option<bool>,
    mut on_chunk: impl FnMut(&[u8], u64) -> Result<(), String>,
) -> Result<(), String> {
    let parsed = parse_url(url)?;
    if installer_redirects.is_some() && !parsed.https {
        return Err("The installer download requires HTTPS".into());
    }
    let agent = wide(&format!("OpenWave/{}", env!("CARGO_PKG_VERSION")));
    let session = WinHttpHandle(unsafe {
        WinHttpOpen(
            PCWSTR(agent.as_ptr()),
            WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
            PCWSTR::null(),
            PCWSTR::null(),
            0,
        )
    });
    if session.0.is_null() {
        return Err("Could not initialize Windows HTTP client".to_owned());
    }

    let host_w = wide(&parsed.host);
    let conn = WinHttpHandle(unsafe {
        WinHttpConnect(session.0, PCWSTR(host_w.as_ptr()), parsed.port, 0)
    });
    if conn.0.is_null() {
        return Err("Could not connect to update server".to_owned());
    }

    let method_w = wide("GET");
    let path_w = wide(&parsed.path);
    let flags = if parsed.https { WINHTTP_FLAG_SECURE } else { WINHTTP_OPEN_REQUEST_FLAGS(0) };
    let req = WinHttpHandle(unsafe {
        WinHttpOpenRequest(
            conn.0,
            PCWSTR(method_w.as_ptr()),
            PCWSTR(path_w.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            flags,
        )
    });
    if req.0.is_null() {
        return Err("Could not create update request".to_owned());
    }

    if let Some(allow_redirects) = installer_redirects {
        use windows::Win32::Networking::WinHttp::{
            WINHTTP_OPTION_REDIRECT_POLICY, WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP,
            WINHTTP_OPTION_REDIRECT_POLICY_NEVER, WinHttpSetOption, WinHttpSetTimeouts,
        };
        let policy = if allow_redirects {
            WINHTTP_OPTION_REDIRECT_POLICY_DISALLOW_HTTPS_TO_HTTP
        } else {
            WINHTTP_OPTION_REDIRECT_POLICY_NEVER
        };
        unsafe {
            WinHttpSetOption(
                Some(req.0),
                WINHTTP_OPTION_REDIRECT_POLICY,
                Some(&policy.to_ne_bytes()),
            )
            .and_then(|_| WinHttpSetTimeouts(req.0, 15_000, 15_000, 15_000, 30_000))
        }
        .map_err(|error| error.to_string())?;
    }

    let headers_w = extra_headers.map(wide);
    let send_res = unsafe {
        match &headers_w {
            Some(h) => WinHttpSendRequest(req.0, Some(&h[..h.len() - 1]), None, 0, 0, 0),
            None => WinHttpSendRequest(req.0, None, None, 0, 0, 0),
        }
    };
    send_res.map_err(|error| format!("Could not reach {}: {error}", parsed.host))?;

    unsafe { WinHttpReceiveResponse(req.0, std::ptr::null_mut()) }
        .map_err(|_| "The update server did not answer".to_owned())?;

    let mut status: u32 = 0;
    let mut status_size = size_of::<u32>() as u32;
    unsafe {
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&mut status as *mut u32).cast()),
            &mut status_size,
            std::ptr::null_mut(),
        )
    }
    .map_err(|_| "Could not read update server status".to_owned())?;

    match status {
        200..=299 => {}
        404 => return Err("No published releases found on GitHub yet".to_owned()),
        403 | 429 => return Err("GitHub rate limit reached; try again later".to_owned()),
        code => return Err(format!("Update server returned HTTP {code}")),
    }

    let mut content_len: u32 = 0;
    let mut len_size = size_of::<u32>() as u32;
    let total = if unsafe {
        WinHttpQueryHeaders(
            req.0,
            WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some((&mut content_len as *mut u32).cast()),
            &mut len_size,
            std::ptr::null_mut(),
        )
    }
    .is_ok()
    {
        u64::from(content_len)
    } else {
        0
    };

    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let mut available: u32 = 0;
        unsafe { WinHttpQueryDataAvailable(req.0, &mut available) }
            .map_err(|_| "Connection interrupted while reading update".to_owned())?;
        if available == 0 {
            break;
        }
        let to_read = (available as usize).min(buf.len()) as u32;
        let mut read: u32 = 0;
        unsafe { WinHttpReadData(req.0, buf.as_mut_ptr().cast(), to_read, &mut read) }
            .map_err(|_| "Connection interrupted while reading update".to_owned())?;
        if read == 0 {
            break;
        }
        on_chunk(&buf[..read as usize], total)?;
    }

    Ok(())
}

fn fetch_latest_release(feed: &str, prefer_msi: bool) -> Result<Release, String> {
    let url = format!("{feed}/releases/latest");
    let mut body = Vec::new();
    winhttp_get(
        &url,
        Some("Accept: application/vnd.github+json\r\nX-GitHub-Api-Version: 2022-11-28\r\n"),
        |chunk, _| {
            if body.len() + chunk.len() > MAX_RELEASE_JSON_BYTES {
                return Err("Release response is unexpectedly large".to_owned());
            }
            body.extend_from_slice(chunk);
            Ok(())
        },
    )?;
    parse_release(&body, prefer_msi)
}

fn sanitize_filename(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' })
        .collect()
}

fn download_asset(
    version: &str,
    asset: &ReleaseAsset,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("openwave-updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not prepare update folder: {e}"))?;
    let safe_name = sanitize_filename(&asset.name);
    let dest = dir.join(format!("{}-{safe_name}", sanitize_filename(version)));
    let part = dest.with_extension("part");

    let mut file =
        File::create(&part).map_err(|e| format!("Could not create update download file: {e}"))?;
    let mut done: u64 = 0;
    let mut last_report: u64 = 0;
    let expected_total = asset.size;

    let res = winhttp_get(&asset.url, None, |chunk, content_len| {
        done = done.saturating_add(chunk.len() as u64);
        if done > MAX_DOWNLOAD_BYTES {
            return Err("Update file exceeds maximum supported size".to_owned());
        }
        file.write_all(chunk).map_err(|e| format!("Could not write update file: {e}"))?;
        let total = if content_len > 0 { content_len } else { expected_total };
        if done.saturating_sub(last_report) >= 64 * 1024 || (total > 0 && done >= total) {
            last_report = done;
            on_progress(done, total);
        }
        Ok(())
    });

    if let Err(err) = res {
        drop(file);
        let _ = std::fs::remove_file(&part);
        return Err(err);
    }

    file.flush().map_err(|e| format!("Could not finalize update file: {e}"))?;
    drop(file);

    if done == 0 {
        let _ = std::fs::remove_file(&part);
        return Err("Downloaded update file is empty".to_owned());
    }
    if expected_total > 0 && done != expected_total {
        let _ = std::fs::remove_file(&part);
        return Err("Downloaded update file size did not match release".to_owned());
    }

    let _ = std::fs::remove_file(&dest);
    std::fs::rename(&part, &dest).map_err(|e| format!("Could not save downloaded update: {e}"))?;
    on_progress(done, done);
    Ok(dest)
}

fn ps_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "''"))
}

fn build_update_script(
    pid: u32,
    download_path: &Path,
    kind: AssetKind,
    exe: &Path,
    target_dir: &Path,
    stage_dir: &Path,
) -> String {
    match kind {
        AssetKind::Msi => format!(
            concat!(
                "$ErrorActionPreference = 'Stop'\n",
                "Wait-Process -Id {pid} -ErrorAction SilentlyContinue\n",
                "Start-Sleep -Milliseconds 400\n",
                "$msi = {msi}\n",
                "$proc = Start-Process -FilePath 'msiexec.exe' -ArgumentList ('/i \"' + $msi + '\" /passive /norestart') -Wait -PassThru\n",
                "if ($proc.ExitCode -eq 0 -or $proc.ExitCode -eq 3010) {{\n",
                "    Start-Process -FilePath {launch}\n",
                "    Remove-Item -Force $msi -ErrorAction SilentlyContinue\n",
                "}}\n",
                "Remove-Item -Force $PSCommandPath -ErrorAction SilentlyContinue\n",
            ),
            pid = pid,
            msi = ps_quote(download_path),
            launch = ps_quote(exe),
        ),
        AssetKind::Zip => format!(
            concat!(
                "$ErrorActionPreference = 'Stop'\n",
                "Wait-Process -Id {pid} -ErrorAction SilentlyContinue\n",
                "Start-Sleep -Milliseconds 400\n",
                "$stage = {stage}\n",
                "if (Test-Path $stage) {{ Remove-Item -Recurse -Force $stage }}\n",
                "Expand-Archive -Path {zip} -DestinationPath $stage -Force\n",
                "$exe = Get-ChildItem -Path $stage -Filter 'openwave.exe' -Recurse | Select-Object -First 1\n",
                "if (-not $exe) {{ throw 'openwave.exe not found in archive' }}\n",
                "$srcDir = $exe.Directory.FullName\n",
                "Copy-Item -Path (Join-Path $srcDir '*') -Destination {dest} -Recurse -Force\n",
                "Start-Process -FilePath {launch}\n",
                "Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue\n",
                "Remove-Item -Force {zip} -ErrorAction SilentlyContinue\n",
                "Remove-Item -Force $PSCommandPath -ErrorAction SilentlyContinue\n",
            ),
            pid = pid,
            stage = ps_quote(stage_dir),
            zip = ps_quote(download_path),
            dest = ps_quote(target_dir),
            launch = ps_quote(exe),
        ),
        AssetKind::Exe => format!(
            concat!(
                "$ErrorActionPreference = 'Stop'\n",
                "Wait-Process -Id {pid} -ErrorAction SilentlyContinue\n",
                "Start-Sleep -Milliseconds 400\n",
                "Copy-Item -Path {src} -Destination {launch} -Force\n",
                "Start-Process -FilePath {launch}\n",
                "Remove-Item -Force {src} -ErrorAction SilentlyContinue\n",
                "Remove-Item -Force $PSCommandPath -ErrorAction SilentlyContinue\n",
            ),
            pid = pid,
            src = ps_quote(download_path),
            launch = ps_quote(exe),
        ),
    }
}

fn spawn_update_helper(download_path: &Path, kind: AssetKind) -> Result<(), String> {
    let exe =
        std::env::current_exe().map_err(|e| format!("Could not locate current executable: {e}"))?;
    let target_dir =
        exe.parent().ok_or_else(|| "Could not determine application directory".to_owned())?;
    let pid = std::process::id();
    let updates_dir = std::env::temp_dir().join("openwave-updates");
    let script_path = updates_dir.join(format!("apply-update-{pid}.ps1"));
    let stage_dir = updates_dir.join(format!("stage-{pid}"));
    let script = build_update_script(pid, download_path, kind, &exe, target_dir, &stage_dir);

    std::fs::write(&script_path, script)
        .map_err(|e| format!("Could not write updater script: {e}"))?;

    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script_path)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("Could not start update helper: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_stable_and_prerelease() {
        assert!(is_newer("0.2.0", "0.1.0"));
        assert!(is_newer("v1.0.0", "0.99.99"));
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("v0.1.0", "0.1.0"));
        assert!(!is_newer("0.0.9", "0.1.0"));
        assert!(is_newer("0.5.0", "0.5.0-rc.1"));
        assert!(!is_newer("0.5.0-rc.1", "0.5.0"));
        assert!(is_newer("0.5.0-rc.10", "0.5.0-rc.9"));
        assert!(!is_newer("0.5.0-rc.9", "0.5.0-rc.10"));
        assert!(!is_newer("0.5.0+two", "0.5.0+one"));
        assert!(!is_newer("nightly", "0.1.0"));
        assert!(!is_newer("1.2", "0.1.0"));
    }

    #[test]
    fn parses_github_release_and_prefers_matching_windows_asset() {
        let json = r###"{
            "tag_name": "v0.3.0",
            "published_at": "2026-12-09T18:00:00Z",
            "html_url": "https://github.com/heyngra/openwave/releases/tag/v0.3.0",
            "body": "## What's new\r\n- Ultra-low latency mode\n* Fixed tray autostart\n\n• Built-in updater\n- Extra fourth\n- Ignored fifth",
            "assets": [
                {"name": "openwave-0.3.0-windows-x64.zip", "size": 12000000, "browser_download_url": "https://example.com/openwave.zip"},
                {"name": "openwave-0.3.0-windows-x64.msi", "size": 14000000, "browser_download_url": "https://example.com/openwave.msi"},
                {"name": "openwave-0.3.0-windows-arm64.zip", "size": 12000000, "browser_download_url": "https://example.com/openwave-arm64.zip"},
                {"name": "openwave-0.3.0-windows-arm64.msi", "size": 14000000, "browser_download_url": "https://example.com/openwave-arm64.msi"},
                {"name": "OpenWave.streamDeckPlugin", "size": 50000, "browser_download_url": "https://example.com/plugin"}
            ]
        }"###.as_bytes();

        let msi = parse_release(json, true).unwrap();
        assert_eq!(msi.version, "0.3.0");
        assert_eq!(msi.published, "2026-12-09");
        assert_eq!(msi.asset.as_ref().unwrap().kind, AssetKind::Msi);
        assert_eq!(
            first_lines(&msi.notes, 3),
            ["Ultra-low latency mode", "Fixed tray autostart", "Built-in updater"]
        );

        let zip = parse_release(json, false).unwrap();
        assert_eq!(zip.asset.as_ref().unwrap().kind, AssetKind::Zip);
        for release in [zip, msi] {
            assert_eq!(
                release.asset.unwrap().name.contains("arm64"),
                cfg!(target_arch = "aarch64")
            );
        }
    }

    #[test]
    fn formats_byte_sizes_cleanly() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(10 * 1024), "10 KB");
        assert_eq!(format_bytes(12 * 1024 * 1024 + 512 * 1024), "12.5 MB");
    }

    #[test]
    fn msi_update_script_runs_passive_install_and_relaunches() {
        let script = build_update_script(
            4242,
            Path::new(r"C:\Users\John Doe\AppData\Local\Temp\OpenWave-0.2.0-win-x64.msi"),
            AssetKind::Msi,
            Path::new(r"C:\Program Files\OpenWave\openwave.exe"),
            Path::new(r"C:\Program Files\OpenWave"),
            Path::new(r"C:\Temp\stage"),
        );
        assert!(script.contains("Wait-Process -Id 4242"));
        assert!(script.contains("msiexec.exe"));
        assert!(script.contains("/passive"));
        assert!(script.contains("/norestart"));
        assert!(
            script.contains("Start-Process -FilePath 'C:\\Program Files\\OpenWave\\openwave.exe'")
        );
    }
}
