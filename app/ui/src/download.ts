// The per-download window, like IDM's:
//   download.html?confirm=<token>  "New download": a file caught from the
//                                  browser, waiting for Start / Later / Cancel
//   download.html?id=<id>          live progress, then "Download complete"

import "./styles.css";
import "./download.css";
import { invoke, listen, currentWindow, LogicalSize, $ } from "./api";
import type { Item, Incoming, Header, MediaInfo, TorrentInfo, AddRequest, ProbeInfo, Settings, Quality } from "./api";
import { icon, CATS, catOf, catLabel, catDir, bytes, speed, dur, when, esc, host, catInfo, segBar } from "./util";

const win = currentWindow();

// 小窗顶部拖动条同样改成自绘（理由见 main.ts）：tauri 的 data-tauri-drag-region
// 在窗口刚建好时会让窗口跳到鼠标处。
for (const el of document.querySelectorAll<HTMLElement>("[data-tauri-drag-region]")) {
  el.removeAttribute("data-tauri-drag-region");
  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest("button, input, select, textarea, a, label, [role='button']")) return;
    e.stopPropagation();
    e.preventDefault();
    invoke("start_window_drag").catch(() => {});
  });
}


const glyph = (cat: string, _name = "") => `<span class="glyph">${icon(catInfo(cat).icon)}</span>`;
// Download windows show the full date for anything older than an hour.
const whenFull = (ms: number | null) => {
  if (!ms) return "";
  return Date.now() - ms < 3600_000 ? when(ms) : new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
};

const view = $("view");

// The window grows and shrinks to fit what it shows.
// 拖动窗口时不再改尺寸：setSize 会打断 macOS 的原生拖动，
// 窗口会先跳回原来的位置、再重新跟上鼠标（用户 2026-11-18 报的“回一跳”）。
let dragging = false;
let dragTimer: number | undefined;
const fit = () => {
  if (!win || !LogicalSize || dragging) return;
  // The card plus the 16px transparent margin on each side (for its shadow).
  const root = $("root");
  const h = Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight)) + 32;
  // A resize that fails (or lands before the layout settles) must not leave the buttons cut off.
  Promise.resolve(win.setSize(new LogicalSize(552, Math.min(780, h)))).catch(() => setTimeout(fit, 400));
};
// 标题栏按下 = 开始拖动窗口；抬起后再补一次尺寸自适应。
document.querySelector(".w-bar")?.addEventListener("mousedown", (e) => {
  if ((e.target as HTMLElement).closest(".w-btn")) return;
  dragging = true;
  clearTimeout(dragTimer);
  // 原生拖动时网页收不到 mouseup，用超时兜底解除。
  dragTimer = window.setTimeout(() => { dragging = false; fit(); }, 3000);
});
window.addEventListener("mouseup", () => {
  if (!dragging) return;
  dragging = false;
  clearTimeout(dragTimer);
  window.setTimeout(fit, 150);
});
new ResizeObserver(fit).observe($("root"));
// Again once the page and fonts have settled; some screens report their size late.
window.addEventListener("load", () => [100, 400, 1200].forEach((t) => setTimeout(fit, t)));
const setTitle = (t: string) => { $("w-title").textContent = t; document.title = t; win?.setTitle(t); };

$("w-min").onclick = () => win?.minimize();
$("w-close").onclick = () => (win ? win.close() : window.close());
document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("w-close").click(); });
document.addEventListener("contextmenu", (e) => { if (!(e.target as HTMLElement & HTMLInputElement).closest<HTMLElement>("input")) e.preventDefault(); });

const params = new URLSearchParams(location.search);

// Adds the download, or shows why it couldn't be added above the buttons
// (a failed click must never just do nothing). Returns its id, or null.

async function addDownload(req: AddRequest): Promise<number | null> {
  view.querySelector<HTMLElement>(".add-err")?.remove();
  try {
    return await invoke("add_download", { req });
  } catch (e) {
    view.querySelector<HTMLElement>(".d-foot")?.insertAdjacentHTML("beforebegin", `<p class="err add-err">无法添加下载：${esc(String(e))}</p>`);
    return null;
  }
}

// ---------- New download (caught from the browser) ----------
async function confirmView(token: number) {
  setTitle("新建下载");
  const inc = await invoke("confirm_info", { token });
  if (!inc) { view.innerHTML = `<p class="muted">此下载已不可用。</p>`; return; }
  const { settings } = await invoke("get_state");
  const headers: Header[] = [];
  if (inc.cookies) headers.push(["Cookie", inc.cookies]);
  if (inc.referrer) headers.push(["Referer", inc.referrer]);
  if (inc.userAgent) headers.push(["User-Agent", inc.userAgent]);
  let dir = settings.downloadDir, dirTouched = false, info: ProbeInfo | null = null;
  if (await invoke("is_media_url", { url: inc.url })) return mediaView(token, inc, settings, headers);
  if (await invoke("is_torrent_url", { url: inc.url, filename: inc.filename || null })) return torrentView(token, inc, settings, headers);

  const dirFor = (cat: string) => catDir(settings, cat);
  view.innerHTML = `
    <div class="d-head"><span id="c-tile">${glyph("其他")}</span><div class="d-name"><input id="c-name" spellcheck="false" placeholder="正在获取文件信息…"><div class="d-sub"><span class="st">${esc(host(inc.url))}</span></div></div></div>
    <div class="kv">
      <span class="k">地址</span><span class="v"><span title="${esc(inc.url)}">${esc(inc.url)}</span></span>
      <span class="k">大小</span><span class="v" id="c-size"><span class="spinner"></span><span class="muted">检查中…</span></span>
      <span class="k">分类</span><span class="v"><select id="c-cat">${Object.keys(CATS).map((c) => `<option value="${c}">${catLabel(c)}</option>`).join("")}</select></span>
      <span class="k">保存到</span><span class="v"><span class="path" id="c-dir" title=""></span><button class="btn sm" id="c-browse">更改</button></span>
      <span class="k">镜像地址</span><span class="v"><input id="c-mirrors" spellcheck="false" title="同一文件的其他下载地址。所有地址共用文件分片，某个地址失败会自动跳过。" placeholder="可选：同一文件的其他链接"></span>
      <span class="k">SHA-256</span><span class="v"><input id="c-sum" spellcheck="false" placeholder="可选：粘贴校验值核对文件"></span>
    </div>
    <div class="d-foot">
      <button class="btn" id="c-later">稍后下载</button>
      <span class="grow"></span>
      <button class="btn" id="c-cancel">取消</button>
      <button class="btn primary" id="c-start" disabled>开始下载</button>
    </div>`;
  const setDir = (d: string) => { dir = d; $("c-dir").textContent = d; $("c-dir").title = d; };
  setDir(dir);
  $("c-start").focus();

  try {
    info = await invoke("probe_url", { url: inc.url, headers });
    const suggested = /\.[a-z0-9]{2,5}$/i.test(inc.filename || "") ? inc.filename!.split(/[\\/]/).pop() : "";
    const name = suggested || info.filename;
    const category = suggested ? catOf(name, settings.categories) : info.category;
    $("c-name").value = name;
    $("c-cat").value = category;
    $("c-tile").innerHTML = glyph(category, name);
    setDir(suggested ? dirFor(category) : info.dir);
    $("c-size").innerHTML = `<span>${info.size != null ? bytes(info.size) : "未知大小"}</span><span class="muted">${info.resumable ? `可续传 · 最多 ${settings.connections} 个连接` : "不可续传 · 1 个连接"}</span>`;
    $("c-start").disabled = false;
  } catch (e) {
    let fallback = (inc.filename || "").split(/[\\/]/).pop() || "";
    if (!fallback) {
      try { fallback = decodeURIComponent(new URL(inc.url).pathname.split("/").filter(Boolean).pop() || ""); } catch {}
    }
    fallback = fallback || "download";
    $("c-name").value = fallback;
    const category = catOf(fallback, settings.categories);
    $("c-cat").value = category;
    $("c-tile").innerHTML = glyph(category, fallback);
    setDir(dirFor(category));
    $("c-size").innerHTML = `<span>未知大小</span><span class="err">无法检查该文件：${esc(String(e))}</span>`;
    $("c-start").disabled = false;
  }
  styledSelect($("c-cat") as HTMLSelectElement);
  $("c-cat").onchange = () => { $("c-tile").innerHTML = glyph($("c-cat").value, $("c-name").value); if (!dirTouched) setDir(dirFor($("c-cat").value)); };
  $("c-browse").onclick = async () => { const d = await invoke("pick_folder", { start: dir }); if (d) { setDir(d); dirTouched = true; } };
  $("c-sum").addEventListener("input", () => $("c-sum").classList.remove("bad"));
  $("c-mirrors").addEventListener("input", () => $("c-mirrors").classList.remove("bad"));
  $("c-cancel").onclick = () => { invoke("forget_confirm", { token }); $("w-close").click(); };
  const add = async (start: boolean) => {
    const filename = $("c-name").value.trim();
    if (!filename) return;
    const sum = $("c-sum").value.trim().toLowerCase();
    if (sum && !/^[a-f0-9]{64}$/.test(sum)) { $("c-sum").classList.add("bad"); $("c-sum").title = "SHA-256 是 64 位字母和数字"; $("c-sum").focus(); return; }
    const mirrors = $("c-mirrors").value.split(/[\s,]+/).filter(Boolean);
    if (mirrors.some((m) => !/^https?:\/\/\S+$/i.test(m))) { $("c-mirrors").classList.add("bad"); $("c-mirrors").title = "镜像地址需要是 http(s) 链接，用空格或逗号分隔"; $("c-mirrors").focus(); return; }
    const id = await addDownload({ url: inc.url, filename, dir, headers, start, window: win?.label, checksum: sum || null, mirrors });
    if (id == null) return;
    invoke("forget_confirm", { token });
    if (!start) { $("w-close").click(); return; }
    history.replaceState(null, "", `?id=${id}`);
    progressView(id);
  };
  $("c-later").onclick = () => add(false);
  $("c-start").onclick = () => add(true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("c-start").disabled && !(e.target as HTMLElement & HTMLInputElement).matches("select")) { e.preventDefault(); $("c-start").click(); } });
}

// ---------- New download from a video site (YouTube and others) ----------
// These go through yt-dlp: the page is probed for its qualities, and the
// chosen one becomes the download's format.
const safeName = (s: string) => s.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "").slice(0, 150) || "video";
async function mediaView(token: number, inc: Incoming, settings: Settings, headers: Header[]) {
  let dir = settings.downloadDir, dirTouched = false, info: MediaInfo | null = null;
  const dirFor = (cat: string) => catDir(settings, cat);
  view.innerHTML = `
    <div class="d-head"><span id="c-tile">${glyph("视频")}</span><div class="d-name"><input id="c-name" spellcheck="false" placeholder="正在获取视频信息…"><div class="d-sub"><span class="st">${esc(host(inc.url))}</span></div></div></div>
    <div class="kv">
      <span class="k">地址</span><span class="v"><span title="${esc(inc.url)}">${esc(inc.url)}</span></span>
      <span class="k">画质</span><span class="v" id="c-q"><span class="spinner"></span><span class="muted" id="c-status">正在获取视频信息…</span></span>
      <span class="k">保存到</span><span class="v"><span class="path" id="c-dir" title=""></span><button class="btn sm" id="c-browse">更改</button></span>
    </div>
    <div class="d-foot">
      <button class="btn" id="c-later" disabled>稍后下载</button>
      <span class="grow"></span>
      <button class="btn" id="c-cancel">取消</button>
      <button class="btn primary" id="c-start" disabled>开始下载</button>
    </div>`;
  const setDir = (d: string) => { dir = d; $("c-dir").textContent = d; $("c-dir").title = d; };
  setDir(dirFor("视频"));
  // Say what is actually happening, with the seconds so far: fetching the
  // video tools the first time, otherwise waiting on the site.
  const site = host(inc.url).replace(/^www\./, "");
  const started = Date.now();
  const status = setInterval(async () => {
    const el = document.getElementById("c-status");
    if (!el) return;
    const note = await invoke("probe_note").catch(() => null);
    const s = Math.round((Date.now() - started) / 1000);
    el.textContent = note ? `${note.replace(" · ", "… ")}${note.includes("%") ? "" : "…"}`
      : s < 3 ? "正在获取视频信息…" : `正在向 ${site} 询问视频信息… ${s} 秒`;
  }, 500);
  const quality = (): Quality => info!.qualities[Number($("c-qs").value) || 0];
  const applyQuality = () => {
    const q = quality(), cat = q.ext === "mp4" || q.ext === "webm" ? "视频" : "音乐";
    $("c-name").value = $("c-name").value.replace(/\.[a-z0-9]{2,4}$/i, "") + `.${q.ext}`;
    $("c-tile").innerHTML = glyph(cat, $("c-name").value);
    if (!dirTouched) setDir(dirFor(cat));
  };
  try {
    // The extension may have read the qualities from the page already: then
    // there is nothing to wait for.
    const known = inc.qualities?.length ? inc.qualities : null;
    info = known
      ? { title: (inc.filename || "video").replace(/\.[a-z0-9]{2,4}$/i, ""), site: "", duration: null, qualities: known }
      : await invoke("probe_media", { url: inc.url, headers });
    // A stream's own title is just its playlist's name ("index", "master"),
    // so use the page's title that came with it from the browser.
    const stream = /\.(m3u8|mpd)(?:$|[?#])/i.test(inc.url);
    const title = stream && inc.filename ? inc.filename.replace(/\.[a-z0-9]{2,4}$/i, "") : info.title;
    $("c-name").value = `${safeName(title)}.${info.qualities[0].ext}`;
    $("c-q").innerHTML = `<select id="c-qs">${info.qualities.map((q, i) => `<option value="${i}">${esc(q.label)}${q.size ? ` · ${bytes(q.size)}` : ""}</option>`).join("")}</select>`;
    // Default to the best quality up to 1080p: 4K files are huge, and
    // they're one click away.
    const preferred = known && inc.pick != null ? inc.pick : info.qualities.findIndex((q) => /^\d+p/.test(q.label) && parseInt(q.label) <= 1080 && !/HDR/.test(q.label));
    $("c-qs").value = String(Math.max(0, preferred));
    $("c-qs").onchange = applyQuality;
    styledSelect($("c-qs") as HTMLSelectElement);
    applyQuality();
    $("c-start").disabled = $("c-later").disabled = false;
    $("c-start").focus();
  } catch (e) {
    $("c-name").value = "";
    $("c-q").innerHTML = `<span class="err">${esc(String(e))}</span>`;
  } finally {
    clearInterval(status);
  }
  $("c-browse").onclick = async () => { const d = await invoke("pick_folder", { start: dir }); if (d) { setDir(d); dirTouched = true; } };
  $("c-cancel").onclick = () => { invoke("forget_confirm", { token }); $("w-close").click(); };
  const add = async (start: boolean) => {
    const filename = safeName($("c-name").value);
    if (!filename || !info) return;
    const q = quality();
    const id = await addDownload({ url: inc.url, filename, dir, headers, start, window: win?.label, format: q.format, size: q.size ?? null });
    if (id == null) return;
    invoke("forget_confirm", { token });
    if (!start) { $("w-close").click(); return; }
    history.replaceState(null, "", `?id=${id}`);
    progressView(id);
  };
  $("c-later").onclick = () => add(false);
  $("c-start").onclick = () => add(true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && !$("c-start").disabled && !(e.target as HTMLElement & HTMLInputElement).matches("select")) { e.preventDefault(); $("c-start").click(); } });
}

// ---------- New download from a torrent or magnet link ----------
// The torrent is read for its files; the user picks which to download.
async function torrentView(token: number, inc: Incoming, settings: Settings, headers: Header[]) {
  let dir = settings.downloadDir, info: TorrentInfo | null = null;
  const magnet = inc.url.startsWith("magnet:");
  view.innerHTML = `
    <div class="d-head">${glyph("压缩文件")}<div class="d-name"><input id="c-name" spellcheck="false" placeholder="${magnet ? "正在向节点询问信息…" : "正在读取种子…"}" readonly><div class="d-sub"><span class="st">${magnet ? "Magnet 链接" : "种子文件"}</span></div></div></div>
    <div class="t-files" id="t-files"><div class="t-wait"><span class="spinner"></span><span class="muted">${magnet ? "正在寻找分享该资源的节点，可能需要几秒钟。" : "正在读取文件列表…"}</span></div></div>
    <div class="kv">
      <span class="k">已选</span><span class="v" id="t-sel">—</span>
      <span class="k">保存到</span><span class="v"><span class="path" id="c-dir" title=""></span><button class="btn sm" id="c-browse">更改</button></span>
    </div>
    <div class="d-foot">
      <button class="btn" id="c-later" disabled>稍后下载</button>
      <span class="grow"></span>
      <button class="btn" id="c-cancel">取消</button>
      <button class="btn primary" id="c-start" disabled>开始下载</button>
    </div>`;
  const setDir = (d: string) => { dir = d; $("c-dir").textContent = d; $("c-dir").title = d; };
  setDir(dir);
  const chosen = (): number[] => [...view.querySelectorAll<HTMLInputElement>(".t-file input[data-i]:checked")].map((c) => Number(c.dataset.i));
  const update = () => {
    const sel = chosen(), size = sel.reduce((a, i) => a + info!.files[i].size, 0);
    $("t-sel").textContent = `已选 ${sel.length}/${info!.files.length} 个文件 · ${bytes(size)}`;
    $("c-start").disabled = $("c-later").disabled = sel.length === 0;
    const all = $("t-all"); if (all) all.checked = sel.length === info!.files.length;
  };
  try {
    info = await invoke("probe_torrent", { url: inc.url, headers });
    $("c-name").value = info.name;
    const many = info.files.length > 1;
    $("t-files").innerHTML = (many ? `<label class="t-file t-allrow"><input type="checkbox" id="t-all" checked><span>全部文件</span><span class="muted">${bytes(info.size)}</span></label>` : "") +
      info.files.map((f, i) => `<label class="t-file"><input type="checkbox" data-i="${i}" checked><span title="${esc(f.path)}">${esc(f.path)}</span><span class="muted">${bytes(f.size)}</span></label>`).join("");
    $("t-files").addEventListener("change", (e) => {
      if ((e.target as HTMLElement & HTMLInputElement).id === "t-all") view.querySelectorAll<HTMLInputElement>(".t-file input[data-i]").forEach((c) => (c.checked = (e.target as HTMLElement & HTMLInputElement).checked));
      update();
    });
    update();
    $("c-start").focus();
  } catch (e) {
    $("t-files").innerHTML = `<div class="t-wait"><span class="err">${esc(String(e))}</span></div>`;
  }
  $("c-browse").onclick = async () => { const d = await invoke("pick_folder", { start: dir }); if (d) setDir(d); };
  $("c-cancel").onclick = () => { invoke("forget_confirm", { token }); $("w-close").click(); };
  const add = async (start: boolean) => {
    if (!info) return;
    const sel = chosen();
    if (!sel.length) return;
    const files = sel.length === info.files.length ? [] : sel;
    const size = sel.reduce((a, i) => a + info!.files[i].size, 0);
    const id = await addDownload({ url: inc.url, filename: info.name, dir, headers, start, window: win?.label, size, torrentFiles: files });
    if (id == null) return;
    invoke("forget_confirm", { token });
    if (!start) { $("w-close").click(); return; }
    history.replaceState(null, "", `?id=${id}`);
    progressView(id);
  };
  $("c-later").onclick = () => add(false);
  $("c-start").onclick = () => add(true);
}

// ---------- progress / complete ----------
let current: Item | null = null, details = false, armedTimer = 0, unlisten: (() => void) | null = null;
async function progressView(id: number) {
  current = await invoke("get_item", { id });
  render();
  unlisten?.();
  unlisten = await listen("downloads", (e) => {
    const it = e.payload.find((i) => i.id === id);
    if (!it) { $("w-close").click(); return; }
    current = it;
    render();
  });
}

let layout = "";
function render() {
  const it = current;
  if (!it) return;
  const cat = it.category || catOf(it.filename);
  const pct = it.size ? Math.min(100, (it.downloaded / it.size) * 100) : it.status === "completed" ? 100 : 0;
  const eta = it.speed > 0 && it.size ? (it.size - it.downloaded) / it.speed : Infinity;

  // One card for every state; only the status line, bar colour, stats and
  // buttons change, so finishing a download feels like the same window.
  const state = it.status === "completed" ? "done" : it.status === "error" ? "error" : it.status === "downloading" ? "run" : "paused";
  const paused = state === "paused";
  const torrent = Array.isArray(it.torrentFiles);
  const media = !!it.format || torrent;
  const showDetails = details && !media && (state === "run" || state === "paused");
  const key = `${state}:${showDetails}`;
  if (layout !== key) {
    layout = key;
    const buttons = {
      run: `<button class="btn" data-a="cancel">取消</button><button class="btn" data-a="pause">暂停</button>`,
      paused: `<button class="btn" data-a="cancel">取消</button><button class="btn primary" data-a="resume">继续</button>`,
      done: `<button class="btn" data-a="folder">在文件夹中显示</button><button class="btn" data-a="close">关闭</button><button class="btn primary" data-a="open">打开</button>`,
      error: `<button class="btn" data-a="close">关闭</button><button class="btn primary" data-a="resume">重试</button>`,
    }[state];
    view.innerHTML = `
      <div class="d-head">${glyph(cat, it.filename)}<div class="d-name"><b title="${esc(it.filename)}">${esc(it.filename)}</b><div class="d-sub" id="p-sub"></div></div></div>
      <div class="p-top"><span id="p-left"></span><span class="p-pct" id="p-pct"></span></div>
      <div class="segbar" id="p-bar"></div>
      <div class="p-meta" id="p-right"></div>
      <div class="kv" id="p-kv"></div>
      ${showDetails ? `<div class="conn"><div class="cscroll"><table class="ctable"><thead><tr><th>分段</th><th>大小</th><th>已接收</th><th>状态</th></tr></thead><tbody id="p-rows"></tbody></table></div></div>` : ""}
      <div class="d-foot">
        ${!media && (state === "run" || state === "paused") ? `<button class="ghost-btn" data-a="details">${icon(showDetails ? "chevUp" : "chevDown")}${showDetails ? "收起详情" : "展开详情"}</button>` : ""}
        <span class="grow"></span>${buttons}
      </div>`;
  }

  const dir = it.path.replace(/[\\/][^\\/]*$/, "");
  // Every byte is in but the file is still being put together or checked.
  const finishing = state === "run" && !!it.size && it.downloaded >= it.size;
  const status = {
    run: [it.note || (finishing ? "即将完成…" : media ? (it.downloaded ? "下载中" : "正在启动…") : it.connections ? "下载中" : "连接中…"), "var(--accent)"],
    paused: [it.status === "queued" ? "排队等待中" : "已暂停", "var(--amber)"],
    done: ["已完成", "var(--green)"],
    error: [it.error || "下载失败", "var(--red)"],
  }[state];
  setTitle(state === "done" ? "下载完成" : state === "error" ? "下载失败" : `${Math.floor(pct)}% · ${it.filename}`);
  $("p-sub").innerHTML = `<span class="st ${state === "error" ? "err" : ""}" title="${esc(status[0])}">${esc(status[0])}</span><span class="from">来自 ${esc(host(it.url))}</span>`;
  $("p-pct").textContent = it.size || state === "done" ? `${Math.floor(pct)}%` : "";
  // Still preparing (fetching the video tools): no numbers to show yet.
  const preparing = state === "run" && !!it.note && !it.downloaded;
  $("p-left").textContent = preparing ? "" : state === "done" ? bytes(it.size) : it.size ? `${bytes(it.downloaded)} / ${bytes(it.size)}` : bytes(it.downloaded);
  const conns = it.connections ? `${it.connections} 个连接` : "";
  $("p-right").textContent = state === "run" && !finishing && !preparing ? [speed(it.speed), `剩余 ${dur(eta)}`, conns].filter(Boolean).join("   ·   ")
    : state === "done" ? `完成于 ${whenFull(it.completedAt)}` : "";
  const bar = $("p-bar");
  bar.className = `segbar ${state} ${!it.size && state === "run" ? "indet" : ""}`;
  segBar(bar, null, undefined, pct);
  const row = (k: string, v: string, cls = "") => `<span class="k">${k}</span><span class="v"><span class="${cls}" title="${esc(v)}">${esc(v)}</span></span>`;
  const kv = row("位置", dir, "path") +
    (state === "done" ? "" : torrent ? row("文件", it.torrentFiles!.length ? `已选 ${it.torrentFiles!.length} 个` : "全部") : media ? row("画质", qualityLabel(it.format)) : row("续传", it.resumable ? "支持" : "服务器不支持")) +
    row("地址", it.url);
  if ($("p-kv").innerHTML !== kv) $("p-kv").innerHTML = kv;

  if (showDetails) {
    const segs = (it.segments || []).filter(([s, , e]) => e > s);
    $("p-rows").innerHTML = segs.map(([s, p, e], n) => {
      const done = p >= e;
      return `<tr class="${done ? "done" : ""}"><td>${n + 1}</td><td>${bytes(e - s)}</td><td>${Math.floor(((p - s) / Math.max(1, e - s)) * 100)}%</td><td>${done ? "完成" : paused ? "已暂停" : "接收中"}</td></tr>`;
    }).join("") || `<tr><td colspan="4" class="muted">下载开始后，分段会显示在这里。</td></tr>`;
  }
}

function qualityLabel(format: string | null) {
  const h = /height=(\d+)/.exec(format || "");
  return h ? `${h[1]}p` : /^ba/.test(format || "") ? "仅音频" : /^hls/.test(format || "") ? "浏览器中选择" : "最高可用";
}

view.addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement & HTMLInputElement).closest<HTMLElement>("[data-a]");
  if (!b || !current) return;
  const id = current.id;
  switch (b.dataset.a) {
    case "details": details = !details; render(); break;
    case "pause": invoke("pause", { ids: [id] }); break;
    case "resume": layout = ""; invoke("resume", { ids: [id] }); break;
    case "open":
      invoke("open_file", { id });
      setTimeout(() => $("w-close").click(), 150);
      break;
    case "folder":
      // 打开所在文件夹后，这个下载框就没用了，跟「打开」一样自动关掉（用户 2026-11-18 报的）。
      // 先发出命令、稍等一拍再关，免得 webview 先死掉把请求掐了。
      invoke("open_folder", { id });
      setTimeout(() => $("w-close").click(), 150);
      break;
    case "close": $("w-close").click(); break;
    case "cancel":
      // Ask twice instead of a second dialog: the button arms for 3 s.
      if (!b.classList.contains("armed")) {
        b.classList.add("armed"); b.textContent = "确认取消下载？";
        clearTimeout(armedTimer);
        armedTimer = window.setTimeout(() => { b.classList.remove("armed"); b.textContent = "取消"; }, 3000);
      } else {
        await invoke("remove", { ids: [id], deleteFiles: false });
        $("w-close").click();
      }
      break;
  }
});

// Theme: the saved choice, and any change made in Settings while open.
invoke("get_state").then((s) => window.setTheme(s.settings.theme)).catch(() => {});
listen("settings", (e) => window.setTheme(e.payload.theme));

if (params.has("confirm")) confirmView(Number(params.get("confirm")));
else if (params.has("id")) progressView(Number(params.get("id")));

// The system dropdown is a plain white list on Windows. This keeps the
// <select> as the value holder but shows the choices in the app's own menu.
const nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!;
function styledSelect(sel: HTMLSelectElement) {
  if (sel.dataset.styled) return;
  sel.dataset.styled = "1";
  sel.hidden = true;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "dd";
  btn.id = `${sel.id}-btn`;
  sel.after(btn);
  const label = () => { btn.innerHTML = `<span>${esc(sel.selectedOptions[0]?.text || "")}</span>${icon("chevron")}`; };
  // Keep the button in step when code sets the value.
  Object.defineProperty(sel, "value", {
    get: () => nativeValue.get!.call(sel),
    set: (v) => { nativeValue.set!.call(sel, v); label(); },
  });
  label();
  btn.onclick = (e) => {
    e.stopPropagation();
    document.querySelector(".dd-menu")?.remove();
    const menu = document.createElement("div");
    menu.className = "menu dd-menu";
    menu.innerHTML = [...sel.options].map((o, i) =>
      `<button type="button" data-i="${i}" class="${i === sel.selectedIndex ? "on" : ""}">${esc(o.text)}</button>`).join("");
    document.body.append(menu);
    const r = btn.getBoundingClientRect();
    menu.style.minWidth = `${r.width}px`;
    menu.style.left = `${Math.min(r.left, innerWidth - menu.offsetWidth - 8)}px`;
    // Open downward if it fits, else upward; scroll if neither does.
    const below = innerHeight - r.bottom - 8, above = r.top - 8;
    const down = menu.offsetHeight <= below || below >= above;
    menu.style.maxHeight = `${down ? below : above}px`;
    menu.style.top = down ? `${r.bottom + 4}px` : `${r.top - 4 - Math.min(menu.offsetHeight, above)}px`;
    (menu.querySelector(".on") as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
    const close = () => { menu.remove(); document.removeEventListener("click", close); };
    menu.onclick = (ev) => {
      const b = (ev.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (!b) return;
      sel.selectedIndex = Number(b.dataset.i);
      label();
      sel.dispatchEvent(new Event("change"));
      close();
    };
    setTimeout(() => document.addEventListener("click", close));
  };
}
