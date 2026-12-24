//! The web view that shows a document, and everything it asks the app for.
//!
//! What it serves is in `serve.rs`. The page's own scripts are off unless the document turns
//! them on: `serve::NO_SCRIPTS` stops the document's, and frames may not run any. Even when
//! they are on:
//!
//! - its address is a sandboxed origin (`serve::PAGE_POLICY`), so scripts can show local files
//!   but not read them, as in a browser;
//! - the editing script (`src/client.js`) runs in a content world of its own, and only that
//!   world has the message handler that saves.

use crate::{
    document::Document,
    serve::{self, Response, is_html},
};
use block2::{DynBlock, RcBlock};
use objc2::{
    AnyThread as _, DefinedClass as _, MainThreadMarker, MainThreadOnly, define_class, msg_send,
    rc::Retained,
    runtime::{AnyObject, NSObject, NSObjectProtocol, ProtocolObject},
};
use objc2_app_kit::NSWorkspace;
use objc2_foundation::{
    NSData, NSDictionary, NSError, NSHTTPURLResponse, NSJSONSerialization, NSJSONWritingOptions, NSRect, NSString,
    NSURL, NSURLRequest,
};
use objc2_web_kit::{
    WKContentWorld, WKNavigation, WKNavigationAction, WKNavigationActionPolicy, WKNavigationDelegate, WKNavigationType,
    WKScriptMessage, WKScriptMessageHandlerWithReply, WKURLSchemeHandler, WKURLSchemeTask, WKUserContentController,
    WKUserScript, WKUserScriptInjectionTime, WKWebView, WKWebViewConfiguration, WKWebpagePreferences,
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    io,
    path::{Path, PathBuf},
    ptr::NonNull,
    rc::Rc,
};

const CLIENT: &str = include_str!("../../../src/client.js");

/// What happened in the page, for the window around it.
#[derive(Debug)]
pub enum Event {
    Status {
        text: String,
        error: bool,
    },
    State {
        editing: bool,
        enabled: bool,
    },
    /// The document was saved; undo and redo may have changed.
    Saved,
    /// A link to another HTML file was clicked.
    Open(PathBuf),
}

pub struct Ivars {
    document: Rc<RefCell<Document>>,
    /// The document's path as it comes back in its address.
    main: String,
    events: smol::channel::Sender<Event>,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, and there is no Drop.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "HeditWebDelegate"]
    #[ivars = Ivars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl WKURLSchemeHandler for Delegate {
        #[unsafe(method(webView:startURLSchemeTask:))]
        fn start(&self, _: &WKWebView, task: &ProtocolObject<dyn WKURLSchemeTask>) {
            self.serve(task);
        }

        // Every task is answered before `start` returns.
        #[unsafe(method(webView:stopURLSchemeTask:))]
        fn stop(&self, _: &WKWebView, _: &ProtocolObject<dyn WKURLSchemeTask>) {}
    }

    unsafe impl WKScriptMessageHandlerWithReply for Delegate {
        #[unsafe(method(userContentController:didReceiveScriptMessage:replyHandler:))]
        fn message(
            &self,
            _: &WKUserContentController,
            message: &WKScriptMessage,
            reply: &DynBlock<dyn Fn(*mut AnyObject, *mut NSString)>,
        ) {
            // SAFETY: Script messages are delivered on the main thread, with live objects.
            let body = unsafe { from_script(&message.body()) };
            let web_view = unsafe { message.webView() };
            let answer = NSString::from_str(&self.answer(&body, web_view.as_deref()).to_string());
            reply.call((Retained::as_ptr(&answer).cast_mut().cast(), std::ptr::null_mut()));
        }
    }

    unsafe impl WKNavigationDelegate for Delegate {
        #[unsafe(method(webView:decidePolicyForNavigationAction:preferences:decisionHandler:))]
        fn decide(
            &self,
            _: &WKWebView,
            action: &WKNavigationAction,
            preferences: &WKWebpagePreferences,
            decide: &DynBlock<dyn Fn(WKNavigationActionPolicy, NonNull<WKWebpagePreferences>)>,
        ) {
            // SAFETY: Called on the main thread with live objects.
            let allow = unsafe {
                // Always allowed in the document itself, where `NO_SCRIPTS` turns them off: a frame's
                // address may be anywhere, so its headers aren't ours to set.
                let main = action.targetFrame().is_some_and(|frame| frame.isMainFrame());
                preferences.setAllowsContentJavaScript(main || self.ivars().document.borrow().scripts());
                self.allows(action)
            };
            let policy = if allow { WKNavigationActionPolicy::Allow } else { WKNavigationActionPolicy::Cancel };
            decide.call((policy, NonNull::from(preferences)));
        }

        #[unsafe(method(webView:didFailProvisionalNavigation:withError:))]
        fn failed(&self, _: &WKWebView, _: Option<&WKNavigation>, error: &NSError) {
            self.status(&error.localizedDescription().to_string(), true);
        }

        // Out of memory, or a crash: the text is safe in the app.
        #[unsafe(method(webViewWebContentProcessDidTerminate:))]
        fn terminated(&self, web_view: &WKWebView) {
            load(web_view, &self.ivars().document.borrow());
        }
    }
);

impl Delegate {
    fn new(mtm: MainThreadMarker, ivars: Ivars) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(ivars);
        // SAFETY: NSObject's init.
        unsafe { msg_send![super(this), init] }
    }

    fn send(&self, event: Event) {
        // The window is gone if nothing is receiving.
        let _ = self.ivars().events.try_send(event);
    }

    fn status(&self, text: &str, error: bool) {
        self.send(Event::Status { text: text.into(), error });
    }

    fn answer(&self, body: &Value, web_view: Option<&WKWebView>) -> Value {
        let flag = |name: &str| body[name].as_bool().unwrap_or(false);
        let mut document = self.ivars().document.borrow_mut();
        match body["op"].as_str() {
            Some("hello") => return document.hello(),
            Some("status") => self.status(body["text"].as_str().unwrap_or_default(), flag("err")),
            Some("state") => {
                document.enabled = flag("enabled");
                self.send(Event::State { editing: flag("editing"), enabled: flag("enabled") });
            }
            Some("reload") => {
                document.at = json!({ "scroll": body["scroll"], "select": body["select"] });
                if let Some(web_view) = web_view {
                    load(web_view, &document);
                }
            }
            _ => {
                let answer = document.apply(body);
                self.send(Event::Saved);
                return answer;
            }
        }
        Value::Null
    }

    /// Only the document itself is shown here; what else a link names opens elsewhere.
    unsafe fn allows(&self, action: &WKNavigationAction) -> bool {
        // SAFETY: Called on the main thread with a live action.
        let (frame, url, clicked) = unsafe {
            let frame = action.targetFrame().map(|frame| frame.isMainFrame());
            (frame, action.request().URL(), action.navigationType() == WKNavigationType::LinkActivated)
        };
        let Some(url) = url else { return false };
        let local = local_path(&url);
        match frame {
            Some(false) => return true,
            Some(true) if local.as_ref() == Some(&self.ivars().main) => return true,
            _ => {}
        }
        // A script may not send the person anywhere, only a click may.
        if !clicked {
            return false;
        }
        let scheme = url.scheme().map(|scheme| scheme.to_string().to_lowercase());
        match (local, scheme.as_deref()) {
            (Some(path), _) if is_html(Path::new(&path)) => self.send(Event::Open(path.into())),
            (_, Some("http" | "https" | "mailto")) => {
                NSWorkspace::sharedWorkspace().openURL(&url);
            }
            _ => self.status("This link can't be opened from here", true),
        }
        false
    }

    fn serve(&self, task: &ProtocolObject<dyn WKURLSchemeTask>) {
        // SAFETY: The task is live and not stopped: nothing here returns to the run loop.
        unsafe {
            let request = task.request();
            let Some(url) = request.URL() else { return };
            let range = request.valueForHTTPHeaderField(&NSString::from_str("Range"));
            let scripts = self.ivars().document.borrow().scripts();
            let response = match local_path(&url) {
                Some(path) if path == self.ivars().main => serve::page(&mut self.ivars().document.borrow_mut()),
                Some(path) => serve::file(Path::new(&path), range.map(|range| range.to_string()).as_deref(), scripts),
                None => Err(io::ErrorKind::NotFound.into()),
            }
            .unwrap_or_else(|_| Response::not_found())
            .finished();
            let headers = response.headers;
            let names: Vec<_> = headers.iter().map(|(name, _)| NSString::from_str(name)).collect();
            let values: Vec<_> = headers.iter().map(|(_, value)| NSString::from_str(value)).collect();
            let fields = NSDictionary::from_slices(
                &names.iter().map(|name| &**name).collect::<Vec<_>>(),
                &values.iter().map(|value| &**value).collect::<Vec<_>>(),
            );
            let Some(head) = NSHTTPURLResponse::initWithURL_statusCode_HTTPVersion_headerFields(
                NSHTTPURLResponse::alloc(),
                &url,
                response.status as isize,
                Some(&NSString::from_str("HTTP/1.1")),
                Some(&fields),
            ) else {
                return;
            };
            task.didReceiveResponse(&head);
            task.didReceiveData(&NSData::with_bytes(&response.body));
            task.didFinish();
        }
    }
}

/// The page's address for a file.
fn address(path: &Path) -> Option<Retained<NSURL>> {
    let url = NSURL::from_file_path(path)?.absoluteString()?.to_string();
    NSURL::URLWithString(&NSString::from_str(&format!("hedit://file{}", url.strip_prefix("file://")?)))
}

fn local_path(url: &NSURL) -> Option<String> {
    (url.scheme()?.to_string() == "hedit").then(|| url.path().map(|path| path.to_string()))?
}

fn load(web_view: &WKWebView, document: &Document) {
    if let Some(url) = address(document.path()) {
        // SAFETY: Called on the main thread.
        unsafe { web_view.loadRequest(&NSURLRequest::requestWithURL(&url)) };
    }
}

/// A script message's body as JSON. The editing script only posts plain objects.
unsafe fn from_script(body: &AnyObject) -> Value {
    // SAFETY: The class checks the object before it is written.
    unsafe {
        if !NSJSONSerialization::isValidJSONObject(body) {
            return Value::Null;
        }
        NSJSONSerialization::dataWithJSONObject_options_error(body, NSJSONWritingOptions::empty())
            .ok()
            .and_then(|data| serde_json::from_slice(&data.to_vec()).ok())
            .unwrap_or_default()
    }
}

pub struct Web {
    view: Retained<WKWebView>,
    world: Retained<WKContentWorld>,
    document: Rc<RefCell<Document>>,
    // The web view holds its delegate weakly.
    _delegate: Retained<Delegate>,
}

impl Web {
    pub fn new(document: Rc<RefCell<Document>>, events: smol::channel::Sender<Event>) -> Self {
        let mtm = MainThreadMarker::new().expect("windows are made on the main thread");
        let url = address(document.borrow().path());
        let main = url.as_deref().and_then(local_path).unwrap_or_default();
        let delegate = Delegate::new(mtm, Ivars { document: document.clone(), main, events });
        // SAFETY: Main thread, and every object lives as long as WebKit needs it: the
        // configuration keeps its handlers, `Web` keeps the delegate.
        unsafe {
            let world = WKContentWorld::worldWithName(&NSString::from_str("hedit"), mtm);
            let configuration = WKWebViewConfiguration::new(mtm);
            configuration.setURLSchemeHandler_forURLScheme(
                Some(ProtocolObject::from_ref(&*delegate)),
                &NSString::from_str("hedit"),
            );
            let controller = configuration.userContentController();
            controller.addScriptMessageHandlerWithReply_contentWorld_name(
                ProtocolObject::from_ref(&*delegate),
                &world,
                &NSString::from_str("hedit"),
            );
            controller.addUserScript(&WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                WKUserScript::alloc(mtm),
                &NSString::from_str(CLIENT),
                WKUserScriptInjectionTime::AtDocumentEnd,
                true,
                &world,
            ));
            let view = WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), NSRect::ZERO, &configuration);
            view.setNavigationDelegate(Some(ProtocolObject::from_ref(&*delegate)));
            view.setAllowsMagnification(true);
            #[cfg(debug_assertions)]
            view.setInspectable(true);
            let this = Self { view, world, document, _delegate: delegate };
            this.load();
            this
        }
    }

    pub fn view(&self) -> &WKWebView {
        &self.view
    }

    fn load(&self) {
        load(&self.view, &self.document.borrow());
    }

    /// Runs `script` in the editing script's world, where its functions are `hedit.…`.
    pub fn run(&self, script: &str) {
        // SAFETY: Main thread; no completion handler.
        unsafe {
            self.view.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(script),
                None,
                &self.world,
                None,
            );
        }
    }

    /// Runs the body of an async function there and passes on whether it returned `true`.
    pub fn ask(&self, body: &str) -> smol::channel::Receiver<bool> {
        let (send, receive) = smol::channel::bounded(1);
        let done = RcBlock::new(move |result: *mut AnyObject, _: *mut NSError| {
            // SAFETY: Null, or a live result.
            let yes = unsafe { result.as_ref() }
                .and_then(|result| result.downcast_ref::<objc2_foundation::NSNumber>())
                .is_some_and(|result| result.boolValue());
            let _ = send.try_send(yes);
        });
        // SAFETY: Main thread; no arguments.
        unsafe {
            self.view.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(body),
                None,
                None,
                &self.world,
                Some(&done),
            );
        }
        receive
    }

    /// Evaluates `script` in the editing script's world, or the page's, and passes on what it
    /// returns as text.
    #[cfg(feature = "drive")]
    pub fn eval(&self, script: &str, page: bool) -> smol::channel::Receiver<String> {
        let (send, receive) = smol::channel::bounded(1);
        let done = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
            // SAFETY: Null, or live objects.
            let text: String = unsafe {
                match (error.as_ref(), result.as_ref()) {
                    (Some(error), _) => format!("error {error:?}"),
                    (_, Some(result)) => {
                        let text: Retained<NSString> = msg_send![result, description];
                        text.to_string()
                    }
                    _ => "null".into(),
                }
            };
            let _ = send.try_send(text);
        });
        let mtm = MainThreadMarker::new().expect("driven on the main thread");
        // SAFETY: Main thread.
        unsafe {
            let world = if page { WKContentWorld::pageWorld(mtm) } else { self.world.clone() };
            self.view.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                &NSString::from_str(script),
                None,
                &world,
                Some(&done),
            );
        }
        receive
    }

    /// Undoes typing that isn't saved yet.
    pub fn undo_typing(&self, redo: bool) {
        use objc2_app_kit::NSResponder;
        let responder: &NSResponder = &self.view;
        if let Some(manager) = responder.undoManager() {
            if redo { manager.redo() } else { manager.undo() }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_come_back_as_the_path() {
        for path in ["/tmp/a b.html", "/tmp/страница #1?.html", "/tmp/100%.html"] {
            assert_eq!(address(Path::new(path)).as_deref().and_then(local_path).as_deref(), Some(path));
        }
    }
}
