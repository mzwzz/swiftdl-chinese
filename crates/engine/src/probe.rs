//! Probing: one small request that tells us how big the file is, whether the
//! server supports byte ranges (i.e. we can split it), and what to call it.

use anyhow::{Context, Result, bail};
use percent_encoding::percent_decode_str;
use reqwest::{Client, StatusCode, header};

#[derive(Debug, Clone)]
pub struct RemoteFile {
    /// URL after following redirects; segment requests go straight here.
    pub url: String,
    pub size: Option<u64>,
    /// True when the server honours `Range` requests and reports a total size.
    pub resumable: bool,
    pub filename: String,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// Google Drive's normal share links answer with a "can't scan for viruses"
/// web page, not the file. This address serves the file itself.
fn direct_url(url: &str) -> String {
    let Ok(u) = reqwest::Url::parse(url) else { return url.to_string() };
    if u.host_str() != Some("drive.google.com") {
        return url.to_string();
    }
    let id = u.query_pairs().find(|(k, _)| k == "id").map(|(_, v)| v.into_owned()).or_else(|| {
        let mut parts = u.path_segments()?;
        (parts.next()? == "file" && parts.next()? == "d").then(|| parts.next().map(str::to_string)).flatten()
    });
    match id.filter(|i| !i.is_empty() && i.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        Some(id) => format!("https://drive.usercontent.google.com/download?id={id}&export=download&confirm=t"),
        None => url.to_string(),
    }
}

/// Asks for byte 0 only. A `206` with `Content-Range: bytes 0-0/N` proves
/// range support and gives the size. A `200` means the server ignored the
/// range, so we must download in a single stream.
pub async fn probe(client: &Client, url: &str, headers: &header::HeaderMap) -> Result<RemoteFile> {
    let url = &direct_url(url);
    let mut resp = client
        .get(url)
        .headers(headers.clone())
        .header(header::RANGE, "bytes=0-0")
        .send()
        .await
        .with_context(|| format!("could not connect to {url}"))?;

    // Some endpoints (e.g. streaming S3-compatible responses without Content-Length)
    // reject `Range: bytes=0-0` even though a plain GET succeeds.
    if matches!(
        resp.status(),
        StatusCode::RANGE_NOT_SATISFIABLE | StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED
    ) {
        resp = client
            .get(url)
            .headers(headers.clone())
            .send()
            .await
            .with_context(|| format!("could not connect to {url}"))?;
    }

    let status = resp.status();
    if !status.is_success() {
        bail!("服务器返回 {status}");
    }

    let h = resp.headers();
    let (size, resumable) = if status == StatusCode::PARTIAL_CONTENT {
        let total = header_str(h, header::CONTENT_RANGE)
            .and_then(|s| s.rsplit('/').next())
            .and_then(|s| s.trim().parse::<u64>().ok());
        (total, total.is_some())
    } else {
        (resp.content_length(), false)
    };

    let final_url = resp.url().clone();
    let ctype = header_str(h, header::CONTENT_TYPE).unwrap_or("").to_ascii_lowercase();
    let raw_name = header_str(h, header::CONTENT_DISPOSITION)
        .and_then(filename_from_disposition)
        .or_else(|| filename_from_url(&final_url))
        .map(|n| sanitize(&n))
        .filter(|n| !n.is_empty());

    // A web page where a file should be: a sign-in or "are you sure" page.
    // Saving it as the download would only leave a small broken file.
    let attachment = header_str(h, header::CONTENT_DISPOSITION).is_some_and(|d| d.to_ascii_lowercase().contains("attachment"));
    let wants_html = raw_name.as_deref().is_some_and(|n| [".html", ".htm", ".xhtml"].iter().any(|e| n.to_ascii_lowercase().ends_with(e)));
    if ctype.starts_with("text/html") && !attachment && !wants_html {
        bail!("此链接是网页而非文件。该网站可能需要登录或先确认。");
    }

    let inferred_ext = ext_from_mime(&ctype).or_else(|| {
        let generic = ctype.is_empty() || ctype.starts_with("application/octet-stream") || ctype.starts_with("binary/octet-stream");
        generic.then(|| ext_from_query(&final_url)).flatten()
    });
    let filename = match (raw_name, inferred_ext) {
        (Some(name), Some(ext)) if std::path::Path::new(&name).extension().is_none() => format!("{name}.{ext}"),
        (Some(name), _) => name,
        (None, Some(ext)) => format!("download.{ext}"),
        (None, None) => "download.bin".to_string(),
    };

    Ok(RemoteFile {
        url: final_url.to_string(),
        size,
        resumable,
        filename,
        etag: header_str(h, header::ETAG).map(str::to_string),
        last_modified: header_str(h, header::LAST_MODIFIED).map(str::to_string),
    })
}

fn header_str(h: &header::HeaderMap, name: header::HeaderName) -> Option<&str> {
    h.get(name).and_then(|v| v.to_str().ok())
}

/// Handles both `filename*=UTF-8''na%20me.zip` (RFC 6266/5987) and
/// `filename="name.zip"`, preferring the encoded form.
fn filename_from_disposition(value: &str) -> Option<String> {
    let params: Vec<&str> = value.split(';').map(str::trim).collect();
    for p in &params {
        if p.to_ascii_lowercase().starts_with("filename*=") {
            let raw = &p["filename*=".len()..];
            let encoded = raw.splitn(3, '\'').nth(2).unwrap_or(raw);
            return Some(percent_decode_str(encoded.trim_matches('"')).decode_utf8_lossy().into_owned());
        }
    }
    for p in &params {
        if p.to_ascii_lowercase().starts_with("filename=") {
            return Some(p["filename=".len()..].trim_matches('"').to_string());
        }
    }
    None
}

fn filename_from_url(url: &reqwest::Url) -> Option<String> {
    let last = url.path_segments()?.filter(|s| !s.is_empty()).last()?;
    Some(percent_decode_str(last).decode_utf8_lossy().into_owned())
}

/// Maps common media, image, document, and archive MIME types to a file extension.
fn ext_from_mime(ctype: &str) -> Option<&'static str> {
    let mime = ctype.split(';').next()?.trim().to_ascii_lowercase();
    match mime.as_str() {
        "video/mp4" => Some("mp4"),
        "video/webm" => Some("webm"),
        "video/quicktime" => Some("mov"),
        "video/x-matroska" => Some("mkv"),
        "video/x-msvideo" => Some("avi"),
        "video/x-flv" => Some("flv"),
        "video/x-ms-wmv" => Some("wmv"),
        "video/3gpp" => Some("3gp"),
        "video/mpeg" => Some("mpeg"),
        "video/mp2t" => Some("ts"),
        "audio/mpeg" => Some("mp3"),
        "audio/mp4" | "audio/x-m4a" => Some("m4a"),
        "audio/aac" => Some("aac"),
        "audio/ogg" | "application/ogg" => Some("ogg"),
        "audio/opus" => Some("opus"),
        "audio/flac" | "audio/x-flac" => Some("flac"),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some("wav"),
        "image/jpeg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/svg+xml" => Some("svg"),
        "image/avif" => Some("avif"),
        "application/pdf" => Some("pdf"),
        "application/zip" | "application/x-zip-compressed" => Some("zip"),
        "application/x-7z-compressed" => Some("7z"),
        "application/vnd.rar" | "application/x-rar-compressed" => Some("rar"),
        "application/gzip" | "application/x-gzip" => Some("gz"),
        "application/x-tar" => Some("tar"),
        _ => None,
    }
}

/// Falls back to query hints such as `mime_type=video_mp4` on extensionless CDN links.
fn ext_from_query(url: &reqwest::Url) -> Option<&'static str> {
    for (k, v) in url.query_pairs() {
        if matches!(k.to_ascii_lowercase().as_str(), "mime_type" | "mime" | "content-type") {
            let normalized = if v.contains('/') { v.into_owned() } else { v.replacen('_', "/", 1) };
            if let Some(ext) = ext_from_mime(&normalized) {
                return Some(ext);
            }
        }
    }
    None
}

/// Strips characters Windows forbids in file names, plus any path parts.
fn sanitize(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    base.chars()
        .map(|c| if "<>:\"|?*".contains(c) || c.is_control() { '_' } else { c })
        .collect::<String>()
        .trim()
        .trim_end_matches('.')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_links_go_to_the_file() {
        let want = "https://drive.usercontent.google.com/download?id=AbC_1-x&export=download&confirm=t";
        assert_eq!(direct_url("https://drive.google.com/uc?id=AbC_1-x&export=download"), want);
        assert_eq!(direct_url("https://drive.google.com/file/d/AbC_1-x/view?usp=sharing"), want);
        assert_eq!(direct_url("https://drive.google.com/open?id=AbC_1-x"), want);
        assert_eq!(direct_url("https://example.com/uc?id=AbC_1-x"), "https://example.com/uc?id=AbC_1-x");
        assert_eq!(direct_url("https://drive.google.com/drive/folders/zzz"), "https://drive.google.com/drive/folders/zzz");
    }

    #[test]
    fn parses_disposition() {
        assert_eq!(filename_from_disposition(r#"attachment; filename="a b.zip""#).as_deref(), Some("a b.zip"));
        assert_eq!(
            filename_from_disposition("attachment; filename=x.bin; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf").as_deref(),
            Some("résumé.pdf")
        );
        assert_eq!(filename_from_disposition("inline"), None);
    }

    #[test]
    fn sanitizes() {
        assert_eq!(sanitize("../evil/na:me?.txt"), "na_me_.txt");
        assert_eq!(sanitize("trailing..."), "trailing");
    }

    #[test]
    fn infers_extension_from_content_type_and_query_hint() {
        assert_eq!(ext_from_mime("video/mp4; codecs=\"avc1\""), Some("mp4"));
        assert_eq!(ext_from_mime("video/quicktime"), Some("mov"));
        assert_eq!(ext_from_mime("audio/mpeg"), Some("mp3"));
        assert_eq!(ext_from_mime("application/octet-stream"), None);
        assert_eq!(ext_from_mime("text/html"), None);

        let u = reqwest::Url::parse("https://cdn.example/oYVGDKrop?bt=3033&mime_type=video_mp4&vid=123").unwrap();
        assert_eq!(ext_from_query(&u), Some("mp4"));
    }

    #[tokio::test]
    async fn probe_appends_missing_extension_from_content_type() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = s.write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes 0-0/10\r\nContent-Length: 1\r\nConnection: close\r\n\r\na",
                );
            }
        });
        let client = crate::build_client().unwrap();
        let remote = probe(&client, &format!("http://127.0.0.1:{port}/oYVGDKropIADpeIJevHq"), &header::HeaderMap::new()).await.unwrap();
        assert_eq!(remote.filename, "oYVGDKropIADpeIJevHq.mp4");
    }

    #[tokio::test]
    async fn probe_falls_back_to_plain_get_on_416_without_content_length() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for mut s in listener.incoming().flatten() {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                if req.contains("\r\nrange:") {
                    let _ = s.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                } else {
                    let _ = s.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
                    );
                }
            }
        });
        let client = crate::build_client().unwrap();
        let remote = probe(&client, &format!("http://127.0.0.1:{port}/stream.bin"), &header::HeaderMap::new()).await.unwrap();
        assert_eq!(remote.filename, "stream.bin");
        assert_eq!(remote.size, None);
        assert!(!remote.resumable);
    }
}
