//! "Connect your phone": a QR code that opens SwiftDL's web remote on a phone
//! on the same Wi-Fi, already signed in. The secret rides in the link's `#`
//! part, which the phone's browser keeps to itself (it's never sent to a
//! server or written to its logs); the page reads it once and remembers it.

use crate::manager::DownloadManager;
use serde::Serialize;
use std::net::{IpAddr, UdpSocket};
use std::sync::Arc;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PhoneLink {
    /// "ready" (scan the code), "restart" (the settings changed after the
    /// server started, so SwiftDL must restart first), "offline" (no network
    /// address found) or "off" (not set up).
    pub state: &'static str,
    pub url: Option<String>,
    /// The link as a QR code (an SVG image).
    pub qr: Option<String>,
}

/// This PC's address on the local network: the one a phone on the same Wi-Fi
/// reaches it by. Connecting a UDP socket only picks the route; nothing is sent.
fn lan_ip() -> Option<IpAddr> {
    let s = UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.168.1.1:9").or_else(|_| s.connect("10.0.0.1:9")).ok()?;
    let ip = s.local_addr().ok()?.ip();
    (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
}

fn link(ip: IpAddr, port: u16, secret: &str) -> String {
    let secret: String = url_escape(secret);
    format!("http://{ip}:{port}/#s={secret}")
}

fn url_escape(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

fn qr_svg(text: &str) -> Option<String> {
    use qrcode::render::svg;
    let code = qrcode::QrCode::new(text.as_bytes()).ok()?;
    Some(code.render::<svg::Color>().min_dimensions(220, 220).quiet_zone(true).dark_color(svg::Color("#000")).light_color(svg::Color("#fff")).build())
}

/// Where the phone pairing stands now.
pub fn status(m: &Arc<DownloadManager>) -> PhoneLink {
    let s = m.settings();
    let off = PhoneLink { state: "off", url: None, qr: None };
    if !s.api_enabled || !s.api_lan || s.api_secret.len() < 12 {
        return off;
    }
    let want = crate::rpc::Running { port: s.api_port, lan: true, secret: s.api_secret.clone() };
    if crate::rpc::running().as_ref() != Some(&want) {
        return PhoneLink { state: "restart", url: None, qr: None };
    }
    let Some(ip) = lan_ip() else { return PhoneLink { state: "offline", url: None, qr: None } };
    let url = link(ip, s.api_port, &s.api_secret);
    PhoneLink { state: "ready", qr: qr_svg(&url), url: Some(url) }
}

/// Turns on what the phone needs (the API, reachable on the network, with a
/// long random secret) and starts it if it isn't running yet.
pub fn connect(m: &Arc<DownloadManager>) -> PhoneLink {
    let mut s = m.settings();
    if !(s.api_enabled && s.api_lan && s.api_secret.len() >= 12) {
        s.api_enabled = true;
        s.api_lan = true;
        if s.api_secret.len() < 12 {
            s.api_secret = random_secret();
        }
        m.set_settings(s);
    }
    crate::rpc::start(m);
    status(m)
}

pub fn random_secret() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("no random numbers from the system");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_secret_goes_after_the_hash() {
        let url = link("192.168.1.20".parse().unwrap(), 6800, "a b&c");
        assert_eq!(url, "http://192.168.1.20:6800/#s=a%20b%26c");
    }

    #[test]
    fn makes_a_qr_code() {
        let svg = qr_svg("http://192.168.1.20:6800/#s=0123456789abcdef0123456789abcdef").unwrap();
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"), "{}", &svg[..40]);
        assert!(svg.contains("<path") || svg.contains("<rect"));
    }

    #[test]
    fn secrets_are_long_and_random() {
        let (a, b) = (random_secret(), random_secret());
        assert_eq!(a.len(), 32);
        assert_ne!(a, b);
    }

    /// The whole way a phone comes in: the PC's network address, the page, then
    /// an API call with the secret from the link. Needs a network connection.
    #[test]
    #[ignore]
    fn live_phone_reaches_the_page_and_the_api() {
        use std::io::{Read, Write};
        struct Fake;
        impl crate::rpc::Backend for Fake {
            fn items(&self) -> Vec<crate::manager::Item> {
                vec![]
            }
            fn add(&self, _: &str, _: Option<&str>, _: Option<&str>) -> Result<u64, String> {
                Ok(7)
            }
            fn pause(&self, _: u64) {}
            fn resume(&self, _: u64) {}
            fn remove(&self, _: u64) {}
        }
        let secret = random_secret();
        let port = crate::rpc::serve("0.0.0.0:0", Arc::new(Fake), secret.clone(), true).unwrap();
        let ip = lan_ip().expect("on a network");
        println!("{}", link(ip, port, &secret));
        let ask = |req: String| {
            let mut s = std::net::TcpStream::connect((ip, port)).unwrap();
            s.write_all(req.as_bytes()).unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).unwrap();
            out
        };
        let page = ask(format!("GET / HTTP/1.1\r\nHost: {ip}:{port}\r\nConnection: close\r\n\r\n"));
        assert!(page.starts_with("HTTP/1.1 200") && page.contains("location.hash"), "{}", &page[..200.min(page.len())]);
        let body = format!(r#"{{"jsonrpc":"2.0","id":1,"method":"aria2.addUri","params":["token:{secret}",["https://example.com/a.zip"]]}}"#);
        let added = ask(format!(
            "POST /jsonrpc HTTP/1.1\r\nHost: {ip}:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ));
        assert!(added.contains("0000000000000007"), "{added}");
    }
}
