// Which captured stream is the video being watched. `items` is newest first.
// A tab that stays open collects streams from every video played in it, and
// their links expire, so the oldest is often stale. Prefer the newest playlist
// that lists several qualities (the main one); failing that, the oldest of the
// recent ones, since a player loads its main playlist first.
function pickStream(items) {
  const streams = items.filter((m) => m.kind === "hls" || m.kind === "dash");
  const main = streams.find((m) => m.qualities?.length > 1) || streams.find((m) => m.qualities?.length);
  if (main || !streams.length) return main || null;
  return streams.filter((m) => streams[0].at - m.at < 60000).at(-1);
}

const DEFAULTS = { enabled: true, minSizeKB: 0, disabledSites: [] };
const $ = (id) => document.getElementById(id);
const DL_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14"/></svg>`;
const CHECK = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5.5 12.5 4 4 9-9"/></svg>`;

const bytes = (n) => {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"]; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
};
const VIDEO_SITE = /(^|\.)(youtube\.com|youtube-nocookie\.com|vimeo\.com|x\.com|twitter\.com|reddit\.com|instagram\.com|tiktok\.com|facebook\.com|twitch\.tv|dailymotion\.com|bilibili\.com)$/i;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const settings = await chrome.storage.sync.get(DEFAULTS);
  // Only real websites get the per-site switch, not browser or extension pages.
  let host = "";
  try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol)) host = u.hostname.replace(/^www\./, ""); } catch {}

  $("enabled").checked = settings.enabled;
  $("min-size").value = String(settings.minSizeKB);
  $("site").textContent = host;
  $("site-row").hidden = !host;
  $("site-on").checked = !settings.disabledSites.includes(host);

  $("enabled").onchange = (e) => chrome.storage.sync.set({ enabled: e.target.checked });
  $("min-size").onchange = (e) => chrome.storage.sync.set({ minSizeKB: Number(e.target.value) });
  $("site-on").onchange = () => chrome.runtime.sendMessage({ type: "toggle-site", tabId: tab.id, pageUrl: tab.url });
  $("open").onclick = () => chrome.runtime.sendMessage({ type: "show" }).then(() => window.close());

  async function checkConnection() {
    $("check-connection").disabled = true;
    $("check-result").textContent = "检查中…";
    let r;
    try { r = await chrome.runtime.sendMessage({ type: "ping" }); }
    catch { r = { ok: false, error: "扩展连不上自己的后台服务。请重新加载扩展后再试。" }; }

    $("status").className = `status ${r?.ok ? "ok" : "off"}`;
    $("status").querySelector("span").textContent = r?.ok ? "已连接" : "未连接";
    $("missing").hidden = !!r?.ok;
    if (!r?.ok) {
      const e = String(r?.error || "");
      // The browser's own words, in plain terms.
      $("why").textContent = /not found|forbidden|not allowed/i.test(e)
        ? "这个浏览器找不到 SwiftDL 的辅助程序。请用安装包安装 SwiftDL（不是只拷 .exe 文件），打开一次后重新加载扩展。"
        : e ? `浏览器提示：${e}` : "先打开一次 SwiftDL；若已在运行，请重启浏览器。";
    }
    $("main").hidden = !r?.ok;
    $("open").hidden = !r?.ok;
    if (r?.via === "port") $("status").querySelector("span").textContent = "Connected (port)";
    $("check-result").textContent = r?.ok
      ? (r.via === "port" ? "SwiftDL 已通过端口响应。这只说明连得上，还没测试实际的下载。" : "浏览器助手已响应，但还没测试过下载交接是否真的送到。")
      : "连接失败。按下面的步骤排查后再点一次。";
    $("check-connection").disabled = false;
  }
  $("check-connection").onclick = checkConnection;
  checkConnection();
  const showHandoff = async () => {
    const { lastHandoff } = await chrome.storage.local.get("lastHandoff");
    if (!lastHandoff) return;
    const messages = {
      accepted: "上一次浏览器下载：已通过端口交给 SwiftDL。",
      helper: "上一次浏览器下载：已发给助手，去 SwiftDL 里确认有没有收到。",
      browser: "上一次浏览器下载：SwiftDL 没能接收，已交回浏览器下载。",
      failed: "上一次浏览器下载：SwiftDL 和浏览器都没能开始，请重新点原来的链接。",
    };
    $("handoff-result").textContent = messages[lastHandoff.status] || "";
  };
  showHandoff();
  chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && changes.lastHandoff) showHandoff(); });

  chrome.storage.local.get("api").then(({ api }) => {
    $("api-port").value = api?.port || "";
    $("api-secret").value = api?.secret || "";
    $("port").open = !!api?.secret;
  });
  $("api-save").onclick = async () => {
    const port = Number($("api-port").value.trim()) || 6800;
    const secret = $("api-secret").value.trim();
    await chrome.storage.local.set({ api: secret ? { port, secret } : null });
    const r = await chrome.runtime.sendMessage({ type: "ping" });
    $("api-msg").textContent = r?.ok ? "Connected" : (r?.error || "Not connected");
    if (r?.ok) setTimeout(() => location.reload(), 600);
  };

  const { items = [] } = await chrome.runtime.sendMessage({ type: "media", tabId: tab.id, pageUrl: tab.url });
  const files = items.filter((m) => m.kind === "file");
  // The oldest stream is the player's main playlist, with every quality.
  const stream = pickStream(items);
  const title = (tab.title || "download").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  const MIME_EXT = { "video/quicktime": "mov", "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/x-flv": "flv", "video/x-ms-wmv": "wmv", "audio/mpeg": "mp3", "audio/x-m4a": "m4a" };
  const ext = (m) => (/\.([a-z0-9]{2,4})(?:$|[?#])/i.exec(new URL(m.url).pathname) || [])[1]?.toLowerCase() || MIME_EXT[m.mime] || (m.mime.split("/")[1] || "mp4").replace(/^x-/, "").slice(0, 4);

  let html = files.map((m, i) => {
    const e = ext(m);
    const audio = /^audio/.test(m.mime) || /mp3|m4a|aac|ogg|opus|flac|wav/.test(e);
    return `<div class="m"><span class="tag">${e.toUpperCase()}</span><span class="mt"><b>${audio ? "音频" : "视频"}</b><span title="${esc(m.url)}">${m.size ? bytes(m.size) : esc(new URL(m.url).hostname)}</span></span><button class="dl" data-i="${i}" title="用 SwiftDL 下载">${DL_ICON}</button></div>`;
  }).join("");
  if (stream) html += `<div class="m"><span class="tag stream">${stream.kind.toUpperCase()}</span><span class="mt"><b>流媒体</b><span>画质在 SwiftDL 中选择</span></span><button class="dl" data-stream title="用 SwiftDL 下载">${DL_ICON}</button></div>`;
  // Video sites go through SwiftDL's quality picker, whatever the page loaded.
  if (host && VIDEO_SITE.test(host)) {
    html = `<div class="m"><span class="tag">PAGE</span><span class="mt"><b>此视频</b><span>画质在 SwiftDL 中选择</span></span><button class="dl" data-page title="用 SwiftDL 下载">${DL_ICON}</button></div>`;
  }
  $("media").innerHTML = html;
  $("found").hidden = !html;
  $("media").onclick = async (e) => {
    const b = e.target.closest(".dl");
    if (!b) return;
    const m = b.hasAttribute("data-page") ? { url: tab.url } : b.hasAttribute("data-stream") ? stream : files[Number(b.dataset.i)];
    const name = b.hasAttribute("data-page") ? title : b.hasAttribute("data-stream") ? `${title}.mp4` : `${title}.${ext(m)}`;
    const r = await chrome.runtime.sendMessage({ type: "grab", url: m.url, filename: name, tabId: tab.id, pageUrl: tab.url });
    b.innerHTML = r?.ok ? CHECK : DL_ICON;
    b.classList.toggle("done", !!r?.ok);
  };
}
main();
