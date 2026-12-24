# gpui 0.3.0, patched

A copy of [`gpui` 0.3.0](https://crates.io/crates/gpui) (Apache-2.0, `LICENSE-APACHE`), used
through `[patch.crates-io]` in the workspace `Cargo.toml`. Two changes, both in `src/app.rs`,
each marked `dostoevsky patch`.

## 1. A local `DropGuard` (MSRV, Rust 1.100)

`GpuiBorrow` held its lease in `std::mem::DropGuard`, which is unstable
(`#![feature(drop_guard)]`); the app builds with stable Rust 1.100.1 (`rust-toolchain.toml`),
where `std::mem::drop_guard` is private. The copy declares the same type locally: a value in
`ManuallyDrop` and an `FnOnce` run on it when it drops.

Remove this patch when `std::mem::DropGuard` is stable and `gpui` 0.3.0 (or the version the
app moves to) can use it on the app's toolchain.

## 2. `App::open_window_sync` is public (API)

Upstream's only public window opener is `App::open_window`, which returns a
`Task<Result<WindowHandle<V>>>`: the window opens on a later turn of the event loop. The app
opens windows from synchronous code that decides about the window at once (`open_model` in
Dostoevsky's `crates/app/src/main.rs`: menu actions, file opens, another launch's hand-off; `about.rs`), and
its tests call that code synchronously. `open_window_sync` is the function `open_window`
itself runs, so making it public keeps the app's behavior and tests unchanged. The app wraps
the view in `gpui_kit::base::Root` exactly as `gpui_kit::open_window` does.

Remove this patch when the app can open windows asynchronously (or upstream exposes a
synchronous public opener again).

## Upgrading GPUI

Bring the new `gpui` source into a folder under `target/`, apply the changes above (keep this
file), bump the version in its `Cargo.toml`, and run `cargo test --workspace`.
