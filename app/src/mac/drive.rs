//! Development only: runs the app from commands on stdin, one JSON object a line, and answers
//! each with a line on stdout. Mouse and keys are real AppKit events sent to the front window,
//! so they take the path a person's do. Used by `scripts/e2e.js`.

use super::{documents, window::DocumentWindow};
use gpui::{App, AsyncApp, Entity};
use objc2::{AnyThread as _, MainThreadMarker, rc::Retained};
use objc2_app_kit::{
    NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSEventModifierFlags, NSEventType, NSWindow,
};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::{CGWindowImageOption, CGWindowListOption};
use objc2_foundation::{NSDictionary, NSPoint, NSString};
use serde_json::{Value, json};
use std::{io::BufRead as _, time::Duration};

pub fn start(cx: &mut App) {
    let (send, commands) = smol::channel::unbounded::<String>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = send.try_send(line);
        }
    });
    cx.spawn(async move |cx| {
        while let Ok(line) = commands.recv().await {
            let command: Value = serde_json::from_str(&line).expect("commands are JSON");
            let answer = run(&command, cx).await;
            println!("{}", json!({ "answer": answer }));
        }
    })
    .detach();
}

/// The document window that is in front, or the last one opened.
fn front(cx: &mut App) -> Option<(Entity<DocumentWindow>, Retained<NSWindow>)> {
    let active = cx.active_window().and_then(|window| window.downcast());
    let handle = active.or_else(|| documents(cx).last().copied())?;
    let entity = handle.entity(cx).ok()?;
    let window = entity.read(cx).web.view().window()?;
    Some((entity, window))
}

async fn run(command: &Value, cx: &mut AsyncApp) -> Value {
    let text = |name: &str| command[name].as_str().unwrap_or_default().to_string();
    let number = |name: &str| command[name].as_f64().unwrap_or_default();
    let pause = |ms: u64| cx.background_executor().timer(Duration::from_millis(ms));
    match text("do").as_str() {
        "windows" => json!(cx.update(|cx| {
            let windows = documents(cx);
            windows.iter().filter_map(|w| w.read(cx).ok().map(|w| w.document.borrow().name())).collect::<Vec<_>>()
        })),
        "open" => {
            cx.update(|cx| super::open(text("path").as_ref(), cx));
            Value::Null
        }
        "active" => {
            let mtm = MainThreadMarker::new().expect("driven on the main thread");
            json!(NSApplication::sharedApplication(mtm).isActive())
        }
        "bar" => cx.update(|cx| front(cx).map_or(Value::Null, |(this, _)| this.read(cx).bar_state())),
        "eval" => {
            let Some((this, _)) = cx.update(front) else { return Value::Null };
            let page = command["page"] == json!(true);
            let answer = cx.update(|cx| this.read(cx).web.eval(&text("script"), page));
            json!(answer.recv().await.unwrap_or_default())
        }
        "click" | "drag" => {
            let flags = modifiers(&text("with"));
            let (x, y) = (number("x"), number("y"));
            let mut steps = vec![(NSEventType::MouseMoved, x, y), (NSEventType::LeftMouseDown, x, y)];
            if text("do") == "drag" {
                let (to_x, to_y) = (number("to_x"), number("to_y"));
                steps.extend((1..=8).map(|i| {
                    let f = f64::from(i) / 8.;
                    (NSEventType::LeftMouseDragged, x + (to_x - x) * f, y + (to_y - y) * f)
                }));
                steps.push((NSEventType::LeftMouseUp, to_x, to_y));
            } else {
                steps.push((NSEventType::LeftMouseUp, x, y));
            }
            for (kind, x, y) in steps {
                let Some((_, window)) = cx.update(front) else { return Value::Null };
                let height = window.contentView().map_or(0., |view| view.frame().size.height);
                let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                    kind,
                    NSPoint::new(x, height - y),
                    flags,
                    0.,
                    window.windowNumber(),
                    None,
                    0,
                    1,
                    1.,
                );
                post(event);
                pause(40).await;
            }
            Value::Null
        }
        "key" => {
            let flags = modifiers(&text("with"));
            for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
                let Some((_, window)) = cx.update(front) else { return Value::Null };
                let characters = NSString::from_str(&text("key"));
                let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                    kind,
                    NSPoint::ZERO,
                    flags,
                    0.,
                    window.windowNumber(),
                    None,
                    &characters,
                    &characters,
                    false,
                    number("code") as u16,
                );
                post(event);
                pause(15).await;
            }
            Value::Null
        }
        // As if chosen from the menu bar, which has no window in between.
        "menu" => {
            let mtm = MainThreadMarker::new().expect("driven on the main thread");
            let menu = NSApplication::sharedApplication(mtm).mainMenu();
            let item = menu.and_then(|menu| {
                let menu = menu.itemWithTitle(&NSString::from_str(&text("menu")))?.submenu()?;
                menu.update();
                let index = menu.indexOfItemWithTitle(&NSString::from_str(&text("item")));
                let item = menu.itemAtIndex(index)?;
                let enabled = item.isEnabled();
                menu.performActionForItemAtIndex(index);
                Some(enabled)
            });
            json!(item)
        }
        "shot" => {
            let Some((_, window)) = cx.update(front) else { return Value::Null };
            json!(shoot(window.windowNumber(), &text("path")))
        }
        "close" => {
            let Some((_, window)) = cx.update(front) else { return Value::Null };
            window.performClose(None);
            Value::Null
        }
        other => json!(format!("unknown command {other}")),
    }
}

/// The modifier keys named in a command's `with`, e.g. "cmd+shift".
fn modifiers(with: &str) -> NSEventModifierFlags {
    [
        ("cmd", NSEventModifierFlags::Command),
        ("shift", NSEventModifierFlags::Shift),
        ("alt", NSEventModifierFlags::Option),
    ]
    .into_iter()
    .filter(|(name, _)| with.contains(name))
    .fold(NSEventModifierFlags::empty(), |all, (_, flag)| all | flag)
}

fn post(event: Option<Retained<NSEvent>>) {
    let mtm = MainThreadMarker::new().expect("driven on the main thread");
    if let Some(event) = event {
        NSApplication::sharedApplication(mtm).postEvent_atStart(&event, false);
    }
}

/// Writes a picture of one of the app's own windows, as the window server shows it.
#[allow(deprecated)] // ScreenCaptureKit asks for a permission even for the app's own windows.
fn shoot(window: isize, path: &str) -> bool {
    let null = CGRect::new(CGPoint::new(f64::INFINITY, f64::INFINITY), CGSize::ZERO);
    let image = objc2_core_graphics::CGWindowListCreateImage(
        null,
        CGWindowListOption::OptionIncludingWindow,
        window as u32,
        CGWindowImageOption::BoundsIgnoreFraming,
    );
    let Some(image) = image else { return false };
    let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &image);
    // SAFETY: No properties.
    let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) };
    png.is_some_and(|png| std::fs::write(path, png.to_vec()).is_ok())
}
