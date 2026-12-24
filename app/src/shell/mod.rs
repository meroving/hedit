//! The Windows and Linux app: a tao window for each document, filled with wry's web view
//! (WebView2 on Windows, WebKitGTK on Linux).
//!
//! It does what the Mac app does, with the same document, engine and serving code. The
//! differences:
//!
//! - There is no bar above the page: the editing script keeps its own pill for the status,
//!   undo, redo, page scripts and Preview, and the window's keys (Ctrl+O, Ctrl+W, Ctrl+R,
//!   Ctrl+Q) come from it, as the page has the keyboard.
//! - The editing script shares its world with the page's own scripts when they are on, so its
//!   messages are signed (`channel.js`), and only the document's own page may send them.
//! - Every request and message is answered here, on the main thread, from the event loop:
//!   wry asks for them from handlers that can't hold the document.

use crate::{
    document::{Disk, Document},
    serve::{self, Response},
};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::HashMap,
    hash::{BuildHasher as _, Hasher as _},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tao::{
    dpi::LogicalSize,
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    window::{Window, WindowBuilder, WindowId},
};
use wry::{
    DragDropEvent, NewWindowResponse, RequestAsyncResponder, WebView, WebViewBuilder,
    http::{Request, Response as HttpResponse},
};

const CLIENT: &str = include_str!("../../../src/client.js");
const CHANNEL: &str = include_str!("channel.js");
/// Editors and agents write in bursts; the page reloads after the last one.
const SETTLE: Duration = Duration::from_millis(150);

enum UserEvent {
    Serve { window: WindowId, request: Request<Vec<u8>>, responder: RequestAsyncResponder },
    Message { window: WindowId, url: String, body: String },
    Disk(WindowId),
    Open(Vec<PathBuf>),
}

/// What the app asked a page to finish first.
enum Ask {
    Close,
    Scripts,
}

struct Doc {
    window: Window,
    webview: WebView,
    document: Document,
    address: String,
    token: String,
    editing: bool,
    asks: HashMap<u64, Ask>,
    settles: Option<Instant>,
    _watcher: Option<notify::RecommendedWatcher>,
    #[cfg(windows)]
    _context: wry::WebContext,
}

struct App {
    docs: HashMap<WindowId, Doc>,
    proxy: EventLoopProxy<UserEvent>,
    next_ask: u64,
    quitting: bool,
}

pub fn main() {
    #[cfg(target_os = "linux")]
    {
        // The window's class and Wayland app id, which the launcher entry is named after.
        gtk::glib::set_prgname(Some("app.hedit.hedit"));
        gtk::glib::set_application_name("hedit");
    }
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let mut app = App { docs: HashMap::new(), proxy: event_loop.create_proxy(), next_ask: 0, quitting: false };
    let files: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let mut started = false;
    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                started = true;
                files.iter().for_each(|path| app.open(path, target));
                if app.docs.is_empty() {
                    choose_files().iter().for_each(|path| app.open(path, target));
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } => app.close(window_id),
            Event::WindowEvent { window_id, event: WindowEvent::Focused(true), .. } => {
                if let Some(doc) = app.docs.get(&window_id) {
                    let _ = doc.webview.focus();
                }
            }
            Event::UserEvent(UserEvent::Serve { window, request, responder }) => {
                responder.respond(app.serve(window, &request));
            }
            Event::UserEvent(UserEvent::Message { window, url, body }) => app.message(window, &url, &body, target),
            Event::UserEvent(UserEvent::Disk(window)) => {
                if let Some(doc) = app.docs.get_mut(&window) {
                    doc.settles = Some(Instant::now() + SETTLE);
                }
            }
            Event::UserEvent(UserEvent::Open(paths)) => paths.iter().for_each(|path| app.open(path, target)),
            _ => {}
        }
        let now = Instant::now();
        let settled: Vec<WindowId> =
            app.docs.iter().filter(|(_, doc)| doc.settles.is_some_and(|at| at <= now)).map(|(id, _)| *id).collect();
        for id in settled {
            app.disk_changed(id);
        }
        if let Some(next) = app.docs.values().filter_map(|doc| doc.settles).min() {
            *flow = ControlFlow::WaitUntil(next);
        }
        // The last window closed, or none opened.
        if started && app.docs.is_empty() {
            *flow = ControlFlow::Exit;
        }
    });
}

impl App {
    /// Opens a file in a window of its own, or brings forward the window it is already in.
    fn open(&mut self, path: &Path, target: &EventLoopWindowTarget<UserEvent>) {
        let document = match Document::open(path) {
            Ok(document) => document,
            Err(error) => return alert(path, &error.to_string()),
        };
        if let Some(doc) = self.docs.values().find(|doc| doc.document.path() == document.path()) {
            doc.window.set_focus();
            return;
        }
        if let Err(error) = self.open_window(document, target) {
            alert(path, &error.to_string());
        }
    }

    fn open_window(&mut self, document: Document, target: &EventLoopWindowTarget<UserEvent>) -> anyhow::Result<()> {
        let address = serve::address(document.path()).ok_or_else(|| anyhow::anyhow!("It has no address."))?;
        let step = 24. * (self.docs.len() % 8) as f64;
        let builder = WindowBuilder::new()
            .with_title(format!("{} — hedit", document.name()))
            .with_inner_size(LogicalSize::new(1120., 820.))
            .with_min_inner_size(LogicalSize::new(560., 320.));
        #[cfg(windows)]
        let builder = {
            use tao::platform::windows::IconExtWindows as _;
            // The icon build.rs puts in the executable.
            builder.with_window_icon(tao::window::Icon::from_resource(1, None).ok())
        };
        let window = builder.build(target)?;
        if step > 0.
            && let Ok(at) = window.outer_position()
        {
            let scale = window.scale_factor();
            window.set_outer_position(tao::dpi::PhysicalPosition::new(
                at.x + (step * scale) as i32,
                at.y + (step * scale) as i32,
            ));
        }
        let id = window.id();
        let token = token();

        let proxy = Mutex::new(self.proxy.clone());
        let serve = move |_: wry::WebViewId, request: Request<Vec<u8>>, responder: RequestAsyncResponder| {
            let proxy = proxy.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = proxy.send_event(UserEvent::Serve { window: id, request, responder });
        };
        let proxy = self.proxy.clone();
        let message = move |request: Request<String>| {
            let url = request.uri().to_string();
            let _ = proxy.send_event(UserEvent::Message { window: id, url, body: request.into_body() });
        };
        let proxy = self.proxy.clone();
        let dropped = move |event: DragDropEvent| {
            let DragDropEvent::Drop { paths, .. } = event else { return false };
            let pages: Vec<PathBuf> = paths.into_iter().filter(|path| serve::is_html(path)).collect();
            let any = !pages.is_empty();
            if any {
                let _ = proxy.send_event(UserEvent::Open(pages));
            }
            any
        };
        let main = bare(&address).to_string();
        // Only the document itself is shown here; what else a link names opens through the
        // editing script ('link'). WebView2 asks only about the window's own navigations;
        // WebKitGTK about its frames' too, which may show anything a page in a browser would.
        let navigate = move |url: String| bare(&url) == main || (cfg!(not(windows)) && in_frame(&url));
        let script = CHANNEL
            .replace("/*MAIN*/", &serde_json::to_string(bare(&address))?)
            .replace("/*TOKEN*/", &serde_json::to_string(&token)?)
            .replace("/*CLIENT*/", CLIENT);

        #[cfg(windows)]
        let mut context = wry::WebContext::new(data_folder());
        #[cfg(windows)]
        let builder = WebViewBuilder::new_with_web_context(&mut context);
        #[cfg(not(windows))]
        let builder = WebViewBuilder::new();
        let builder = builder
            .with_asynchronous_custom_protocol("hedit".into(), serve)
            .with_ipc_handler(message)
            .with_drag_drop_handler(dropped)
            .with_navigation_handler(navigate)
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_initialization_script(script)
            .with_devtools(cfg!(debug_assertions))
            .with_background_color((255, 255, 255, 255))
            .with_url(&address);
        #[cfg(target_os = "linux")]
        let webview = {
            use tao::platform::unix::WindowExtUnix as _;
            use wry::WebViewBuilderExtUnix as _;
            let vbox = window.default_vbox().ok_or_else(|| anyhow::anyhow!("The window has no room for a page."))?;
            builder.build_gtk(vbox)?
        };
        #[cfg(not(target_os = "linux"))]
        let webview = builder.build(&window)?;
        let _ = webview.focus();

        let proxy = self.proxy.clone();
        let watcher = watch(document.path(), move || {
            let _ = proxy.send_event(UserEvent::Disk(id));
        });
        self.docs.insert(
            id,
            Doc {
                window,
                webview,
                document,
                address,
                token,
                editing: false,
                asks: HashMap::new(),
                settles: None,
                _watcher: watcher,
                #[cfg(windows)]
                _context: context,
            },
        );
        Ok(())
    }

    fn serve(&mut self, window: WindowId, request: &Request<Vec<u8>>) -> HttpResponse<Cow<'static, [u8]>> {
        let response = self.docs.get_mut(&window).and_then(|doc| {
            let path = serve::local_path(&request.uri().to_string())?;
            let range = request.headers().get("Range").and_then(|range| range.to_str().ok());
            if path == doc.document.path() {
                serve::page(&mut doc.document).ok()
            } else {
                serve::file(&path, range, doc.document.scripts()).ok()
            }
        });
        let response = response.unwrap_or_else(Response::not_found).finished();
        let mut http = HttpResponse::builder().status(response.status);
        for (name, value) in response.headers {
            http = http.header(name, value);
        }
        http.body(Cow::Owned(response.body)).unwrap_or_else(|_| HttpResponse::new(Cow::Owned(Vec::new())))
    }

    fn message(&mut self, window: WindowId, url: &str, body: &str, target: &EventLoopWindowTarget<UserEvent>) {
        let Some(doc) = self.docs.get_mut(&window) else { return };
        let message: Value = serde_json::from_str(body).unwrap_or_default();
        // Only the editing script in the document's own page knows the token.
        let from_page = serve::local_path(url).is_some_and(|path| path == doc.document.path());
        if message["t"].as_str() != Some(doc.token.as_str()) || !from_page {
            return;
        }
        let body = &message["b"];
        let flag = |name: &str| body[name].as_bool().unwrap_or(false);
        let (mut close, mut finished) = (false, false);
        let mut open = Vec::new();
        let answer = match body["op"].as_str() {
            Some("hello") => doc.document.hello(),
            Some("state") => {
                doc.editing = flag("editing");
                doc.document.enabled = flag("enabled");
                Value::Null
            }
            Some("reload") => {
                doc.document.at = json!({ "scroll": body["scroll"], "select": body["select"] });
                let _ = doc.webview.load_url(&doc.address);
                Value::Null
            }
            Some("answer") => {
                let asked = body["id"].as_u64().and_then(|id| doc.asks.remove(&id));
                match (asked, flag("value")) {
                    (Some(Ask::Close), true) => finished = true,
                    (Some(Ask::Close), false) => self.quitting = false,
                    (Some(Ask::Scripts), true) => {
                        let on = !doc.document.scripts();
                        doc.document.set_scripts(on);
                        let _ = doc.webview.evaluate_script("hedit.changedOutside()");
                    }
                    _ => {}
                }
                Value::Null
            }
            Some("scripts") => {
                self.next_ask += 1;
                ask(doc, self.next_ask, Ask::Scripts);
                Value::Null
            }
            Some("link") => link(body["href"].as_str().unwrap_or_default(), &mut open),
            Some("open") => {
                open = choose_files();
                Value::Null
            }
            Some("close") => {
                close = true;
                Value::Null
            }
            Some("quit") => {
                self.quitting = true;
                Value::Null
            }
            _ => doc.document.apply(body),
        };
        if let Some(id) = message["id"].as_u64() {
            let text = serde_json::to_string(&answer.to_string()).unwrap_or_default();
            let _ = doc.webview.evaluate_script(&format!("window.__heditReply({id}, {text})"));
        }
        if finished {
            self.docs.remove(&window);
        } else if close {
            self.close(window);
        }
        if self.quitting {
            let windows: Vec<WindowId> = self.docs.keys().copied().collect();
            windows.into_iter().for_each(|window| self.close(window));
        }
        open.iter().for_each(|path| self.open(path, target));
    }

    /// Closes the window once text still being typed is saved. It stays when that can't be.
    fn close(&mut self, window: WindowId) {
        let Some(doc) = self.docs.get_mut(&window) else { return };
        if !doc.editing {
            self.docs.remove(&window);
            return;
        }
        if !doc.asks.values().any(|asked| matches!(asked, Ask::Close)) {
            self.next_ask += 1;
            ask(doc, self.next_ask, Ask::Close);
        }
    }

    fn disk_changed(&mut self, window: WindowId) {
        let Some(doc) = self.docs.get_mut(&window) else { return };
        doc.settles = None;
        let status = match doc.document.check_disk() {
            Ok(Disk::Same) => return,
            Ok(Disk::Changed) => {
                let _ = doc.webview.evaluate_script("hedit.changedOutside()");
                return;
            }
            Ok(Disk::Gone) => "The file was moved or deleted".to_string(),
            Err(error) => error.to_string(),
        };
        doc.window.set_title(&format!("{} — {status}", doc.document.name()));
    }
}

/// Asks the page to save what is being typed, and to say whether it did.
fn ask(doc: &mut Doc, id: u64, asked: Ask) {
    doc.asks.insert(id, asked);
    let _ = doc.webview.evaluate_script(&format!("window.__heditAsk({id}, async () => await hedit.finish())"));
}

/// Follows a link clicked in Preview: another HTML file opens in a window of its own, a web
/// address in the browser.
fn link(href: &str, open: &mut Vec<PathBuf>) -> Value {
    if let Some(path) = serve::local_path(href) {
        if serve::is_html(&path) && path.is_file() {
            open.push(path);
            return Value::Null;
        }
    } else if let Ok(url) = url::Url::parse(href)
        && matches!(url.scheme(), "http" | "https" | "mailto")
        && ::open::that_detached(url.as_str()).is_ok()
    {
        return Value::Null;
    }
    json!({ "error": "This link can't be opened from here" })
}

/// An address without its fragment.
fn bare(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

/// What a frame in the page may show.
fn in_frame(url: &str) -> bool {
    ["hedit:", "about:", "data:", "blob:", "http:", "https:"].iter().any(|scheme| url.starts_with(scheme))
}

/// 128 bits no page can guess.
fn token() -> String {
    let half = || {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(Instant::now().elapsed().as_nanos() ^ std::process::id() as u128);
        hasher.finish()
    };
    format!("{:016x}{:016x}", half(), half())
}

/// Where WebView2 keeps its data: not beside the program, which may be read-only.
#[cfg(windows)]
fn data_folder() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|folder| PathBuf::from(folder).join("hedit").join("WebView2"))
}

/// Reports writes to `path`, including ones that replace the file.
fn watch(path: &Path, changed: impl Fn() + Send + 'static) -> Option<notify::RecommendedWatcher> {
    use notify::Watcher as _;
    let name = path.file_name()?.to_os_string();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.is_ok_and(|event| event.paths.iter().any(|path| path.file_name() == Some(&name))) {
            changed();
        }
    })
    .ok()?;
    watcher.watch(path.parent()?, notify::RecursiveMode::NonRecursive).ok()?;
    Some(watcher)
}

#[cfg(windows)]
fn choose_files() -> Vec<PathBuf> {
    rfd::FileDialog::new()
        .set_title("Open")
        .add_filter("HTML documents", &["html", "htm"])
        .pick_files()
        .unwrap_or_default()
}

#[cfg(windows)]
fn alert(path: &Path, reason: &str) {
    let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy();
    eprintln!("hedit: {name} can't be opened: {reason}");
    rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title("hedit")
        .set_description(format!("“{name}” can't be opened\n\n{reason}"))
        .show();
}

#[cfg(target_os = "linux")]
fn choose_files() -> Vec<PathBuf> {
    use gtk::prelude::*;
    let dialog = gtk::FileChooserDialog::with_buttons(
        Some("Open"),
        None::<&gtk::Window>,
        gtk::FileChooserAction::Open,
        &[("Cancel", gtk::ResponseType::Cancel), ("Open", gtk::ResponseType::Accept)],
    );
    dialog.set_select_multiple(true);
    let filter = gtk::FileFilter::new();
    filter.set_name(Some("HTML documents"));
    filter.add_mime_type("text/html");
    filter.add_pattern("*.html");
    filter.add_pattern("*.htm");
    dialog.add_filter(filter);
    let chosen = if dialog.run() == gtk::ResponseType::Accept { dialog.filenames() } else { Vec::new() };
    // SAFETY: Nothing else holds the dialog.
    unsafe { dialog.destroy() };
    chosen
}

#[cfg(target_os = "linux")]
fn alert(path: &Path, reason: &str) {
    use gtk::prelude::*;
    let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy();
    eprintln!("hedit: {name} can't be opened: {reason}");
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Error,
        gtk::ButtonsType::Ok,
        &format!("“{name}” can't be opened"),
    );
    dialog.set_secondary_text(Some(reason));
    dialog.run();
    // SAFETY: Nothing else holds the dialog.
    unsafe { dialog.destroy() };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_channel_wraps_the_client() {
        // Each mark once, or the client lands in a comment too.
        for mark in ["/*MAIN*/", "/*TOKEN*/", "/*CLIENT*/"] {
            assert_eq!(CHANNEL.matches(mark).count(), 1, "{mark}");
        }
        assert!(CLIENT.contains("heditChannel"));
    }

    #[test]
    fn tokens_differ() {
        assert_ne!(token(), token());
        assert_eq!(token().len(), 32);
    }

    #[test]
    fn frames_may_show_what_a_browser_would() {
        assert!(in_frame("https://example.com") && in_frame("about:srcdoc") && in_frame("hedit://file/x.html"));
        assert!(!in_frame("file:///etc/passwd") && !in_frame("javascript:alert(1)"));
        assert_eq!(bare("hedit://file/a.html#b"), "hedit://file/a.html");
    }
}
