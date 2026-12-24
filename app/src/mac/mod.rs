//! The Mac app: GPUI windows, each around a WKWebView, with the Mac's menus and Finder's Open With.

#[cfg(feature = "drive")]
mod drive;
mod web;
mod window;

use crate::document::Document;
use gpui::*;
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    time::Duration,
};
use window::{BAR_HEIGHT, DocumentWindow};

actions!(
    hedit,
    [
        About,
        Hide,
        HideOthers,
        ShowAll,
        Quit,
        Open,
        CloseWindow,
        RevealInFinder,
        Undo,
        Redo,
        Cut,
        Copy,
        Paste,
        SelectAll,
        ToggleEditing,
        TogglePageScripts,
        ReloadPage,
        Minimize,
        Zoom
    ]
);

struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> anyhow::Result<Option<Cow<'static, [u8]>>> {
        Ok(match path {
            "icons/undo.svg" => Some(include_bytes!("../../assets/icons/undo.svg").into()),
            "icons/redo.svg" => Some(include_bytes!("../../assets/icons/redo.svg").into()),
            _ => None,
        })
    }

    fn list(&self, _: &str) -> anyhow::Result<Vec<SharedString>> {
        Ok(Vec::new())
    }
}

pub fn main() {
    let app = gpui_platform::application().with_assets(Assets);
    let (send, urls) = smol::channel::unbounded::<Vec<String>>();
    // Finder's Open With, a file dropped on the Dock icon, `open -a hedit page.html`.
    app.on_open_urls(move |opened| {
        let _ = send.try_send(opened);
    });
    app.on_reopen(|cx| {
        if documents(cx).is_empty() {
            choose_file(cx);
        }
    });
    app.run(move |cx| {
        bind_keys(cx);
        handle_actions(cx);
        cx.set_menus(menus());
        for path in std::env::args_os().skip(1) {
            open(Path::new(&path), cx);
        }
        cx.spawn(async move |cx| {
            while let Ok(opened) = urls.recv().await {
                cx.update(|cx| opened.iter().filter_map(|url| file_path(url)).for_each(|path| open(&path, cx)));
            }
        })
        .detach();
        cx.spawn(async move |cx| {
            // The files a launch is for come just after it starts.
            cx.background_executor().timer(Duration::from_millis(400)).await;
            cx.update(|cx| {
                if cx.windows().is_empty() {
                    choose_file(cx);
                }
            });
        })
        .detach();
        cx.activate(true);
        #[cfg(feature = "drive")]
        drive::start(cx);
    });
}

fn file_path(url: &str) -> Option<PathBuf> {
    use objc2_foundation::{NSString, NSURL};
    NSURL::URLWithString(&NSString::from_str(url))?.to_file_path()
}

fn documents(cx: &App) -> Vec<WindowHandle<DocumentWindow>> {
    cx.windows().iter().filter_map(|window| window.downcast()).collect()
}

/// Opens a file in a window of its own, or brings forward the window it is already in.
fn open(path: &Path, cx: &mut App) {
    let document = match Document::open(path) {
        Ok(document) => document,
        Err(error) => return alert(path, &error.to_string()),
    };
    for window in documents(cx) {
        let found = window.update(cx, |this, window, _| {
            let same = this.document.borrow().path() == document.path();
            if same {
                window.activate_window();
            }
            same
        });
        if found.unwrap_or(false) {
            cx.activate(true);
            return;
        }
    }
    cx.add_recent_document(document.path());
    let step = px(24.) * (documents(cx).len() % 8) as f32;
    let mut bounds = Bounds::centered(None, size(px(1120.), px(820.)), cx);
    bounds.origin += point(step, step);
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: Some(size(px(560.), px(320.))),
        titlebar: Some(TitlebarOptions {
            title: Some(document.name().into()),
            appears_transparent: true,
            traffic_light_position: Some(point(px(14.), px((BAR_HEIGHT - 14.) / 2.))),
        }),
        app_owns_titlebar_drag: true,
        ..Default::default()
    };
    let opened = cx.open_window_sync(options, |window, cx| {
        window.on_window_should_close(cx, |window, cx| {
            let editing = window.root::<DocumentWindow>().flatten().is_some_and(|this| this.read(cx).editing());
            if editing {
                close(window, cx);
            }
            !editing
        });
        cx.new(|cx| DocumentWindow::new(document, window, cx))
    });
    match opened {
        Ok(_) => cx.activate(true),
        Err(error) => alert(path, &error.to_string()),
    }
}

/// Closes the window once text still being typed is saved. It stays when that can't be.
fn close(window: &mut Window, cx: &mut App) {
    let Some(this) = window.root::<DocumentWindow>().flatten() else {
        return window.remove_window();
    };
    if !this.read(cx).editing() {
        return window.remove_window();
    }
    let finished = this.read(cx).web.ask("return await hedit.finish()");
    window
        .spawn(cx, async move |cx| {
            if finished.recv().await == Ok(true) {
                let _ = cx.update(|window, _| window.remove_window());
            }
        })
        .detach();
}

fn quit(cx: &mut App) {
    let unfinished: Vec<_> = documents(cx)
        .iter()
        .filter_map(|window| window.read(cx).ok())
        .filter(|this| this.editing())
        .map(|this| this.web.ask("return await hedit.finish()"))
        .collect();
    cx.spawn(async move |cx| {
        for finished in unfinished {
            if finished.recv().await != Ok(true) {
                return;
            }
        }
        cx.update(|cx| cx.quit());
    })
    .detach();
}

fn choose_file(cx: &mut App) {
    let chosen = cx.prompt_for_paths(PathPromptOptions {
        files: true,
        directories: false,
        multiple: true,
        prompt: Some("Open".into()),
    });
    cx.spawn(async move |cx| {
        if let Ok(Ok(Some(paths))) = chosen.await {
            cx.update(|cx| paths.iter().for_each(|path| open(path, cx)));
        }
    })
    .detach();
}

fn alert(path: &Path, reason: &str) {
    use objc2_foundation::NSString;
    let Some(mtm) = objc2::MainThreadMarker::new() else { return };
    let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy();
    let alert = objc2_app_kit::NSAlert::new(mtm);
    alert.setMessageText(&NSString::from_str(&format!("“{name}” can't be opened")));
    alert.setInformativeText(&NSString::from_str(reason));
    alert.runModal();
}

fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-h", Hide, None),
        KeyBinding::new("alt-cmd-h", HideOthers, None),
        KeyBinding::new("cmd-o", Open, None),
        KeyBinding::new("cmd-w", CloseWindow, None),
        KeyBinding::new("shift-cmd-r", RevealInFinder, None),
        KeyBinding::new("cmd-z", Undo, None),
        KeyBinding::new("shift-cmd-z", Redo, None),
        KeyBinding::new("cmd-x", Cut, None),
        KeyBinding::new("cmd-c", Copy, None),
        KeyBinding::new("cmd-v", Paste, None),
        KeyBinding::new("cmd-a", SelectAll, None),
        KeyBinding::new("cmd-e", ToggleEditing, None),
        KeyBinding::new("cmd-r", ReloadPage, None),
        KeyBinding::new("cmd-m", Minimize, None),
    ]);
}

fn menus() -> Vec<Menu> {
    vec![
        Menu::new("hedit").items([
            MenuItem::action("About hedit", About),
            MenuItem::separator(),
            MenuItem::os_submenu("Services", SystemMenuType::Services),
            MenuItem::separator(),
            MenuItem::action("Hide hedit", Hide),
            MenuItem::action("Hide Others", HideOthers),
            MenuItem::action("Show All", ShowAll),
            MenuItem::separator(),
            MenuItem::action("Quit hedit", Quit),
        ]),
        Menu::new("File").items([
            MenuItem::action("Open…", Open),
            MenuItem::separator(),
            MenuItem::action("Close Window", CloseWindow),
            MenuItem::action("Show in Finder", RevealInFinder),
        ]),
        Menu::new("Edit").items([
            MenuItem::os_action("Undo", Undo, OsAction::Undo),
            MenuItem::os_action("Redo", Redo, OsAction::Redo),
            MenuItem::separator(),
            MenuItem::os_action("Cut", Cut, OsAction::Cut),
            MenuItem::os_action("Copy", Copy, OsAction::Copy),
            MenuItem::os_action("Paste", Paste, OsAction::Paste),
            MenuItem::os_action("Select All", SelectAll, OsAction::SelectAll),
        ]),
        Menu::new("View").items([
            MenuItem::action("Switch Between Edit and Preview", ToggleEditing),
            MenuItem::action("Turn Page Scripts On or Off", TogglePageScripts),
            MenuItem::action("Reload", ReloadPage),
        ]),
        Menu::new("Window").items([MenuItem::action("Minimize", Minimize), MenuItem::action("Zoom", Zoom)]),
    ]
}

fn handle_actions(cx: &mut App) {
    cx.on_action(|_: &Quit, cx| quit(cx));
    cx.on_action(|_: &Hide, cx| cx.hide());
    cx.on_action(|_: &HideOthers, cx| cx.hide_other_apps());
    cx.on_action(|_: &ShowAll, cx| cx.unhide_other_apps());
    cx.on_action(|_: &Open, cx| choose_file(cx));
    cx.on_action(|_: &About, _| send_action(objc2::sel!(orderFrontStandardAboutPanel:)));
    // The page takes these itself when they come from the menu; from the keyboard they come here.
    cx.on_action(|_: &Cut, _| send_action(objc2::sel!(cut:)));
    cx.on_action(|_: &Copy, _| send_action(objc2::sel!(copy:)));
    cx.on_action(|_: &Paste, _| send_action(objc2::sel!(paste:)));
    cx.on_action(|_: &SelectAll, _| send_action(objc2::sel!(selectAll:)));
    cx.on_action(|_: &CloseWindow, cx| in_active_window(cx, close));
    cx.on_action(|_: &Minimize, cx| in_active_window(cx, |window, _| window.minimize_window()));
    cx.on_action(|_: &Zoom, cx| in_active_window(cx, |window, _| window.zoom_window()));
}

fn in_active_window(cx: &mut App, act: impl FnOnce(&mut Window, &mut App) + 'static) {
    // After the window the action came through has finished with it.
    cx.defer(move |cx| {
        if let Some(window) = cx.active_window() {
            let _ = window.update(cx, |_, window, cx| act(window, cx));
        }
    });
}

/// Sends an AppKit action to whatever has the keyboard.
fn send_action(action: objc2::runtime::Sel) {
    if let Some(mtm) = objc2::MainThreadMarker::new() {
        // SAFETY: Standard actions, which take any sender.
        unsafe { objc2_app_kit::NSApplication::sharedApplication(mtm).sendAction_to_from(action, None, None) };
    }
}
