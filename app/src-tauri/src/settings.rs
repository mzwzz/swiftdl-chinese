use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// A file type's category: which extensions belong to it and where "Sort by
/// file type" saves it. The names are fixed (the sidebar and icons use them);
/// the folder and extensions are the user's (#30).
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Category {
    pub name: String,
    /// A folder name inside the download folder ("Videos"), or a full path
    /// anywhere ("D:\Media\Video"). Empty saves into the download folder.
    pub folder: String,
    /// Lowercase, without the dot.
    pub extensions: Vec<String>,
}

impl Default for Category {
    fn default() -> Self {
        Self { name: String::new(), folder: String::new(), extensions: vec![] }
    }
}

const BUILT_IN: [(&str, &str); 6] = [
    ("视频", "mp4 mkv avi mov webm flv wmv m4v mpg mpeg 3gp ts"),
    ("音乐", "mp3 wav flac aac ogg m4a opus wma"),
    ("程序", "exe msi dmg pkg deb rpm apk appimage msix bat jar"),
    ("压缩文件", "zip rar 7z tar gz tgz xz bz2 zst iso img"),
    ("文档", "pdf doc docx xls xlsx ppt pptx odt txt rtf epub csv md"),
    ("图片", "jpg jpeg png gif webp svg bmp heic avif"),
];

pub fn default_categories() -> Vec<Category> {
    BUILT_IN
        .iter()
        .map(|(name, exts)| Category { name: name.to_string(), folder: name.to_string(), extensions: exts.split(' ').map(String::from).collect() })
        .collect()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Empty means "the system Downloads folder", filled in at startup.
    pub download_dir: PathBuf,
    /// Connections per download.
    pub connections: usize,
    /// Downloads running at the same time; the rest wait in the queue.
    pub max_concurrent: usize,
    /// Named queues and their maximum simultaneous downloads.
    pub queues: std::collections::BTreeMap<String, usize>,
    /// Global limit across all downloads, KiB/s. 0 = unlimited.
    pub speed_limit_kib: u64,
    /// Save into Downloads\Video, Downloads\Music... by file type.
    pub sort_into_categories: bool,
    /// The categories' folders and extensions, editable in Settings.
    pub categories: Vec<Category>,
    /// Show the Add dialog for downloads caught from the browser.
    pub ask_before_download: bool,
    pub notify_on_complete: bool,
    /// Ask installed browsers to offer the extension (they prompt once).
    pub offer_extension: bool,
    /// The user closed the "connect your browser" card.
    pub onboarding_dismissed: bool,
    /// Open a small progress window for each download as it starts.
    pub show_progress_window: bool,
    /// Closing the main window keeps SwiftDL running in the tray.
    pub close_to_tray: bool,
    /// "system", "light" or "dark".
    pub theme: String,
    /// After a torrent finishes: "stop", a share ratio such as "1" or "2",
    /// or "forever".
    pub seed_until: String,
    /// Once all downloads are done: "nothing", "close", "sleep" or "shutdown".
    /// Used once, then back to "nothing".
    pub when_done: String,
    /// Hold the queue until this time (ms since epoch). 0 = no schedule.
    pub start_at: u64,
    /// Optional local daily window for starting queued downloads (HH:MM).
    pub daily_start: String,
    pub daily_end: String,
    /// Proxy for downloads, e.g. "http://127.0.0.1:8080". Empty follows the
    /// system's. Downloads use a change after SwiftDL restarts.
    pub proxy: String,
    /// Send downloads out from this local address only (a VPN adapter's, say).
    pub bind_address: String,
    /// When switching to SwiftDL, offer to download a link on the clipboard.
    pub watch_clipboard: bool,
    /// Start with the computer, quietly in the tray, so the browser extension
    /// always has an app to hand downloads to.
    pub run_at_startup: bool,
    /// Unpack finished .zip, .tar.gz and .7z files into a folder beside them.
    pub extract_archives: bool,
    /// Interface size in percent (90-150).
    pub ui_scale: u32,
    /// What a video link does: "ask" (the New download window), or start at once
    /// in "high" (best up to 1080p), "best" or "audio" (sound only).
    pub video_default: String,
    /// Subtitle languages to embed in videos, like "en" or "en, hi". Empty = none.
    pub video_subtitles: String,
    /// SponsorBlock for YouTube: "off", "mark" (chapters) or "remove" (cut out).
    pub video_sponsorblock: String,
    /// Embed the thumbnail as cover art, the title, channel and chapters.
    pub video_embed_info: bool,
    /// A local, aria2-compatible API for tools like AriaNg. Needs a restart.
    pub api_enabled: bool,
    pub api_port: u16,
    /// Every API call must carry this secret. The API stays off while it is empty.
    pub api_secret: String,
    /// Also let other devices on the local network reach the API and the web
    /// remote (a phone). Only used with a secret of 12 or more characters.
    pub api_lan: bool,
    /// Which debrid service the token is for: "realdebrid", "alldebrid" or "premiumize".
    pub debrid_provider: String,
    /// The service's API token. Empty = not used.
    pub debrid_token: String,
    /// Check for updates on its own.
    pub auto_check_updates: bool,
    /// Hours between automatic update checks (1, 6, 12 or 24).
    pub update_interval_hours: u32,
    /// Version the user skipped. Empty = nothing skipped.
    pub skipped_update_version: String,
    /// How the list is ordered: "date", "name" or "size".
    pub list_sort_by: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            download_dir: PathBuf::new(),
            // 16 connections: Baidu's per-connection throttle for free accounts
            // is the common bottleneck, and 16 is where measured throughput
            // peaks (more connections makes it worse).
            connections: 16,
            max_concurrent: 3,
            queues: std::collections::BTreeMap::new(),
            speed_limit_kib: 0,
            sort_into_categories: true,
            categories: default_categories(),
            ask_before_download: true,
            notify_on_complete: true,
            offer_extension: true,
            onboarding_dismissed: false,
            show_progress_window: true,
            close_to_tray: true,
            theme: "system".into(),
            seed_until: "stop".into(),
            when_done: "nothing".into(),
            start_at: 0,
            daily_start: String::new(),
            daily_end: String::new(),
            proxy: String::new(),
            bind_address: String::new(),
            watch_clipboard: false,
            run_at_startup: true,
            extract_archives: false,
            ui_scale: 100,
            video_default: "ask".into(),
            video_subtitles: String::new(),
            video_sponsorblock: "off".into(),
            video_embed_info: true,
            api_enabled: false,
            api_port: 6800,
            api_secret: String::new(),
            api_lan: false,
            debrid_provider: "realdebrid".into(),
            debrid_token: String::new(),
            auto_check_updates: true,
            update_interval_hours: 12,
            skipped_update_version: String::new(),
            list_sort_by: "date".into(),
        }
    }
}

impl Settings {
    /// What to add to finished videos.
    pub fn video_extras(&self) -> crate::media::Extras {
        crate::media::Extras { subtitles: self.video_subtitles.clone(), sponsorblock: self.video_sponsorblock.clone(), embed_info: self.video_embed_info }
    }

    /// 按扩展名判断文件名所属分类；都不匹配时返回“其他”。
    pub fn category_of(&self, filename: &str) -> String {
        let ext = Path::new(filename).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        self.categories
            .iter()
            .find(|c| !ext.is_empty() && c.extensions.iter().any(|e| *e == ext))
            .map(|c| c.name.clone())
            .unwrap_or_else(|| "其他".into())
    }

    /// Where a file of this category goes by default.
    pub fn category_dir(&self, category: &str) -> PathBuf {
        let folder = self.categories.iter().find(|c| c.name == category).map(|c| c.folder.trim()).unwrap_or("");
        if !self.sort_into_categories || folder.is_empty() {
            self.download_dir.clone()
        } else if Path::new(folder).is_absolute() {
            PathBuf::from(folder)
        } else {
            self.download_dir.join(folder)
        }
    }

    pub fn tidy_update_interval(&mut self) {
        if !matches!(self.update_interval_hours, 1 | 6 | 12 | 24) {
            self.update_interval_hours = 12;
        }
    }

    pub fn tidy_list_sort_by(&mut self) {
        if !matches!(self.list_sort_by.as_str(), "date" | "name" | "size") {
            self.list_sort_by = "date".into();
        }
    }

    /// Cleans up the categories as saved: every built-in one is there once,
    /// in the usual order, extensions are lowercase without dots, and an
    /// extension belongs to one category only (the first that lists it).
    pub fn tidy_categories(&mut self) {
        let mut seen = std::collections::HashSet::new();
        let saved = std::mem::take(&mut self.categories);
        self.categories = default_categories()
            .into_iter()
            .map(|d| {
                let mut c = saved.iter().find(|c| c.name == d.name).cloned().unwrap_or(d);
                c.folder = c.folder.trim().trim_end_matches(['/', '\\']).to_string();
                if c.folder.is_empty() && !saved.iter().any(|s| s.name == c.name) {
                    c.folder = c.name.clone();
                }
                c.extensions = c
                    .extensions
                    .iter()
                    .flat_map(|e| e.split([',', ' ', ';']))
                    .map(|e| e.trim().trim_start_matches("*.").trim_start_matches('.').to_lowercase())
                    .filter(|e| !e.is_empty() && seen.insert(e.clone()))
                    .collect();
                c
            })
            .collect();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with(cats: Vec<Category>) -> Settings {
        let mut s = Settings { download_dir: PathBuf::from("/home/me/Downloads"), categories: cats, ..Default::default() };
        s.tidy_categories();
        s
    }

    #[test]
    fn sorts_by_the_users_folders_and_extensions() {
        let mut cats = default_categories();
        cats[0].folder = "视频".into(); // 视频
        cats[0].extensions.push(".MKA".into());
        cats[1].folder = "/mnt/music/".into(); // 音乐
        cats[4].folder = String::new(); // 文档：保存到下载目录本身
        let s = with(cats);
        assert_eq!(s.category_of("Film.MKV"), "视频");
        assert_eq!(s.category_of("track.mka"), "视频");
        assert_eq!(s.category_of("noext"), "其他");
        assert_eq!(s.category_dir("视频"), PathBuf::from("/home/me/Downloads/视频"));
        #[cfg(unix)]
        assert_eq!(s.category_dir("音乐"), PathBuf::from("/mnt/music"));
        assert_eq!(s.category_dir("文档"), PathBuf::from("/home/me/Downloads"));
        assert_eq!(s.category_dir("其他"), PathBuf::from("/home/me/Downloads"));
    }

    #[test]
    fn an_extension_belongs_to_one_category_and_missing_ones_come_back() {
        let mut cats = default_categories();
        cats.retain(|c| c.name != "图片");
        cats[1].extensions.push("mp4".into()); // 音乐也认领 mp4
        let s = with(cats);
        assert_eq!(s.categories.len(), 6);
        assert_eq!(s.category_of("a.mp4"), "视频");
        assert!(!s.categories[1].extensions.contains(&"mp4".to_string()));
        assert_eq!(s.category_dir("图片"), PathBuf::from("/home/me/Downloads/图片"));
    }

    #[test]
    fn older_settings_get_the_default_categories() {
        let s: Settings = serde_json::from_str(r#"{"sortIntoCategories":true}"#).unwrap();
        assert_eq!(s.categories, default_categories());
        assert!(s.queues.is_empty());
        assert_eq!(s.daily_start, "");
        assert_eq!(s.daily_end, "");
        assert!(s.auto_check_updates);
        assert_eq!(s.update_interval_hours, 12);
        assert_eq!(s.skipped_update_version, "");
        assert_eq!(s.list_sort_by, "date");
    }

    #[test]
    fn update_settings_round_trip_in_camel_case() {
        let s = Settings {
            auto_check_updates: false,
            update_interval_hours: 6,
            skipped_update_version: "0.6.6".into(),
            ..Default::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains(r#""autoCheckUpdates""#));
        assert!(json.contains(r#""updateIntervalHours""#));
        assert!(json.contains(r#""skippedUpdateVersion""#));
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert!(!back.auto_check_updates);
        assert_eq!(back.update_interval_hours, 6);
        assert_eq!(back.skipped_update_version, "0.6.6");
    }

    #[test]
    fn invalid_update_intervals_become_twelve_hours() {
        for hours in [0, 5, 7, 999] {
            let mut s = Settings {
                update_interval_hours: hours,
                ..Default::default()
            };
            s.tidy_update_interval();
            assert_eq!(s.update_interval_hours, 12);
        }
        for hours in [1, 6, 12, 24] {
            let mut s = Settings {
                update_interval_hours: hours,
                ..Default::default()
            };
            s.tidy_update_interval();
            assert_eq!(s.update_interval_hours, hours);
        }
    }

    #[test]
    fn list_sort_by_defaults_and_round_trips() {
        let s: Settings = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(s.list_sort_by, "date");
        let s2 = Settings { list_sort_by: "name".into(), ..Default::default() };
        let json = serde_json::to_string(&s2).unwrap();
        assert!(json.contains(r#""listSortBy""#));
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(back.list_sort_by, "name");
    }

    #[test]
    fn invalid_list_sort_by_becomes_date() {
        for bad in ["", "foo", "DATE", "Name"] {
            let mut s = Settings { list_sort_by: bad.into(), ..Default::default() };
            s.tidy_list_sort_by();
            assert_eq!(s.list_sort_by, "date");
        }
        for good in ["date", "name", "size"] {
            let mut s = Settings { list_sort_by: good.into(), ..Default::default() };
            s.tidy_list_sort_by();
            assert_eq!(s.list_sort_by, good);
        }
    }
}
