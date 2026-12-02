//! macOS 登录项：用 SMAppService（macOS 13+）注册，让系统设置里显示 App 自己的
//! 名字和图标。
//!
//! 老办法是让 launchd 读 `~/Library/LaunchAgents/SwiftDL.plist`，条目类型是
//! "legacy agent"：系统只知道有个命令行程序要跑，于是列表里是一个没有图标的
//! 网格占位图。SMAppService 注册的是 App 本身，图标和名字都由 bundle 提供。

#![cfg(target_os = "macos")]

use objc2::msg_send;
use objc2::runtime::{AnyClass, AnyObject};

// SMAppServiceStatus
const NOT_REGISTERED: isize = 0;
const ENABLED: isize = 1;
const REQUIRES_APPROVAL: isize = 2;

fn service() -> Result<*mut AnyObject, String> {
    let cls = AnyClass::get(c"SMAppService")
        .ok_or_else(|| "系统没有 SMAppService（需要 macOS 13 及以上）".to_string())?;
    let svc: *mut AnyObject = unsafe { msg_send![cls, mainAppService] };
    if svc.is_null() {
        return Err("拿不到主 App 的登录项服务".to_string());
    }
    Ok(svc)
}

/// 当前状态：0 未注册，1 已启用，2 已注册但等用户批准。
pub fn status() -> Result<isize, String> {
    let svc = service()?;
    let st: isize = unsafe { msg_send![svc, status] };
    Ok(st)
}

/// 打开或关闭「登录时打开」。失败时返回原因，调用方可退回 LaunchAgent。
pub fn set(want: bool) -> Result<(), String> {
    let svc = service()?;
    let st: isize = unsafe { msg_send![svc, status] };
    unsafe {
        if want {
            // 已经启用、或在等用户批准，都算成功：再注册一次没有意义。
            if st == ENABLED || st == REQUIRES_APPROVAL {
                return Ok(());
            }
            let mut err: *mut AnyObject = std::ptr::null_mut();
            let ok: bool = msg_send![svc, registerAndReturnError: &mut err];
            if !ok {
                return Err(format!("注册登录项失败（状态 {st}）"));
            }
        } else {
            if st == NOT_REGISTERED {
                return Ok(());
            }
            let mut err: *mut AnyObject = std::ptr::null_mut();
            let ok: bool = msg_send![svc, unregisterAndReturnError: &mut err];
            if !ok {
                return Err(format!("移除登录项失败（状态 {st}）"));
            }
        }
    }
    Ok(())
}

/// 删掉旧的 LaunchAgent。两套同时存在会让 App 在登录时启动两次。
pub fn remove_legacy_launch_agent() {
    let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from) else {
        return;
    };
    let plist = home.join("Library/LaunchAgents/SwiftDL.plist");
    if !plist.exists() {
        return;
    }
    let _ = std::process::Command::new("sh")
        .args(["-c", "launchctl bootout gui/$(id -u)/SwiftDL 2>/dev/null; true"])
        .output();
    let _ = std::fs::remove_file(&plist);
}
