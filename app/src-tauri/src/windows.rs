//! Small per-download windows, like IDM's: "New download" when the browser
//! hands over a file, then live progress, then "Download complete".

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Frameless windows on Windows 11 get a 1px light border from the system,
/// which looks like a white frame in dark mode. Ask for no border and
/// rounded corners; the shadow stays.
pub fn polish(window: &WebviewWindow) {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        #[link(name = "dwmapi")]
        unsafe extern "system" {
            fn DwmSetWindowAttribute(hwnd: *mut c_void, attr: u32, value: *const c_void, size: u32) -> i32;
        }
        const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
        const DWMWA_BORDER_COLOR: u32 = 34;
        const DWMWCP_ROUND: u32 = 2;
        const DWMWA_COLOR_NONE: u32 = 0xFFFF_FFFE;
        if let Ok(hwnd) = window.hwnd() {
            unsafe {
                DwmSetWindowAttribute(hwnd.0, DWMWA_WINDOW_CORNER_PREFERENCE, (&DWMWCP_ROUND as *const u32).cast(), 4);
                DwmSetWindowAttribute(hwnd.0, DWMWA_BORDER_COLOR, (&DWMWA_COLOR_NONE as *const u32).cast(), 4);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

/// macOS: 拖动主窗口（自绘，替代 tauri 的 data-tauri-drag-region）。
///
/// tauri 的拖动是在 mousedown 里异步 invoke `start_dragging`，Rust 收到时
/// `NSApp.currentEvent()` 往往已经不是那个按下事件，tao 只能拿
/// `NSEvent.mouseLocation()` 现造一个 mousedown 再交给
/// `performWindowDragWithEvent`；窗口刚显示时这个合成事件的坐标对不上，
/// 窗口左上角就会直接跳到鼠标处——用户看到的就是"第一次点一下界面跳到鼠标那儿"。
/// 这里改为自己跟鼠标：记录按下一瞬间的鼠标和窗口位置，之后按位移挪窗口，
/// 松开（`pressedMouseButtons` 清零）就停。
#[cfg(target_os = "macos")]
pub fn drag_window_by_mouse(w: WebviewWindow) {
    use objc2_app_kit::NSEvent;
    let (start, start_win, scale) = match (unsafe { NSEvent::mouseLocation() }, w.outer_position(), w.scale_factor())
    {
        (m, Ok(p), Ok(s)) => (m, p, s),
        _ => return,
    };
    std::thread::spawn(move || {
        loop {
            // 左键松开就结束（按下期间 bit0 一直是 1）。
            if unsafe { NSEvent::pressedMouseButtons() } & 1 == 0 {
                break;
            }
            let p = unsafe { NSEvent::mouseLocation() };
            let dx = ((p.x - start.x) * scale).round() as i32;
            // 屏幕坐标原点在左下，窗口位置原点在左上，y 要反过来。
            let dy = ((start.y - p.y) * scale).round() as i32;
            let _ = w.set_position(tauri::PhysicalPosition::new(start_win.x + dx, start_win.y + dy));
            std::thread::sleep(std::time::Duration::from_millis(8));
        }
    });
}

/// Card width plus the transparent margin the page uses for its shadow.
const WINDOW_WIDTH: f64 = 520.0 + 2.0 * 16.0;

/// macOS: activate the app itself, like a Dock click or `open` would. The
/// app is usually a background process when the browser hands over a
/// download, and macOS won't raise or focus a background process's windows
/// (nor hand them the keyboard) until the app is active. Uses the modern
/// `NSRunningApplication` API, since `NSApp activateIgnoringOtherApps:` is
/// deprecated. Must run on the main thread.
#[cfg(target_os = "macos")]
pub fn activate_app() {
    use objc2_app_kit::{NSApplication, NSApplicationActivationOptions, NSRunningApplication};
    unsafe {
        let _ = NSRunningApplication::currentApplication()
            .activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
        // macOS 14 起上面那个老 API 经常被系统直接忽略（后台 App 抢不到激活），
        // 全屏时也就不会把桌面空间切过来。补一次新 API，能抢到就抢到。
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            let app = NSApplication::sharedApplication(mtm);
            if !app.isActive() {
                app.activate();
            }
        }
    }
}

/// macOS: 真的把桌面空间切到 SwiftDL 这边来。
///
/// 2026-12-15 实测：进程内调 `NSRunningApplication.activate…` / `NSApp.activate()`
/// 只能让 App 变成「前台」（`appActive=true`），macOS 27 不会因此把用户所在的
/// 全屏 Space 切走，弹窗还是留在桌面那个 Space 上。而走 LaunchServices
/// （`/usr/bin/open`）就跟用户自己点 Dock 图标一样，系统一定会把空间切过来——
/// 这正是记忆里「用户已确认的标准交互」。
#[cfg(target_os = "macos")]
fn claim_focus() {
    // GUI 进程里 macOS 会注入这个环境变量；万一没有就用固定的 bundle id。
    let id = std::env::var("__CFBundleIdentifier").unwrap_or_else(|_| "com.swiftdl.app".to_string());
    match std::process::Command::new("/usr/bin/open").arg("-b").arg(&id).status() {
        Ok(s) => crate::log::line(&format!("claim_focus: open -b {id} -> {s:?}")),
        Err(e) => crate::log::line(&format!("claim_focus failed: {e:#}")),
    }
}

/// macOS: 弹窗明明开了、用户却看不到时，至少弄出点动静。
///
/// 2026-12-15 实测（macOS 27.3）：别的 App 全屏时，它的全屏 Space 是「独占」
/// 的——哪怕窗口用上 canJoinAllSpaces + FullScreenAuxiliary，层级拉到
/// kCGMaximumWindowLevel，也进不去那个 Space。用一个最简的原生测试程序
/// 同样进不去，所以这不是 SwiftDL 的问题，是系统的限制。
/// 全屏时程序坞是收起的，Dock 弹跳看不见，所以一定要响一声。
#[cfg(target_os = "macos")]
fn nudge_user() {
    use objc2_app_kit::{NSApplication, NSRequestUserAttentionType};
    unsafe {
        let Some(mtm) = objc2::MainThreadMarker::new() else {
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        app.requestUserAttention(NSRequestUserAttentionType::CriticalRequest);
        objc2_app_kit::NSBeep();
        crate::log::line("dialog opened where the user cannot see it: dock bounce + beep");
    }
}

/// macOS: 窗口是不是就摆在「屏幕上正在显示的那个 Space」上。
/// 判别必须用 NSWindow 的 isOnActiveSpace——实测窗口被别人全屏挡住时，
/// tauri 的 is_focused 照样报 true。
#[cfg(target_os = "macos")]
fn on_active_space(w: &WebviewWindow) -> bool {
    use objc2_app_kit::NSWindow;
    let (tx, rx) = std::sync::mpsc::channel();
    let inner = w.clone();
    let _ = w.run_on_main_thread(move || {
        let on = match inner.ns_window() {
            Ok(ns) => unsafe {
                let win: &NSWindow = &*(ns.cast::<NSWindow>());
                win.isOnActiveSpace()
            },
            Err(_) => true,
        };
        let _ = tx.send(on);
    });
    // 主线程没回应就当作「在屏幕上」，宁可少打扰用户。
    rx.recv_timeout(std::time::Duration::from_millis(600)).unwrap_or(true)
}

/// macOS: make a window visible on every Space, including over fullscreen
/// apps. A normal window — even a floating one — belongs to the Space it
/// opened on, so while the browser runs fullscreen the download dialog
/// opens in another Space and stays invisible: exactly "not coming to the
/// front". CanJoinAllSpaces + FullScreenAuxiliary lets the dialog follow
/// the user into the fullscreen Space. Must run on the main thread.
#[cfg(target_os = "macos")]
fn float_over_spaces(w: &WebviewWindow) {
    use objc2_app_kit::{NSWindow, NSWindowCollectionBehavior};
    let handle = w.clone();
    let inner = w.clone();
    let _ = handle.run_on_main_thread(move || {
        let Ok(ns) = inner.ns_window() else {
            crate::log::line("could not float over Spaces: no ns_window yet");
            return;
        };
        unsafe {
            let win: &NSWindow = &*(ns.cast::<NSWindow>());
            win.setCollectionBehavior(
                NSWindowCollectionBehavior::CanJoinAllSpaces
                    | NSWindowCollectionBehavior::FullScreenAuxiliary
                    | NSWindowCollectionBehavior::IgnoresCycle,
            );
            // A plain floating level (~3-5) is not admitted into another
            // app's fullscreen Space on modern macOS; modal-panel level (8,
            // where helpers like translation popovers live) is. Re-asserted
            // periodically, because the window toolkit re-applies its own
            // always-on-top level asynchronously and would win the race.
            win.setLevel(8); // kCGModalPanelWindowLevel
            // 关键两行（2026-12-15）：光有 canJoinAllSpaces 还不够。
            // 弹窗是被「另一个 App 的全屏 Space」遮住的：那个 Space 里
            // SwiftDL 不是前台 App，窗口一旦随 App 失活就被 AppKit 藏起来
            // （hidesOnDeactivate），于是用户在自己的桌面上怎么等都等不到。
            // 先关掉随失活隐藏，再用 orderFrontRegardless 强制定序——它不
            // 抢激活、但能在别人全屏时把窗口摆出来。
            win.setHidesOnDeactivate(false);
            win.setCanHide(false);
            win.orderFrontRegardless();
            crate::log::line(&format!(
                "float over Spaces: onActiveSpace={} level={} visible={}",
                win.isOnActiveSpace(),
                win.level(),
                win.isVisible()
            ));
        }
    });
}

/// Puts a window in front of whatever the user is doing, like IDM's dialogs.
/// Windows only lets a background app flash its taskbar button, but a
/// window that is briefly "always on top" still appears above everything;
/// it then drops back to a normal window, staying in front.
fn bring_to_front(w: &WebviewWindow) {
    let _ = w.unminimize();
    // macOS: activate the app before ordering the window front. The window
    // can be shown above the browser either way, but only an active app
    // takes the keyboard and pulls its Space to the front.
    #[cfg(target_os = "macos")]
    {
        // 先装好 Space 行为与层级，再把窗口显示出来：顺序反了，窗口会
        // 按「创建时所在的那个 Space」落户，之后重设也不会挪过去
        // （2026-12-15 浏览器全屏时弹窗跑到别的桌面就是这个原因）。
        float_over_spaces(w);
        let _ = w.show();
        let _ = w.run_on_main_thread(activate_app);
        float_over_spaces(w);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w.show();
        let _ = w.set_always_on_top(true);
    }
    let _ = w.set_focus();
    // Linux desktops refuse to let a background app take focus, so also ask the
    // shell to point at the window (#24), and leave the "New download" dialog
    // on top: it is small, and waits for an answer.
    #[cfg(target_os = "linux")]
    {
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
        if w.label().starts_with("new-") {
            return;
        }
    }
    let w = w.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(600));
        let _ = w.set_focus();
        #[cfg(target_os = "macos")]
        {
            // Re-assert the Space behaviour and level ONCE more: tao applies
            // its own always-on-top level asynchronously, so the first assert
            // can lose that race.
            //
            // It used to be an 800 ms loop for the window's whole life, and
            // that caused two bugs (2026-11-18):
            //   1. Every download window kept calling activate_app() whenever
            //      it was not focused, so clicking another app (Doubao, Finder,
            //      anything) handed focus to that app and SwiftDL snatched it
            //      back within 0.8 s: clicks "didn't take" / felt unresponsive.
            //   2. Re-setting the window level while the user was dragging a
            //      dialog made the native drag lose its grip, so the window
            //      jumped back to where it was and only then followed the
            //      mouse again.
            // Never turn this back into a loop. The dialogs are created with
            // .always_on_top(true), and that is what keeps them floating.
            // 两次足够（tao 的异步改层级发生在窗口刚显示时），之后收手。
            for i in 0..2 {
                if !w.is_visible().unwrap_or(false) {
                    break;
                }
                float_over_spaces(&w);
                if !w.is_focused().unwrap_or(false) {
                    let _ = w.run_on_main_thread(activate_app);
                }
                // 约 1.4 秒后窗口还不在当前显示的 Space 上：用户在浏览器全屏里，
                // 弹窗落在桌面那个 Space 上（macOS 不允许跨 App 塞进全屏 Space）。
                // 先走 LaunchServices 把桌面空间切过来（等同用户点 Dock 图标）；
                // 还是不行就响一声跳一下 Dock，免得用户以为没收到而反复点。
                if i == 1 && w.label().starts_with("new-") && !on_active_space(&w) {
                    crate::log::line("dialog is on another Space: switching the desktop over");
                    claim_focus();
                    std::thread::sleep(std::time::Duration::from_millis(900));
                    if !on_active_space(&w) {
                        let _ = w.run_on_main_thread(nudge_user);
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(700));
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = w.set_always_on_top(false);
    });
}

/// Opens `download.html?{query}` in a window called `label`, or brings an
/// existing one forward.
///
/// The window is built on its own thread. Building one on the main thread,
/// which is where synchronous commands run, deadlocks WebView2 on Windows:
/// pasting a YouTube link froze the whole app (#4).
pub fn open(app: &AppHandle, label: &str, query: &str, title: &str) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(label) {
        bring_to_front(&w);
        return Ok(());
    }
    let (app, label, query, title) = (app.clone(), label.to_string(), query.to_string(), title.to_string());
    std::thread::spawn(move || {
        // Transparent and frameless: the page draws the whole window (rounded
        // card and shadow), so no native frame, border or unpainted edge shows.
        let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(format!("download.html?{query}").into()))
            .title(&title)
            // Tall enough for the New download window with every row (it has
            // grown since 0.4.0); the page then shrinks it to what it shows.
            .inner_size(WINDOW_WIDTH, 470.0)
            .resizable(false)
            .maximizable(false)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .center()
            .focused(true)
            .always_on_top(true)
            .build();
        match built {
            Ok(w) => {
                // 窗口拿到焦点时（用户点它、或拖动结束后）再确认一次浮动层级：
                // 只在 Focused 事件上做，Moved 期间一次都不碰，免得打断原生拖动。
                #[cfg(target_os = "macos")]
                {
                    let fw = w.clone();
                    w.on_window_event(move |e| {
                        if matches!(e, tauri::WindowEvent::Focused(true)) {
                            float_over_spaces(&fw);
                        }
                    });
                }
                bring_to_front(&w)
            }
            Err(e) => crate::log::line(&format!("could not open window {label}: {e:#}")),
        }
    });
    Ok(())
}
