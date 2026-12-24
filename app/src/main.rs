//! hedit: opens an HTML file in a window, lets its text be edited in place, and writes only
//! what changed back to the file.
//!
//! The document, its engine, the file and what the page's address serves are the same on every
//! system. The window around the page is the Mac's own (`mac/`: GPUI and WKWebView), or on
//! Windows and Linux a tao window around wry's web view (`shell/`: WebView2, WebKitGTK).

// A release build on Windows has no console window.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod document;
mod engine;
mod file;
mod serve;

#[cfg(target_os = "macos")]
mod mac;
#[cfg(not(target_os = "macos"))]
mod shell;

fn main() {
    #[cfg(target_os = "macos")]
    mac::main();
    #[cfg(not(target_os = "macos"))]
    shell::main();
}
