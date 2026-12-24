//! A window on one document: a bar with its name and controls, and the page below.

use super::{
    Redo, ReloadPage, RevealInFinder, ToggleEditing, TogglePageScripts, Undo,
    web::{Event, Web},
};
use crate::document::{Disk, Document};
use gpui::{prelude::*, *};
use notify::Watcher as _;
use std::{cell::RefCell, path::Path, ptr::NonNull, rc::Rc, time::Duration};

pub const BAR_HEIGHT: f32 = 40.;

pub struct DocumentWindow {
    pub document: Rc<RefCell<Document>>,
    pub web: Web,
    native: NativeView,
    status: SharedString,
    error: bool,
    editing: bool,
    enabled: bool,
    history: (u64, u64),
    _watcher: Option<notify::RecommendedWatcher>,
    _tasks: Vec<Task<()>>,
    _appearance: Subscription,
}

struct Colors {
    bar: Rgba,
    line: Rgba,
    text: Rgba,
    dim: Rgba,
    error: Rgba,
    hover: Rgba,
    chosen: Rgba,
    track: Rgba,
}

impl Colors {
    fn of(window: &Window) -> Self {
        match window.appearance() {
            WindowAppearance::Dark | WindowAppearance::VibrantDark => Self {
                bar: rgb(0x2a2a2c),
                line: rgb(0x3d3d40),
                text: rgb(0xececee),
                dim: rgb(0xa0a0a6),
                error: rgb(0xff8a80),
                hover: rgb(0x3a3a3d),
                chosen: rgb(0x5a5a5f),
                track: rgb(0x1f1f21),
            },
            _ => Self {
                bar: rgb(0xf6f6f7),
                line: rgb(0xdcdce0),
                text: rgb(0x1d1d1f),
                dim: rgb(0x6b6b72),
                error: rgb(0xc62828),
                hover: rgb(0xe7e7ea),
                chosen: rgb(0xffffff),
                track: rgb(0xe3e3e7),
            },
        }
    }
}

impl DocumentWindow {
    pub fn new(document: Document, window: &mut Window, cx: &mut Context<Self>) -> Self {
        window.set_window_title(&document.name());
        window.set_document_path(Some(document.path()));
        let path = document.path().to_path_buf();
        let document = Rc::new(RefCell::new(document));
        let (events, received) = smol::channel::unbounded();
        let web = Web::new(document.clone(), events);
        // SAFETY: A WKWebView is an NSView, it is in no other view, and only GPUI places it.
        let native =
            unsafe { NativeView::new(NonNull::from(web.view()).cast(), window, cx) }.expect("macOS shows native views");
        native.set_background(rgb(0xffffff), cx);
        window.focus(&native.focus_handle(cx), cx);

        let page_events = cx.spawn(async move |this, cx| {
            while let Ok(event) = received.recv().await {
                if this.update(cx, |this, cx| this.on_event(event, cx)).is_err() {
                    break;
                }
            }
        });
        let (watcher, changes) = watch(&path).unzip();
        let disk_events = cx.spawn(async move |this, cx| {
            let Some(changes) = changes else { return };
            while changes.recv().await.is_ok() {
                // Editors and agents write in bursts; wait for the last one.
                cx.background_executor().timer(Duration::from_millis(150)).await;
                while changes.try_recv().is_ok() {}
                if this.update(cx, |this, cx| this.disk_changed(cx)).is_err() {
                    break;
                }
            }
        });
        Self {
            document,
            web,
            native,
            status: "Click any text to edit".into(),
            error: false,
            editing: false,
            enabled: true,
            history: (0, 0),
            _watcher: watcher,
            _tasks: vec![page_events, disk_events],
            _appearance: cx.observe_window_appearance(window, |_, _, cx| cx.notify()),
        }
    }

    pub fn editing(&self) -> bool {
        self.editing
    }

    #[cfg(feature = "drive")]
    pub fn bar_state(&self) -> serde_json::Value {
        serde_json::json!({
            "status": self.status.as_ref(), "error": self.error, "editing": self.editing, "enabled": self.enabled,
            "undo": self.history.0, "redo": self.history.1, "scripts": self.document.borrow().scripts(),
        })
    }

    fn on_event(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Status { text, error } => self.say(text, error),
            Event::State { editing, enabled } => (self.editing, self.enabled) = (editing, enabled),
            Event::Saved => self.history = self.document.borrow().history(),
            Event::Open(path) => cx.defer(move |cx| super::open(&path, cx)),
        }
        cx.notify();
    }

    fn say(&mut self, text: impl Into<SharedString>, error: bool) {
        self.status = text.into();
        self.error = error;
    }

    fn disk_changed(&mut self, cx: &mut Context<Self>) {
        let disk = self.document.borrow_mut().check_disk();
        match disk {
            Ok(Disk::Same) => return,
            Ok(Disk::Changed) => {
                self.history = self.document.borrow().history();
                self.say("Updated: the file changed on disk", false);
                self.web.run("hedit.changedOutside()");
            }
            Ok(Disk::Gone) => self.say("The file was moved or deleted", true),
            Err(error) => self.say(error.to_string(), true),
        }
        cx.notify();
    }

    fn undo(&mut self, _: &Undo, _: &mut Window, _: &mut Context<Self>) {
        self.step(false);
    }

    fn redo(&mut self, _: &Redo, _: &mut Window, _: &mut Context<Self>) {
        self.step(true);
    }

    /// While text is being typed, the typing; otherwise the last saved change.
    fn step(&mut self, redo: bool) {
        if self.editing {
            self.web.undo_typing(redo);
        } else {
            self.web.run(if redo { "hedit.action('redo')" } else { "hedit.action('undo')" });
        }
    }

    fn toggle_editing(&mut self, _: &ToggleEditing, _: &mut Window, _: &mut Context<Self>) {
        self.set_editing(!self.enabled);
    }

    fn set_editing(&mut self, on: bool) {
        self.web.run(&format!("hedit.setEnabled({on})"));
    }

    fn toggle_scripts(&mut self, _: &TogglePageScripts, _: &mut Window, cx: &mut Context<Self>) {
        // Text being typed is saved before the page goes.
        let finished = self.web.ask("return await hedit.finish()");
        cx.spawn(async move |this, cx| {
            if finished.recv().await != Ok(true) {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                let on = !this.document.borrow().scripts();
                this.document.borrow_mut().set_scripts(on);
                this.say(if on { "The page's own scripts are on" } else { "The page's own scripts are off" }, false);
                this.web.run("hedit.changedOutside()");
                cx.notify();
            });
        })
        .detach();
    }

    fn reload(&mut self, _: &ReloadPage, _: &mut Window, _: &mut Context<Self>) {
        self.web.run("hedit.changedOutside()");
    }

    fn reveal(&mut self, _: &RevealInFinder, _: &mut Window, cx: &mut Context<Self>) {
        cx.reveal_path(self.document.borrow().path());
    }

    fn icon_button(&self, icon: &'static str, enabled: bool, colors: &Colors) -> Stateful<Div> {
        div()
            .id(icon)
            .flex()
            .items_center()
            .justify_center()
            .size(px(26.))
            .rounded(px(6.))
            .child(svg().path(icon).size(px(16.)).text_color(if enabled { colors.text } else { colors.line }))
            .when(enabled, |this| this.hover(|style| style.bg(colors.hover)))
    }

    fn segment(&self, label: &'static str, on: bool, colors: &Colors, cx: &Context<Self>) -> Stateful<Div> {
        let chosen = self.enabled == on;
        div()
            .id(label)
            .px(px(10.))
            .py(px(2.))
            .rounded(px(5.))
            .text_color(if chosen { colors.text } else { colors.dim })
            .when(chosen, |this| this.bg(colors.chosen).shadow_sm())
            .child(label)
            .on_click(cx.listener(move |this, _, _, _| this.set_editing(on)))
    }
}

impl Render for DocumentWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let colors = Colors::of(window);
        let (undo, redo) = (self.history.0 > 0 || self.editing, self.history.1 > 0 || self.editing);
        let scripts = self.document.borrow().scripts();
        let bar = div()
            .id("bar")
            .flex_none()
            .h(px(BAR_HEIGHT))
            .pl(px(if window.is_fullscreen() { 14. } else { 84. }))
            .pr(px(10.))
            .flex()
            .items_center()
            .gap(px(10.))
            .bg(colors.bar)
            .border_b_1()
            .border_color(colors.line)
            .on_mouse_down(MouseButton::Left, |event, window, _| {
                if event.click_count == 2 {
                    window.titlebar_double_click();
                } else {
                    window.start_window_move();
                }
            })
            .child(
                div()
                    .flex_none()
                    .max_w(relative(0.4))
                    .truncate()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(self.document.borrow().name()),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(px(12.))
                    .text_color(if self.error { colors.error } else { colors.dim })
                    .child(self.status.clone()),
            )
            .child(
                // Presses on the controls don't move the window.
                div()
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .text_size(px(12.))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(
                        self.icon_button("icons/undo.svg", undo, &colors)
                            .on_click(cx.listener(|this, _, _, _| this.step(false))),
                    )
                    .child(
                        self.icon_button("icons/redo.svg", redo, &colors)
                            .on_click(cx.listener(|this, _, _, _| this.step(true))),
                    )
                    .child(
                        div()
                            .id("scripts")
                            .px(px(8.))
                            .py(px(4.))
                            .rounded(px(6.))
                            .text_color(if scripts { colors.text } else { colors.dim })
                            .hover(|style| style.bg(colors.hover))
                            .child(if scripts { "Page scripts: on" } else { "Page scripts: off" })
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.toggle_scripts(&TogglePageScripts, window, cx);
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .p(px(2.))
                            .rounded(px(7.))
                            .bg(colors.track)
                            .child(self.segment("Edit", true, &colors, cx))
                            .child(self.segment("Preview", false, &colors, cx)),
                    ),
            );
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(colors.bar)
            .text_color(colors.text)
            .text_size(px(13.))
            .on_action(cx.listener(Self::undo))
            .on_action(cx.listener(Self::redo))
            .on_action(cx.listener(Self::toggle_editing))
            .on_action(cx.listener(Self::toggle_scripts))
            .on_action(cx.listener(Self::reload))
            .on_action(cx.listener(Self::reveal))
            .child(bar)
            .child(div().flex_1().min_h_0().child(self.native.clone()))
    }
}

/// Reports writes to `path`, including ones that replace the file.
fn watch(path: &Path) -> Option<(notify::RecommendedWatcher, smol::channel::Receiver<()>)> {
    let (send, receive) = smol::channel::unbounded();
    let name = path.file_name()?.to_os_string();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        if event.is_ok_and(|event| event.paths.iter().any(|path| path.file_name() == Some(&name))) {
            let _ = send.try_send(());
        }
    })
    .ok()?;
    watcher.watch(path.parent()?, notify::RecursiveMode::NonRecursive).ok()?;
    Some((watcher, receive))
}
