//! Reading and writing the file without changing a byte the editor didn't mean to.

use anyhow::{Result, bail};
use encoding_rs::{Encoding, UTF_8, UTF_16BE, UTF_16LE, WINDOWS_1252};
use std::{
    fs,
    io::{self, Write as _},
    path::Path,
};

/// How a file's text is stored.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Format {
    encoding: &'static Encoding,
    bom: bool,
}

/// The file's text and how to write it back.
///
/// # Errors
///
/// When the text can't be written back to the very same bytes, so that saving a small change
/// would damage the rest of the file.
pub fn decode(bytes: &[u8]) -> Result<(String, Format)> {
    let (format, body) = match Encoding::for_bom(bytes) {
        Some((encoding, len)) => (Format { encoding, bom: true }, &bytes[len..]),
        None => (Format { encoding: sniff(bytes), bom: false }, bytes),
    };
    let text = format.encoding.decode_without_bom_handling(body).0.into_owned();
    if encode(&text, format) != bytes {
        bail!("Its text is damaged or in an unknown encoding ({}).", format.encoding.name());
    }
    Ok((text, format))
}

/// A character the encoding doesn't have is written as an entity (`&#128512;`), as browsers do.
pub fn encode(text: &str, format: Format) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() + 3);
    // encoding_rs only reads UTF-16.
    if format.encoding == UTF_16LE || format.encoding == UTF_16BE {
        let little = format.encoding == UTF_16LE;
        let bytes = |unit: u16| if little { unit.to_le_bytes() } else { unit.to_be_bytes() };
        if format.bom {
            out.extend(bytes(0xFEFF));
        }
        out.extend(text.encode_utf16().flat_map(bytes));
        return out;
    }
    if format.bom {
        out.extend(b"\xEF\xBB\xBF");
    }
    out.extend_from_slice(&format.encoding.encode(text).0);
    out
}

fn sniff(bytes: &[u8]) -> &'static Encoding {
    // Text that is valid UTF-8 beyond ASCII is UTF-8, whatever an old <meta> says.
    if std::str::from_utf8(bytes).is_ok() && !bytes.is_ascii() {
        return UTF_8;
    }
    match declared(bytes) {
        // A <meta> that can be read byte by byte isn't in UTF-16 (the HTML standard's rule).
        Some(encoding) if encoding == UTF_16LE || encoding == UTF_16BE => UTF_8,
        Some(encoding) => encoding,
        None if bytes.is_ascii() => UTF_8,
        // Browsers' fallback.
        None => WINDOWS_1252,
    }
}

/// The encoding named by `charset=` near the start of the file.
fn declared(bytes: &[u8]) -> Option<&'static Encoding> {
    let head = bytes[..bytes.len().min(1024)].to_ascii_lowercase();
    let mut rest = &head[..];
    while let Some(at) = rest.windows(7).position(|w| w == b"charset") {
        rest = &rest[at + 7..];
        let Some(value) = rest.trim_ascii_start().strip_prefix(b"=") else { continue };
        let value = value.trim_ascii_start();
        let value = value.strip_prefix(b"\"").or(value.strip_prefix(b"'")).unwrap_or(value);
        let end = value.iter().position(|b| b.is_ascii_whitespace() || b"\"'/>;".contains(b)).unwrap_or(value.len());
        if let Some(encoding) = Encoding::for_label(&value[..end]) {
            return Some(encoding);
        }
    }
    None
}

/// Replaces the file's contents in one step, keeping its permissions (and on the Mac its Finder
/// tags, on Windows its attributes and access rights) and its creation date.
/// `path` must not be a symbolic link.
pub fn write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    swap_in(path, bytes).or_else(|_| {
        // A folder that takes no new files, or a volume that can't swap: write in place.
        fs::OpenOptions::new().write(true).truncate(true).open(path)?.write_all(bytes)
    })
}

/// A new file beside `path`, named so that nothing else picks it up as a document.
#[cfg(not(target_os = "macos"))]
fn beside(path: &Path) -> io::Result<std::path::PathBuf> {
    let name = path.file_name().ok_or_else(|| io::Error::other("no file name"))?;
    let mut temporary = std::ffi::OsString::from(".");
    temporary.push(name);
    temporary.push(format!(".hedit-{}", std::process::id()));
    Ok(path.with_file_name(temporary))
}

#[cfg(target_os = "linux")]
fn swap_in(path: &Path, bytes: &[u8]) -> io::Result<()> {
    // A read-only file stays read-only, even though its folder would let it be replaced.
    drop(fs::OpenOptions::new().write(true).open(path)?);
    let permissions = fs::metadata(path)?.permissions();
    let temporary = beside(path)?;
    let result = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.set_permissions(permissions)?;
        file.sync_all()?;
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(windows)]
fn swap_in(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Storage::FileSystem::{REPLACEFILE_IGNORE_MERGE_ERRORS, ReplaceFileW};
    // A read-only file stays read-only, even though its folder would let it be replaced.
    drop(fs::OpenOptions::new().write(true).open(path)?);
    let temporary = beside(path)?;
    let wide = |path: &Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    let result = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        let (original, new) = (wide(path), wide(&temporary));
        // SAFETY: Both names are NUL-terminated and live for the call; the rest may be null.
        let replaced = unsafe {
            ReplaceFileW(
                original.as_ptr(),
                new.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_IGNORE_MERGE_ERRORS,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if replaced == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    })();
    let _ = fs::remove_file(&temporary);
    result
}

#[cfg(target_os = "macos")]
fn swap_in(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use objc2_foundation::{
        NSFileManager, NSFileManagerItemReplacementOptions, NSSearchPathDirectory, NSSearchPathDomainMask, NSURL,
    };
    let failed = |what: &str| io::Error::other(what.to_string());
    // A read-only file stays read-only, even though its folder would let it be replaced.
    drop(fs::OpenOptions::new().write(true).open(path)?);
    let name = path.file_name().ok_or_else(|| failed("no file name"))?;
    let original = NSURL::from_file_path(path).ok_or_else(|| failed("no file URL"))?;
    let manager = NSFileManager::defaultManager();
    let folder = manager
        .URLForDirectory_inDomain_appropriateForURL_create_error(
            NSSearchPathDirectory::ItemReplacementDirectory,
            NSSearchPathDomainMask::UserDomainMask,
            Some(&original),
            true,
        )
        .map_err(|e| failed(&e.localizedDescription().to_string()))?
        .to_file_path()
        .ok_or_else(|| failed("no temporary folder"))?;
    let temporary = folder.join(name);
    let result = (|| {
        let mut file = fs::File::create(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        let new = NSURL::from_file_path(&temporary).ok_or_else(|| failed("no file URL"))?;
        manager
            .replaceItemAtURL_withItemAtURL_backupItemName_options_resultingItemURL_error(
                &original,
                &new,
                None,
                NSFileManagerItemReplacementOptions::empty(),
                None,
            )
            .map_err(|e| failed(&e.localizedDescription().to_string()))
    })();
    let _ = fs::remove_dir_all(&folder);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round_trip(bytes: &[u8], text: &str, encoding: &'static Encoding) {
        let (got, format) = decode(bytes).unwrap();
        assert_eq!((got.as_str(), format.encoding), (text, encoding));
        assert_eq!(encode(&got, format), bytes);
    }

    #[test]
    fn reads_what_browsers_read() {
        round_trip("<p>тест".as_bytes(), "<p>тест", UTF_8);
        round_trip(b"\xEF\xBB\xBF<p>a", "<p>a", UTF_8);
        round_trip(b"\xFF\xFEa\0\x42\x04", "aт", UTF_16LE);
        round_trip(b"\xFE\xFF\0a", "a", UTF_16BE);
        round_trip(b"<p>caf\xE9", "<p>café", WINDOWS_1252);
        let cp1251 = b"<meta http-equiv=Content-Type content=\"text/html; charset=windows-1251\"><p>\xCF\xF0\xE8";
        let (text, format) = decode(cp1251).unwrap();
        assert!(text.ends_with("<p>При"));
        assert_eq!(encode(&text, format), cp1251);
    }

    #[test]
    fn utf8_with_a_wrong_meta_is_utf8() {
        round_trip("<meta charset=windows-1251>ж".as_bytes(), "<meta charset=windows-1251>ж", UTF_8);
    }

    #[test]
    fn an_ascii_file_keeps_the_encoding_it_names() {
        let (text, format) = decode(b"<meta charset='windows-1251'>x").unwrap();
        assert_eq!(encode(&text.replace('x', "ж😀"), format), b"<meta charset='windows-1251'>\xE6&#128512;");
    }

    #[test]
    fn refuses_bytes_it_could_not_write_back() {
        assert!(decode(b"<meta charset=utf-8>\xFF\xFE ok \xE9").is_err());
        assert!(decode(b"\xFF\xFEa").is_err());
    }

    #[test]
    fn every_byte_of_a_single_byte_encoding_survives() {
        let mut bytes = b"<meta charset=windows-1251>".to_vec();
        bytes.extend(1..=255u8);
        assert!(decode(&bytes).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn writing_keeps_permissions_and_refuses_read_only_files() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = std::env::temp_dir().join(format!("hedit-file-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("страница 1.html");
        fs::write(&path, "one").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        write(&path, b"two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o440)).unwrap();
        // Root may write any file (a container's tests), so it has no read-only files to keep.
        if fs::OpenOptions::new().write(true).open(&path).is_err() {
            assert!(write(&path, b"three").is_err());
            assert_eq!(fs::read(&path).unwrap(), b"two");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn writing_replaces_the_file_and_refuses_read_only_files() {
        let dir = std::env::temp_dir().join(format!("hedit-file-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("страница 1.html");
        fs::write(&path, "one").unwrap();
        write(&path, b"two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let mut permissions = fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions.clone()).unwrap();
        assert!(write(&path, b"three").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"two");
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
        fs::set_permissions(&path, permissions).unwrap();
        fs::remove_dir_all(&dir).unwrap();
    }
}
