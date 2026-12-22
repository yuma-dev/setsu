use std::fs::File;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;

use windows::Win32::Networking::WinHttp::{
    URL_COMPONENTS, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE,
    WINHTTP_OPEN_REQUEST_FLAGS, WINHTTP_QUERY_CONTENT_LENGTH, WINHTTP_QUERY_FLAG_NUMBER,
    WINHTTP_QUERY_STATUS_CODE, WinHttpCloseHandle, WinHttpConnect, WinHttpCrackUrl, WinHttpOpen,
    WinHttpOpenRequest, WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData,
    WinHttpReceiveResponse, WinHttpSendRequest,
};
use windows::core::{PCWSTR, PWSTR};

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
    let agent = wide(&format!("SetsuMix/{}", env!("CARGO_PKG_VERSION")));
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
