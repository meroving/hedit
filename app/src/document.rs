//! An open file: its bytes on disk, the engine that edits its text, and what the page asks for.
//! No window here, so all of it is tested headless.

use crate::{
    engine::Engine,
    file::{self, Format},
};
use anyhow::{Context as _, Result};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub struct Document {
    /// With symbolic links resolved, so that saving replaces the file and not the link.
    path: PathBuf,
    disk: Vec<u8>,
    format: Format,
    engine: Engine,
    scripts: bool,
    /// Editing, as opposed to using the page normally.
    pub enabled: bool,
    /// Where the page was before it reloads: its scroll position and selected element.
    pub at: Value,
}

#[derive(Debug, PartialEq)]
pub enum Disk {
    Same,
    Changed,
    Gone,
}

impl Document {
    pub fn open(path: &Path) -> Result<Self> {
        let path = plain(fs::canonicalize(path).context("It was moved or deleted.")?);
        let disk = fs::read(&path)?;
        let (text, format) = file::decode(&disk)?;
        let engine = Engine::new(&text)?;
        Ok(Self { path, disk, format, engine, scripts: false, enabled: true, at: Value::Null })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn name(&self) -> String {
        self.path.file_name().unwrap_or_default().to_string_lossy().into_owned()
    }

    pub fn scripts(&self) -> bool {
        self.scripts
    }

    /// Takes effect with the next `page`.
    pub fn set_scripts(&mut self, on: bool) {
        self.scripts = on;
    }

    /// The HTML to show, with ids on its elements.
    pub fn page(&self) -> Result<String> {
        let mut page = self.engine.json("open", &[])?;
        match page["html"].take() {
            Value::String(html) => Ok(html),
            _ => anyhow::bail!("the engine returned no page"),
        }
    }

    /// How many steps can be undone and redone, for the Mac's bar.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn history(&self) -> (u64, u64) {
        let history = self.engine.json("history", &[]).unwrap_or_default();
        (history["undo"].as_u64().unwrap_or(0), history["redo"].as_u64().unwrap_or(0))
    }

    /// Takes in what changed on disk since the file was last read or written.
    pub fn check_disk(&mut self) -> Result<Disk> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Disk::Gone),
            Err(e) => return Err(e.into()),
        };
        if bytes == self.disk {
            return Ok(Disk::Same);
        }
        let (text, format) = file::decode(&bytes)?;
        self.engine.call("external", &[&text])?;
        self.disk = bytes;
        self.format = format;
        Ok(Disk::Changed)
    }

    /// What a page that has just loaded needs to know.
    pub fn hello(&mut self) -> Value {
        let page = self.engine.json("shown", &[]).unwrap_or_default();
        json!({
            "version": page["version"],
            // The file changed between serving the page and its script starting.
            "stale": page["current"] == json!(false),
            "enabled": self.enabled,
            "scripts": self.scripts,
            "at": self.at.take(),
        })
    }

    /// Runs an editing operation and saves the file. The answer is for the page's script.
    pub fn apply(&mut self, op: &Value) -> Value {
        self.try_apply(op).unwrap_or_else(|error| json!({ "error": format!("Not saved: {error}") }))
    }

    fn try_apply(&mut self, op: &Value) -> Result<Value> {
        if self.check_disk()? == Disk::Gone {
            anyhow::bail!("the file was moved or deleted");
        }
        let next = self.engine.json("prepare", &[&op.to_string()])?;
        let (Some(text), Some(true)) = (next["text"].as_str(), next["changed"].as_bool()) else {
            return Ok(next);
        };
        let bytes = file::encode(text, self.format);
        // Where a character became an entity, the written text isn't the asked one.
        let (written, _) = file::decode(&bytes)?;
        file::write(&self.path, &bytes)?;
        self.disk = bytes;
        self.engine.json("commit", &[&written])
    }
}

/// Windows names a canonical path in its long form (`\\?\C:\…`), which addresses and dialogs
/// don't take; the usual form names the same file.
fn plain(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\")
            && rest.as_bytes().get(1) == Some(&b':')
        {
            return PathBuf::from(rest);
        }
    }
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        dir: PathBuf,
        doc: Document,
        version: Value,
    }

    impl Fixture {
        fn new(name: &str, bytes: &[u8]) -> Self {
            let dir = std::env::temp_dir().join(format!("hedit-doc-{name}-{}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("a.html"), bytes).unwrap();
            let doc = Document::open(&dir.join("a.html")).unwrap();
            let mut this = Self { dir, doc, version: Value::Null };
            this.load();
            this
        }

        fn load(&mut self) -> String {
            let html = self.doc.page().unwrap();
            self.version = self.doc.hello()["version"].clone();
            html
        }

        fn write(&mut self, id: u32, text: &str) -> Value {
            self.doc.apply(&json!({ "op": "edit", "id": id, "k": [{ "t": text }], "version": self.version }))
        }

        fn bytes(&self) -> Vec<u8> {
            fs::read(self.dir.join("a.html")).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn edits_undoes_and_reports_history() {
        let mut f = Fixture::new("edit", "<p>one &mdash; 🙂</p>\r\n".as_bytes());
        assert_eq!(f.load(), "<p data-hedit-id=\"0\">one &mdash; 🙂</p>\r\n");
        let saved = f.write(0, "two — 🙂");
        assert_eq!((&saved["changed"], &saved["stable"]), (&json!(true), &json!(true)));
        assert_eq!(f.bytes(), "<p>two &mdash; 🙂</p>\r\n".as_bytes());
        assert_eq!(f.doc.history(), (1, 0));
        f.doc.apply(&json!({ "op": "undo" }));
        assert_eq!(f.bytes(), "<p>one &mdash; 🙂</p>\r\n".as_bytes());
        assert_eq!(f.doc.history(), (0, 1));
    }

    #[test]
    fn a_small_edit_leaves_an_old_encoding_alone() {
        let mut f = Fixture::new("cp1251", b"<meta charset=windows-1251><p>\xCF\xF0\xE8</p><p>one</p>");
        f.write(2, "ж😀");
        assert_eq!(f.bytes(), b"<meta charset=windows-1251><p>\xCF\xF0\xE8</p><p>\xE6&#128512;</p>");
        // The engine knows the entity that was written.
        assert_eq!(f.doc.check_disk().unwrap(), Disk::Same);
        f.doc.apply(&json!({ "op": "undo" }));
        assert_eq!(f.bytes(), b"<meta charset=windows-1251><p>\xCF\xF0\xE8</p><p>one</p>");
    }

    #[test]
    fn an_outside_change_is_kept() {
        let mut f = Fixture::new("outside", b"<p>one</p>\n<p>two</p>\n");
        f.write(0, "mine");
        fs::write(f.dir.join("a.html"), "<p>mine</p>\n<p>agent</p>\n").unwrap();
        assert_eq!(f.doc.check_disk().unwrap(), Disk::Changed);
        f.doc.apply(&json!({ "op": "undo" }));
        assert_eq!(f.bytes(), b"<p>one</p>\n<p>agent</p>\n");
    }

    #[test]
    fn a_page_older_than_the_file_is_told_to_reload() {
        let mut f = Fixture::new("stale", b"<p>one</p>");
        f.doc.page().unwrap();
        fs::write(f.dir.join("a.html"), "<h1>new</h1><p>one</p>").unwrap();
        f.doc.check_disk().unwrap();
        assert_eq!(f.doc.hello()["stale"], json!(true));
        f.load();
        assert_eq!(f.doc.hello()["stale"], json!(false));
    }

    #[test]
    fn a_deleted_file_is_not_written_again() {
        let mut f = Fixture::new("gone", b"<p>one</p>");
        fs::remove_file(f.dir.join("a.html")).unwrap();
        assert_eq!(f.doc.check_disk().unwrap(), Disk::Gone);
        assert!(f.write(0, "two")["error"].as_str().unwrap().contains("moved or deleted"));
        assert!(!f.dir.join("a.html").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_symbolic_link_stays_one() {
        let mut f = Fixture::new("link", b"<p>one</p>");
        std::os::unix::fs::symlink(f.dir.join("a.html"), f.dir.join("link.html")).unwrap();
        f.doc = Document::open(&f.dir.join("link.html")).unwrap();
        f.load();
        f.write(0, "two");
        assert_eq!(f.bytes(), b"<p>two</p>");
        assert!(fs::symlink_metadata(f.dir.join("link.html")).unwrap().is_symlink());
    }

    #[test]
    fn a_two_megabyte_page_edits_quickly() {
        let body: String =
            (0..30_000).map(|i| format!("<p>Paragraph {i} with <b>some</b> words &amp; more text.</p>\n")).collect();
        let mut f = Fixture::new("big", body.as_bytes());
        let started = std::time::Instant::now();
        assert_eq!(f.write(2, "x")["changed"], json!(true));
        let took = started.elapsed();
        eprintln!("an edit in {} MB: {took:?}", body.len() / 1_000_000);
        // JavaScriptCore compiles the engine; QuickJS (Windows, Linux) interprets it.
        let limit = if cfg!(target_os = "macos") { 3 } else { 20 };
        assert!(took.as_secs() < limit, "{took:?}");
    }
}
