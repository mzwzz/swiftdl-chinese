// Release builds are GUI apps: no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod browser;
mod commands;
mod manager;
mod menu;
mod log;
#[cfg(target_os = "macos")]
mod loginitem;
mod media;
mod native_host;
mod settings;
mod torrent;
mod batch;
mod debrid;
mod extract;
mod ftp;
mod rpc;
mod phone;
mod mcp;
mod grabber;
mod metalink;
mod stream;
mod update;
mod windows;

use manager::DownloadManager;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

pub fn show_main_window(app: &AppHandle) {
    // macOS: the main window is the app's home, so make sure the Dock icon is
    // back — a browser handoff launch may have hidden it (see setup).
    #[cfg(target_os = "macos")]
    let _ = app.set_dock_visibility(true);
    // macOS: clicking the tray menu doesn't activate the app; do it here so
    // the window takes the keyboard like a Dock click would.
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(windows::activate_app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        // macOS: 刚显示的窗口，框架记录的位置和它在屏幕上的真实位置对不上。
        // 这时从顶部按住拖动（data-tauri-drag-region），窗口会整个跳到鼠标处，
        // 用户看到的就是「退出再打开，第一次点一下就跳到鼠标那儿」。
        // 原地把当前位置重设一遍，框架缓存就同步了，拖动恢复正常。
        if let Ok(p) = w.outer_position() {
            let _ = w.set_position(tauri::Position::Physical(p));
        }
        // The main window is built hidden and `show` lands async on macOS;
        // tao's set_focus skips invisible windows, so retry once it shows.
        let w = w.clone();
        std::thread::spawn(move || {
            for _ in 0..5 {
                std::thread::sleep(std::time::Duration::from_millis(120));
                if !w.is_visible().unwrap_or(false) {
                    continue;
                }
                let _ = w.set_focus();
                // 可见之后再同步一次，兜住 show 异步落定的那一下。
                if let Ok(p) = w.outer_position() {
                    let _ = w.set_position(tauri::Position::Physical(p));
                }
                return;
            }
        });
    }
}

/// Sets the main window's interface size, in percent (80-160).
pub fn main_zoom(app: &AppHandle, percent: u32) {
    let pct = if (80..=160).contains(&percent) { percent } else { 100 };
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_zoom(f64::from(pct) / 100.0);
    }
}

/// SwiftDL lives in the tray like IDM: closing the main window keeps
/// downloads (and browser integration) running.
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开 SwiftDL", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 SwiftDL", true, None::<&str>)?;
    let nolimit = tauri::menu::CheckMenuItem::with_id(app, "nolimit", "忽略限速", true, false, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &nolimit, &PredefinedMenuItem::separator(app)?, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main").tooltip("SwiftDL").menu(&menu).show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.on_menu_event(|app, event| match event.id().as_ref() {
        "open" => show_main_window(app),
        "nolimit" => {
            app.state::<Arc<DownloadManager>>().toggle_limit();
        }
        "quit" => {
            app.state::<Arc<DownloadManager>>().save();
            app.exit(0);
        }
        _ => {}
    })
    .on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            show_main_window(tray.app_handle());
        }
    })
    .build(app)?;
    Ok(())
}

fn main() {
    log::install_panic_hook();
    let args: Vec<String> = std::env::args().collect();
    if native_host::is_native_host_launch(&args) {
        native_host::run();
        return;
    }
    // Started by an AI assistant as its MCP server.
    if mcp::is_mcp_launch(&args) {
        mcp::run();
        return;
    }

    tauri::Builder::default()
        // Must be first: a second launch (e.g. from the extension) hands its
        // args to this window and exits.
        // macOS 菜单栏全中文（默认菜单是英文的 File / Edit / View / Window / Help）。
        .menu(|app| menu::build(app))
        .on_menu_event(|app, event| {
            menu::handle(app, event.id().as_ref());
        })
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(inc) = native_host::parse_prepare_arg(&args) {
                app.state::<Arc<DownloadManager>>().prepare(&inc);
            } else if let Some(inc) = native_host::parse_add_arg(&args).or_else(|| torrent::parse_open_arg(&args)) {
                app.state::<Arc<DownloadManager>>().incoming(inc);
            } else if !args.iter().any(|a| a == "--background") {
                show_main_window(app);
            }
        }))
        // Started by the computer with --background: stay in the tray.
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--background"])))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            log::line(&format!("SwiftDL {} starting on {} {}", env!("CARGO_PKG_VERSION"), std::env::consts::OS, std::env::consts::ARCH));
            let data_dir = app.path().app_data_dir()?;
            let downloads = app.path().download_dir().unwrap_or_else(|_| data_dir.join("Downloads"));
            let mgr = DownloadManager::new(app.handle().clone(), data_dir.clone(), downloads)?;
            if let Err(e) = browser::register(&data_dir) {
                crate::log::line(&format!("browser integration not registered: {e:#}"));
            }
            if let Err(e) = torrent::register_handlers() {
                crate::log::line(&format!("magnet and .torrent handlers not registered: {e:#}"));
            }
            if let Err(e) = browser::offer_extension(mgr.settings().offer_extension) {
                crate::log::line(&format!("could not offer the browser extension: {e:#}"));
            }
            app.manage(mgr.clone());
            // macOS: launched by the browser (or by a magnet/.torrent link) only
            // to show a download window. The tray icon is the app's home, so stay
            // out of the Dock: a second Dock tile next to the copy the user already
            // has open reads as "another SwiftDL". The icon comes back as soon as
            // the main window is asked for — see show_main_window.
            #[cfg(target_os = "macos")]
            {
                let handoff = native_host::parse_prepare_arg(&args).is_some()
                    || native_host::parse_add_arg(&args).is_some()
                    || torrent::parse_open_arg(&args).is_some();
                if handoff {
                    app.set_dock_visibility(false);
                } else {
                    // Info.plist 里声明了 LSUIElement，进程默认是 UIElement；
                    // 用户自己启动（双击 / 点 Dock）时必须回到普通 App，
                    // 否则主窗口没有 Dock 图标。
                    let _ = app.set_dock_visibility(true);
                }
            }
            if let Some(main) = app.get_webview_window("main") {
                windows::polish(&main);
            }
            main_zoom(app.handle(), mgr.settings().ui_scale);
            if let Err(e) = build_tray(app.handle()) {
                crate::log::line(&format!("tray icon not available: {e:#}"));
            }
            mgr.apply_autostart();
            // Native appearance follows the saved theme, so vibrancy materials
            // match from the first frame (CSS alone can't tint them).
            {
                let native = match mgr.settings().theme.as_str() {
                    "dark" => Some(tauri::Theme::Dark),
                    "light" => Some(tauri::Theme::Light),
                    _ => None,
                };
                for w in app.webview_windows().values() {
                    let _ = w.set_theme(native);
                }
            }
            mgr.start_ticker();
            rpc::start(&mgr);
            // Launched by the browser extension: show only the small
            // download window, like IDM. Otherwise open the main window.
            // Started only to look a video up: stay out of sight (tray).
            if let Some(inc) = native_host::parse_prepare_arg(&args) {
                mgr.prepare(&inc);
                return Ok(());
            }
            match native_host::parse_add_arg(&args).or_else(|| torrent::parse_open_arg(&args)) {
                Some(inc) => mgr.incoming(inc),
                None if args.iter().any(|a| a == "--background") => {}
                // 主窗口由前端首帧画完后的 ui_ready 来显示；这里留个兜底，
                // 万一前端没起来，1.2 秒后也把窗口露出来。
                None => {
                    let h = app.handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(1200));
                        if let Some(w) = h.get_webview_window("main") {
                            if !w.is_visible().unwrap_or(false) {
                                show_main_window(&h);
                            }
                        }
                    });
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::set_zoom,
            commands::ui_ready,
            commands::start_window_drag,
            commands::toggle_maximize,
            commands::phone_link,
            commands::connect_phone,
            commands::restart_app,
            commands::ai_setup,
            commands::probe_url,
            commands::probe_media,
            commands::probe_note,
            commands::add_links,
            commands::is_playlist_url,
            commands::probe_playlist,
            commands::add_playlist,
            commands::set_url,
            commands::grab_page,
            commands::add_metalink,
            commands::download_next,
            commands::set_queue,
            commands::open_in_browser,
            commands::is_media_url,
            commands::is_torrent_url,
            commands::probe_torrent,
            commands::open_new_download,
            commands::default_dir,
            commands::add_download,
            commands::pause,
            commands::resume,
            commands::restart,
            commands::remove,
            commands::check_files_exists,
            commands::open_file,
            commands::open_folder,
            commands::set_settings,
            commands::set_skipped_update_version,
            commands::open_url,
            commands::extension_dir,
            commands::open_extension_folder,
            commands::open_extensions_page,
            commands::open_log,
            commands::set_theme,
            commands::pick_folder,
            commands::integration_status,
            commands::open_store,
            commands::get_item,
            commands::confirm_info,
            commands::forget_confirm,
            commands::show_main,
            commands::check_update,
            commands::install_update,
        ])
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                let mgr = window.app_handle().state::<Arc<DownloadManager>>();
                mgr.save();
                if mgr.settings().close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while starting SwiftDL")
        .run(|_app, _event| {
            // Dock icon clicked (applicationShouldHandleReopen): the main window
            // is the app's home. A running download window doesn't count — a
            // Dock click still means "show me SwiftDL" (and brings the Dock icon
            // back if a browser handoff had hidden it).
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                let main_hidden = _app
                    .get_webview_window("main")
                    .map(|w| !w.is_visible().unwrap_or(false))
                    .unwrap_or(true);
                if main_hidden {
                    show_main_window(_app);
                }
            }
            // macOS hands over magnet links and .torrent files as an event,
            // not as arguments.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                // Opened at launch (nothing visible yet): same tray-only
                // treatment as a browser handoff, so only the download window
                // shows up and the Dock stays quiet.
                let nothing_visible = _app
                    .webview_windows()
                    .values()
                    .all(|w| !w.is_visible().unwrap_or(false));
                if nothing_visible {
                    let _ = _app.set_dock_visibility(false);
                }
                for url in urls {
                    let link = if url.scheme() == "file" {
                        url.to_file_path().ok().map(|p| p.to_string_lossy().into_owned())
                    } else {
                        Some(url.to_string())
                    };
                    if let (Some(link), Some(mgr)) = (link, _app.try_state::<Arc<DownloadManager>>()) {
                        if torrent::is_torrent(&link, None) {
                            mgr.incoming(manager::Incoming { url: link, filename: None, referrer: None, cookies: None, user_agent: None, qualities: None, pick: None });
                        }
                    }
                }
            }
        });
}
