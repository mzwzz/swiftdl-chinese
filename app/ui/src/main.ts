// SwiftDL main window. Talks to the Rust backend through api.ts; opened
// in a normal browser, mock.ts stands in for the backend.

import "./styles.css";
import { invoke, listen, $ } from "./api";
import type { Item, Settings, IntegrationStatus, BrowserStatus, Incoming, ProbeInfo, Header, Status, Commands, PhoneLink } from "./api";
import { icon, CATS, catOf, catDir, catLabel, parts, bytes, speed, dur, when, esc, host, segBar, defaultCategories, isAbsolute } from "./util";
import type { Category } from "./util";

const target = (e: Event) => e.target as HTMLElement;

const hydrate = () => document.querySelectorAll<HTMLElement>("i[data-icon]").forEach((el) => {
  const tpl = document.createElement("template");
  tpl.innerHTML = icon(el.dataset.icon || "file");
  const svg = tpl.content.firstElementChild as SVGElement;
  if (el.className) svg.classList.add(...el.className.split(" "));
  el.replaceWith(svg);
});

const cat = (it: { category: string }) => CATS[it.category] || CATS["其他"];
const typeIcon = (name: string) => `<span class="ni-type" style="--c:${(CATS[name] || CATS["其他"]).color}">${icon((CATS[name] || CATS["其他"]).icon)}</span>`;
const ftile = (it: { category: string }, lg = false) => `<div class="ftile ${lg ? "lg" : ""}" style="--c:${cat(it).color}">${icon(cat(it).icon)}</div>`;

// Status glyph: a progress ring that fills clockwise while downloading
// (pause bars inside when paused), a dotted ring when queued, and filled
// badges for done and failed.
type StatusLike = { status: Status; size: number | null; downloaded: number };
function statusIcon(it: StatusLike) {
  const s = it.status;
  if (s === "completed") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="var(--green)"/><path d="m5.1 8.2 2 2 3.8-4" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (s === "error") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="var(--red)"/><path d="M8 4.6v4.2" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.2" r="1" fill="#fff"/></svg>`;
  if (s === "queued") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.4" fill="none" stroke="var(--faint)" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="0.1 3.25"/></svg>`;
  const color = s === "paused" ? "var(--amber)" : "var(--accent)";
  const r = 6.4, c = 2 * Math.PI * r, p = Math.max(0.03, Math.min(1, pct(it) / 100));
  const inner = s === "paused"
    ? `<path d="M6.6 6v4M9.4 6v4" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`
    : `<path d="M8 5.4v4.6M6.1 8.3 8 10.2l1.9-1.9" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--track)" stroke-width="1.7"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="${(c * p).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/>${inner}</svg>`;
}

const pct = (it: StatusLike) => (it.size ? Math.min(100, (it.downloaded / it.size) * 100) : it.status === "completed" ? 100 : 0);
const eta = (it: Item) => (it.speed > 0 && it.size ? (it.size - it.downloaded) / it.speed : Infinity);
// Place in the waiting line (1 = next).
const queuePos = (it: Item) => state.items.filter((i) => i.status === "queued").findIndex((i) => i.id === it.id) + 1;
const isActive = (it: Item) => it.status === "downloading" || it.status === "queued";
const ext = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name || "") || [])[1]?.toUpperCase() || "";
const STATUS: Record<Status, string> = { downloading: "下载中", queued: "排队中", paused: "已暂停", completed: "已完成", error: "失败" };

// ---------- state ----------
const HISTORY = 120;
const LIMITS = [0, 256, 1024, 5120, 10240];
interface State {
  version: string;
  items: Item[]; settings: Settings | null; view: string; search: string; selected: number | null; picked: Set<number>; pending: Incoming[];
  speedHist: Map<number, number[]>; totalHist: number[]; typesOpen: boolean; integration: IntegrationStatus | null;
}
const state: State = {
  version: "",
  items: [], settings: null, view: "all", search: "", selected: null, picked: new Set<number>(), pending: [],
  speedHist: new Map(), totalHist: [], typesOpen: true, integration: null,
};
const missingIds = new Set<number>();
let missingFetchTimer: number | null = null;

const settings = (): Settings => state.settings as Settings;
interface View { name: string; icon: string; test: (i: Item) => boolean }
const VIEWS: Record<string, View> = {
  all: { name: "全部下载", icon: "inbox", test: () => true },
  // 进行中只算真正在跑的（下载中 + 排队中）；暂停的单独归到「已暂停」，
  // 否则同一个下载会同时出现在两个分类里（用户 2026-11-23 要求加「已暂停」）。
  active: { name: "进行中", icon: "arrowDown", test: (i) => isActive(i) },
  paused: { name: "已暂停", icon: "pause", test: (i) => i.status === "paused" },
  completed: { name: "已完成", icon: "doneCircle", test: (i) => i.status === "completed" },
  failed: { name: "失败", icon: "alert", test: (i) => i.status === "error" },
};
const byId = (id: number | null) => state.items.find((i) => i.id === id);
function visible() {
  const v = VIEWS[state.view];
  const q = state.search.trim().toLowerCase();
  return state.items.filter((it) => (v ? v.test(it) : it.category === state.view) &&
    (!q || it.filename.toLowerCase().includes(q) || it.url.toLowerCase().includes(q)));
}
const GROUPS: [Status, string][] = [
  ["downloading", "下载中"], ["queued", "排队中"], ["paused", "已暂停"], ["error", "失败"], ["completed", "已完成"],
];
function grouped(list: Item[]) {
  const sort = settings()?.listSortBy || "date";
  return GROUPS.map(([s, title]) => {
    const items = list.filter((i) => i.status === s);
    if (s === "queued") {
      // Waiting downloads are listed in the order they will start.
      const queue = new Map(state.items.map((i, n) => [i.id, n]));
      items.sort((a, b) => (queue.get(a.id) || 0) - (queue.get(b.id) || 0));
    } else {
      items.sort((a, b) => {
        if (sort === "name") {
          const d = a.filename.localeCompare(b.filename, undefined, { sensitivity: "base" });
          if (d) return d;
        } else if (sort === "size") {
          const sa = a.size ?? -1, sb = b.size ?? -1;
          const d = sb - sa;
          if (d) return d;
        } else {
          const ca = (s === "completed" ? (a.completedAt || a.addedAt) : a.addedAt);
          const cb = (s === "completed" ? (b.completedAt || b.addedAt) : b.addedAt);
          const d = cb - ca;
          if (d) return d;
        }
        const d2 = b.addedAt - a.addedAt;
        return d2 || a.id - b.id;
      });
    }
    return { s, title, items };
  }).filter((g) => g.items.length);
}
const orderIds = () => grouped(visible()).flatMap((g) => g.items.map((i) => i.id));

function scheduleRefreshMissing() {
  if (missingFetchTimer != null) window.clearTimeout(missingFetchTimer);
  missingFetchTimer = window.setTimeout(() => { void refreshMissing(); }, 200);
}

async function refreshMissing() {
  try {
    const ids = visible().filter((i) => i.status === "completed").map((i) => i.id);
    if (!ids.length) {
      if (missingIds.size) {
        const prev = new Set(missingIds);
        missingIds.clear();
        for (const id of prev) {
          const el = rowEls.get(id);
          const it = byId(id);
          if (el && it) updateRow(el, it);
        }
      }
      return;
    }
    const existing = await invoke("check_files_exists", { ids });
    const existingSet = new Set(existing);
    const nowMissing = ids.filter((id) => !existingSet.has(id));
    const oldMissing = new Set(missingIds);
    for (const id of existing) if (missingIds.has(id)) missingIds.delete(id);
    for (const id of nowMissing) missingIds.add(id);
    const added = nowMissing.filter((id) => !oldMissing.has(id));
    const removed = [...oldMissing].filter((id) => !missingIds.has(id) && ids.includes(id));
    const changed = [...new Set([...added, ...removed])];
    if (changed.length) {
      for (const id of changed) {
        const el = rowEls.get(id);
        const it = byId(id);
        if (el && it) updateRow(el, it);
      }
    }
  } catch {
    // silent drop
  }
}




// ---------- charts ----------
function areaChart(canvas: HTMLCanvasElement, data: number[], { grid = false, fill = true } = {}) {
  const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim();
  const line = css.getPropertyValue("--border").trim();
  const faint = css.getPropertyValue("--faint").trim();
  const max = Math.max(1, ...data) * 1.2;
  // With a scale, labels get their own margin on the right so the graph
  // never draws over them.
  const gutter = grid ? 58 : 0;
  const pw = w - gutter, top = grid ? 6 : 2, bottom = grid ? 6 : 2;
  const yOf = (v: number) => h - bottom - (v / max) * (h - top - bottom);
  if (grid) {
    ctx.lineWidth = 1;
    ctx.font = `500 10.5px ${css.getPropertyValue("--font")}`;
    ctx.textBaseline = "middle";
    const hasData = data.some((v) => v > 0);
    for (const frac of [1 / 1.2, 0.5 / 1.2, 0]) {
      const y = Math.round(yOf(max * frac)) + 0.5;
      ctx.strokeStyle = line;
      ctx.setLineDash(frac ? [3, 3] : []);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pw, y); ctx.stroke();
      ctx.fillStyle = faint;
      if (hasData || !frac) ctx.fillText(frac ? speed(max * frac) : "0", pw + 8, y);
    }
    ctx.setLineDash([]);
  }
  const n = HISTORY, span = Math.max(Math.min(data.length, n), 30) - 1;
  const pts = data.slice(-n).map((v, i, a): [number, number] => [pw - (a.length - 1 - i) * (pw / span), yOf(v)]);
  if (pts.length < 2) return;
  const path = new Path2D();
  pts.forEach(([x, y], i) => {
    if (!i) path.moveTo(x, y);
    else { const [px, py] = pts[i - 1], cx = (px + x) / 2; path.bezierCurveTo(cx, py, cx, y, x, y); }
  });
  const area = new Path2D(path);
  area.lineTo(pts[pts.length - 1][0], h - bottom); area.lineTo(pts[0][0], h - bottom); area.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, accent + "40"); g.addColorStop(1, accent + "00");
  if (fill) { ctx.fillStyle = g; ctx.fill(area); }
  ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke(path);
}

// ---------- sidebar ----------
function renderNav() {
  const count = (fn: (i: Item) => boolean) => state.items.filter(fn).length;
  const live = state.items.some((i) => i.status === "downloading");
  const item = (view: string, label: string, ic: string, n: number, extra = "") =>
    `<button class="nav-item ${state.view === view ? "on" : ""}" data-view="${view}"><span class="ni-icon">${ic}</span><span class="ni-label">${label}</span>${extra}<span class="ni-count">${n || ""}</span></button>`;
  let html = item("all", "全部下载", icon("inbox"), state.items.length) +
    item("active", "进行中", icon("arrowDown"), count(VIEWS.active.test), live ? '<span class="ni-live"></span>' : "") +
    // 常驻显示（没有暂停项时只显示空计数），位置固定，分类不会上下跳。
    item("paused", "已暂停", icon("pause"), count(VIEWS.paused.test)) +
    item("completed", "已完成", icon("doneCircle"), count(VIEWS.completed.test));
  const failed = count(VIEWS.failed.test);
  if (failed || state.view === "failed") html += item("failed", "失败", icon("alert"), failed);
  html += `<button class="nav-sec ${state.typesOpen ? "" : "closed"}" data-toggle="types">分类 ${icon("chevDown")}</button>`;
  if (state.typesOpen) for (const name of Object.keys(CATS)) html += item(name, catLabel(name), typeIcon(name), count((i) => i.category === name));
  if ($("nav").innerHTML !== html) $("nav").innerHTML = html;

  const active = state.items.filter((i) => i.status === "downloading");
  const queued = state.items.filter((i) => i.status === "queued").length;
  const total = active.reduce((s, i) => s + (i.speed || 0), 0);
  const [v, u] = total > 0 ? parts(total) : ["0", "B"];
  $("net-speed").textContent = v;
  $("net-unit").textContent = `${u}/s`;
  const left = active.reduce((s, i) => s + Math.max(0, (i.size || 0) - i.downloaded), 0);
  $("net-foot").textContent = active.length ? `${active.length} 个进行中${queued ? `，${queued} 个排队` : ""} · 剩余 ${bytes(left)}` : queued ? `${queued} 个排队` : "空闲";
  const lim = state.settings?.speedLimitKib || 0;
  $("limit-btn").textContent = lim ? `≤ ${bytes(lim * 1024)}/s` : "不限速";
  $("limit-btn").classList.toggle("on", !!lim);
  areaChart($("net-graph"), state.totalHist);
}

// ---------- header ----------
function renderHeader(list: Item[]) {
  const v = VIEWS[state.view];
  $("h-icon").innerHTML = v ? icon(v.icon) : typeIcon(state.view);
  $("h-name").textContent = v ? v.name : catLabel(state.view);
  $("h-count").textContent = list.length ? String(list.length) : "";
  $("btn-pause-all").hidden = !list.some(isActive);
  $("btn-resume-all").hidden = !list.some((i) => i.status === "paused" || i.status === "error");
  const sortEl = document.getElementById("sort-list") as HTMLElement | null;
  if (sortEl) {
    const cur = settings()?.listSortBy || "date";
    for (const b of sortEl.querySelectorAll<HTMLButtonElement>("[data-v]")) {
      const on = b.dataset.v === cur;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }
}

// ---------- list ----------
interface RowEl extends HTMLDivElement { _c: HTMLElement[]; _k: string[] }
const rowEls = new Map<number, RowEl>(), headEls = new Map<string, HTMLDivElement>();
function makeRow(id: number): RowEl {
  const el = document.createElement("div") as RowEl;
  el.className = "row"; el.dataset.id = String(id);
  el.innerHTML = `<span class="r-status"></span><div class="r-main"></div><div class="r-meta"></div>`;
  el._c = [...el.children] as HTMLElement[]; el._k = [];
  return el;
}
function set(el: RowEl, i: number, html: string) { if (el._k[i] !== html) { el._k[i] = html; el._c[i].innerHTML = html; } }
function meta(it: Item) {
  const p = Math.floor(pct(it));
  const mini = (cls: string) => `<span class="mini ${cls}"><i style="width:${pct(it)}%"></i></span><span class="pct">${it.size ? p + "%" : ""}</span>`;
  switch (it.status) {
    case "downloading":
      return `${mini("")}<span class="m-size">${bytes(it.downloaded)} / ${bytes(it.size)}</span><span class="m-speed">${it.speed > 0 ? speed(it.speed) : "连接中…"}</span><span class="m-eta">${dur(eta(it))}</span>`;
    case "queued": return `${mini("queued")}<span class="m-size">${it.size ? bytes(it.size) : "—"}</span><span class="m-speed" style="color:var(--muted);font-weight:500">排队中 · 第${queuePos(it)}位</span><span class="m-eta"></span>`;
    case "paused": return `${mini("paused")}<span class="m-size">${bytes(it.downloaded)} / ${bytes(it.size)}</span><span class="m-speed" style="color:var(--amber);font-weight:500">已暂停</span><span class="m-eta"></span>`;
    case "error": return `<span class="m-size">${bytes(it.size)}</span><span class="m-when">${when(it.addedAt)}</span>`;
    default: return `<span class="cat"><i style="background:${cat(it).color}"></i>${esc(it.category)}</span><span class="m-size">${bytes(it.size)}</span><span class="m-when">${when(it.completedAt)}</span>`;
  }
}
function updateRow(el: RowEl, it: Item) {
  el.classList.toggle("sel", state.selected === it.id || state.picked.has(it.id));
  set(el, 0, statusIcon(it));
  const e = ext(it.filename);
  set(el, 1, `<span class="r-name" title="${esc(it.filename)}">${esc(it.filename.replace(/\.[^.]+$/, "") || it.filename)}</span>${e ? `<span class="r-ext">${e}</span>` : ""}${it.status === "completed" && missingIds.has(it.id) ? `<span class="r-missing">文件缺失</span>` : ""}${it.status === "error" ? `<span class="r-err">${esc(it.error || "失败")}</span>` : ""}`);
  set(el, 2, meta(it));
}
function renderList() {
  const list = visible();
  const nodes = [];
  for (const g of grouped(list)) {
    let h = headEls.get(g.s);
    if (!h) { h = document.createElement("div"); h.className = "ghead"; headEls.set(g.s, h); }
    const right = g.s === "downloading" ? speed(g.items.reduce((s, i) => s + (i.speed || 0), 0)) : g.s === "completed" ? bytes(g.items.reduce((s, i) => s + (i.size || 0), 0)) : "";
    const html = `${statusIcon({ status: g.s, size: 4, downloaded: 3 })}<span>${g.title}</span><span class="gc">${g.items.length}</span><span class="gr">${right}</span>${g.s === "completed" ? `<button type="button" class="gclear" data-clear title="从列表中移除已完成的下载（文件保留）">清空</button>` : ""}`;
    if (h.innerHTML !== html) h.innerHTML = html;
    nodes.push(h);
    for (const it of g.items) {
      let el = rowEls.get(it.id);
      if (!el) { el = makeRow(it.id); rowEls.set(it.id, el); }
      updateRow(el, it);
      nodes.push(el);
    }
  }
  for (const id of rowEls.keys()) if (!byId(id)) rowEls.delete(id);
  const root = $("rows");
  if (root.children.length !== nodes.length || nodes.some((n, i) => root.children[i] !== n)) root.replaceChildren(...nodes);

  $("empty").hidden = list.length > 0;
  scheduleRefreshMissing();
  if (!list.length) {
    const q = state.search.trim();
    $("empty-title").innerHTML = q ? "没有结果" : state.items.length ? "这里没有内容" : '新建下载 <kbd>⌘N</kbd>';
    $("empty-text").textContent = q ? `没有匹配“${q}”的下载。` : state.items.length ? "此视图中的下载会显示在这里。" : "粘贴一个链接、拖入本窗口，或在浏览器里开始下载。";
  }
  return list;
}

// ---------- inspector ----------
let insKey: string | null = null;
function renderInspector() {
  const panel = $("inspector");
  const it = byId(state.selected);
  if (!it) { panel.hidden = true; insKey = null; return; }
  panel.hidden = false;
  const key = `${it.id}:${it.status}`;
  const dl = it.status === "downloading";
  if (insKey !== key) {
    insKey = key;
    panel.innerHTML = `<div class="ins-scroll">
        <div class="ins-top"><span class="ins-glyph">${icon(cat(it).icon)}</span><div class="ins-head"><div class="ins-title">${esc(it.filename)}</div><div class="ins-meta" id="ins-chips"></div></div><button class="sq-btn" data-ins="close" title="关闭 (Esc)">${icon("x")}</button></div>
        <div class="ins-sec"><div class="ins-sec-head">进度<span id="ins-pct"></span></div><div class="segbar" id="ins-bar"></div><dl class="props" id="ins-stats"></dl></div>
        <div class="ins-sec" id="ins-graph-sec"><div class="ins-sec-head">速度<span id="ins-peak"></span></div><canvas id="ins-graph"></canvas></div>
        <div class="ins-sec"><div class="ins-sec-head">详细信息</div><dl class="props" id="ins-props"></dl></div>
      </div>
      <div class="ins-foot" id="ins-foot"></div>`;
  }
  const finishing = dl && !!it.size && it.downloaded >= it.size;
  const meta = `<span class="st-${it.status}">${finishing ? "即将完成…" : STATUS[it.status]}</span><span class="trunc">来自 ${esc(host(it.url))}</span>`;
  if ($("ins-chips").innerHTML !== meta) $("ins-chips").innerHTML = meta;

  $("ins-pct").textContent = it.size ? `${Math.floor(pct(it))}%` : "";
  const bar = $("ins-bar");
  bar.className = `segbar ${it.status}`;
  segBar(bar, null, undefined, pct(it));
  const row = (k: string, v: string) => `<dt>${k}</dt><dd><span>${v}</span></dd>`;
  const stats = it.status === "completed"
    ? row("大小", bytes(it.size)) + row("完成时间", when(it.completedAt) || "—") + (it.verified ? row("校验", "SHA-256 一致") : "")
    : row("已下载", it.size ? `${bytes(it.downloaded)} / ${bytes(it.size)}` : bytes(it.downloaded)) +
      (dl && !finishing ? row("速度", speed(it.speed)) + row("剩余时间", dur(eta(it))) : "") +
      (dl && it.connections ? row("连接数", String(it.connections)) : "");
  if ($("ins-stats").innerHTML !== stats) $("ins-stats").innerHTML = stats;

  const hist = state.speedHist.get(it.id) || [];
  $("ins-graph-sec").hidden = !hist.some((v: number) => v > 0);
  if (!$("ins-graph-sec").hidden) { areaChart($("ins-graph"), hist, { fill: false }); $("ins-peak").textContent = `峰值 ${speed(Math.max(...hist))}`; }

  const dir = it.path.replace(/[\\/][^\\/]*$/, "");
  const props = `
    <dt>位置</dt><dd><button type="button" class="link" data-ins="folder" title="${esc(it.path)}">${esc(dir)}</button><button type="button" class="copy" data-ins="copy-path" title="复制路径" aria-label="复制路径">${icon("copy")}</button></dd>
    <dt>来源</dt><dd><span title="${esc(it.url)}">${esc(it.url)}</span><button type="button" class="copy" data-ins="copy" title="复制链接" aria-label="复制链接">${icon("copy")}</button></dd>
    <dt>队列</dt><dd><select class="queue-select" id="ins-queue" aria-label="下载队列" ${it.status === "downloading" || it.status === "completed" ? "disabled" : ""}><option value="">默认</option>${Object.keys(settings().queues || {}).map((q) => `<option value="${esc(q)}"${q === it.queue ? " selected" : ""}>${esc(q)}</option>`).join("")}</select></dd>
    <dt>断点续传</dt><dd><span>${it.resumable ? "支持" : "不支持，服务器不支持断点续传"}</span></dd>
    <dt>添加时间</dt><dd><span>${new Date(it.addedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span></dd>
    ${it.error ? `<dt>错误</dt><dd><span style="color:var(--red)" title="${esc(it.error)}">${esc(it.error)}</span></dd>` : ""}`;
  if ($("ins-props").innerHTML !== props) $("ins-props").innerHTML = props;

  const primary = it.status === "completed" ? `<button class="btn primary" data-ins="open">打开</button>`
    : it.status === "error" ? `<button class="btn" data-ins="browser" title="在浏览器中打开链接，用你自己的登录状态下载">用浏览器下载</button><button class="btn primary" data-ins="resume">重试</button>`
    : isActive(it) ? `<button class="btn" data-ins="pause">暂停</button>`
    : `<button class="btn primary" data-ins="resume">继续</button>`;
  const foot = `<button class="btn" data-ins="folder">在文件夹中显示</button>${primary}<button class="btn icon" data-ins="more" title="更多">${icon("more")}</button>`;
  if ($("ins-foot").innerHTML !== foot) $("ins-foot").innerHTML = foot;
}

// ---------- browser integration ----------
let loadedOnce = false;
async function loadIntegration() {
  const before = state.integration?.lastSeen || 0;
  try { state.integration = await invoke("integration_status"); } catch { state.integration = null; }
  const now = state.integration;
  // The extension checks in as soon as it is added or reloaded: say so at once.
  if (now?.lastSeen && now.lastSeen > before && (!before || $("dlg-ext").open)) {
    const who = now.browsers.filter((x) => x.lastSeen).sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0))[0];
    if ($("dlg-ext").open) $("dlg-ext").close();
    if (loadedOnce) toast(`已在 ${who?.name || "浏览器"} 中连接`, "ok");
  }
  loadedOnce = true;
  renderOnboard();
  if ($("dlg-settings").open) renderBrowserPanel();
}
const installedBrowsers = (): BrowserStatus[] => (state.integration?.browsers || []).filter((b) => b.installed);
function renderOnboard() {
  const card = $("onboard");
  const i = state.integration;
  const show = !!i && !i.lastSeen && !state.settings?.onboardingDismissed && installedBrowsers().length > 0;
  card.hidden = !show;
  if (!show || !i) return;
  // Until the extension is on the Chrome Web Store, store buttons would lead
  // to a missing page, so offer the guided manual install instead.
  const actions = i.storeAvailable
    ? installedBrowsers().slice(0, 3).map((b) => `<button class="link-btn" data-store="${b.id}">添加到 ${b.name}</button>`).join("")
    : `<button class="link-btn" data-guide>添加扩展</button>`;
  const html = `<span class="ob-icon">${icon("globe")}</span>
    <span class="ob-text"><b>连接你的浏览器</b>自动接管浏览器下载，并在视频上显示下载按钮</span>
    <span class="ob-actions">${actions}<button class="sq-btn" data-dismiss title="不再提示">${icon("x")}</button></span>`;
  // innerHTML never reads back identical, so compare with what we wrote last;
  // rebuilding it on every poll replaced the button mid-click.
  if (card.dataset.html !== html) { card.innerHTML = html; card.dataset.html = html; }
}
// One flow for every entry point: the banner, the empty state, the command
// palette and each browser in Settings → Browser.
const EXT_PAGE: Record<string, string> = { edge: "edge://extensions", brave: "brave://extensions", vivaldi: "vivaldi://extensions", firefox: "about:debugging" };
let guidePoll = 0;
async function openExtensionGuide(browserId?: string) {
  const i = state.integration;
  // Firefox has its listing on Firefox Add-ons; Chromium browsers wait for the Chrome Web Store.
  if (browserId === "firefox" || (i?.storeAvailable && browserId)) return openStore(browserId);
  const dir = await invoke("extension_dir").catch(() => null);
  const ff = browserId === "firefox";
  const path = (dir || "%LOCALAPPDATA%\\SwiftDL\\extension") + (ff ? "-firefox" : "");
  $("ext-path").textContent = path;
  $("ext-path").title = path;
  const b = installedBrowsers().find((x) => x.id === browserId);
  $("ext-step1").innerHTML = ff
    ? "Firefox：打开 <code>about:debugging</code>，选择「This Firefox」，点「Load Temporary Add-on」，然后在下方文件夹里选择 <code>manifest.json</code>"
    : `在地址栏输入 <code>${EXT_PAGE[browserId || ""] || "chrome://extensions"}</code>${b ? `，或在 ${b.name} 中打开：` : ""}`;
  const choices = b ? [b] : installedBrowsers().filter((x) => x.id !== "firefox");
  $("ext-browsers").innerHTML = choices.map((x) => `<button type="button" class="btn sm" data-open-ext="${x.id}"><img class="blogo sm" src="browsers/${x.id}.svg" alt="">在 ${x.name} 中打开</button>`).join("");
  $("ext-wait").textContent = "等待扩展连接…";
  if (!$("dlg-ext").open) $("dlg-ext").showModal();
  if (b) openExtPage(b.id);
  // Check often while the guide is open, so it notices the connection at once.
  clearInterval(guidePoll);
  guidePoll = window.setInterval(() => {
    if (!$("dlg-ext").open) return clearInterval(guidePoll);
    loadIntegration();
  }, 1500);
}
async function openExtPage(id: string) {
  copy($("ext-path").textContent || "", "文件夹路径已复制，请粘贴到选择器中");
  try { await invoke("open_extensions_page", { browser: id }); }
  catch (e) { toast(esc(String(e)), "err"); }
}
$("ext-browsers").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-open-ext]"); if (b) openExtPage(b.dataset.openExt!); });
$("ext-copy").innerHTML = icon("copy");
$("ext-copy").onclick = () => copy($("ext-path").textContent || "", "文件夹路径已复制");
$("ext-open").onclick = () => call("open_extension_folder");
$("ext-ff-store").onclick = (e) => { e.preventDefault(); openStore("firefox"); };
$("onboard").addEventListener("click", async (e) => {
  if (target(e).closest<HTMLElement>("[data-guide]")) return openExtensionGuide();
  const s = target(e).closest<HTMLElement>("[data-store]");
  if (s) return openStore(s.dataset.store!);
  if (target(e).closest<HTMLElement>("[data-dismiss]")) {
    await saveSettings({ ...settings(), onboardingDismissed: true });
    renderOnboard();
  }
});
async function openStore(browser: string) {
  await call("open_store", { browser });
  toast(browser === "firefox" ? "已打开 Firefox Add-ons，请在页面里点击「Add to Firefox」。" : "已打开扩展页面，请在页面里点击「添加至浏览器」。", "ok");
}
function renderBrowserPanel() {
  const i = state.integration;
  if (!i) return;
  const store = i.storeAvailable;
  const hint = "点击下方浏览器旁的「添加」";
  const connected = i.browsers.filter((b) => b.lastSeen).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  const logo = (b: BrowserStatus, cls = "") => `<img class="blogo ${cls}" src="browsers/${b.id}.svg" alt="" width="28" height="28">`;
  $("ext-status").innerHTML = connected.length
    ? `${logo(connected[0])}<div class="sr-text"><b>已在 ${connected.map((b) => b.name).join("、")} 中连接</b><span>最近活动 ${when(connected[0].lastSeen)}</span></div>`
    : `<div class="sr-text"><b>尚未连接</b><span>${hint}</span></div>`;
  const rank = (b: BrowserStatus) => (b.lastSeen ? 2 : b.installed ? 1 : 0);
  $("browser-list").innerHTML = [...i.browsers].sort((a, b) => rank(b) - rank(a)).map((b) => {
    const sub = b.lastSeen ? `已连接 · 最近活动 ${when(b.lastSeen)}`
      : !b.installed ? "未安装"
      : store && b.autoOffer ? "已安装 · 下次启动时询问是否启用扩展" : "已安装";
    return `<div class="set-row">
      ${logo(b, b.installed || b.lastSeen ? "" : "off")}
      <div class="sr-text"><b>${b.name}</b><span>${sub}</span></div>
      ${!b.lastSeen && b.installed ? `<button type="button" class="btn sm" data-add="${b.id}">添加到 ${b.name}</button>` : ""}</div>`;
  }).join("");
  $("ext-saveas").hidden = !connected.length;
  // The automatic offer only works once the extension is on the store.
  ($("set-offer").closest(".set-group") as HTMLElement).hidden = !store;
}
$("set-log").onclick = () => call("open_log");
$("browser-list").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-add]"); if (b) openExtensionGuide(b.dataset.add); });

function render() {
  if (state.selected != null && !byId(state.selected)) state.selected = null;
  for (const id of [...state.picked]) if (!byId(id)) state.picked.delete(id);
  const list = renderList();
  renderNav();
  renderHeader(list);
  renderInspector();
}

// ---------- toasts ----------
type ToastKind = "info" | "ok" | "err" | "dl";
function toast(msg: string, kind: ToastKind = "info") {
  const el = document.createElement("div");
  el.className = "toast";
  const ic = kind === "ok" ? "check" : kind === "err" ? "alert" : kind === "dl" ? "download" : "info";
  el.innerHTML = `<span class="t-ic ${kind}">${icon(ic)}</span><span>${msg}</span>`;
  $("toasts").append(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 200); }, 2800);
  while ($("toasts").children.length > 3) $("toasts").firstElementChild?.remove();
}
/** invoke(), with any error shown as a toast. */
async function call<K extends keyof Commands>(cmd: K, ...args: Commands[K][0] extends void ? [] : [Commands[K][0]]): Promise<Commands[K][1]> {
  try { return await invoke(cmd, ...args); } catch (e) { toast(esc(String(e)), "err"); throw e; }
}

// ---------- actions ----------
const resume = (ids: number[]) => { if (ids.length) call("resume", { ids }); };
const restart = (ids: number[]) => { if (ids.length) call("restart", { ids }); };
const pause = (ids: number[]) => { if (ids.length) call("pause", { ids }); };
const copy = (text: string, msg: string) => navigator.clipboard.writeText(text).then(() => toast(msg, "ok"));
function toggle(it: Item | null | undefined) {
  if (!it || it.status === "completed") return;
  if (isActive(it)) pause([it.id]); else resume([it.id]);
}
function askDelete(it: Item | null | undefined) {
  if (!it) return;
  const dlg = $("dlg-delete");
  const live = it.status !== "completed";
  $("del-title").textContent = live ? "取消此下载？" : "从列表移除？";
  $("del-text").textContent = live ? `“${it.filename}”将停止下载，已下载的部分会被删除。` : `“${it.filename}”将从 SwiftDL 移除。`;
  $("del-ok").textContent = live ? "取消下载" : "移除";
  $("del-files").checked = false;
  $("del-files-row").hidden = live;
  dlg.returnValue = "";
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    call("remove", { ids: [it.id], deleteFiles: $("del-files").checked });
    toast(live ? "已取消下载" : "已从列表移除", "ok");
  };
  dlg.showModal();
}
// The downloads marked with Ctrl/Shift+click, or just the selected one.
const chosen = (): Item[] => {
  const ids = new Set(state.picked);
  if (state.selected != null) ids.add(state.selected);
  return state.items.filter((i) => ids.has(i.id));
};
function askDeleteMany(items: Item[]) {
  if (items.length < 2) return askDelete(items[0]);
  const dlg = $("dlg-delete");
  const live = items.filter((i) => i.status !== "completed").length;
  $("del-title").textContent = `删除 ${items.length} 个下载？`;
  $("del-text").textContent = live ? `${live} 个仍在运行或排队中的会停止，未完成的数据将被删除。其余的将从 SwiftDL 中移除。` : `${items.length} 个下载将从 SwiftDL 中移除。`;
  $("del-ok").textContent = `删除 ${items.length} 个`;
  $("del-files").checked = false;
  $("del-files-row").hidden = live === items.length;
  dlg.returnValue = "";
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    call("remove", { ids: items.map((i) => i.id), deleteFiles: $("del-files").checked });
    state.picked.clear();
    toast(`已移除 ${items.length} 个下载`, "ok");
  };
  dlg.showModal();
}
function manyMenu(items: Item[], x: number, y: number) {
  const ids = items.map((i) => i.id);
  showMenu(x, y, [
    { title: `已选 ${items.length} 个下载` },
    { icon: "pause", label: `暂停 ${items.length} 个`, run: () => pause(ids) },
    { icon: "play", label: `继续 ${items.length} 个`, run: () => resume(ids) },
    "-",
    { icon: "trash", label: `移除 ${items.length} 个…`, danger: true, run: () => askDeleteMany(items) },
  ]);
}
function act(name: string, it: Item | null | undefined, anchor?: HTMLElement) {
  if (!it) return;
  switch (name) {
    case "open": return void call("open_file", { id: it.id }).catch(() => { void refreshMissing(); });
    case "folder": return void call("open_folder", { id: it.id }).catch(() => { void refreshMissing(); });
    case "pause": return pause([it.id]);
    case "resume": return resume([it.id]);
    case "browser": return void call("open_in_browser", { url: it.url });
    case "copy": return void copy(it.url, "链接已复制");
    case "copy-path": return void copy(it.path, "路径已复制");
    case "delete": return askDelete(it);
    case "more": { const r = anchor!.getBoundingClientRect(); return itemMenu(it, r.right - 220, r.top - 8, true); }
  }
}
function select(id: number | null, scroll = true) {
  state.selected = id;
  render();
  if (scroll && id != null) rowEls.get(id)?.scrollIntoView({ block: "nearest" });
}
function move(d: number) {
  const ids = orderIds();
  if (!ids.length) return;
  const i = state.selected == null ? -1 : ids.indexOf(state.selected);
  select(ids[i < 0 ? (d > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, i + d))]);
}

// ---------- menus ----------
interface MenuEntry { label: string; icon?: string; keys?: string[]; enabled?: boolean; danger?: boolean; checked?: boolean; dot?: string; run: () => void }
type MenuLine = MenuEntry | "-" | { title: string };
function showMenu(x: number, y: number, entries: MenuLine[], above = false) {
  const menu = $("menu");
  menu.innerHTML = entries.map((e, i) => e === "-" ? `<div class="msep"></div>` : "title" in e ? `<div class="mtitle">${e.title}</div>` :
    `<button data-i="${i}" class="${e.danger ? "danger" : ""}" ${e.enabled === false ? "disabled" : ""}>${e.icon ? icon(e.icon) : e.dot ? `<span class="ni-dot" style="background:${e.dot};margin:0 3px"></span>` : ""}<span>${e.label}</span>${e.checked ? `<span class="mcheck">${icon("check")}</span>` : e.keys ? `<span class="mh">${e.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>` : ""}</button>`).join("");
  menu.onclick = (ev) => { const b = target(ev).closest<HTMLElement>("button[data-i]"); if (b) { menu.hidden = true; (entries[Number(b.dataset.i)] as MenuEntry).run(); } };
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  if (above) y = y - r.height;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
}
async function downloadNext(it: Item) {
  const ok = await invoke("download_next", { id: it.id }).catch(() => false);
  toast(ok ? "将提前下载" : "它不在等待队列中", ok ? "ok" : undefined);
}
// A link that expired: copy the fresh one, then this carries on where it stopped.
async function replaceLink(it: Item) {
  const url = await readClip();
  if (!url) return toast("请先复制新链接，再选择此项");
  try { await invoke("set_url", { id: it.id, url }); toast("链接已替换，正在继续", "ok"); }
  catch (e) { toast(esc(String(e)), "err"); }
}
function itemMenu(it: Item, x: number, y: number, above = false) {
  showMenu(x, y, [
    { icon: "open", label: "打开", keys: ["Enter"], enabled: it.status === "completed", run: () => act("open", it) },
    { icon: "folder", label: "在文件夹中显示", keys: ["O"], run: () => act("folder", it) },
    "-",
    isActive(it) ? { icon: "pause", label: "暂停", keys: ["Space"], run: () => pause([it.id]) }
      : { icon: it.status === "error" ? "retry" : "play", label: it.status === "error" ? "重试" : "继续", keys: ["Space"], enabled: it.status !== "completed", run: () => resume([it.id]) },
    { icon: "retry", label: "重新下载", enabled: it.status === "error" && !it.format && !it.torrentFiles, run: () => restart([it.id]) },
    { icon: "play", label: "提前下载", enabled: it.status === "queued", run: () => downloadNext(it) },
    { icon: "open", label: "用浏览器下载", enabled: it.status === "error", run: () => act("browser", it) },
    { icon: "link", label: "从剪贴板替换链接", enabled: it.status === "error" || it.status === "paused", run: () => replaceLink(it) },
    { icon: "link", label: "复制链接", keys: ["C"], run: () => act("copy", it) },
    "-",
    { icon: "trash", label: it.status === "completed" ? "移除…" : "取消下载…", keys: ["Del"], danger: true, run: () => askDelete(it) },
  ], above);
}
document.addEventListener("mousedown", (e) => { if (!target(e).closest<HTMLElement>("#menu") && !target(e).closest<HTMLElement>("#limit-btn") && !target(e).closest<HTMLElement>("[data-ins=more]")) $("menu").hidden = true; });
document.addEventListener("contextmenu", (e) => { if (!target(e).closest<HTMLElement>("input, textarea")) e.preventDefault(); });

// ---------- events ----------
// Double-click is read from mousedown's click count: a live row's details
// are replaced every half second, and "dblclick" doesn't fire when the
// element under the first click is gone by the second.
$("rows").addEventListener("click", async (e) => {
  if (!target(e).closest<HTMLElement>("[data-clear]")) return;
  const ids = state.items.filter((i) => i.status === "completed").map((i) => i.id);
  if (!ids.length) return;
  await call("remove", { ids, deleteFiles: false });
  toast(`已从列表清空 ${ids.length} 项`, "ok");
});
$("rows").addEventListener("mousedown", (e) => {
  const r = target(e).closest<HTMLElement>(".row"), it = r ? byId(Number(r.dataset.id)) : undefined;
  if (!it || e.button !== 0) return;
  if (e.detail === 2) { if (it.status === "completed") act("open", it); else toggle(it); return; }
  // Ctrl/Cmd+click adds or removes one; Shift+click takes everything in between.
  if (e.ctrlKey || e.metaKey) {
    if (state.selected != null) state.picked.add(state.selected);
    if (state.picked.has(it.id) && state.selected !== it.id) state.picked.delete(it.id); else state.picked.add(it.id);
    state.selected = it.id;
    render();
    return;
  }
  if (e.shiftKey && state.selected != null) {
    const ids = orderIds(), a = ids.indexOf(state.selected), b = ids.indexOf(it.id);
    if (a >= 0 && b >= 0) { state.picked = new Set(ids.slice(Math.min(a, b), Math.max(a, b) + 1)); render(); return; }
  }
  state.picked.clear();
  select(it.id, false);
});
$("rows").addEventListener("contextmenu", (e) => { const r = target(e).closest<HTMLElement>(".row"); const it = r ? byId(Number(r.dataset.id)) : undefined; if (it && state.picked.size > 1 && state.picked.has(it.id)) { e.preventDefault(); manyMenu(chosen(), e.clientX, e.clientY); } else if (it) { e.preventDefault(); itemMenu(it, e.clientX, e.clientY); } });
$("list").addEventListener("mousedown", (e) => { if (!target(e).closest<HTMLElement>(".row") && !target(e).closest<HTMLElement>(".ghead") && !target(e).closest<HTMLElement>(".empty") && state.selected != null) { state.selected = null; render(); } });
$("inspector").addEventListener("change", async (e) => {
  const input = target(e) as HTMLSelectElement;
  const it = byId(state.selected);
  if (input.id !== "ins-queue" || !it) return;
  try { await invoke("set_queue", { id: it.id, queue: input.value }); }
  catch (error) { toast(String(error), "err"); renderInspector(); }
});
$("inspector").addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-ins]");
  if (!b) return;
  if (b.dataset.ins === "close") { state.selected = null; render(); return; }
  act(b.dataset.ins!, byId(state.selected), b);
});
$("nav").addEventListener("click", (e) => {
  if (target(e).closest<HTMLElement>("[data-toggle]")) { state.typesOpen = !state.typesOpen; render(); return; }
  const b = target(e).closest<HTMLElement>("[data-view]");
  if (b) { state.view = b.dataset.view!; state.search = ""; render(); }
});
$("btn-pause-all").onclick = () => pause(visible().filter(isActive).map((i) => i.id));
$("btn-resume-all").onclick = () => resume(visible().filter((i: Item) => i.status === "paused" || i.status === "error").map((i) => i.id));
document.getElementById("sort-list")?.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-v]");
  if (!b?.dataset.v) return;
  const v = b.dataset.v as Settings["listSortBy"];
  if (!["date","name","size"].includes(v as string)) return;
  if (settings().listSortBy === v) return;
  void saveSettings({ ...settings(), listSortBy: v });
});
$("btn-add").onclick = $("empty-new").onclick = () => openComposer();
// 侧栏的放大镜按钮已去掉（与右侧搜索框重复，用户 2026-11-18 要求）；
// 命令面板仍可用右侧搜索框或 Ctrl/⌘ K 打开。
$("btn-search").onclick = () => openPalette();
$("btn-settings").onclick = () => openSettings();
$("set-ext-guide").onclick = () => openExtensionGuide();

async function setLimit(k: number) {
  await saveSettings({ ...settings(), speedLimitKib: k });
  toast(k ? `限速为 ${bytes(k * 1024)}/s` : "已取消限速", "ok");
}
const limitEntries = (): MenuLine[] => [
  { title: "限速" },
  ...LIMITS.map((k): MenuEntry => ({ label: k ? `${bytes(k * 1024)}/s` : "不限速", checked: k === settings().speedLimitKib, run: () => setLimit(k) })),
  "-",
  { icon: "sliders", label: "自定义…", run: () => openSettings("speed") },
];
$("limit-btn").onclick = (e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); showMenu(r.left, r.top - 6, limitEntries(), true); };

document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey, k = e.key;
  if (mod && k.toLowerCase() === "k") { e.preventDefault(); if (!$("dlg-palette").open) openPalette(); return; }
  if (document.querySelector("dialog[open]") || target(e).closest?.("input, textarea, select")) return;
  const it = byId(state.selected);
  if (mod && k.toLowerCase() === "n") { e.preventDefault(); openComposer(); }
  else if (mod && k === ",") { e.preventDefault(); openSettings(); }
  else if (mod && k.toLowerCase() === "a") { e.preventDefault(); state.picked = new Set(orderIds()); render(); }
  else if (mod) return;
  else if (k === "ArrowDown" || k === "j") { e.preventDefault(); move(1); }
  else if (k === "ArrowUp" || k === "k") { e.preventDefault(); move(-1); }
  else if (k === " ") { e.preventDefault(); toggle(it); }
  else if (k === "Enter" && it) { e.preventDefault(); if (it.status === "completed") act("open", it); else toggle(it); }
  else if ((k === "Delete" || k === "Backspace") && (it || state.picked.size)) { e.preventDefault(); askDeleteMany(chosen()); }
  else if (k === "o" && it) act("folder", it);
  else if (k === "c" && it) act("copy", it);
  else if (k === "n") openComposer();
  else if (k === "/") { e.preventDefault(); openPalette(); }
  else if (k === "Escape") { state.selected = null; state.picked.clear(); render(); }
});

// 菜单栏「文件 → 新建下载…」：原生菜单在 Rust 侧，点下来时派发这个事件。
window.addEventListener("swiftdl:new-download", () => openComposer());

const firstUrl = (t: string | null | undefined) => (t || "").split(/\s+/).find((s) => /^(https?:\/\/|magnet:\?)\S+$/i.test(s));
document.addEventListener("paste", (e) => {
  if (document.querySelector("dialog[open]") || target(e).closest?.("input, textarea, select")) return;
  const url = firstUrl(e.clipboardData?.getData("text"));
  if (url) openComposer({ url });
});
let drag = 0;
document.addEventListener("dragenter", (e) => { if ([...(e.dataTransfer?.types || [])].some((t) => t === "text/uri-list" || t === "text/plain")) { drag++; $("drop").hidden = false; } });
document.addEventListener("dragleave", () => { if (--drag <= 0) { drag = 0; $("drop").hidden = true; } });
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault(); drag = 0; $("drop").hidden = true;
  const url = firstUrl(e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain"));
  if (url) openComposer({ url });
});

// ---------- command palette ----------
interface PalItem { label: string; icon?: string; type?: string; status?: Item; sub?: string; keys?: string[]; run: () => void }
type PalLine = PalItem | { title: string };
const pal: { items: PalLine[]; sel: number } = { items: [], sel: 0 };
const selectable = () => pal.items.filter((i): i is PalItem => !("title" in i));
function paletteItems(q: string): PalLine[] {
  q = q.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const out: PalLine[] = [];
  const actions: PalItem[] = [
    { icon: "plus", label: "新建下载", keys: ["⌘", "N"], run: () => openComposer() },
    { icon: "pause", label: "暂停全部下载", run: () => pause(state.items.filter(isActive).map((i) => i.id)) },
    { icon: "play", label: "恢复全部下载", run: () => resume(state.items.filter((i) => i.status === "paused" || i.status === "error").map((i) => i.id)) },
    ...LIMITS.map((k): PalItem => ({ icon: "gauge", label: k ? `限速到 ${bytes(k * 1024)}/s` : "取消限速", run: () => setLimit(k) })),
    { icon: "settings", label: "打开设置", keys: ["⌘", ","], run: () => openSettings() },
    { icon: "globe", label: "配置浏览器扩展", run: () => openExtensionGuide() },
  ].filter((a) => match(a.label));
  const views: PalItem[] = [
    ...Object.entries(VIEWS).map(([k, v]): PalItem => ({ icon: v.icon, label: `前往${v.name}`, run: () => { state.view = k; render(); } })),
    ...Object.keys(CATS).map((c): PalItem => ({ type: c, label: `前往${catLabel(c)}`, run: () => { state.view = c; render(); } })),
  ].filter((a) => match(a.label));
  const dls = state.items.filter((i) => q && (i.filename.toLowerCase().includes(q) || i.url.toLowerCase().includes(q))).slice(0, 8)
    .map((i): PalItem => ({ status: i, label: i.filename, sub: STATUS[i.status], run: () => { state.view = "all"; select(i.id); } }));
  if (dls.length) out.push({ title: "下载" }, ...dls);
  if (actions.length) out.push({ title: "操作" }, ...actions);
  if (views.length && q) out.push({ title: "导航" }, ...views);
  else if (!q) out.push({ title: "导航" }, ...views.slice(0, 4));
  return out;
}
function renderPalette() {
  const q = $("pal-q").value;
  pal.items = paletteItems(q);
  const sel = selectable();
  pal.sel = Math.min(pal.sel, Math.max(0, sel.length - 1));
  let n = -1;
  $("pal-list").innerHTML = sel.length ? pal.items.map((i) => {
    if ("title" in i) return `<div class="pal-sec">${i.title}</div>`;
    n++;
    const ic = i.status ? statusIcon(i.status) : i.type ? typeIcon(i.type) : icon(i.icon || "file");
    return `<button class="pal-item ${n === pal.sel ? "on" : ""}" data-n="${n}"><span class="pi-ic">${ic}</span><span class="pi-label">${esc(i.label)}${i.sub ? `<span class="pi-sub">${i.sub}</span>` : ""}</span>${i.keys ? `<span class="pi-right">${i.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>` : ""}</button>`;
  }).join("") : `<div class="pal-empty">没有匹配“${esc(q)}”的结果</div>`;
  $("pal-list").querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" });
}
function openPalette() {
  pal.sel = 0;
  $("pal-q").value = "";
  renderPalette();
  $("dlg-palette").showModal();
  $("pal-q").focus();
}
function runPalette(n: number) {
  const item = selectable()[n];
  if (!item) return;
  $("dlg-palette").close();
  item.run();
}
$("pal-q").addEventListener("input", () => { pal.sel = 0; renderPalette(); });
$("pal-q").addEventListener("keydown", (e) => {
  const count = selectable().length;
  if (e.key === "ArrowDown") { e.preventDefault(); pal.sel = (pal.sel + 1) % Math.max(1, count); renderPalette(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); pal.sel = (pal.sel - 1 + count) % Math.max(1, count); renderPalette(); }
  else if (e.key === "Enter") { e.preventDefault(); runPalette(pal.sel); }
});
$("pal-list").addEventListener("mousemove", (e) => {
  const b = target(e).closest<HTMLElement>(".pal-item");
  if (b && Number(b.dataset.n) !== pal.sel) { pal.sel = Number(b.dataset.n); $("pal-list").querySelectorAll(".pal-item").forEach((x) => x.classList.toggle("on", x === b)); }
});
$("pal-list").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>(".pal-item"); if (b) runPalette(Number(b.dataset.n)); });
$("dlg-palette").addEventListener("click", (e) => { if (e.target === $("dlg-palette")) $("dlg-palette").close(); });

// ---------- composer (new download) ----------
const add: { headers: Header[]; seq: number; timer: number; dirTouched: boolean; dir: string; info: ProbeInfo | null; suggest: string } =
  { headers: [], seq: 0, timer: 0, dirTouched: false, dir: "", info: null, suggest: "" };
interface ComposerInput { url: string; headers?: Header[]; filename?: string | null }
function openComposer(incoming?: ComposerInput) {
  const dlg = $("dlg-add");
  if (dlg.open) return;
  add.headers = incoming?.headers || [];
  add.suggest = incoming?.filename || "";
  add.dirTouched = false;
  add.info = null;
  add.dir = state.settings?.downloadDir || "";
  $("add-url").value = incoming?.url || "";
  $("add-file").hidden = true;
  renderChips();
  setState("idle");
  dlg.showModal();
  $("add-url").focus();
  // No automatic clipboard read here: WebView clipboard access makes macOS
  // pop its system "Paste" bubble every time the dialog opens. Reading is
  // left to the explicit "从剪贴板粘贴" button below.
  if (incoming?.url) probe();
}
// Opt-in: switching back to SwiftDL after copying a download link offers to download it.
let lastClip = "";
window.addEventListener("focus", async () => {
  if (!state.settings?.watchClipboard || $("dlg-add").open || $("dlg-settings").open) return;
  const u = await readClip();
  if (!u || u === lastClip) return;
  const file = /\.(zip|rar|7z|iso|exe|msi|dmg|pkg|deb|rpm|apk|mp4|mkv|mp3|flac|pdf|torrent)(\?|#|$)/i.test(u) || /^magnet:/i.test(u);
  if (!file && !(await invoke("is_media_url", { url: u }).catch(() => false))) return;
  lastClip = u;
  openComposer();
});
const readClip = (): Promise<string | undefined> => (navigator.clipboard?.readText?.() || Promise.resolve("")).then(firstUrl).catch(() => undefined);
function setState(kind: "idle" | "loading" | "error" | "done", msg = "") {
  const el = $("add-state");
  el.className = `comp-state ${kind === "error" ? "err" : ""}`;
  el.innerHTML = kind === "loading" ? `<span class="spinner"></span>正在获取文件信息…` : kind === "error" ? `${icon("alert")}${esc(msg)}` : kind === "idle" ? `下载前，SwiftDL 会先核对文件名和大小。` : "";
  el.hidden = kind === "done";
  $("add-start").disabled = $("add-later").disabled = kind !== "done";
}
function renderChips() {
  const i = add.info;
  const folder = add.dir.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ") || add.dir;
  $("add-chips").innerHTML = i ? [
    `<span class="chip">${icon("hash")}<span>${i.size != null ? bytes(i.size) : "未知大小"}</span></span>`,
    `<span class="chip"><i class="dot" style="background:${(CATS[i.category] || CATS["其他"]).color}"></i><span>${esc(catLabel(i.category))}</span></span>`,
    i.resumable ? `<span class="chip ok">${icon("bolt")}<span>最多 ${state.settings?.connections || 16} 个连接</span></span>` : `<span class="chip warn">${icon("info")}<span>单连接，无法续传</span></span>`,
    `<button type="button" class="chip" id="add-folder" title="${esc(add.dir)}">${icon("folder")}<span>${esc(folder)}</span>${icon("chevDown")}</button>`,
  ].join("") : "";
}
async function probe() {
  const url = $("add-url").value.trim();
  if (!/^(https?:\/\/|ftp:\/\/|magnet:\?)\S+/i.test(url)) { add.info = null; $("add-file").hidden = true; renderChips(); if (url) setState("error", "请粘贴网页链接（http://、https:// 或 ftp://）或 magnet 链接"); else setState("idle"); return; }
  // A playlist page: choose which videos, and video or audio.
  if (await invoke("is_playlist_url", { url }).catch(() => false)) {
    $("dlg-add").close();
    openPlaylist(url);
    return;
  }
  // A Metalink lists several mirrors of one file: download from all of them.
  if (/\.(meta4|metalink)(\?|#|$)/i.test(url)) {
    try {
      const [name, n] = await invoke("add_metalink", { url });
      $("dlg-add").close();
      if (state.view !== "all" && state.view !== "active") state.view = "all";
      toast(`开始从 ${n} 个地址下载 ${esc(name)}`, "dl");
    } catch (e) { setState("error", `无法读取该 Metalink：${e}`); }
    return;
  }
  const seq = ++add.seq;
  // Video sites need a quality and torrents a file choice: their own window.
  const special = await invoke("is_media_url", { url }).catch(() => false) || await invoke("is_torrent_url", { url, filename: null }).catch(() => false);
  if (special) {
    $("dlg-add").close();
    invoke("open_new_download", { url });
    return;
  }
  setState("loading");
  try {
    const info = await invoke("probe_url", { url, headers: add.headers });
    if (seq !== add.seq) return;
    const suggested = /\.[a-z0-9]{2,5}$/i.test(add.suggest) ? add.suggest.split(/[\\/]/).pop()! : "";
    const name = suggested || info.filename;
    const category = suggested ? catOf(name, settings().categories) : info.category;
    const resolved = suggested ? { ...info, filename: name, category, dir: catDir(settings(), category) } : info;
    add.info = resolved;
    if (!add.dirTouched) add.dir = resolved.dir;
    // A name from the extension (e.g. the video page's title) beats a
    // generic server name like "videoplayback".
    $("add-filename").value = name;
    $("add-tile").innerHTML = ftile(resolved);
    $("add-sub").textContent = host(url);
    $("add-file").hidden = false;
    renderChips();
    setState("done");
  } catch (e) {
    if (seq !== add.seq) return;
    add.info = null; $("add-file").hidden = true; renderChips();
    setState("error", `无法访问该链接：${e}`);
  }
}
// ---------- playlists ----------
type PlEntry = { url: string; title: string; duration: number | null };
const pl = { items: [] as PlEntry[], picked: new Set<string>(), mode: "high" };
const length = (s: number | null) => (s ? (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`) : "");
function renderPlaylist() {
  $("pl-chips").querySelectorAll<HTMLElement>("[data-m]").forEach((c) => c.classList.toggle("on", c.dataset.m === pl.mode));
  $("pl-list").innerHTML = pl.items.map((f) => `<label class="grab-row"><input type="checkbox" data-u="${esc(f.url)}"${pl.picked.has(f.url) ? " checked" : ""}><span class="gn" title="${esc(f.title)}">${esc(f.title)}</span><span class="gh">${length(f.duration)}</span></label>`).join("");
  const n = pl.picked.size;
  $("pl-go").disabled = !n;
  $("pl-go").textContent = n ? `下载 ${n} 个视频` : "下载";
  $("pl-all").textContent = pl.items.length && pl.picked.size === pl.items.length ? "全不选" : "全选";
}
async function openPlaylist(url: string) {
  pl.items = []; pl.picked.clear(); pl.mode = "high";
  $("pl-title").textContent = "";
  $("pl-state").textContent = "正在读取播放列表…";
  renderPlaylist();
  $("dlg-playlist").showModal();
  try {
    const info = await invoke("probe_playlist", { url });
    pl.items = info.entries; pl.picked = new Set(info.entries.map((e) => e.url));
    $("pl-title").textContent = info.title;
    $("pl-state").textContent = `${info.entries.length} 个视频`;
    renderPlaylist();
  } catch (e) { $("pl-state").textContent = `无法读取该播放列表：${e}`; }
}
$("pl-x").onclick = () => $("dlg-playlist").close();
$("pl-chips").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-m]"); if (b) { pl.mode = b.dataset.m!; renderPlaylist(); } });
$("pl-list").addEventListener("change", (e) => { const i = target(e) as HTMLInputElement; if (i.dataset.u) { i.checked ? pl.picked.add(i.dataset.u) : pl.picked.delete(i.dataset.u); renderPlaylist(); } });
$("pl-all").onclick = () => { pl.picked = pl.picked.size === pl.items.length ? new Set() : new Set(pl.items.map((e) => e.url)); renderPlaylist(); };
$("pl-go").onclick = async () => {
  const entries = pl.items.filter((e) => pl.picked.has(e.url)).map((e) => ({ url: e.url, title: e.title }));
  const n = await invoke("add_playlist", { entries, mode: pl.mode }).catch(() => 0);
  $("dlg-playlist").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  toast(`开始下载 ${n} 个任务`, "dl");
};

// ---------- find files on a page ----------
type Found = { url: string; name: string };
const grab = { all: [] as Found[], picked: new Set<string>(), cat: "File", q: "" };
const looksLikeFile = (n: string) => /\.[a-z0-9]{2,5}$/i.test(n) && !/\.(html?|php|aspx?|jsp|js|css|json|xml|map)$/i.test(n);
function grabVisible(): Found[] {
  const query = grab.q.trim().toLowerCase();
  return grab.all.filter((f) => (grab.cat === "File" ? looksLikeFile(f.name) : grab.cat === "All" ? true : looksLikeFile(f.name) && catOf(f.name, state.settings?.categories) === grab.cat)
    && (!query || f.name.toLowerCase().includes(query) || f.url.toLowerCase().includes(query)));
}
function renderGrab() {
  const list = grabVisible();
  const cats = ["File", ...Object.keys(CATS).filter((c) => c !== "其他" && grab.all.some((f) => looksLikeFile(f.name) && catOf(f.name, state.settings?.categories) === c)), "All"];
  $("grab-chips").innerHTML = cats.map((c) => `<button type="button" class="chip${c === grab.cat ? " on" : ""}" data-c="${c}" aria-pressed="${c === grab.cat}"><span>${c === "File" ? "全部文件" : c === "All" ? "所有链接" : catLabel(c)}</span></button>`).join("");
  $("grab-list").innerHTML = list.map((f) => `<label class="grab-row"><input type="checkbox" data-u="${esc(f.url)}"${grab.picked.has(f.url) ? " checked" : ""}><span class="gn" title="${esc(f.url)}">${esc(f.name || f.url)}</span><span class="gh">${esc(host(f.url))}</span></label>`).join("") || `<p class="muted" style="padding:10px 12px">这里没有内容。</p>`;
  const n = grab.picked.size;
  if (grab.all.length) $("grab-state").textContent = `已显示 ${list.length} 项 · 已选 ${n} 项`;
  $("grab-go").disabled = !n;
  $("grab-go").textContent = n ? `下载 ${n} 个文件` : "下载";
  $("grab-all").textContent = list.length && list.every((f) => grab.picked.has(f.url)) ? "取消全选" : "全选";
}
let grabRequest = 0;
async function loadGrab() {
  const request = ++grabRequest;
  const url = $("grab-url").value.trim();
  if (!/^https?:\/\//i.test(url)) return;
  $("grab-state").textContent = "正在读取页面…";
  try {
    const found = await invoke("grab_page", { url });
    if (request !== grabRequest) return;
    grab.all = found;
    grab.picked.clear();
    $("grab-state").textContent = grab.all.length ? `本页找到 ${grabVisible().length} 个文件` : "本页没有找到链接";
    renderGrab();
  } catch (e) { if (request === grabRequest) $("grab-state").textContent = `无法读取该页面：${e}`; }
}
$("add-grab").onclick = () => {
  const url = $("add-url").value.trim();
  $("dlg-add").close();
  $("grab-url").value = /^https?:\/\//i.test(url) ? url : "";
  grabRequest++; grab.all = []; grab.picked.clear(); grab.cat = "File"; grab.q = ""; $("grab-filter").value = ""; $("grab-state").textContent = ""; renderGrab();
  $("dlg-grab").showModal();
  $("grab-url").focus();
  if ($("grab-url").value) loadGrab();
};
$("grab-x").onclick = () => $("dlg-grab").close();
$("grab-url").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadGrab(); } });
$("grab-url").addEventListener("paste", () => setTimeout(loadGrab, 50));
$("grab-filter").addEventListener("input", () => { grab.q = $("grab-filter").value; renderGrab(); });
$("grab-chips").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-c]"); if (b) { grab.cat = b.dataset.c!; renderGrab(); } });
$("grab-list").addEventListener("change", (e) => { const i = target(e) as HTMLInputElement; if (i.dataset.u) { i.checked ? grab.picked.add(i.dataset.u) : grab.picked.delete(i.dataset.u); renderGrab(); } });
$("grab-all").onclick = () => { const list = grabVisible(); const all = list.every((f) => grab.picked.has(f.url)); list.forEach((f) => (all ? grab.picked.delete(f.url) : grab.picked.add(f.url))); renderGrab(); };
$("grab-go").onclick = async () => {
  const n = await invoke("add_links", { text: [...grab.picked].join("\n") }).catch(() => 0);
  $("dlg-grab").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  toast(`正在添加 ${n} 个下载`, "dl");
};

// Several links, or a [01-50] pattern: add them all at once.
$("add-url").addEventListener("paste", async (e) => {
  const text = e.clipboardData?.getData("text") || "";
  if (!/\s/.test(text.trim()) && !/\[\d+-\d+\]/.test(text)) return;
  e.preventDefault();
  const n = await invoke("add_links", { text }).catch(() => 0);
  if (!n) return toast("粘贴的内容里没有找到链接", "err");
  $("dlg-add").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  toast(`正在添加 ${n} 个下载`, "dl");
});
$("add-url").addEventListener("input", () => { clearTimeout(add.timer); add.timer = window.setTimeout(probe, 400); });
$("add-chips").addEventListener("click", async (e) => {
  if (!target(e).closest<HTMLElement>("#add-folder")) return;
  const dir = await call("pick_folder", { start: add.dir || null });
  if (dir) { add.dir = dir; add.dirTouched = true; renderChips(); }
});
$("add-paste").onclick = async () => { const u = await readClip(); if (u) { $("add-url").value = u; probe(); } else toast("剪贴板里没有链接"); };
$("add-x").onclick = () => $("dlg-add").close();
$("add-later").onclick = () => submitAdd(false);
$("form-add").addEventListener("submit", (e) => { e.preventDefault(); if (!$("add-start").disabled) submitAdd(true); });
$("dlg-add").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !$("add-start").disabled) { e.preventDefault(); submitAdd(true); } });
$("dlg-add").addEventListener("close", () => { add.seq++; setTimeout(nextPending, 150); });
async function submitAdd(start: boolean) {
  const filename = $("add-filename").value.trim();
  if (!filename) return;
  const id = await call("add_download", { req: { url: $("add-url").value.trim(), filename, dir: add.dir || settings().downloadDir, headers: add.headers, start } });
  $("dlg-add").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  select(id);
  toast(start ? `开始下载 ${esc(filename)}` : `已添加「${esc(filename)}」，稍后下载`, start ? "dl" : "ok");
}
function nextPending() {
  if ($("dlg-add").open) return;
  const inc = state.pending.shift();
  if (!inc) return;
  const headers: Header[] = [];
  if (inc.cookies) headers.push(["Cookie", inc.cookies]);
  if (inc.referrer) headers.push(["Referer", inc.referrer]);
  if (inc.userAgent) headers.push(["User-Agent", inc.userAgent]);
  openComposer({ url: inc.url, headers, filename: inc.filename });
}

// ---------- settings ----------
// Interface size: the whole window scales (the download windows keep their size).
// The whole page is zoomed by the app: CSS zoom made the layout taller than the
// window, cutting off its bottom when maximized (#29).
const applyScale = (pct?: number) => { invoke("set_zoom", { percent: pct && pct >= 80 && pct <= 160 ? pct : 100 }).catch(() => {}); };
let setScale = 100, setDebridProvider = "realdebrid", setVideoDef = "ask", setSponsor = "off";
function renderSponsor() { $("set-sponsor").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setSponsor)); }
$("set-sponsor").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setSponsor = b.dataset.v!; renderSponsor(); } });
function renderVideoDef() { $("set-videodef").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setVideoDef)); }
$("set-videodef").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setVideoDef = b.dataset.v!; renderVideoDef(); } });
// The local API needs a secret: make one when it is turned on without one.
const apiHint = () => { $("set-api-hint").textContent = `网页远程：http://127.0.0.1:${$("set-api-port").value || 6800}   ·   工具接口：/jsonrpc`; };
$("set-api").addEventListener("change", () => {
  if ($("set-api").checked && !$("set-api-secret").value.trim()) {
    $("set-api-secret").value = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
});
$("set-api-port").addEventListener("input", apiHint);
function renderScale() { $("set-scale").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", Number(b.dataset.v) === setScale)); }
$("set-scale").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setScale = Number(b.dataset.v); renderScale(); applyScale(setScale); } });
function renderDebridProvider() { $("set-debrid-provider").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setDebridProvider)); }
$("set-debrid-provider").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setDebridProvider = b.dataset.v!; renderDebridProvider(); } });
let setDir = "", setLimitKib = 0, setThemeChoice = "system", setSeed = "stop", setWhenDone = "nothing", setStartAt = 0;
function renderWhenDone() {
  $("set-whendone").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setWhenDone));
}
$("set-whendone").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setWhenDone = b.dataset.v!; renderWhenDone(); } });
// "Start at 02:00" means the next 02:00: tonight, or tomorrow if it has passed.
function nextTime(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(); d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function renderStartAt() {
  const on = setStartAt > Date.now();
  $("set-startat").value = on ? new Date(setStartAt).toTimeString().slice(0, 5) : "";
  $("set-startat-hint").textContent = on ? `下载会等到 ${new Date(setStartAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })} 再开始` : "下载会等到这个时间再开始，仅一次";
}
$("set-startat").addEventListener("change", () => { setStartAt = $("set-startat").value ? nextTime($("set-startat").value) : 0; renderStartAt(); });
$("set-startat-clear").addEventListener("click", () => { setStartAt = 0; renderStartAt(); });
function renderSeed() {
  $("set-seed").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setSeed));
}
$("set-seed").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setSeed = b.dataset.v!; renderSeed(); } });
function renderThemeChoice() {
  $("set-theme").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setThemeChoice));
}
// Picking a theme previews it at once; Cancel puts the saved one back.
$("set-theme").addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-v]");
  if (!b) return;
  setThemeChoice = b.dataset.v!;
  renderThemeChoice();
  window.setTheme(setThemeChoice);
});
const restoreTheme = () => { window.setTheme(settings().theme); applyScale(settings().uiScale); };
$("dlg-settings").addEventListener("cancel", restoreTheme); // Escape
$("dlg-settings").addEventListener("close", () => { restoreTheme(); applyScale(state.settings?.uiScale); });
function openSettings(tab = "general") {
  const s = settings();
  setThemeChoice = s.theme || "system";
  renderThemeChoice();
  setSeed = s.seedUntil || "stop";
  renderSeed();
  setWhenDone = s.whenDone || "nothing";
  renderWhenDone();
  $("set-queues").value = Object.entries(s.queues || {}).map(([name, limit]) => `${name} = ${limit}`).join("\n");
  setStartAt = s.startAt || 0;
  $("set-daily-start").value = s.dailyStart || "";
  $("set-daily-end").value = s.dailyEnd || "";
  renderStartAt();
  setDir = s.downloadDir; $("set-dir").textContent = setDir;
  $("set-sort").checked = s.sortIntoCategories;
  setCats = structuredClone(s.categories?.length ? s.categories : defaultCategories());
  $("set-cats-panel").hidden = true;
  renderCats();
  $("set-ask").checked = s.askBeforeDownload;
  $("set-notify").checked = s.notifyOnComplete;
  $("set-clip").checked = s.watchClipboard;
  $("set-startup").checked = s.runAtStartup;
  $("set-extract").checked = s.extractArchives;
  $("set-proxy").value = s.proxy || "";
  $("set-bind").value = s.bindAddress || "";
  $("set-debrid").value = s.debridToken || "";
  setDebridProvider = s.debridProvider || "realdebrid";
  renderDebridProvider();
  setScale = s.uiScale || 100;
  renderScale();
  setVideoDef = s.videoDefault || "ask";
  $("set-subs").value = s.videoSubtitles || "";
  setSponsor = s.videoSponsorblock || "off";
  renderSponsor();
  $("set-vinfo").checked = s.videoEmbedInfo ?? true;
  renderVideoDef();
  $("set-api").checked = s.apiEnabled;
  $("set-api-port").value = String(s.apiPort || 6800);
  $("set-api-secret").value = s.apiSecret || "";
  $("set-api-lan").checked = s.apiLan;
  apiHint();
  $("set-offer").checked = s.offerExtension;
  $("set-progress-win").checked = s.showProgressWindow;
  $("set-tray").checked = s.closeToTray;
  loadIntegration();
  $("set-conns").value = String(s.connections);
  $("set-concurrent").value = String(s.maxConcurrent);
  setLimitKib = s.speedLimitKib;
  renderLimits();
  $("set-err").textContent = "";
  showTab(tab);
  $("dlg-settings").showModal();
}
function renderLimits() {
  $("set-limits").innerHTML = LIMITS.map((k) => `<button type="button" data-k="${k}" class="${k === setLimitKib ? "on" : ""}">${k ? bytes(k * 1024) + "/s" : "Off"}</button>`).join("");
  const c = $("set-limit-custom");
  if (document.activeElement !== c) c.value = LIMITS.includes(setLimitKib) ? "" : String(setLimitKib);
}
$("set-limits").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-k]"); if (b) { setLimitKib = Number(b.dataset.k); renderLimits(); } });
$("set-limit-custom").addEventListener("input", (e) => { setLimitKib = Math.max(0, Number.parseInt($("set-limit-custom").value, 10) || 0); renderLimits(); });
function showTab(tab: string) {
  $("set-err").textContent = "";
  $("set-nav").querySelectorAll<HTMLElement>("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll<HTMLElement>("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== tab));
  // Nothing to save on these tabs (Browser has a setting only once the store listing exists).
  ($("dlg-settings").querySelector(".set-foot") as HTMLElement).hidden = tab === "about" || (tab === "browser" && !state.integration?.storeAvailable);
}
$("set-nav").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-tab]"); if (b) showTab(b.dataset.tab!); });
document.querySelectorAll<HTMLElement>(".stepper").forEach((st) => st.addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-d]");
  if (!b) return;
  const input = $(st.dataset.for!);
  input.value = String(Math.min(+input.max, Math.max(+input.min, (+input.value || 0) + Number(b.dataset.d))));
}));
// ---------- Settings → Categories (#30) ----------
// Each category's folder (a name inside the download folder, or a full path)
// and file types. An extension belongs to one category, so typing it into one
// takes it out of the others.
let setCats: Category[] = [];
const parseExts = (v: string) => [...new Set(v.split(/[\s,;]+/).map((e) => e.trim().replace(/^\*?\./, "").toLowerCase()).filter(Boolean))];
function catsSummary() {
  const changed = JSON.stringify(setCats) !== JSON.stringify(defaultCategories());
  $("set-cats-sum").textContent = changed ? "自定义的文件夹与文件类型" : "各分类的文件夹与文件类型";
}
function renderCats() {
  $("set-cats").innerHTML = setCats.map((c, i) => `<div class="cat-row">
    <span class="cat-name"><i style="background:${(CATS[c.name] || CATS["其他"]).color}"></i>${esc(catLabel(c.name))}</span>
    <span class="cat-folder"><input class="txt" data-i="${i}" data-f="folder" value="${esc(c.folder)}" placeholder="下载文件夹" spellcheck="false" autocomplete="off" title="${esc(c.folder)}"><button type="button" class="sq-btn" data-pick="${i}" title="选择文件夹">${icon("folder")}</button></span>
    <input class="txt" data-i="${i}" data-f="ext" value="${esc(c.extensions.join(", "))}" placeholder="无" spellcheck="false" autocomplete="off">
  </div>`).join("");
  catsSummary();
}
$("set-cats-edit").onclick = () => { const p = $("set-cats-panel"); p.hidden = !p.hidden; $("set-cats-edit").textContent = p.hidden ? "编辑…" : "完成"; };
$("set-cats-reset").onclick = () => { setCats = defaultCategories(); renderCats(); };
$("set-cats").addEventListener("input", (e) => {
  const t = target(e) as HTMLInputElement;
  const c = setCats[Number(t.dataset.i)];
  if (!c) return;
  if (t.dataset.f === "folder") { c.folder = t.value; t.title = t.value; }
  else c.extensions = parseExts(t.value);
  catsSummary();
});
// Leaving a file-types box: take its extensions out of the other categories.
$("set-cats").addEventListener("change", (e) => {
  const t = target(e) as HTMLInputElement;
  if (t.dataset.f !== "ext") return;
  const c = setCats[Number(t.dataset.i)];
  const moved: string[] = [];
  for (const o of setCats) {
    if (o === c) continue;
    const keep = o.extensions.filter((x) => !c.extensions.includes(x));
    if (keep.length !== o.extensions.length) { moved.push(`.${o.extensions.filter((x) => !keep.includes(x)).join(", .")}（来自${o.name}）`); o.extensions = keep; }
  }
  renderCats();
  if (moved.length) toast(`已把 ${moved.join("；")} 移入${c.name}`, "ok");
});
$("set-cats").addEventListener("click", async (e) => {
  const b = target(e).closest<HTMLElement>("[data-pick]");
  if (!b) return;
  const c = setCats[Number(b.dataset.pick)];
  const d = await call("pick_folder", { start: isAbsolute(c.folder) ? c.folder : setDir || null });
  if (d) { c.folder = d; renderCats(); }
});
// ---------- Connect your phone ----------
// A QR code for the web remote, on this PC's network address, with the
// secret in the link so the phone is signed in at once.
async function showPhone() {
  const dlg = $("dlg-phone"), body = $("phone-body");
  const render = (p: PhoneLink) => {
    if (p.state === "ready" && p.qr) {
      body.innerHTML = `<div class="phone-qr">${p.qr}</div>
        <ol><li>手机与这台电脑连接同一个 Wi-Fi。</li><li>用手机相机扫码并打开链接。</li><li>添加到主屏幕，下次一键返回。</li></ol>
        <div class="phone-url">${esc(p.url || "")}</div>
        <p class="phone-warn">同一 Wi-Fi 下扫码的任何人都能控制 SwiftDL；如需关闭，请在下方本地 API 中修改密钥。</p>`;
    } else if (p.state === "restart") {
      body.innerHTML = `<p>SwiftDL 需要重启一次以打开手机连接；重启后下载会继续。</p><button type="button" class="btn primary" id="phone-restart">重启 SwiftDL</button>`;
      $("phone-restart").onclick = () => invoke("restart_app");
    } else if (p.state === "offline") {
      body.innerHTML = `<p>这台电脑当前似乎没有接入网络。连上 Wi-Fi 或网线后再试。</p>`;
    } else {
      body.innerHTML = `<p>手机通过 Wi-Fi 打开 SwiftDL 的页面：粘贴链接即可在这台电脑上下载，也能查看和暂停下载。</p>
        <p class="phone-warn">这会为本机所在网络开启本地 API，并使用一段较长的随机密钥。连接未加密，请只在可信网络中使用。</p>
        <button type="button" class="btn primary" id="phone-on">开启并显示验证码</button>`;
      $("phone-on").onclick = async () => {
        const p2 = await invoke("connect_phone");
        const s = (state.settings = (await invoke("get_state")).settings);
        // Keep the open Settings form in step, or saving it would undo this.
        $("set-api").checked = s.apiEnabled;
        $("set-api-lan").checked = s.apiLan;
        $("set-api-secret").value = s.apiSecret;
        render(p2);
      };
    }
  };
  render(await invoke("phone_link"));
  if (!dlg.open) dlg.showModal();
}
$("set-phone").onclick = () => showPhone();

// ---------- Connect an AI assistant (MCP) ----------
// Assistants start SwiftDL's own program with --mcp; it talks to this app
// through the local API. Shows the line to paste for Claude Code, and the
// config for Claude Desktop and other MCP apps.
async function showAi(enable = false) {
  const dlg = $("dlg-ai"), body = $("ai-body");
  const a = await invoke("ai_setup", { enable });
  if (enable) {
    const s = (state.settings = (await invoke("get_state")).settings);
    $("set-api").checked = s.apiEnabled;
    $("set-api-secret").value = s.apiSecret;
  }
  if (a.state === "off") {
    body.innerHTML = `<p>Claude 等助手可以帮你下载链接（例如“以 1080p 下载这个视频”），并汇报下载进展；下载仍由 SwiftDL 照常执行。</p>
      <p class="phone-warn">这只会在本机开启本地 API，并使用随机密钥。</p>
      <button type="button" class="btn primary" id="ai-on">开启</button>`;
    $("ai-on").onclick = () => showAi(true);
  } else if (a.state === "restart") {
    body.innerHTML = `<p>SwiftDL 需要重启一次以打开连接；重启后下载会继续。</p><button type="button" class="btn primary" id="ai-restart">重启 SwiftDL</button>`;
    $("ai-restart").onclick = () => invoke("restart_app");
  } else {
    const exe = a.exe;
    const cli = `claude mcp add swiftdl -- "${exe}" --mcp`;
    const json = JSON.stringify({ mcpServers: { swiftdl: { command: exe, args: ["--mcp"] } } }, null, 2);
    body.innerHTML = `<h4>Claude Code</h4><div class="code"><pre>${esc(cli)}</pre><button type="button" class="btn sm" data-copy="cli">复制</button></div>
      <h4>Claude Desktop 及其他应用</h4><div class="code"><pre>${esc(json)}</pre><button type="button" class="btn sm" data-copy="json">复制</button></div>
      <p class="try">在 Claude Desktop 中，进入 设置 → 开发者 → 编辑配置 添加上述内容，然后重启。之后可以试试：“用 SwiftDL 下载最新的 Ubuntu ISO。”</p>`;
    body.querySelectorAll<HTMLElement>("[data-copy]").forEach((b) => (b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy === "cli" ? cli : json); b.textContent = "已复制"; } catch { toast("复制失败：请手动选择文本复制"); }
    }));
  }
  if (!dlg.open) dlg.showModal();
}
$("set-ai").onclick = () => showAi();
$("set-browse").onclick = async () => { const d = await call("pick_folder", { start: setDir || null }); if (d) { setDir = d; $("set-dir").textContent = d; } };
$("set-cancel").onclick = () => { restoreTheme(); $("dlg-settings").close(); };
async function saveSettings(s: Settings) {
  await call("set_settings", { settings: s });
  // The backend tidies some values (categories), so keep its copy.
  try { state.settings = (await invoke("get_state")).settings; } catch { state.settings = s; }
  render();
}
$("form-settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("set-err").textContent = "";
  if (!!$("set-daily-start").value !== !!$("set-daily-end").value) {
    showTab("speed");
    $("set-err").textContent = "每日时段的开始和结束要么都填，要么都留空。";
    ($("set-daily-start").value ? $("set-daily-end") : $("set-daily-start")).focus();
    return;
  }
  const queues: Record<string, number> = Object.create(null);
  for (const line of $("set-queues").value.split("\n").map((line: string) => line.trim()).filter(Boolean)) {
    const match = /^(.*?)\s*=\s*(\d+)$/.exec(line);
    const name = match ? match[1].trim() : "";
    if (!match || !name || name.length > 60 || Number(match[2]) < 1 || Number(match[2]) > 10 || Object.hasOwn(queues, name)) {
      showTab("speed");
      $("set-err").textContent = "每行一个且名称不重复，格式为「名称 = 上限」（上限 1 到 10）。";
      $("set-queues").focus();
      return;
    }
    queues[name] = Number(match[2]);
  }
  const clamp = (v: string, lo: number, hi: number, d: number) => Math.min(hi, Math.max(lo, Number.parseInt(v, 10) || d));
  await saveSettings({
    downloadDir: setDir || settings().downloadDir,
    sortIntoCategories: $("set-sort").checked,
    categories: setCats,
    connections: clamp($("set-conns").value, 1, 32, 16),
    maxConcurrent: clamp($("set-concurrent").value, 1, 10, 3),
    queues,
    speedLimitKib: setLimitKib,
    askBeforeDownload: $("set-ask").checked,
    notifyOnComplete: $("set-notify").checked,
    watchClipboard: $("set-clip").checked,
    runAtStartup: $("set-startup").checked,
    extractArchives: $("set-extract").checked,
    proxy: $("set-proxy").value.trim(),
    bindAddress: $("set-bind").value.trim(),
    debridProvider: setDebridProvider,
    debridToken: $("set-debrid").value.trim(),
    uiScale: setScale,
    videoDefault: setVideoDef,
    videoSubtitles: $("set-subs").value.trim(),
    videoSponsorblock: setSponsor,
    videoEmbedInfo: $("set-vinfo").checked,
    apiEnabled: $("set-api").checked && !!$("set-api-secret").value.trim(),
    apiPort: clamp($("set-api-port").value, 1024, 65535, 6800),
    apiSecret: $("set-api-secret").value.trim(),
    apiLan: $("set-api-lan").checked && $("set-api-secret").value.trim().length >= 12,
    offerExtension: $("set-offer").checked,
    showProgressWindow: $("set-progress-win").checked,
    closeToTray: $("set-tray").checked,
    onboardingDismissed: settings().onboardingDismissed,
    theme: setThemeChoice,
    seedUntil: setSeed,
    whenDone: setWhenDone,
    startAt: setStartAt,
    dailyStart: $("set-daily-start").value,
    dailyEnd: $("set-daily-end").value,
    // 中文版不检查更新：两个更新字段沿用已存的值（界面里没有入口）。
    autoCheckUpdates: settings().autoCheckUpdates,
    updateIntervalHours: settings().updateIntervalHours,
    skippedUpdateVersion: settings().skippedUpdateVersion,
    listSortBy: settings().listSortBy || "date",
  });
  $("dlg-settings").close();
  toast("设置已保存", "ok");
});

// ---------- data ----------
let renderPending = false;
// 窗口在后台（最小化、被别的 App 盖住、开盖合盖）时就别重绘了：数据照收，画面等回来再补一次。
// 这是纯省电/省 CPU 的优化，不影响任何显示结果。
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && renderPending) { renderPending = false; render(); }
});

function ingest(items: Item[]) {
  state.items = items;
  // 下载被删掉后，它的速度历史没人再读，顺手清掉，免得越跑越占内存。
  if (state.speedHist.size > items.length) {
    const ids = new Set(items.map((i) => i.id));
    for (const k of [...state.speedHist.keys()]) if (!ids.has(k)) state.speedHist.delete(k);
  }
  let total = 0;
  for (const it of items) {
    if (it.status !== "downloading") continue;
    const h = state.speedHist.get(it.id) || [];
    h.push(it.speed || 0);
    if (h.length > HISTORY) h.shift();
    state.speedHist.set(it.id, h);
    total += it.speed || 0;
  }
  state.totalHist.push(total);
  if (state.totalHist.length > HISTORY) state.totalHist.shift();
  if (document.hidden) { renderPending = true; return; }
  render();
}
// 顶部拖动条：不用 tauri 的 data-tauri-drag-region。
// 它的实现是 mousedown 里异步 invoke start_dragging，窗口刚打开时 Rust 那边拿到的
// 不是按下事件，tao 会用合成事件去拖，窗口左上角会直接跳到鼠标处。
// 这里改成自己跟鼠标（Rust: start_window_drag）。
for (const el of document.querySelectorAll<HTMLElement>("[data-tauri-drag-region]")) {
  el.removeAttribute("data-tauri-drag-region");
  el.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    const t = e.target as HTMLElement | null;
    if (t?.closest("button, input, select, textarea, a, label, [role='button']")) return;
    // 顶部几块是嵌套的（header 里还有 h-title），不拦住会触发两遍，
    // 双击就变成"最大化又被还原"，看起来像是没反应。
    e.stopPropagation();
    e.preventDefault();
    // 双击顶部：最大化/还原（原来是 tauri 拖动脚本顺带做的，换自绘后要自己补）。
    if (e.detail === 2) { invoke("toggle_maximize").catch(() => {}); return; }
    invoke("start_window_drag").catch(() => {});
  });
}

async function boot() {
  hydrate();
  const s = await invoke("get_state");
  state.settings = s.settings;
  window.setTheme(s.settings.theme);
  applyScale(s.settings.uiScale);
  state.pending = s.pending;
  state.version = s.version;
  $("version").textContent = `版本 ${s.version}`;
  ingest(s.items);
  nextPending();
  loadIntegration();
  void refreshMissing();
  // Every 2 s until a browser connects, so adding the extension shows up at
  // once; after that a slow check is enough. Also on coming back to the window.
  let tick = 0;
  setInterval(() => { if (!state.integration?.lastSeen || ++tick % 8 === 0) loadIntegration(); }, 2000);
  window.addEventListener("focus", () => {
    loadIntegration();
    scheduleRefreshMissing();
    // 窗口在后台期间攒下的渲染请求，回到前台时补上（见 ingest 里的 renderPending）。
    if (renderPending) { renderPending = false; render(); }
  });
  await listen("downloads", (e) => { ingest(e.payload); });
  // A one-time setting finished (when-done fired, or the queue's start time came).
  await listen("settings", (e) => { state.settings = e.payload; if ($("dlg-settings").open) openSettings(); });
  await listen("incoming", () => invoke("get_state").then((s) => { state.pending.push(...s.pending); nextPending(); }));
  setInterval(() => {
    if (state.items.some((i) => i.status === "downloading")) return;   // 有下载时由数据推送驱动
    if (state.totalHist.every((v) => v === 0)) return;                 // 曲线已归零到底，不必再重画
    state.totalHist.push(0);
    if (state.totalHist.length > HISTORY) state.totalHist.shift();
    areaChart($("net-graph"), state.totalHist);
  }, 500);
  // 拖窗口边缘时 resize 每秒能触发几十次，整页重绘扛不住；合并成一次。
  let resizeTimer = 0;
  addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = window.setTimeout(render, 80); });
  // Tauri 的主窗口是"先隐藏、显示完再让 WebView 跑起来"，首次 ingest 可能落在
  // document.hidden 期间被跳过（历史 bug：启动后列表全空）。这里延迟补一次。
  const firstPaint = () => {
    if (renderPending || !$("rows").children.length) { renderPending = false; render(); }
  };
  firstPaint();          // 先把首屏画好，窗口还没露脸，用户看不到这一步
  setTimeout(firstPaint, 350);
  // 首屏画好后请后端把窗口显示出来：窗口露脸时内容已就位，不会闪跳。
  // 隐藏窗口里定时器会被节流，所以直接发一次、稍后再补一次（后端幂等）。
  const ready = () => { invoke("ui_ready").catch(() => {}); };
  ready();
  setTimeout(ready, 120);
}
boot();
