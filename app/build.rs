//! On Windows: the icon and version details in hedit.exe, which Explorer, the taskbar and the
//! window (src/shell) show.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=../packaging/windows/hedit.ico");
        let mut resource = winresource::WindowsResource::new();
        // Resource 1, which the window asks for.
        resource.set_icon("../packaging/windows/hedit.ico");
        resource.set("ProductName", "hedit");
        resource.set("FileDescription", "hedit");
        resource.set("LegalCopyright", "Copyright 2026 Dmitry Eibozhenko and the hedit contributors");
        resource.compile().expect("the Windows resources compile");
    }
}
