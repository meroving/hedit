//! The editing engine (`src/` at the top of the repository) in a JavaScript context of its own:
//! the system's JavaScriptCore on the Mac, QuickJS on Windows and Linux. (WebKitGTK's
//! JavaScriptCore would do on Linux, but a context made in the app's process keeps its web views
//! from loading anything.)
//!
//! It is the JavaScript the command-line server runs, bundled by `npm run build`. There is no
//! page here: only strings go in and come out.

use anyhow::Result;
use serde_json::Value;

const SOURCE: &str = include_str!("../assets/engine.js");

#[cfg(target_os = "macos")]
pub use jsc::Engine;
#[cfg(not(target_os = "macos"))]
pub use quickjs::Engine;

impl Engine {
    pub fn json(&self, name: &str, args: &[&str]) -> Result<Value> {
        Ok(serde_json::from_str(&self.call(name, args)?)?)
    }
}

#[cfg(target_os = "macos")]
mod jsc {
    use super::SOURCE;
    use anyhow::{Result, anyhow, bail};
    use std::{
        ffi::c_void,
        ptr,
        sync::{Mutex, PoisonError},
    };

    type Raw = *const c_void;

    #[link(name = "JavaScriptCore", kind = "framework")]
    unsafe extern "C" {
        fn JSGlobalContextCreate(class: Raw) -> Raw;
        fn JSGlobalContextRelease(context: Raw);
        fn JSContextGetGlobalObject(context: Raw) -> Raw;
        fn JSEvaluateScript(context: Raw, script: Raw, this: Raw, url: Raw, line: i32, exception: *mut Raw) -> Raw;
        fn JSObjectGetProperty(context: Raw, object: Raw, name: Raw, exception: *mut Raw) -> Raw;
        fn JSObjectCallAsFunction(
            context: Raw,
            function: Raw,
            this: Raw,
            count: usize,
            arguments: *const Raw,
            exception: *mut Raw,
        ) -> Raw;
        fn JSValueMakeString(context: Raw, string: Raw) -> Raw;
        fn JSValueToStringCopy(context: Raw, value: Raw, exception: *mut Raw) -> Raw;
        fn JSStringCreateWithCharacters(characters: *const u16, count: usize) -> Raw;
        fn JSStringGetLength(string: Raw) -> usize;
        fn JSStringGetCharactersPtr(string: Raw) -> *const u16;
        fn JSStringRelease(string: Raw);
    }

    /// A string owned here, in JavaScriptCore's UTF-16.
    struct JsString(Raw);

    impl JsString {
        fn new(text: &str) -> Self {
            let units: Vec<u16> = text.encode_utf16().collect();
            // SAFETY: The characters are copied.
            Self(unsafe { JSStringCreateWithCharacters(units.as_ptr(), units.len()) })
        }
    }

    impl Drop for JsString {
        fn drop(&mut self) {
            // SAFETY: This owns the string.
            unsafe { JSStringRelease(self.0) }
        }
    }

    /// One open file's engine.
    pub struct Engine {
        context: Raw,
    }

    impl Engine {
        pub fn new(text: &str) -> Result<Self> {
            // JavaScriptCore can crash when a process's first contexts are made on several threads at
            // once. The app has one thread for this; its tests have many.
            static CREATE: Mutex<()> = Mutex::new(());
            let engine = {
                let _one_at_a_time = CREATE.lock().unwrap_or_else(PoisonError::into_inner);
                // SAFETY: A null class makes a plain global object.
                Self { context: unsafe { JSGlobalContextCreate(ptr::null()) } }
            };
            let source = JsString::new(SOURCE);
            let mut exception = ptr::null();
            // SAFETY: The context and the source are live.
            unsafe { JSEvaluateScript(engine.context, source.0, ptr::null(), ptr::null(), 1, &mut exception) };
            engine.check(exception)?;
            engine.call("load", &[text])?;
            Ok(engine)
        }

        /// Calls `hedit.<name>` and returns its result as a string.
        pub fn call(&self, name: &str, args: &[&str]) -> Result<String> {
            let context = self.context;
            // SAFETY: Every value belongs to this context. Those not reachable from its global
            // object are only on this stack, which JavaScriptCore's collector scans.
            unsafe {
                let mut exception = ptr::null();
                let global = JSContextGetGlobalObject(context);
                let hedit = JSObjectGetProperty(context, global, JsString::new("hedit").0, &mut exception);
                self.check(exception)?;
                let function = JSObjectGetProperty(context, hedit, JsString::new(name).0, &mut exception);
                self.check(exception)?;
                let mut values = [ptr::null(); 2];
                assert!(args.len() <= values.len(), "too many arguments");
                for (value, arg) in values.iter_mut().zip(args) {
                    *value = JSValueMakeString(context, JsString::new(arg).0);
                }
                let result =
                    JSObjectCallAsFunction(context, function, hedit, args.len(), values.as_ptr(), &mut exception);
                self.check(exception)?;
                self.string(result).ok_or_else(|| anyhow!("{name} returned no string"))
            }
        }

        fn check(&self, exception: Raw) -> Result<()> {
            if !exception.is_null() {
                bail!("{}", self.string(exception).unwrap_or_default());
            }
            Ok(())
        }

        fn string(&self, value: Raw) -> Option<String> {
            // SAFETY: The value belongs to this context, and the copy is released on drop.
            unsafe {
                let copy = JSValueToStringCopy(self.context, value, ptr::null_mut());
                if copy.is_null() {
                    return None;
                }
                let copy = JsString(copy);
                let units = std::slice::from_raw_parts(JSStringGetCharactersPtr(copy.0), JSStringGetLength(copy.0));
                Some(String::from_utf16_lossy(units))
            }
        }
    }

    impl Drop for Engine {
        fn drop(&mut self) {
            // SAFETY: This owns the context.
            unsafe { JSGlobalContextRelease(self.context) }
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod quickjs {
    use super::SOURCE;
    use anyhow::{Result, anyhow};
    use rquickjs::{Context, Ctx, Function, Object, Runtime};

    /// One open file's engine.
    pub struct Engine {
        context: Context,
        // The context keeps the runtime alive; this keeps its memory limit's owner.
        _runtime: Runtime,
    }

    impl Engine {
        pub fn new(text: &str) -> Result<Self> {
            let runtime = Runtime::new()?;
            // parse5 recurses once per nesting level; deeply nested pages need more than the default.
            runtime.set_max_stack_size(64 << 20);
            let context = Context::full(&runtime)?;
            context.with(|ctx| ctx.eval::<(), _>(SOURCE).map_err(|error| failure(&ctx, error)))?;
            let engine = Self { context, _runtime: runtime };
            engine.call("load", &[text])?;
            Ok(engine)
        }

        /// Calls `hedit.<name>` and returns its result as a string.
        pub fn call(&self, name: &str, args: &[&str]) -> Result<String> {
            self.context.with(|ctx| {
                let run = || -> rquickjs::Result<String> {
                    let hedit: Object = ctx.globals().get("hedit")?;
                    let function: Function = hedit.get(name)?;
                    let result: rquickjs::Value = match args {
                        [] => function.call(())?,
                        [a] => function.call((*a,))?,
                        [a, b] => function.call((*a, *b))?,
                        _ => panic!("too many arguments"),
                    };
                    let string: rquickjs::Coerced<String> = result.get()?;
                    Ok(string.0)
                };
                run().map_err(|error| failure(&ctx, error)).map_err(|error| anyhow!("{name}: {error}"))
            })
        }
    }

    /// What a thrown exception says.
    fn failure(ctx: &Ctx, error: rquickjs::Error) -> anyhow::Error {
        if error.is_exception() {
            let thrown = ctx.catch();
            let text = thrown
                .as_exception()
                .and_then(|exception| exception.message())
                .or_else(|| thrown.get::<rquickjs::Coerced<String>>().ok().map(|text| text.0))
                .unwrap_or_default();
            return anyhow!("{text}");
        }
        anyhow!("{error}")
    }
}
