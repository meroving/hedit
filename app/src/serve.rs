//! What the page's address serves, on every system: the document made editable, and the files
//! around it (images, styles, pages in frames), with the headers that keep the page's own
//! scripts away from local files.
//!
//! The page is served under `hedit://file/<absolute path>` (on Windows, WebView2's form of it),
//! so relative links reach the files around it (`../` too), as they do from a `file:` address.

use crate::document::Document;
use std::{
    fs,
    io::{self, Read as _, Seek as _, SeekFrom},
    path::Path,
};

/// A sandboxed origin: the page's scripts, when they are on, can show local files but not read
/// them, as in a browser.
pub const PAGE_POLICY: &str = "sandbox allow-scripts allow-forms allow-modals allow-popups";
/// Turns off the document's own scripts, but not the editing script. WebKit's own setting for
/// that also leaves every `<iframe srcdoc>` in the document empty.
pub const NO_SCRIPTS: &str = "script-src 'none'";
/// The most of a media file sent at once; the player asks for the rest.
const MAX_RANGE: u64 = 4 << 20;

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn not_found() -> Self {
        Self { status: 404, headers: Vec::new(), body: Vec::new() }
    }

    /// With the headers every answer has.
    pub fn finished(mut self) -> Self {
        self.headers.push(("Content-Length", self.body.len().to_string()));
        self.headers.push(("Cache-Control", "no-store".into()));
        self
    }
}

/// The document, as the page shows it.
pub fn page(document: &mut Document) -> io::Result<Response> {
    // The page is made from what is on disk now. A file that can't be read is reported when it
    // is next saved, and by the window's watcher.
    let _ = document.check_disk();
    let html = document.page().map_err(io::Error::other)?;
    Ok(Response {
        status: 200,
        headers: vec![
            // Over whatever encoding a <meta> names: this copy is UTF-8.
            ("Content-Type", "text/html; charset=utf-8".into()),
            ("Content-Security-Policy", policy(document.scripts())),
        ],
        body: html.into_bytes(),
    })
}

pub fn policy(scripts: bool) -> String {
    if scripts { PAGE_POLICY.into() } else { format!("{PAGE_POLICY}; {NO_SCRIPTS}") }
}

/// A file next to the document: an image, a stylesheet, a page in a frame.
pub fn file(path: &Path, range: Option<&str>, scripts: bool) -> io::Result<Response> {
    let mut file = fs::File::open(path)?;
    let info = file.metadata()?;
    if !info.is_file() {
        return Err(io::ErrorKind::NotFound.into());
    }
    let mime = mime(path);
    let mut headers = vec![("Content-Type", mime.to_string()), ("Accept-Ranges", "bytes".into())];
    if mime == "text/html" {
        headers.push(("Content-Security-Policy", policy(scripts)));
    }
    // The sandboxed page is another origin to every file, and browsers load fonts and module
    // scripts from another origin only when it allows that.
    if mime.starts_with("font/") || mime == "text/javascript" {
        headers.push(("Access-Control-Allow-Origin", "*".into()));
    }
    let mut body = Vec::new();
    let Some((start, end)) = range.and_then(|range| parse_range(range, info.len())) else {
        file.read_to_end(&mut body)?;
        return Ok(Response { status: 200, headers, body });
    };
    file.seek(SeekFrom::Start(start))?;
    file.take(end - start).read_to_end(&mut body)?;
    headers.push(("Content-Range", format!("bytes {start}-{}/{}", end - 1, info.len())));
    Ok(Response { status: 206, headers, body })
}

/// The start and end (exclusive) of a `bytes=` range, cut to `MAX_RANGE`.
fn parse_range(range: &str, len: u64) -> Option<(u64, u64)> {
    let (first, last) = range.strip_prefix("bytes=")?.split_once('-')?;
    let (start, end) = if first.is_empty() {
        (len.saturating_sub(last.parse().ok()?), len)
    } else {
        let end = if last.is_empty() { len } else { last.parse::<u64>().ok()?.saturating_add(1).min(len) };
        (first.parse().ok()?, end)
    };
    (start < end).then_some((start, end.min(start.saturating_add(MAX_RANGE))))
}

/// The start of every address the page and its files are served at. WebView2 serves a scheme
/// of an app's own only as `http://<scheme>.<host>` (wry turns it back for the handler).
#[cfg(windows)]
pub const ORIGIN: &str = "http://hedit.file";
#[cfg(not(windows))]
pub const ORIGIN: &str = "hedit://file";

/// The page's address for a file: `hedit://file/home/me/a%20b.html`.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn address(path: &Path) -> Option<String> {
    let url = url::Url::from_file_path(path).ok()?;
    Some(format!("{ORIGIN}{}", url.as_str().strip_prefix("file://")?))
}

/// The file an address names, in either form; nothing for any other address.
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub fn local_path(address: &str) -> Option<std::path::PathBuf> {
    let rest = address.strip_prefix("hedit://file").or_else(|| address.strip_prefix("http://hedit.file"))?;
    if !rest.starts_with('/') {
        return None;
    }
    url::Url::parse(&format!("file://{rest}")).ok()?.to_file_path().ok()
}

pub fn is_html(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}

fn mime(path: &Path) -> &'static str {
    let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" | "map" => "application/json",
        "txt" | "md" => "text/plain",
        "xml" => "text/xml",
        "xhtml" => "application/xhtml+xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-1", 100), Some((0, 2)));
        assert_eq!(parse_range("bytes=10-", 100), Some((10, 100)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 100)));
        assert_eq!(parse_range("bytes=0-", MAX_RANGE * 3), Some((0, MAX_RANGE)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=18446744073709551615-", 100), None);
        assert_eq!(parse_range("lines=1-2", 100), None);
    }

    #[test]
    fn addresses_come_back_as_the_path() {
        let dir = std::env::temp_dir();
        for name in ["a b.html", "страница #1?.html", "100%.html"] {
            let path = dir.join(name);
            let address = address(&path).unwrap();
            assert!(address.starts_with(ORIGIN), "{address}");
            assert!(!address.contains(' ') && !address[ORIGIN.len()..].contains('#'), "{address}");
            assert_eq!(local_path(&address), Some(path.clone()));
            assert_eq!(local_path(&format!("{address}#part")), Some(path));
        }
        assert_eq!(local_path("https://example.com/a.html"), None);
        assert_eq!(local_path("hedit://filex/a.html"), None);
    }

    #[test]
    fn frames_get_the_page_policy() {
        let dir = std::env::temp_dir().join(format!("hedit-serve-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("f.html"), "<p>frame</p>").unwrap();
        let csp = |scripts| {
            let response = file(&dir.join("f.html"), None, scripts).unwrap();
            response.headers.into_iter().find(|(name, _)| *name == "Content-Security-Policy").unwrap().1
        };
        assert_eq!(csp(true), PAGE_POLICY);
        assert!(csp(false).ends_with(NO_SCRIPTS));
        fs::remove_dir_all(&dir).unwrap();
    }
}
