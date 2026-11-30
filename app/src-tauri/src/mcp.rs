//! `swiftdl --mcp`: an MCP server, so an AI assistant (Claude and others) can
//! add downloads and check on them in plain language. The assistant starts
//! this program and talks JSON-RPC over stdin and stdout, one message a line.
//!
//! It holds no downloads itself: each tool call goes to the running SwiftDL
//! through its local API (port and secret from settings.json), and SwiftDL is
//! started quietly in the tray if it isn't running.

use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

pub fn is_mcp_launch(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| a == "--mcp")
}

const VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];

pub fn run() {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&msg, &mut Api::from_settings),
            Err(_) => Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })),
        };
        if let Some(reply) = reply {
            let _ = writeln!(out, "{reply}");
            let _ = out.flush();
        }
    }
}

/// Answers one message; `None` for notifications, which get no answer.
fn handle(msg: &Value, api: &mut dyn FnMut() -> Result<Api, String>) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let method = msg["method"].as_str().unwrap_or("");
    let ok = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    match method {
        "initialize" => {
            let asked = msg["params"]["protocolVersion"].as_str().unwrap_or("");
            let version = VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(VERSIONS[0]);
            ok(json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "swiftdl", "title": "SwiftDL", "version": env!("CARGO_PKG_VERSION") },
                "instructions": "SwiftDL is the user's download manager. Use add_download to download a file or a video (YouTube and most video sites) to their computer, and list_downloads to see progress. Downloads run in SwiftDL, so they continue after this conversation.",
            }))
        }
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = &msg["params"]["arguments"];
            let (text, failed) = match api().and_then(|a| call_tool(&a, name, args)) {
                Ok(t) => (t, false),
                Err(e) => (e, true),
            };
            ok(json!({ "content": [{ "type": "text", "text": text }], "isError": failed }))
        }
        _ => Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Unknown method {method}") } })),
    }
}

fn tools() -> Value {
    let id = json!({ "type": "string", "description": "The download's id, from list_downloads" });
    json!([
        {
            "name": "add_download",
            "title": "Download a link",
            "description": "Downloads a link on the user's computer with SwiftDL: a file (zip, iso, pdf, installer...), a video or playlist page (YouTube and most video sites), or a magnet link. It starts at once and is saved in the user's download folder, sorted by type.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string", "description": "The link (http, https, ftp or magnet)" },
                    "quality": { "type": "string", "enum": ["high", "best", "audio"], "description": "For videos: high (up to 1080p, the default), best, or audio (sound only)" }
                },
                "required": ["url"]
            }
        },
        {
            "name": "list_downloads",
            "title": "List downloads",
            "description": "Lists SwiftDL's downloads with their id, status, progress, speed, size and where they're saved.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "status": { "type": "string", "enum": ["all", "active", "waiting", "finished"], "description": "Which to list: active (downloading), waiting (queued or paused), finished (done or failed), or all (the default)" }
                }
            },
            "annotations": { "readOnlyHint": true }
        },
        { "name": "pause_download", "title": "Pause a download", "description": "Pauses a download. It can be resumed later from where it stopped.", "inputSchema": { "type": "object", "properties": { "id": id.clone() }, "required": ["id"] } },
        { "name": "resume_download", "title": "Resume a download", "description": "Resumes a paused download, or retries a failed one.", "inputSchema": { "type": "object", "properties": { "id": id.clone() }, "required": ["id"] } },
        { "name": "remove_download", "title": "Remove a download", "description": "Cancels a download and removes it from SwiftDL's list. A finished file stays on disk.", "inputSchema": { "type": "object", "properties": { "id": id } , "required": ["id"] }, "annotations": { "destructiveHint": true } },
        { "name": "pause_all", "title": "Pause everything", "description": "Pauses all running downloads.", "inputSchema": { "type": "object", "properties": {} } },
        { "name": "resume_all", "title": "Resume everything", "description": "Resumes all paused downloads.", "inputSchema": { "type": "object", "properties": {} } }
    ])
}

fn call_tool(api: &Api, name: &str, args: &Value) -> Result<String, String> {
    let id = || args["id"].as_str().map(str::to_string).ok_or_else(|| "Give the download's id (from list_downloads).".to_string());
    match name {
        "add_download" => {
            let url = args["url"].as_str().ok_or("Give a url to download.")?;
            let quality = args["quality"].as_str().unwrap_or("high");
            api.call("swiftdl.add", json!([url, { "quality": quality }]))?;
            Ok(format!("Started downloading {url} in SwiftDL. Use list_downloads to see its progress."))
        }
        "list_downloads" => {
            let which = args["status"].as_str().unwrap_or("all");
            let mut rows = vec![];
            if matches!(which, "all" | "active") {
                rows.extend(as_list(api.call("aria2.tellActive", json!([]))?));
            }
            if matches!(which, "all" | "waiting") {
                rows.extend(as_list(api.call("aria2.tellWaiting", json!([0, 1000]))?));
            }
            if matches!(which, "all" | "finished") {
                rows.extend(as_list(api.call("aria2.tellStopped", json!([0, 1000]))?));
            }
            if rows.is_empty() {
                return Ok("No downloads.".into());
            }
            Ok(rows.iter().map(describe).collect::<Vec<_>>().join("\n"))
        }
        "pause_download" => api.call("aria2.pause", json!([id()?])).map(|_| "Paused.".into()),
        "resume_download" => api.call("aria2.unpause", json!([id()?])).map(|_| "Resumed.".into()),
        "remove_download" => api.call("aria2.remove", json!([id()?])).map(|_| "Removed from SwiftDL.".into()),
        "pause_all" => api.call("aria2.pauseAll", json!([])).map(|_| "Paused all downloads.".into()),
        "resume_all" => api.call("aria2.unpauseAll", json!([])).map(|_| "Resumed all downloads.".into()),
        _ => Err(format!("Unknown tool {name}")),
    }
}

fn as_list(v: Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

/// One download as a line of text for the assistant.
fn describe(d: &Value) -> String {
    let num = |k: &str| d[k].as_str().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let (total, done, speed) = (num("totalLength"), num("completedLength"), num("downloadSpeed"));
    let path = d["files"][0]["path"].as_str().unwrap_or("");
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let status = match d["status"].as_str().unwrap_or("") {
        "active" => "downloading",
        "waiting" => "queued",
        "complete" => "finished",
        other => other,
    };
    let mut line = format!("[{}] {name}: {status}", d["gid"].as_str().unwrap_or(""));
    if total > 0 && status != "finished" {
        line += &format!(", {}% of {}", done * 100 / total, size(total));
    } else if total > 0 {
        line += &format!(", {}", size(total));
    }
    if speed > 0 {
        line += &format!(", {}/s", size(speed));
    }
    if let Some(e) = d["errorMessage"].as_str().filter(|e| !e.is_empty()) {
        line += &format!(", error: {e}");
    }
    line + &format!(" ({path})")
}

fn size(n: u64) -> String {
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut v = n as f64;
    let mut i = 0;
    while v >= 1024.0 && i < units.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 { format!("{n} B") } else { format!("{v:.1} {}", units[i]) }
}

/// What Settings shows for AI assistants.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    /// "ready", "restart" (SwiftDL must restart once) or "off".
    pub state: &'static str,
    /// This program, which the assistant starts with --mcp.
    pub exe: String,
}

/// Where the AI assistant connection stands; with `enable`, turns on the
/// local API it uses first (this PC only, with a random secret if none).
pub fn setup(m: &std::sync::Arc<crate::manager::DownloadManager>, enable: bool) -> Setup {
    let mut s = m.settings();
    if enable && !(s.api_enabled && !s.api_secret.is_empty()) {
        s.api_enabled = true;
        if s.api_secret.is_empty() {
            s.api_secret = crate::phone::random_secret();
        }
        m.set_settings(s.clone());
        crate::rpc::start(m);
    }
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let state = if !s.api_enabled || s.api_secret.is_empty() {
        "off"
    } else if crate::rpc::running().is_some_and(|r| r.port == s.api_port && r.secret == s.api_secret) {
        "ready"
    } else {
        "restart"
    };
    Setup { state, exe }
}

/// SwiftDL's local API, as set in its settings.
struct Api {
    port: u16,
    secret: String,
}

impl Api {
    fn from_settings() -> Result<Api, String> {
        let s = std::fs::read(crate::browser::data_dir().join("settings.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<crate::settings::Settings>(&raw).ok())
            .unwrap_or_default();
        if !s.api_enabled || s.api_secret.is_empty() {
            return Err("SwiftDL's connection for AI assistants is off. In SwiftDL, open Settings → Browser → AI assistants and choose Set up.".into());
        }
        Ok(Api { port: s.api_port, secret: s.api_secret })
    }

    /// One API call. If SwiftDL isn't running, starts it in the tray and waits.
    fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let mut p = vec![json!(format!("token:{}", self.secret))];
        p.extend(params.as_array().cloned().unwrap_or_default());
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": p }).to_string();
        let mut answer = self.post(&body);
        if answer.is_none() {
            let _ = crate::native_host::launch_app(&["--background"]);
            for _ in 0..30 {
                std::thread::sleep(Duration::from_millis(500));
                answer = self.post(&body);
                if answer.is_some() {
                    break;
                }
            }
        }
        let v = answer.ok_or("Couldn't reach SwiftDL. Is it installed, and was it restarted after turning on AI assistants?")?;
        match v.get("error") {
            Some(e) => Err(e["message"].as_str().unwrap_or("SwiftDL said no").to_string()),
            None => Ok(v["result"].clone()),
        }
    }

    fn post(&self, body: &str) -> Option<Value> {
        let port = self.port;
        let mut conn = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_secs(2)).ok()?;
        let _ = conn.set_read_timeout(Some(Duration::from_secs(20)));
        let request = format!(
            "POST /jsonrpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        conn.write_all(request.as_bytes()).ok()?;
        let mut raw = String::new();
        let _ = conn.read_to_string(&mut raw);
        serde_json::from_str(raw.split("\r\n\r\n").nth(1)?).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn introduces_itself_and_lists_tools() {
        let mut no_api = || Err::<Api, String>("off".into());
        let init = handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }), &mut no_api).unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(init["result"]["serverInfo"]["name"], "swiftdl");
        assert!(handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), &mut no_api).is_none(), "notifications get no answer");
        let list = handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }), &mut no_api).unwrap();
        let names: Vec<&str> = list["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert!(names.contains(&"add_download") && names.contains(&"list_downloads"), "{names:?}");
        let off = handle(&json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": { "name": "list_downloads", "arguments": {} } }), &mut no_api).unwrap();
        assert_eq!(off["result"]["isError"], true);
    }

    /// Against a real API server with a fake SwiftDL behind it.
    #[test]
    fn calls_reach_swiftdl() {
        use crate::manager::{Item, Status};
        use std::sync::Mutex;
        #[derive(Default)]
        struct Fake(Mutex<Vec<String>>);
        impl crate::rpc::Backend for Fake {
            fn items(&self) -> Vec<Item> {
                let it = json!({ "id": 3, "url": "https://x/a.iso", "filename": "a.iso", "path": "/dl/a.iso", "size": 1000, "downloaded": 250,
                    "status": "downloading", "error": null, "category": "Compressed", "addedAt": 1, "resumable": true });
                vec![serde_json::from_value::<Item>(it).unwrap()].into_iter().filter(|i| i.status == Status::Downloading).collect()
            }
            fn add(&self, _: &str, _: Option<&str>, _: Option<&str>) -> Result<u64, String> {
                Ok(1)
            }
            fn add_unattended(&self, url: &str, quality: Option<&str>) -> Result<(), String> {
                self.0.lock().unwrap().push(format!("{url} {}", quality.unwrap_or("")));
                Ok(())
            }
            fn pause(&self, id: u64) {
                self.0.lock().unwrap().push(format!("pause {id}"));
            }
            fn resume(&self, _: u64) {}
            fn remove(&self, _: u64) {}
        }
        let fake = Arc::new(Fake::default());
        let port = crate::rpc::serve("127.0.0.1:0", fake.clone(), "s3cret".into(), false).unwrap();
        let mut api = || Ok(Api { port, secret: "s3cret".into() });
        let call = |api: &mut dyn FnMut() -> Result<Api, String>, name: &str, args: Value| {
            handle(&json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": name, "arguments": args } }), api).unwrap()["result"].clone()
        };
        let added = call(&mut api, "add_download", json!({ "url": "https://youtu.be/abc", "quality": "audio" }));
        assert_eq!(added["isError"], false, "{added}");
        let listed = call(&mut api, "list_downloads", json!({ "status": "active" }));
        let text = listed["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("[0000000000000003] a.iso: downloading, 25% of 1000 B"), "{text}");
        call(&mut api, "pause_download", json!({ "id": "0000000000000003" }));
        assert_eq!(*fake.0.lock().unwrap(), ["https://youtu.be/abc audio", "pause 3"]);
    }
}
