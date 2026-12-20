// SwiftDL page helper.
// - Shows a "Download video" button over video players. Clicking it lists
//   the media files the page loaded and sends the chosen one to SwiftDL.
// - Alt+click on a link tells the background to let the browser handle
//   that one download itself.
// Everything lives in a closed shadow root so page styles can't touch it.

(() => {
  if (window.__swiftdlLoaded) return;
  window.__swiftdlLoaded = true;

  // Alt+click: skip SwiftDL for this download.
  document.addEventListener("click", (e) => {
    if (e.altKey && e.target.closest?.("a[href]")) chrome.runtime.sendMessage({ type: "bypass" }).catch(() => {});
  }, true);

  // Magnet links aren't downloads, so the browser would hand them to another
  // app. Send them to SwiftDL; if it can't take them, open the link as usual.
  document.addEventListener("click", async (e) => {
    const a = e.target.closest?.('a[href^="magnet:"]');
    if (!a || e.altKey || e.button !== 0 || e.defaultPrevented) return;
    e.preventDefault();
    e.stopPropagation();
    let res;
    try { res = await chrome.runtime.sendMessage({ type: "magnet", url: a.href }); } catch { res = null; }
    if (!res?.ok) location.href = a.href;
  }, true);

  const MIN_W = 200, MIN_H = 112;
  // Video sites SwiftDL downloads through yt-dlp: the page itself is sent,
  // and the quality is chosen in SwiftDL.
  const VIDEO_SITE = /(^|\.)(youtube\.com|youtube-nocookie\.com|vimeo\.com|x\.com|twitter\.com|reddit\.com|instagram\.com|tiktok\.com|facebook\.com|twitch\.tv|dailymotion\.com|bilibili\.com)$/i;
  const onVideoSite = () => VIDEO_SITE.test(location.hostname);
  const LOGO = `<svg viewBox="0 0 64 64" width="16" height="16" aria-hidden="true"><rect width="64" height="64" rx="14.5" fill="#24262b"/><g fill="#fff" transform="translate(13 13) scale(1.1875)"><rect x="4.5" y="3" width="4.4" height="12" rx="2.2"/><rect x="10.9" y="3" width="4.4" height="17" rx="2.2"/><rect x="16.7" y="3" width="4.4" height="17" rx="2.2"/><rect x="23.1" y="3" width="4.4" height="12" rx="2.2"/><path d="M6 21.5 16 28l10-6.5" fill="none" stroke="#fff" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;

  let host, root, wrap, btn, panel, video = null, hideTimer = 0, raf = 0, open = false;
  const positions = new WeakMap();
  let drag = null, suppressClick = false;

  function build() {
    host = document.createElement("swiftdl-overlay");
    host.style.cssText = "all:initial;position:fixed;inset:0 auto auto 0;width:0;height:0;z-index:2147483647;";
    root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: "Segoe UI Variable Text", "Segoe UI", -apple-system, system-ui, sans-serif; }
      /* max-content: anchored at the video's right edge, the wrap would
         otherwise only get the space left before the window edge, and on a
         large video "Download video" broke onto two lines. */
      .wrap { position: fixed; width: max-content; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; transform: translateX(-100%); opacity: 0; transition: opacity .15s; pointer-events: none; }
      .wrap.on { opacity: 1; pointer-events: auto; }
      .btn { display: inline-flex; align-items: center; gap: 7px; height: 28px; padding: 0 10px 0 7px; white-space: nowrap; border: 0; border-radius: 8px;
        background: #17181c; color: #f2f3f5; font-size: 12.5px; font-weight: 550; cursor: pointer;
        box-shadow: inset 0 0 0 1px rgba(255,255,255,.14), 0 2px 8px rgba(0,0,0,.3); touch-action: none; }
      .btn.dragging { cursor: grabbing; }
      .btn:hover { background: #1f2025; }
      .btn .chev { opacity: .5; transition: transform .15s; }
      .btn .tick { display: none; }
      .btn.done .chev { display: none; }
      .btn.done .tick { display: block; }
      .wrap.open .btn .chev { transform: rotate(180deg); }
      .panel { width: 320px; padding: 5px; border-radius: 10px; background: #17181c; color: #eef0f3;
        box-shadow: inset 0 0 0 1px rgba(255,255,255,.12), 0 8px 24px rgba(0,0,0,.35); display: none; }
      /* one line of news (looking, reading, a problem): as wide as the words */
      .panel.note { width: auto; max-width: 280px; padding: 8px 11px; }
      .wrap.open .panel { display: block; animation: pop .14s ease-out; }
      @keyframes pop { from { opacity: 0; transform: translateY(-4px); } }
      .head { padding: 6px 8px 6px; font-size: 11.5px; font-weight: 600; color: #8a8e98; }
      .item { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px; border: 0; border-radius: 8px; background: none; color: inherit; text-align: left; cursor: pointer; }
      .item:hover { background: rgba(255,255,255,.07); }
      .item[disabled] { cursor: default; opacity: .55; }
      .item[disabled]:hover { background: none; }
      .tag { flex: none; min-width: 42px; height: 20px; padding: 0 6px; border-radius: 5px; display: grid; place-items: center; font-size: 10.5px; font-weight: 700; letter-spacing: .03em;
        background: rgba(255,255,255,.1); color: #e6e8ec; }
      .tag.stream { background: rgba(255,255,255,.08); color: #8a8e98; }
      .meta { flex: 1; min-width: 0; }
      .meta b { display: block; font-size: 12.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .meta span { display: block; margin-top: 1px; font-size: 11.5px; color: #8a8e98; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      /* quality list: one short row each, size on the right */
      .panel.q { width: 210px; }
      .qrow { display: flex; align-items: baseline; gap: 12px; width: 100%; height: 30px; padding: 0 10px; border: 0; border-radius: 7px; background: none; color: #eef0f3; cursor: pointer; font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; align-items: center; }
      .qrow:hover { background: rgba(255,255,255,.08); }
      .qrow .sz { margin-left: auto; font-weight: 500; font-size: 12px; color: #8a8e98; }
      .qsep { height: 1px; margin: 4px 6px; background: rgba(255,255,255,.08); }
      .msg { font-size: 12.5px; color: #c7cad1; line-height: 1.45; }
      .panel:not(.note) .msg { padding: 8px 8px 10px; color: #a4a8b1; }
      .msg.err { color: #f0b3ae; }
    </style>
    <div class="wrap"><button class="btn" title="用 SwiftDL 下载（可拖动移开）">${LOGO}<span>下载视频</span><svg class="chev" width="10" height="10" viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3" stroke="#fff" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg><svg class="tick" width="11" height="11" viewBox="0 0 12 12"><path d="M2.4 6.3l2.4 2.4 4.8-5.2" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button><div class="panel"></div></div>`;
    wrap = root.querySelector(".wrap");
    btn = root.querySelector(".btn");
    panel = root.querySelector(".panel");
    btn.addEventListener("click", (e) => {
      e.stopPropagation(); e.preventDefault();
      if (suppressClick) { suppressClick = false; return; }
      toggle();
    });
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !video) return;
      suppressClick = false;
      const rect = btn.getBoundingClientRect();
      drag = { id: e.pointerId, video, x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, moved: false };
      clearTimeout(hideTimer);
      btn.setPointerCapture(e.pointerId);
    });
    btn.addEventListener("pointermove", (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      btn.classList.add("dragging");
      const r = drag.video.getBoundingClientRect();
      positions.set(drag.video, { x: drag.left + dx - r.left, y: drag.top + dy - r.top });
      positionOverlay(r);
      e.preventDefault();
    });
    const endDrag = (e) => {
      if (!drag || drag.id !== e.pointerId) return;
      suppressClick = drag.moved;
      drag = null;
      btn.classList.remove("dragging");
      if (e.type === "pointercancel") suppressClick = false;
      if (!wrap.matches(":hover")) scheduleHide();
    };
    btn.addEventListener("pointerup", endDrag);
    btn.addEventListener("pointercancel", endDrag);
    btn.addEventListener("lostpointercapture", endDrag);
    panel.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = e.target.closest(".item:not([disabled])");
      if (item) grab(item.dataset.url, item.dataset.name);
    });
    wrap.addEventListener("mouseenter", () => clearTimeout(hideTimer));
    wrap.addEventListener("mouseleave", () => scheduleHide());
    mount();
  }

  // News in the panel (looking, reading, a problem), sized to its words.
  function note(html) {
    panel.classList.remove("q");
    panel.classList.add("note");
    panel.innerHTML = `<div class="msg">${html}</div>`;
  }
  // The button says what is happening itself; "Sent" gets a tick.
  function label(text, done = false) {
    btn.querySelector("span").textContent = text || "下载视频";
    btn.classList.toggle("done", done);
  }

  function mount() {
    const parent = document.fullscreenElement || document.documentElement;
    if (host && host.parentNode !== parent) parent.append(host);
  }
  document.addEventListener("fullscreenchange", () => host && mount());

  const bytes = (n) => {
    if (!n) return "";
    const u = ["B", "KB", "MB", "GB"]; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
  };
  const MIME_EXT = { "video/quicktime": "mov", "video/x-matroska": "mkv", "video/x-msvideo": "avi", "video/x-flv": "flv", "video/x-ms-wmv": "wmv", "audio/mpeg": "mp3", "audio/x-m4a": "m4a" };
  const extOf = (url, mime) => (/\.([a-z0-9]{2,4})(?:$|[?#])/i.exec(new URL(url).pathname) || [])[1]?.toLowerCase() || MIME_EXT[mime] || (mime.split("/")[1] || "").replace(/^x-/, "").slice(0, 4) || "mp4";
  const title = () => (document.title || "video").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);

  function positionOverlay(r) {
    const saved = positions.get(video);
    const width = btn.offsetWidth, height = btn.offsetHeight;
    const left = saved ? r.left + saved.x : r.right - 10 - width;
    const top = saved ? r.top + saved.y : r.top + 10;
    wrap.style.left = `${Math.max(width + 8, Math.min(innerWidth - 8, left + width))}px`;
    wrap.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, top))}px`;
  }

  function position() {
    if (!video || !wrap.classList.contains("on")) { raf = 0; return; }
    const r = video.getBoundingClientRect();
    if (r.width < MIN_W || r.height < MIN_H || r.bottom < 0 || r.top > innerHeight) { hide(); raf = 0; return; }
    positionOverlay(r);
    raf = requestAnimationFrame(position);
  }
  // YouTube: once the pointer has rested on a video for a moment, ask the app
  // to look it up, so the download can start the moment a quality is picked.
  // Once per video; a quick pass of the mouse doesn't count.
  // leftAt: when the pointer last moved off the video (a resting pointer
  // sends no events, so "left" is what can be seen, not "still there").
  let prepTimer = 0, leftAt = 0;
  const prepared = new Set();
  function prepareSoon() {
    // Called on every mouse move: start the countdown once, don't restart it.
    if (prepTimer || !/(^|\.)youtube\.com$/i.test(location.hostname)) return;
    const started = performance.now();
    prepTimer = setTimeout(async () => {
      prepTimer = 0;
      // The pointer moved off during the countdown: it was only passing.
      if (leftAt > started && !open) return;
      const info = await askPage();
      if (!info?.id || info.live || prepared.has(info.id) || !video) return;
      prepared.add(info.id);
      chrome.runtime.sendMessage({ type: "prepare", url: `https://www.youtube.com/watch?v=${info.id}` }).catch(() => {});
    }, 1000);
  }

  function show(v) {
    if (!host) build();
    mount();
    if (video !== v) { video = v; setOpen(false); }
    prepareSoon();
    clearTimeout(hideTimer);
    wrap.classList.add("on");
    if (!raf) raf = requestAnimationFrame(position);
  }
  function hide() { clearTimeout(prepTimer); prepTimer = 0; wrap?.classList.remove("on"); setOpen(false); video = null; }
  function scheduleHide() { clearTimeout(hideTimer); if (!open && !drag) hideTimer = setTimeout(hide, 1600); }
  function setOpen(v) { open = v; wrap?.classList.toggle("open", v); }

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

  // X (Twitter) keeps a whole timeline in one page: every post it scrolls past
  // loads its own video stream, all of them into the same tab-wide list. Picking
  // the newest stream there means downloading whichever post happened to play
  // last, not the one under the pointer. So work out which post the video
  // belongs to and let SwiftDL look that post up instead.
  const onTwitter = () => /(^|\.)(x|twitter)\.com$/i.test(location.hostname);

  // Returns the post the video sits in, with the post's own text for a file
  // name: the page title is the timeline's, which would name the file after
  // whatever the browser tab happens to say.
  function postFor(v) {
    let el = v;
    for (let i = 0; el && i < 20; i++) {
      el = el.parentElement;
      if (!el) continue;
      if (el.tagName !== "ARTICLE") continue;
      // The post's own permalink. The timestamp in the header is the reliable
      // one; a link quoted in the text (a repost of someone else's post) would
      // otherwise win and send the wrong post.
      const stamp = el.querySelector('a[href*="/status/"] time');
      const links = [...el.querySelectorAll('a[href*="/status/"]')];
      const href = stamp?.closest("a")?.getAttribute("href")
        || links.map((a) => a.getAttribute("href") || "").find((h) => /^\/[^/]+\/status\/\d+$/.test(h));
      if (!href) continue;
      const u = new URL(href, location.origin);
      const m = /^\/[^/]+\/status\/\d+/.exec(u.pathname);
      if (m) return { url: u.origin + m[0], text: (el.querySelector('[data-testid="tweetText"]')?.textContent || "").trim() };
    }
    // Not inside a post (a viewer opened over the timeline): fall back to the
    // address bar, which does hold the open post.
    const m = /^https?:\/\/[^/]+\/[^/]+\/status\/\d+/.exec(location.href);
    return m ? { url: m[0], text: "" } : null;
  }

  async function toggle() {
    if (open) { setOpen(false); return; }
    panel.classList.remove("q", "note");
    setOpen(true);
    if (/(^|\.)youtube\.com$/i.test(location.hostname) && (await youtubeMenu())) return;
    if (onTwitter()) {
      const post = postFor(video);
      if (!post) { note("找不到这个视频所属的推文，请点开这条推文后再点下载。"); return; }
      const name = (post.text || "X 视频").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100) || "X 视频";
      return grab(post.url, `${name}.mp4`);
    }
    let res;
    try { res = await chrome.runtime.sendMessage({ type: "media" }); } catch { res = { items: [] }; }
    // Any site: if the player loaded a stream (HLS or DASH), list its
    // qualities now. The oldest one is the main playlist with every quality.
    const hls = pickStream(res?.items || []);
    if (hls?.qualities?.length) { qualityMenu(hls.url, title(), hls.qualities); return; }
    if (hls && (await streamMenu(hls.url))) return;
    if (onVideoSite()) return grab(location.href, title());
    note("正在寻找可下载的文件…");
    const items = [...(res?.items || [])];
    const src = video?.currentSrc;
    if (src && /^https?:/i.test(src) && !items.some((m) => m.url === src)) items.unshift({ url: src, kind: "file", mime: "video/mp4", size: 0 });
    const files = items.filter((m) => m.kind === "file");
    // A player loads its main playlist first, then one per quality: the
    // oldest stream is the main one, which lets SwiftDL offer every quality.
    const stream = pickStream(items);
    const name = title();
    let html = "";
    if (files.length) {
      html += `<div class="head">本页的视频和音频</div>`;
      html += files.map((m) => {
        const ext = extOf(m.url, m.mime || "");
        const kind = /^audio/.test(m.mime) || /mp3|m4a|aac|ogg|opus|flac|wav/.test(ext) ? "音频" : "视频";
        return `<button class="item" data-url="${encodeURI(m.url).replace(/"/g, "%22")}" data-name="${name.replace(/"/g, "'")}.${ext}"><span class="tag">${ext.toUpperCase()}</span><span class="meta"><b>${kind}${m.size ? ` · ${bytes(m.size)}` : ""}</b><span>${new URL(m.url).hostname}</span></span></button>`;
      }).join("");
    }
    if (stream) {
      html += `<div class="head">流媒体</div><button class="item" data-url="${encodeURI(stream.url).replace(/"/g, "%22")}" data-name="${name.replace(/"/g, "'")}.mp4"><span class="tag stream">${stream.kind.toUpperCase()}</span><span class="meta"><b>此视频</b><span>画质在 SwiftDL 中选择</span></span></button>`;
    }
    if (!files.length && !stream) html = `<div class="msg">还没找到可下载的文件。先播放一小会儿视频，再试一次。</div>`;
    panel.classList.remove("note");
    panel.innerHTML = html;
  }

  // Say what actually went wrong. The commonest case isn't SwiftDL at all:
  // the extension was updated or reloaded, which cuts off pages that were
  // already open until they're reloaded.
  function failure(error) {
    const text = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
    if (/context invalidated|receiving end does not exist/i.test(error) || !chrome.runtime?.id) return "SwiftDL 扩展已更新，请刷新本页后重试。";
    if (/host not found|not allowed/i.test(error)) return "此浏览器还没配置 SwiftDL。先打开一次 SwiftDL 应用，再重试。";
    return `SwiftDL 无法接管此下载：${text(error) || "应用没有响应"}。`;
  }

  // ---------- YouTube: qualities straight from the page ----------
  // yt.js (inside the page) reads what the player already has. Same choices
  // and format selectors as the app's own lookup, so either way matches.
  const askPage = () => new Promise((resolve) => {
    const on = (e) => { if (e.source === window && e.data?.swiftdl === "yt-info") { removeEventListener("message", on); resolve(e.data); } };
    addEventListener("message", on);
    postMessage({ swiftdl: "yt-ask" }, "*");
    setTimeout(() => { removeEventListener("message", on); resolve(null); }, 800);
  });
  function ytQualities(formats) {
    const videos = formats.filter((f) => f.mime.startsWith("video/") && f.height > 0);
    const audios = formats.filter((f) => f.mime.startsWith("audio/"));
    const m4a = audios.filter((f) => f.mime.startsWith("audio/mp4"));
    const audioSize = Math.max(0, ...(m4a.length ? m4a : audios).map((f) => f.size));
    const heights = [...new Set(videos.map((f) => f.height))].sort((a, b) => b - a);
    const list = [];
    // HDR is its own choice (same selectors as the app's own lookup): a plain
    // "2160p" would otherwise pick the HDR stream on a video that has one.
    const entry = (set, h, hdr, format) => {
      const best = set.reduce((a, b) => (b.bitrate > a.bitrate ? b : a));
      const fps = Math.max(...set.map((f) => f.fps));
      return { label: `${h}p${fps > 30.5 ? Math.round(fps) : ""}${hdr ? " HDR" : ""}`, format, ext: "mp4", size: best.size ? best.size + audioSize : null };
    };
    for (const h of heights) {
      const at = videos.filter((f) => f.height === h), hdr = at.filter((f) => f.hdr), sdr = at.filter((f) => !f.hdr);
      const plain = hdr.length
        ? `bv*[height=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height=${h}][dynamic_range=?SDR]+ba[ext=m4a]/bv*[height=${h}][dynamic_range=?SDR]+ba/b[height=${h}]/bv*[height<=${h}][dynamic_range=?SDR]+ba/b`
        : `bv*[height=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height=${h}]+ba[ext=m4a]/bv*[height=${h}]+ba/b[height=${h}]/bv*[height<=${h}]+ba/b`;
      if (hdr.length) list.push(entry(hdr, h, true, `bv*[height=${h}][dynamic_range~="HDR|HLG|DV"]+ba[ext=m4a]/bv*[height=${h}][dynamic_range~="HDR|HLG|DV"]+ba`));
      if (sdr.length || !hdr.length) list.push(entry(sdr.length ? sdr : at, h, false, plain));
    }
    if (audios.length) list.push({ label: "仅音频", format: "ba[ext=m4a]/ba", ext: m4a.length ? "m4a" : "webm", size: audioSize || null });
    return list;
  }
  async function youtubeMenu() {
    const info = await askPage();
    if (!info?.id || info.live || !info.formats.length) return false;
    const qualities = ytQualities(info.formats);
    if (!qualities.length) return false;
    const name = (info.title || title()).replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    // Just the video: a "list=" mix would make yt-dlp think about the playlist.
    const url = `https://www.youtube.com/watch?v=${info.id}`;
    qualityMenu(url, name, qualities);
    // Start the slow part now, unless hovering already did.
    if (!prepared.has(info.id)) { prepared.add(info.id); chrome.runtime.sendMessage({ type: "prepare", url }).catch(() => {}); }
    return true;
  }

  function qualityMenu(url, name, qualities) {
    const row = (q, i) => `<button class="qrow" data-q="${i}"><span>${q.label}</span><span class="sz">${q.size ? bytes(q.size) : ""}</span></button>`;
    const audio = qualities.findIndex((q) => q.label === "仅音频");
    panel.classList.remove("note");
    panel.classList.add("q");
    panel.innerHTML = qualities.map((q, i) => (i === audio ? `<div class="qsep"></div>` : "") + row(q, i)).join("");
    panel.querySelectorAll("[data-q]").forEach((b) => b.addEventListener("click", (e) => {
      e.stopPropagation();
      const pick = Number(b.dataset.q);
      grab(url, `${name}.${qualities[pick].ext}`, { qualities, pick });
    }));
  }
  async function streamMenu(url) {
    note("正在读取画质…");
    let res;
    try { res = await chrome.runtime.sendMessage({ type: "streamQualities", url }); } catch { res = null; }
    if (!res?.qualities?.length) return false;
    qualityMenu(url, title(), res.qualities);
    return true;
  }

  async function grab(url, filename, extra = {}) {
    // Close the menu; the button itself reports progress.
    setOpen(false);
    label("正在发送…");
    let res;
    try { res = await chrome.runtime.sendMessage({ type: "grab", url: decodeURI(url), filename, ...extra }); } catch (e) { res = { ok: false, error: String(e?.message || e) }; }
    if (res?.ok) {
      label("已发送", true);
      setTimeout(() => { label(); scheduleHide(); }, 1800);
    } else {
      label();
      note(`<span class="err">${failure(res?.error || "")}</span>`);
      setOpen(true);
      setTimeout(() => { setOpen(false); scheduleHide(); }, 7000);
    }
  }

  // Find the video under the pointer, even when the site layers controls
  // on top of it.
  let last = 0, disabled = null;
  document.addEventListener("mousemove", async (e) => {
    const now = performance.now();
    if (now - last < 120) return;
    last = now;
    if (drag || (host && e.composedPath().includes(host))) return;
    const v = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el.tagName === "VIDEO");
    if (v) {
      const r = v.getBoundingClientRect();
      if (r.width < MIN_W || r.height < MIN_H) return;
      if (disabled === null) {
        try { disabled = (await chrome.runtime.sendMessage({ type: "media" }))?.disabled ?? false; } catch { disabled = false; }
      }
      if (!disabled) show(v);
    } else if (video) { leftAt = now; scheduleHide(); }
  }, { passive: true });
  document.addEventListener("click", (e) => { if (open && host && !e.composedPath().includes(host)) setOpen(false); }, true);
  chrome.storage.onChanged.addListener((c) => { if (c.disabledSites) disabled = null; });
})();
