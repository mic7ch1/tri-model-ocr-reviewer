"use strict";

/* ----------------------------------------------------------------------
 * Tri-model OCR Reviewer — single-page browser app
 *
 * Reads a decisions CSV (the agent run output) and a folder of PNG crops.
 * Auto-accepts every pick/sub with confidence ≥ 0.90, queues the rest for
 * human review, and produces a CSV in the same schema with the four
 * `human_*` columns filled. Manchu glyphs are derived from the Roman
 * tokens via a Möllendorff → Manchu Unicode table — no comparison CSV
 * upload needed.
 * ---------------------------------------------------------------------- */

const DEFAULT_THRESHOLD = 0.90;
const DEFAULT_FILTER = "below_and_defers";   // see #opt-filter for options
const HUMAN_COLS = ["human_decision","human_final_token","human_reviewer","human_timestamp"];

// Auto-artifact rule (lonely-column heuristic). A row is pre-filled as
// artifact when (a) its column on the page has ≤ state.lonelyColSize words,
// and (b) the agent either deferred or has confidence < state.lonelyConf.
// Defaults below; both are user-configurable via the dashboard.
const DEFAULT_LONELY_COL_SIZE = 2;
const DEFAULT_LONELY_CONF = 0.60;
const AUTO_ARTIFACT_TAG = "auto:lonely-disagree";

// Tags written by an upstream "2nd-layer" agent that pre-fills the human_*
// columns before the file ever reaches this app. The app recognizes these so
// it can: (a) preserve them across pre-passes, (b) expose a queue filter for
// the explicit-defer ones, and (c) skip the rest from the default queue.
const SECOND_LAYER_DEFER_TAG = "auto:defer-to-human";
function is2ndLayerReviewer(reviewer) {
  // Any "auto:" reviewer that isn't this app's own auto-artifact stamp came
  // from upstream. (auto:first-agent-high-conf, auto:second-layer-v*, …)
  const r = (reviewer || "");
  return r.startsWith("auto:") && r !== AUTO_ARTIFACT_TAG;
}
function isUpstreamPrefill(row) { return is2ndLayerReviewer(row.human_reviewer); }

const state = {
  reviewer: "",
  decisionsHeaders: null,
  decisionsRows: null,
  cropUrls: null,
  colSizes: null,        // Map<"page|col", count> derived from crops, drives auto-artifact
  pdfPageOrder: null,    // Map<page_name, 1-based PDF index> derived from crops
  queue: [],
  queueIdx: 0,
  runId: "",
  originalStem: "",
  // Dictionary: Map<headword, gloss> + Map<firstWord, [headwords]> for prefix lookup.
  dict: null,
  dictByFirst: null,

  // PDF: pdfjsLib (lazy-loaded module), the loaded document, and the
  // panel's currently desired page. The renderTask is whatever is in
  // flight so we can cancel it on slot change.
  pdfLib: null,           // module namespace
  pdfDoc: null,           // PDFDocumentProxy
  pdfNumPages: 0,
  pdfRenderTask: null,    // current RenderTask
  pdfCache: new Map(),    // pageNumber → ImageBitmap (LRU)
  pdfCacheLimit: 6,
  pdfPanelOpen: true,
  pdfBaseScale: 1.5,      // tweakable; rendering scale relative to PDF default
  pdfOffset: 0,           // user-adjustable delta from the rule-based page index

  // Review-policy controls.
  threshold: DEFAULT_THRESHOLD,
  queueFilter: DEFAULT_FILTER,
  lonelyColSize: DEFAULT_LONELY_COL_SIZE,
  lonelyConf: DEFAULT_LONELY_CONF,

  // Set true after ingesting a decisions CSV in which any row's
  // human_reviewer starts with "auto:" (a 2nd-layer prefill file).
  is2ndLayer: false,
};

/* ---------- helpers ---------- */

function $(id) { return document.getElementById(id); }
function pad(n, w) { return String(n).padStart(w, "0"); }
function nowISO() { return new Date().toISOString(); }
function tsForFilename() {
  const d = new Date();
  return d.getFullYear().toString()
       + pad(d.getMonth()+1,2) + pad(d.getDate(),2) + "-"
       + pad(d.getHours(),2) + pad(d.getMinutes(),2) + pad(d.getSeconds(),2);
}
function cleanid(s) {
  if (s == null) return "";
  s = String(s).trim();
  if (s === "") return "";
  const f = Number(s);
  if (Number.isFinite(f) && Math.floor(f) === f) return String(Math.trunc(f));
  return s;
}
function setStatus(id, msg, kind) {
  const el = $(id);
  el.textContent = msg;
  el.className = "status" + (kind ? " " + kind : "");
}
function toast(msg, ms) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._h);
  toast._h = setTimeout(() => t.classList.add("hidden"), ms || 1400);
}
function translit(s) {
  return (s || "")
    .toLowerCase()
    .replaceAll("v", "ū")
    .replaceAll("q", "ū")
    .replaceAll("x", "š");
}

/* ---------- Möllendorff → Manchu Unicode ----------
 * Codepoints chosen to match the conventions used in the project's
 * comparison CSV (derived empirically by aligning ~50k roman/manchu pairs
 * from Liji_19-20). Digraphs are tried longest-first so `ng`, `dz` win
 * over n/g and d/z.
 * z (U+187A) and ts (U+1879) are not in XM_BiaoHei but are in Unicode
 * Manchu and supplied by Noto Sans Mongolian (loaded as a web-font
 * fallback in index.html). The CSS font-family list lets the browser pick
 * Noto per-glyph for any codepoint XMBiaoHei doesn't cover.
 */
const MANCHU_MAP = {
  "ng": "ᠩ", "dz": "ᡯ", "ts": "ᡮ",
  "š":  "ᡧ", "ū":  "ᡡ",
  "a":  "ᠠ", "b":  "ᠪ", "c":  "ᠴ", "d":  "ᡩ",
  "e":  "ᡝ", "f":  "ᡶ", "g":  "ᡤ", "h":  "ᡥ",
  "i":  "ᡳ", "j":  "ᠵ", "k":  "ᡴ", "l":  "ᠯ",
  "m":  "ᠮ", "n":  "ᠨ", "o":  "ᠣ", "p":  "ᡦ",
  "r":  "ᡵ", "s":  "ᠰ", "t":  "ᡨ", "u":  "ᡠ",
  "w":  "ᠸ", "y":  "ᠶ",
  // z (Möllendorff loanword consonant) shares the SIBE ZA letter with dz.
  // ž is rare; map to MANCHU ZHA which is the closest distinct glyph.
  "z":  "ᡯ", "ž":  "ᡷ",
};
const MANCHU_KEYS = Object.keys(MANCHU_MAP).sort((a,b) => b.length - a.length);

function romanToManchu(roman) {
  if (!roman) return "";
  const r = roman.toLowerCase();
  let out = "", i = 0;
  while (i < r.length) {
    let matched = null;
    for (const k of MANCHU_KEYS) {
      if (r.startsWith(k, i)) { matched = k; break; }
    }
    if (matched) {
      out += MANCHU_MAP[matched];
      i += matched.length;
    } else {
      // unknown char (digit, punctuation, latin not in map) — pass through
      out += r[i];
      i++;
    }
  }
  return out;
}

/* ---------- dictionary (origin.txt) ----------
 * Format: "headword = pos. translation [; example ; example]"
 * Headwords can be one or several space-separated tokens.
 * We index two ways:
 *   dict        : exact headword → gloss
 *   dictByFirst : first word of headword → [list of full headwords]
 * Lookup tries exact, then prefix (whole-word) under the same first word.
 */

async function loadDictionary() {
  try {
    const res = await fetch("origin.txt");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const text = await res.text();
    parseDictionary(text);
    console.log(`Dictionary loaded: ${state.dict.size} entries.`);
  } catch (e) {
    console.warn("Dictionary load failed:", e);
    state.dict = new Map();
    state.dictByFirst = new Map();
  }
}

function parseDictionary(text) {
  const dict = new Map();
  const byFirst = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const i = line.indexOf(" = ");
    if (i < 0) continue;
    const head = line.slice(0, i).trim().toLowerCase();
    const gloss = line.slice(i + 3).trim();
    if (!head || !gloss) continue;
    if (!dict.has(head)) dict.set(head, gloss);
    const first = head.split(/\s+/)[0];
    if (!byFirst.has(first)) byFirst.set(first, []);
    byFirst.get(first).push(head);
  }
  state.dict = dict;
  state.dictByFirst = byFirst;
}

/* ---------- gloss lookup ---------- */

function lookupGloss(token) {
  if (!token || !state.dict) return null;
  const t = token.trim().toLowerCase();
  if (!t) return null;
  // 1. exact match on the full token
  if (state.dict.has(t)) {
    return { kind: "exact", entries: [{ head: t, gloss: state.dict.get(t) }] };
  }
  // 2. prefix match: dictionary headwords whose first word equals t
  //    (covers "abka" → "abka", "abka na de", "abkai ejen", ...)
  const matches = state.dictByFirst.get(t);
  if (matches && matches.length) {
    const entries = matches.slice(0, 4).map(h => ({ head: h, gloss: state.dict.get(h) }));
    return { kind: "partial", entries };
  }
  // 3. last resort: dictionary headwords that start with t + non-word boundary
  //    (e.g. "abk" → "abka", "abkai ejen", ...)
  if (t.length >= 3) {
    const hits = [];
    for (const head of state.dict.keys()) {
      if (head.startsWith(t)) {
        hits.push(head);
        if (hits.length >= 4) break;
      }
    }
    if (hits.length) {
      return { kind: "stem", entries: hits.map(h => ({ head: h, gloss: state.dict.get(h) })) };
    }
  }
  return null;
}

function paintGloss(elId, token) {
  const el = $(elId);
  if (!el) return;
  const hit = lookupGloss(token);
  if (!hit) {
    el.textContent = "";
    el.classList.remove("hit-exact", "hit-partial", "hit-stem");
    el.dataset.kind = "";
    return;
  }
  el.classList.remove("hit-exact", "hit-partial", "hit-stem");
  el.classList.add("hit-" + hit.kind);
  el.dataset.kind = hit.kind;
  // Header tag: explicit label so the reviewer doesn't have to decode the
  // background color. "exact" = full token matched a headword;
  // "partial"/"stem" = headword starts with the token.
  el.innerHTML = "";
  const tag = document.createElement("div");
  tag.className = "gloss-tag tag-" + hit.kind;
  const labels = { exact: "exact match", partial: "partial match", stem: "partial match (stem)" };
  tag.textContent = labels[hit.kind] || hit.kind;
  el.appendChild(tag);
  for (const { head, gloss } of hit.entries) {
    const div = document.createElement("div");
    div.className = "gloss-line";
    const b = document.createElement("b");
    b.textContent = head;
    div.appendChild(b);
    div.appendChild(document.createTextNode(" — " + gloss));
    el.appendChild(div);
  }
}

/* ---------- PDF (vendored pdf.js) ----------
 * Loaded lazily so the rest of the app boots immediately. Render calls
 * are non-blocking; whichever render is in flight gets cancelled if the
 * user navigates away. Recently rendered pages are kept as ImageBitmaps
 * in a tiny LRU so re-visits paint instantly.
 */

async function loadPdfJs() {
  if (state.pdfLib) return state.pdfLib;
  const lib = await import("./vendor/pdfjs/pdf.mjs");
  // Worker must be a separate script; pdf.js is happy to spawn it from a URL.
  lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.mjs", import.meta.url).href;
  state.pdfLib = lib;
  return lib;
}

async function ingestPdf(file) {
  setStatus("status-pdf", "loading…");
  try {
    const lib = await loadPdfJs();
    const buf = await file.arrayBuffer();
    const doc = await lib.getDocument({ data: buf }).promise;
    state.pdfDoc = doc;
    state.pdfNumPages = doc.numPages;
    state.pdfCache.clear();
    // Restore any per-run page offset the reviewer set previously.
    try {
      const saved = parseInt(localStorage.getItem("pdf-offset:" + state.runId) || "0", 10);
      if (Number.isFinite(saved)) state.pdfOffset = saved;
    } catch (_) {}
    // Sanity-check: warn if crop count doesn't match PDF page count.
    let warn = "";
    if (state.pdfPageOrder) {
      const crops = state.pdfPageOrder.size;
      if (crops !== doc.numPages) {
        warn = ` ⚠ ${crops} crop pages vs ${doc.numPages} PDF pages — use ◀▶ to align`;
      }
    }
    setStatus("status-pdf",
      `${doc.numPages} pages loaded${warn}`, warn ? "err" : "ok");
    // If we're already in review mode, paint the current slot's page.
    if (!$("review").classList.contains("hidden")) renderPdfForCurrent();
    if ($("pdf-panel")) $("pdf-panel").classList.remove("hidden");
  } catch (e) {
    console.error(e);
    setStatus("status-pdf", "load error: " + e.message, "err");
  }
}

// Map page_name → 1-based PDF index using the position of the page in the
// sorted unique crop list (the same pages exist in both PDF and crops, so
// position is a reliable mapping even when source pages are missing).
// Fall back to a "n - 1" arithmetic rule if the crop index isn't built yet.
// A user-set offset (state.pdfOffset) is added on top to handle cases where
// the PDF and crops have a different starting point.
function pdfPageNumberFor(pageName) {
  if (!pageName) return null;
  let pdfPage = null;
  // Strategy 1: look up the page in the sorted crops list (most reliable
  // when the crops folder and PDF cover the same set of pages).
  if (state.pdfPageOrder && state.pdfPageOrder.has(pageName)) {
    pdfPage = state.pdfPageOrder.get(pageName);
  } else {
    // Strategy 2: arithmetic fallback. Suffix → integer, normalize against
    // the smallest known suffix so the first crop maps to PDF page 1.
    const m = String(pageName).match(/(\d+)$/);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    let base = 1;
    if (state.pdfPageOrder && state.pdfPageOrder.size) {
      const firstKey = state.pdfPageOrder.keys().next().value;
      const fm = String(firstKey).match(/(\d+)$/);
      if (fm) base = parseInt(fm[1], 10);
    } else if (state.decisionsRows && state.decisionsRows.length) {
      // last-ditch: derive base from the smallest page number in decisions
      let smallest = Infinity;
      for (const r of state.decisionsRows) {
        const sm = String(r.page || "").match(/(\d+)$/);
        if (sm) smallest = Math.min(smallest, parseInt(sm[1], 10));
      }
      if (Number.isFinite(smallest)) base = smallest;
    }
    pdfPage = n - base + 1;
  }
  pdfPage += (state.pdfOffset || 0);
  if (pdfPage < 1 || pdfPage > state.pdfNumPages) return null;
  return pdfPage;
}

function nudgePdf(delta) {
  if (!state.pdfDoc) return;
  // Verify the new offset would still produce an in-range page for the
  // current slot; if not, refuse.
  const r = currentRow(); if (!r) return;
  const m = String(r.page).match(/(\d+)$/); if (!m) return;
  const n = parseInt(m[1], 10);
  const proposed = (n - 1) + (state.pdfOffset + delta);
  if (proposed < 1 || proposed > state.pdfNumPages) {
    toast("can't go further — out of PDF range");
    return;
  }
  state.pdfOffset += delta;
  try { localStorage.setItem("pdf-offset:" + state.runId, String(state.pdfOffset)); } catch (_) {}
  renderPdfForCurrent();
}

function resetPdfOffset() {
  state.pdfOffset = 0;
  try { localStorage.removeItem("pdf-offset:" + state.runId); } catch (_) {}
  renderPdfForCurrent();
}

function lruTouch(pageNumber, bitmap) {
  // Re-insert at the end so iteration order keeps "most recent" last.
  state.pdfCache.delete(pageNumber);
  state.pdfCache.set(pageNumber, bitmap);
  while (state.pdfCache.size > state.pdfCacheLimit) {
    const oldest = state.pdfCache.keys().next().value;
    const b = state.pdfCache.get(oldest);
    if (b && b.close) b.close();
    state.pdfCache.delete(oldest);
  }
}

async function renderPdfPage(pageNumber) {
  // Cancel anything in flight — only the most recent request wins.
  if (state.pdfRenderTask) {
    try { state.pdfRenderTask.cancel(); } catch (_) {}
    state.pdfRenderTask = null;
  }
  const canvas = $("pdf-canvas");
  const status = $("pdf-status");
  if (!canvas) return;

  // Cache hit? Paint instantly, no spinner.
  if (state.pdfCache.has(pageNumber)) {
    const bm = state.pdfCache.get(pageNumber);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = bm.width; canvas.height = bm.height;
    canvas.style.width = (bm.width / dpr) + "px";
    canvas.style.height = (bm.height / dpr) + "px";
    canvas.getContext("2d").drawImage(bm, 0, 0);
    status.classList.add("hidden");
    return;
  }

  status.textContent = "rendering…";
  status.classList.remove("hidden", "error");

  let page;
  try {
    page = await state.pdfDoc.getPage(pageNumber);
  } catch (e) {
    status.textContent = "page error";
    status.classList.add("error");
    console.warn(e);
    return;
  }

  // Fit the page to the wrap — width or height, whichever is the binding
  // constraint. Render at devicePixelRatio for crisp text on hi-DPI screens.
  const wrap = $("pdf-canvas-wrap");
  const wrapWidth = (wrap.clientWidth || 800) - 16;
  const wrapHeight = (wrap.clientHeight || 800) - 16;
  const natural = page.getViewport({ scale: 1 });
  const scaleW = wrapWidth / natural.width;
  const scaleH = wrapHeight / natural.height;
  const fitScale = Math.max(0.3, Math.min(scaleW, scaleH));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const view = page.getViewport({ scale: fitScale * dpr });

  // The canvas backing store renders at DPR for crispness; CSS sets the
  // displayed size so it visually fits the wrap.
  canvas.width = view.width;
  canvas.height = view.height;
  canvas.style.width = (view.width / dpr) + "px";
  canvas.style.height = (view.height / dpr) + "px";

  const task = page.render({ canvasContext: canvas.getContext("2d"), viewport: view });
  state.pdfRenderTask = task;
  try {
    await task.promise;
    // Cache as ImageBitmap for instant re-blit.
    try {
      const bm = await createImageBitmap(canvas);
      lruTouch(pageNumber, bm);
    } catch (_) { /* cache miss, no biggie */ }
    if (state.pdfRenderTask === task) {
      status.classList.add("hidden");
      state.pdfRenderTask = null;
    }
  } catch (e) {
    if (e && e.name === "RenderingCancelledException") {
      // Expected on rapid navigation; the next render will clear the spinner.
      return;
    }
    console.warn("pdf render error:", e);
    status.textContent = "render error";
    status.classList.add("error");
  }
}

function renderPdfForCurrent() {
  if (!state.pdfDoc) return;
  const panel = $("pdf-panel");
  if (!panel) return;
  panel.classList.remove("hidden");
  if (!state.pdfPanelOpen) return;     // user has it collapsed
  const r = currentRow();
  if (!r) return;
  const pageNumber = pdfPageNumberFor(r.page);
  const off = state.pdfOffset || 0;
  const offLabel = off === 0 ? "" : ` · offset ${off > 0 ? "+" + off : off}`;
  // Indicate which mapping strategy is being used.
  const strat = (state.pdfPageOrder && state.pdfPageOrder.has(r.page))
    ? "by-crops"
    : "by-arithmetic";
  $("pdf-meta").textContent = pageNumber
    ? `${r.page} → PDF ${pageNumber}/${state.pdfNumPages} · ${strat}${offLabel}`
    : `${r.page} (no matching PDF page · ${strat})${offLabel}`;
  if (!pageNumber) {
    // Clear canvas so a stale page from another slot isn't shown.
    const c = $("pdf-canvas"); c.width = 0; c.height = 0;
    $("pdf-status").classList.add("hidden");
    return;
  }
  // Defer to next frame so the wrap has a measurable height after any
  // pending layout (e.g. first PDF render right after upload).
  requestAnimationFrame(() => renderPdfPage(pageNumber));
}

function togglePdfPanel() {
  state.pdfPanelOpen = !state.pdfPanelOpen;
  const panel = $("pdf-panel");
  const btn = $("btn-pdf-toggle");
  if (state.pdfPanelOpen) {
    panel.classList.remove("collapsed");
    btn.textContent = "📄 hide";
    renderPdfForCurrent();
  } else {
    panel.classList.add("collapsed");
    btn.textContent = "📄 show";
    if (state.pdfRenderTask) { try { state.pdfRenderTask.cancel(); } catch (_) {} state.pdfRenderTask = null; }
    $("pdf-status").classList.add("hidden");
  }
}

/* ---------- CSV parse / write (PapaParse) ---------- */

function parseCSV(text) {
  const r = Papa.parse(text, {
    header: true,
    skipEmptyLines: false,
    dynamicTyping: false,
  });
  if (r.errors && r.errors.length) {
    const fatal = r.errors.find(e => e.code !== "TooFewFields" && e.code !== "TooManyFields");
    if (fatal) console.warn("CSV parse warnings:", r.errors);
  }
  const rows = r.data.filter(row => Object.values(row).some(v => v !== "" && v != null));
  return { headers: r.meta.fields, rows };
}

function writeCSV(headers, rows) {
  return Papa.unparse({ fields: headers, data: rows }, {
    newline: "\n",
    quotes: true,
  });
}

/* ---------- file readers ---------- */

function readFileText(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.onerror = () => rej(fr.error);
    fr.readAsText(file, "utf-8");
  });
}

/* ---------- ingest decisions CSV ---------- */

async function ingestDecisions(file) {
  const text = await readFileText(file);
  const { headers, rows } = parseCSV(text);
  for (const c of HUMAN_COLS) {
    if (!headers.includes(c)) headers.push(c);
  }
  for (const r of rows) {
    for (const c of HUMAN_COLS) if (r[c] == null) r[c] = "";
  }

  state.decisionsHeaders = headers;
  state.decisionsRows = rows;

  // Detect "2nd-layer" prefill files. If any row was reviewed by an "auto:*"
  // agent (other than this app's own auto-artifact stamp, which would only
  // ever be in a CSV exported from this app and re-uploaded), expose the
  // 2nd-layer-defers filter option and tag state for downstream branches.
  let prefillCount = 0, deferCount = 0;
  for (const r of rows) {
    if (isUpstreamPrefill(r)) prefillCount++;
    if ((r.human_reviewer || "") === SECOND_LAYER_DEFER_TAG) deferCount++;
  }
  state.is2ndLayer = prefillCount > 0;
  applySecondLayerVisibility();

  const stem = file.name.replace(/\.csv$/i, "");
  state.originalStem = stem;
  const m = stem.match(/__(.+)$/);
  state.runId = m ? m[1] : (rows[0] && rows[0].run_id) || "unknown-run";

  const detail = state.is2ndLayer
    ? ` · 2nd-layer prefills: ${prefillCount} (${deferCount} await human)`
    : "";
  setStatus("status-decisions",
    `${rows.length} rows loaded · run ${state.runId}${detail}`, "ok");

  restoreFromLocalStorage();
  recomputeStats();
}

// Show/hide the 2nd-layer-defers option in the filter dropdown based on
// whether a 2nd-layer CSV is loaded. If the dropdown's current value is the
// 2nd-layer option but no such file is loaded, revert to the default.
function applySecondLayerVisibility() {
  const opt = document.querySelector('#opt-filter option.opt-2nd-layer');
  const sel = $("opt-filter");
  if (!opt) return;
  if (state.is2ndLayer) {
    opt.hidden = false;
    opt.disabled = false;
    // If a prior session saved the 2nd-layer filter but the dropdown couldn't
    // reflect it (option was hidden at restore time), select it now.
    if (sel && state.queueFilter === "second_layer_defers_only") {
      sel.value = "second_layer_defers_only";
    }
  } else {
    opt.hidden = true;
    opt.disabled = true;
    if (state.queueFilter === "second_layer_defers_only") {
      state.queueFilter = DEFAULT_FILTER;
      if (sel) sel.value = DEFAULT_FILTER;
      try { localStorage.setItem("review-filter", DEFAULT_FILTER); } catch (_) {}
    }
  }
}

/* ---------- ingest crops folder ---------- */

function ingestCrops(fileList) {
  const map = new Map();
  // Collect unique page names from the crop filenames so we can map each
  // page → PDF index by position. This matches the PDF page order without
  // relying on arithmetic from the page-name suffix (which can drift when
  // the source has dropped pages).
  const pageNames = new Set();
  // Also count how many crops sit in each (page, col) — used by the
  // auto-artifact heuristic to find "lonely" columns with 1-2 words.
  const colSizes = new Map();
  for (const f of fileList) {
    if (!/\.png$/i.test(f.name)) continue;
    const base = f.name.split("/").pop();
    map.set(base, URL.createObjectURL(f));
    // Filename pattern: <page>_c<col>-r<row>.png — split on _c.
    const m = base.match(/^(.+?)_c(\d+)-r\d+\.png$/i);
    if (m) {
      pageNames.add(m[1]);
      const key = `${m[1]}|${parseInt(m[2], 10)}`;
      colSizes.set(key, (colSizes.get(key) || 0) + 1);
    }
  }
  state.cropUrls = map;
  state.colSizes = colSizes;
  // Sort lexicographically (002, 003, ..., 178 sort correctly because all
  // are zero-padded to 3 digits) and build name → 1-based index.
  const sorted = [...pageNames].sort();
  state.pdfPageOrder = new Map(sorted.map((name, i) => [name, i + 1]));
  setStatus("status-crops",
    `${map.size} PNGs · ${sorted.length} pages indexed`, "ok");
  recomputeStats();
}

/* ---------- crop filename rule ---------- */

function cropFilename(page, col, row) {
  return `${page}_c${pad(cleanid(col), 2)}-r${pad(cleanid(row), 3)}.png`;
}

/* ---------- auto-accept + queue build ---------- */

// Auto-accept policy: a row qualifies for auto-accept when its decision is
// pick/substitute and confidence ≥ threshold. Defers and artifacts never
// auto-accept regardless of confidence.
function qualifiesForAutoAccept(r) {
  const conf = parseFloat(r.confidence);
  const dec = (r.agent_decision || "").toLowerCase();
  return Number.isFinite(conf) && conf >= state.threshold &&
         (dec === "pick" || dec === "substitute");
}

// Queue filter: which rows the reviewer wants to see in the queue.
//   below_and_defers (default)  : everything that doesn't qualify for auto-accept
//   defers_only                 : only defers
//   below_only                  : pick/substitute below threshold, skip defers
//   second_layer_defers_only    : only rows the 2nd-layer agent punted on
//                                 (human_reviewer == auto:defer-to-human).
//                                 Only meaningful for 2nd-layer prefill CSVs.
//   all                         : everything (even auto-accept-eligible rows)
function passesQueueFilter(r) {
  const dec = (r.agent_decision || "").toLowerCase();
  const isDefer = dec === "defer";
  const isAutoEligible = qualifiesForAutoAccept(r);
  switch (state.queueFilter) {
    case "defers_only": return isDefer;
    case "below_only":  return !isAutoEligible && !isDefer;
    case "second_layer_defers_only":
      return (r.human_reviewer || "") === SECOND_LAYER_DEFER_TAG;
    case "all":         return true;
    case "below_and_defers":
    default:            return !isAutoEligible || isDefer;
  }
}

// True when the row's current human decision marks it as artifact/delete,
// regardless of whether it came via the auto-stamp ("artifact") path or
// the human-click ("override" with empty/"-" token) path.
function isArtifactDecision(r) {
  const hd = (r.human_decision || "");
  if (hd === "artifact") return true;
  if (hd === "override") {
    const tok = (r.human_final_token || "").trim();
    return tok === "" || tok === "-";
  }
  return false;
}

// Auto-artifact heuristic: a row qualifies when (a) its (page,col) has
// ≤ state.lonelyColSize words per the crop index, AND (b) the agent either
// deferred OR confidence < state.lonelyConf. Requires the crop index.
function qualifiesForAutoArtifact(r) {
  if (!state.colSizes) return false;
  const page = r.page;
  const col = parseInt(cleanid(r.col_id), 10);
  if (!Number.isFinite(col)) return false;
  const sz = state.colSizes.get(`${page}|${col}`) || 0;
  if (sz === 0 || sz > state.lonelyColSize) return false;

  const conf = parseFloat(r.confidence);
  const dec = (r.agent_decision || "").toLowerCase();
  return dec === "defer" ||
         (Number.isFinite(conf) && conf < state.lonelyConf);
}

// Stamp auto-artifact rows; reverse rows that were auto-stamped but no longer
// qualify. Stamps over (a) empty rows and (b) prior auto-accept stamps
// (which weren't human-vetted). Never disturbs true human decisions — those
// have human_decision = "override" or a non-AUTO_ARTIFACT_TAG reviewer.
function autoArtifactPrePass() {
  const ts = nowISO();
  let stamped = 0, unstamped = 0;
  for (const r of state.decisionsRows) {
    const hd = r.human_decision || "";
    const eligible = qualifiesForAutoArtifact(r);
    const isAutoArtStamp = hd === "artifact" && r.human_reviewer === AUTO_ARTIFACT_TAG;
    const isAutoAccept = hd === "accept" && !isUpstreamPrefill(r);   // produced only by autoAcceptPrePass
    // Upstream 2nd-layer prefills (including its auto:defer-to-human rows
    // which have empty human_decision) must not be overwritten by this app's
    // heuristic. The reviewer reaches them via the dedicated filter instead.
    const isOverwritable = !isUpstreamPrefill(r) && (hd === "" || isAutoAccept);
    if (isOverwritable && eligible) {
      r.human_decision = "artifact";
      r.human_final_token = "-";
      r.human_reviewer = AUTO_ARTIFACT_TAG;
      r.human_timestamp = ts;
      stamped++;
    } else if (isAutoArtStamp && !eligible) {
      r.human_decision = "";
      r.human_final_token = "";
      r.human_reviewer = "";
      r.human_timestamp = "";
      unstamped++;
    }
  }
  return { stamped, unstamped };
}

// Apply the current threshold + filter to the loaded rows. Idempotent and
// reversible: rows that previously auto-accepted but no longer qualify get
// unstamped; newly-eligible rows get stamped. Human-touched rows (the
// reviewer's overrides or artifact decisions) are never disturbed.
function autoAcceptPrePass() {
  const ts = nowISO();
  let stamped = 0, unstamped = 0;
  for (const r of state.decisionsRows) {
    const hd = r.human_decision || "";
    // Never touch upstream prefills — even the auto:defer-to-human rows
    // (empty human_decision) belong to the 2nd-layer agent's bookkeeping.
    if (isUpstreamPrefill(r)) continue;
    const eligible = qualifiesForAutoAccept(r);
    if (hd === "" && eligible) {
      r.human_decision = "accept";
      r.human_final_token = r.agent_chosen || "";
      r.human_reviewer = state.reviewer;
      r.human_timestamp = ts;
      stamped++;
    } else if (hd === "accept" && !eligible) {
      // Was auto-accepted under a previous threshold but isn't anymore.
      // (Human overrides won't be here; their human_decision is "override".)
      r.human_decision = "";
      r.human_final_token = "";
      r.human_reviewer = "";
      r.human_timestamp = "";
      unstamped++;
    }
  }
  return { stamped, unstamped };
}

function buildQueue() {
  // The queue is every row that passes the active filter, sorted by slot_id.
  // The reviewer can still navigate to rows they've already decided — we
  // detect existing decisions in renderSlot() and paint the banner.
  const q = [];
  const showAll = state.queueFilter === "all";
  const isSecondLayerDeferFilter = state.queueFilter === "second_layer_defers_only";
  state.decisionsRows.forEach((r, i) => {
    const hd = r.human_decision || "";
    const wasAutoAccepted = hd === "accept" && qualifiesForAutoAccept(r);
    const wasAutoArtifact = hd === "artifact" && r.human_reviewer === AUTO_ARTIFACT_TAG;
    // 2nd-layer prefills with a concrete decision (accept/override/artifact)
    // are pre-decided and should be skipped from default queues — same as
    // our own auto-stamps. The auto:defer-to-human rows have empty hd so
    // this predicate doesn't catch them; they flow through the filter below.
    const isUpstreamDecided = hd !== "" && isUpstreamPrefill(r);
    // Auto-stamped rows never need review by default. The "all" filter is
    // the escape hatch: include them so the reviewer can audit pre-fills.
    // The dedicated 2nd-layer-defers filter also bypasses the skip so the
    // user can audit upstream-decided rows if they explicitly ask (none of
    // them will pass the filter anyway, but keeping the branch symmetric).
    if ((wasAutoAccepted || wasAutoArtifact || isUpstreamDecided) &&
        !showAll && !isSecondLayerDeferFilter) return;
    if (!passesQueueFilter(r)) return;
    q.push(i);
  });
  q.sort((a, b) => {
    const sa = state.decisionsRows[a].slot_id || "";
    const sb = state.decisionsRows[b].slot_id || "";
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  });
  state.queue = q;
}

/* ---------- stats / dashboard ---------- */

function recomputeStats() {
  const ready = state.decisionsRows && state.cropUrls && state.reviewer;
  if (!ready) return;

  // Artifact pre-pass first so the more specific rule wins when a row is
  // eligible for both. Each pre-pass only touches empty rows or its own
  // tagged stamps, so they don't fight each other.
  const dArt = autoArtifactPrePass();
  const dAcc = autoAcceptPrePass();
  if (dAcc.stamped || dAcc.unstamped || dArt.stamped || dArt.unstamped) persist();
  buildQueue();
  if (state.queueIdx >= state.queue.length) state.queueIdx = 0;

  const total = state.decisionsRows.length;
  let auto = 0, autoArt = 0, humanArt = 0, done = 0, eligibleArt = 0;
  let upstreamPrefill = 0;   // 2nd-layer accept/override/artifact rows
  for (const r of state.decisionsRows) {
    if (qualifiesForAutoArtifact(r)) eligibleArt++;
    const hd = r.human_decision || "";
    if (hd === "") continue;
    if (isUpstreamPrefill(r)) {
      // 2nd-layer agent already pre-filled this row. Bucket it with the
      // auto-accept count (so "to review" reflects only what's actually
      // queued) but track it separately for the label breakdown.
      auto++;
      upstreamPrefill++;
      if (hd === "artifact" || isArtifactDecision(r)) humanArt++;
      continue;
    }
    if (hd === "accept" && qualifiesForAutoAccept(r)) {
      auto++;
    } else if (hd === "artifact" && r.human_reviewer === AUTO_ARTIFACT_TAG) {
      autoArt++;
    } else if (isArtifactDecision(r)) {
      // Old human-clicked artifact (override + empty/"-" token) — same intent
      // as auto-artifact; count it so the stat reflects actual work done.
      humanArt++;
    } else {
      done++;
    }
  }
  const artTotal = autoArt + humanArt;

  $("stat-total").textContent = total;
  $("stat-auto").textContent = auto;
  $("stat-queue").textContent = state.queue.length;
  $("stat-done").textContent = done;
  const elArt = $("stat-auto-art");
  // Show total artifacts (auto-stamped + human-clicked). When prior human
  // decisions block auto-stamping, the breakdown explains why.
  if (elArt) {
    elArt.textContent = humanArt > 0
      ? `${artTotal} (${autoArt} auto + ${humanArt} manual)`
      : `${artTotal}`;
  }
  // Diagnostic readout for the auto-artifact rule. Always visible so the
  // user can immediately see whether the heuristic found candidates and
  // why something isn't getting stamped.
  const diag = $("stat-auto-art-diag");
  if (diag) {
    const colN = state.colSizes ? state.colSizes.size : 0;
    diag.textContent =
      `colSizes=${colN}, eligible=${eligibleArt}, ` +
      `stamped=${autoArt}, blocked-by-human-override=${eligibleArt - autoArt - humanArt}`;
  }

  // First-pass debug breadcrumb. One-shot per session.
  if (!state._artifactDebugShown) {
    state._artifactDebugShown = true;
    // How many eligible rows are still untouched (so could be stamped on a
    // future call), vs already covered by some artifact-equivalent decision.
    let blockedByHuman = 0;
    for (const r of state.decisionsRows) {
      if (!qualifiesForAutoArtifact(r)) continue;
      if (isArtifactDecision(r)) continue;            // already an artifact
      const hd = r.human_decision || "";
      if (hd === "" || hd === "accept") continue;     // stampable
      blockedByHuman++;                                // human override w/ non-empty token
    }
    if (eligibleArt > 0) {
      const parts = [];
      if (autoArt) parts.push(`${autoArt} auto-stamped`);
      if (humanArt) parts.push(`${humanArt} already marked artifact by you`);
      if (blockedByHuman) parts.push(`${blockedByHuman} kept as your override`);
      toast(`Auto-artifact: ${eligibleArt} eligible → ${parts.join(", ") || "0 actioned"}`, 6500);
    } else {
      toast(`Auto-artifact: 0 eligible. Make sure the crops folder is loaded.`, 4000);
    }
  }
  const autoLab = $("stat-auto-label");
  if (autoLab) {
    autoLab.textContent = upstreamPrefill > 0
      ? `auto-accepted (≥${state.threshold.toFixed(2)} + ${upstreamPrefill} 2nd-layer prefill)`
      : `auto-accepted (≥${state.threshold.toFixed(2)})`;
  }
  const artLab = $("stat-auto-art-label");
  if (artLab) artLab.textContent =
    `auto-artifact (col ≤ ${state.lonelyColSize}, conf < ${state.lonelyConf.toFixed(2)})`;
  $("dashboard").classList.remove("hidden");
}

/* ---------- render one slot ---------- */

function currentRow() {
  if (state.queueIdx < 0 || state.queueIdx >= state.queue.length) return null;
  return state.decisionsRows[state.queue[state.queueIdx]];
}

function renderSlot() {
  const r = currentRow();
  if (!r) {
    $("progress").textContent = `${state.queue.length} / ${state.queue.length} — done`;
    toast("Queue complete. Click ‘Download CSV’ to export.", 3500);
    return;
  }

  $("progress").textContent = `${state.queueIdx + 1} / ${state.queue.length}`;
  $("slot-meta").textContent =
    `${r.slot_id} · ${r.page} · col=${r.col_id} row=${r.row_id} · agent=${r.agent_decision} · conf=${r.confidence}`;

  // image
  const fname = cropFilename(r.page, r.col_id, r.row_id);
  const url = state.cropUrls.get(fname);
  const img = $("crop-img"), miss = $("crop-missing");
  if (url) {
    img.src = url; img.classList.remove("hidden");
    miss.classList.add("hidden");
  } else {
    img.removeAttribute("src"); img.classList.add("hidden");
    miss.textContent = `image not found: ${fname}`;
    miss.classList.remove("hidden");
  }

  // streams
  $("roman-c").textContent = r.c || "—";
  $("roman-l").textContent = r.l || "—";
  $("roman-p").textContent = r.p || "—";
  $("manchu-c").textContent = romanToManchu(r.c);
  $("manchu-l").textContent = romanToManchu(r.l);
  $("manchu-p").textContent = romanToManchu(r.p);

  // dictionary glosses under each Roman/Manchu pair
  paintGloss("gloss-c", r.c);
  paintGloss("gloss-l", r.l);
  paintGloss("gloss-p", r.p);
  paintGloss("gloss-override", "");

  // agent badge + agent-of-record marking + confidence chip on the chosen stream
  const agentSrc = (r.agent_source || "").toLowerCase();
  const conf = parseFloat(r.confidence);
  const confLabel = Number.isFinite(conf) ? conf.toFixed(2) : "";
  for (const s of ["c","l","p"]) {
    const node = document.querySelector(`.stream[data-src="${s}"]`);
    node.classList.remove("selected", "agent-of-record", "user-picked");
    const badge = node.querySelector(".agent-badge");
    const tag = node.querySelector(".picked-tag");
    const chip = $("conf-" + s);
    badge.classList.toggle("hidden", s !== agentSrc);
    tag.classList.add("hidden");
    chip.classList.add("hidden");
    chip.classList.remove("conf-low","conf-mid","conf-high");
    if (s === agentSrc) {
      node.classList.add("agent-of-record");
      if (confLabel) {
        let cls = "conf-low";
        if (Number.isFinite(conf)) {
          if (conf >= state.threshold) cls = "conf-high";
          else if (conf >= 0.70) cls = "conf-mid";
        }
        chip.textContent = confLabel;
        chip.classList.add(cls);
        chip.classList.remove("hidden");
      }
    }
  }

  // model agreement: highlight when 2-of-3 or 3-of-3 model boxes match
  // (compared case-insensitively after trimming).
  paintAgreement(r);

  // override box
  $("override-input").value = "";
  $("manchu-override").textContent = "";
  $("override-stream").querySelector(".picked-tag").classList.add("hidden");

  // agent info panel
  $("ai-decision").textContent = r.agent_decision || "—";
  $("ai-conf").textContent = r.confidence || "—";
  $("ai-chosen").textContent = r.agent_chosen || "—";
  $("ai-source-tag").textContent = r.agent_source ? `(${r.agent_source})` : "";
  $("ai-reasoning").textContent = r.reasoning || "—";

  // current-decision banner + per-stream "your pick" tag
  paintExistingDecision(r);

  // Kick the PDF render last, asynchronously, so all the synchronous DOM
  // updates above paint immediately. Any in-flight render is cancelled.
  renderPdfForCurrent();
}

function paintAgreement(r) {
  // Normalize each model's token; empty strings don't count as agreement.
  const norm = s => (s || "").trim().toLowerCase();
  const tokens = { c: norm(r.c), l: norm(r.l), p: norm(r.p) };
  // Clear any prior state first.
  for (const s of ["c","l","p"]) {
    const node = document.querySelector(`.stream[data-src="${s}"]`);
    node.classList.remove("agree-pair", "agree-all");
    const chip = $("agree-" + s);
    chip.classList.add("hidden");
    chip.classList.remove("agree-pair", "agree-all");
    chip.textContent = "";
  }
  // Count occurrences of each non-empty token.
  const counts = new Map();
  for (const s of ["c","l","p"]) {
    const t = tokens[s];
    if (!t) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  // Apply per-stream — every stream that shares a token with another gets
  // styled. The pair/all class is chosen by the matching group's size.
  for (const s of ["c","l","p"]) {
    const t = tokens[s];
    if (!t) continue;
    const n = counts.get(t) || 0;
    if (n < 2) continue;
    const node = document.querySelector(`.stream[data-src="${s}"]`);
    const chip = $("agree-" + s);
    const cls = n === 3 ? "agree-all" : "agree-pair";
    node.classList.add(cls);
    chip.classList.remove("hidden");
    chip.classList.add(cls);
    chip.textContent = n === 3 ? "all agree" : "2-of-3";
  }
}

function paintExistingDecision(r) {
  const banner = $("current-decision-banner");
  const hd = r.human_decision || "";
  if (!hd) {
    banner.classList.add("hidden");
    banner.classList.remove("danger");
    return;
  }
  banner.classList.remove("hidden", "danger");
  const tok = r.human_final_token || "";
  const upstream = isUpstreamPrefill(r);
  // Short label for the source of the prefill — e.g. "auto:second-layer-v0.5.2"
  // becomes "(2nd-layer agent)", "auto:first-agent-high-conf" stays explicit.
  const upstreamLabel = upstream
    ? (r.human_reviewer === "auto:first-agent-high-conf"
        ? " · 1st-agent high-confidence prefill"
        : ` · 2nd-layer prefill (${r.human_reviewer})`)
    : "";
  let kind = hd, label = tok;
  if (hd === "override" && (tok === "" || tok === "-")) {
    kind = upstream ? `artifact${upstreamLabel}` : "artifact";
    label = "(deleted as artifact)";
    banner.classList.add("danger");
  } else if (hd === "override") {
    // figure out if it matches one of the streams
    const streamMatch = ["c","l","p"].find(s => (r[s] || "") === tok);
    if (streamMatch) {
      kind = upstream ? `pick stream${upstreamLabel}` : "pick stream";
      label = `${tok} (from ${streamMatch})`;
      const node = document.querySelector(`.stream[data-src="${streamMatch}"]`);
      node.classList.add("user-picked");
      node.querySelector(".picked-tag").classList.remove("hidden");
    } else {
      kind = upstream ? `typed override${upstreamLabel}` : "typed override";
      // also paint the override box
      $("override-stream").classList.add("user-picked");
      $("override-stream").querySelector(".picked-tag").classList.remove("hidden");
      $("override-input").value = tok;
      $("manchu-override").textContent = romanToManchu(tok);
      paintGloss("gloss-override", tok);
    }
  } else if (hd === "accept") {
    kind = upstream
      ? `accept${upstreamLabel}`
      : `accept (auto ≥${state.threshold.toFixed(2)})`;
    label = tok;
  } else if (hd === "artifact") {
    // Our auto-artifact stamp lands here. Show it in red so the reviewer
    // notices the row is pre-filled and can clear/override if it's wrong.
    kind = r.human_reviewer === AUTO_ARTIFACT_TAG
      ? "auto-artifact (lonely col + disagree)"
      : (upstream ? `artifact${upstreamLabel}` : "artifact");
    label = "(deleted as artifact)";
    banner.classList.add("danger");
  }
  $("cd-kind").textContent = kind;
  $("cd-token").textContent = label;
  $("cd-meta").textContent = r.human_timestamp
    ? `by ${r.human_reviewer || "?"} · ${r.human_timestamp.replace("T"," ").slice(0,19)}`
    : "";
}

/* ---------- decision recording ---------- */

function recordDecision(kind, token) {
  const r = currentRow();
  if (!r) return;
  if (kind === "artifact") {
    // "-" in human_final_token is the explicit delete-marker.
    // apply_agent_decisions.py handles it as human_override with this
    // sentinel; downstream treats the row as a delete.
    r.human_decision = "override";
    r.human_final_token = "-";
  } else if (kind === "override") {
    r.human_decision = "override";
    r.human_final_token = (token || "").trim();
  } else if (kind === "clear") {
    r.human_decision = "";
    r.human_final_token = "";
    r.human_reviewer = "";
    r.human_timestamp = "";
    persist();
    recomputeDoneCount();
    renderSlot();    // stay on this slot, redraw
    return;
  } else {
    return;
  }
  r.human_reviewer = state.reviewer;
  r.human_timestamp = nowISO();
  persist();
  recomputeDoneCount();
  next();
}

function recomputeDoneCount() {
  let done = 0, auto = 0, autoArt = 0;
  for (const r of state.decisionsRows) {
    const hd = r.human_decision || "";
    if (hd === "") continue;
    if (isUpstreamPrefill(r)) auto++;
    else if (hd === "accept" && qualifiesForAutoAccept(r)) auto++;
    else if (hd === "artifact" && r.human_reviewer === AUTO_ARTIFACT_TAG) autoArt++;
    else done++;
  }
  $("stat-done").textContent = done;
  $("stat-auto").textContent = auto;
  const elArt = $("stat-auto-art");
  if (elArt) elArt.textContent = autoArt;
}

function next() { state.queueIdx++; renderSlot(); }
function prev() { if (state.queueIdx > 0) { state.queueIdx--; renderSlot(); } }

/* ---------- localStorage persistence ---------- */

function persistKey() { return "review:" + state.runId; }

function persist() {
  if (!state.runId || !state.decisionsRows) return;
  const payload = { reviewer: state.reviewer, queueIdx: state.queueIdx, human: {} };
  for (const r of state.decisionsRows) {
    const hd = r.human_decision || "";
    if (hd !== "") {
      payload.human[r.slot_id] = {
        d: hd,
        t: r.human_final_token || "",
        r: r.human_reviewer || "",
        s: r.human_timestamp || "",
      };
    }
  }
  try { localStorage.setItem(persistKey(), JSON.stringify(payload)); }
  catch (e) { console.warn("localStorage persist failed:", e); }
}

function restoreFromLocalStorage() {
  if (!state.runId || !state.decisionsRows) return;
  let raw;
  try { raw = localStorage.getItem(persistKey()); }
  catch (_) { return; }
  if (!raw) return;
  let payload;
  try { payload = JSON.parse(raw); } catch (_) { return; }
  const restored = payload.human || {};
  let n = 0;
  for (const r of state.decisionsRows) {
    const x = restored[r.slot_id];
    if (x) {
      r.human_decision = x.d;
      r.human_final_token = x.t;
      r.human_reviewer = x.r;
      r.human_timestamp = x.s;
      n++;
    }
  }
  if (typeof payload.queueIdx === "number") state.queueIdx = payload.queueIdx;
  if (n > 0) toast(`Restored ${n} prior decisions from this browser.`, 2500);
}

/* ---------- download ---------- */

function downloadCSV() {
  if (!state.decisionsRows) { toast("Load a decisions CSV first."); return; }
  const csv = writeCSV(state.decisionsHeaders, state.decisionsRows);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  // Filename: <Bookname>_human_reviewed.csv. The bookname is the part of
  // the uploaded stem before the "__" separator (e.g. "Liji_7-8" from
  // "Liji_7-8__2ndReviewed" or "Liji_7-8__20260515-..."). Fall back to the
  // corpus column, then the full stem, if "__" isn't present.
  const stem = state.originalStem || "";
  const book = stem.includes("__")
    ? stem.split("__")[0]
    : ((state.decisionsRows[0] && state.decisionsRows[0].corpus) || stem || "corpus");
  const a = document.createElement("a");
  a.href = url;
  a.download = `${book}_human_reviewed.csv`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 0);
  toast("Downloaded.");
}

/* ---------- reviewer name ---------- */

function ensureReviewer() {
  let r = "";
  try { r = localStorage.getItem("reviewer") || ""; } catch (_) {}
  if (!r) {
    r = (window.prompt("Reviewer name (used to stamp every decision):") || "").trim();
    if (!r) r = "anonymous";
    try { localStorage.setItem("reviewer", r); } catch (_) {}
  }
  state.reviewer = r;
  $("reviewer-name").textContent = r;
}

function changeReviewer() {
  const r = (window.prompt("Reviewer name:", state.reviewer) || "").trim();
  if (!r) return;
  state.reviewer = r;
  try { localStorage.setItem("reviewer", r); } catch (_) {}
  $("reviewer-name").textContent = r;
}

/* ---------- key handling ---------- */

function bindKeys() {
  document.addEventListener("keydown", (e) => {
    // Override input has focus → Enter saves, Esc blurs, everything else passes through.
    if (document.activeElement === $("override-input")) {
      if (e.key === "Enter") {
        e.preventDefault();
        const v = $("override-input").value;
        recordDecision("override", v);
        $("override-input").blur();
      } else if (e.key === "Escape") {
        $("override-input").blur();
      }
      return;
    }
    if ($("review").classList.contains("hidden")) return;

    if (e.key === "ArrowRight" || e.key === "Enter") { e.preventDefault(); next(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); prev(); }
    else if (e.key === "1") { selectStream("c"); }
    else if (e.key === "2") { selectStream("l"); }
    else if (e.key === "3") { selectStream("p"); }
    else if (e.key === "a" || e.key === "A") { recordDecision("artifact"); }
    else if (e.key === "o" || e.key === "O" || e.key === " ") {
      // Space (or O) jumps to override input. Prevent the space from being
      // typed into the now-focused box.
      e.preventDefault();
      $("override-input").focus();
    }
  });
}

function selectStream(src) {
  const r = currentRow();
  if (!r) return;
  const tok = r[src] || "";
  recordDecision("override", tok);
}

/* ---------- live transliteration on override input ---------- */

function bindOverride() {
  const inp = $("override-input");
  inp.addEventListener("input", () => {
    const before = inp.value;
    const after = translit(before);
    if (after !== before) {
      const pos = inp.selectionStart;
      inp.value = after;
      try { inp.setSelectionRange(pos, pos); } catch (_) {}
    }
    // live Manchu preview under the input
    $("manchu-override").textContent = romanToManchu(inp.value);
    // live dictionary lookup
    paintGloss("gloss-override", inp.value);
  });
  inp.addEventListener("click", (e) => e.stopPropagation());
}

/* ---------- click handlers on stream boxes ---------- */

function bindStreamClicks() {
  for (const s of ["c","l","p"]) {
    const node = document.querySelector(`.stream[data-src="${s}"]`);
    node.addEventListener("click", () => selectStream(s));
  }
}

/* ---------- drag-and-drop ---------- */

function bindDragDrop() {
  // Decisions CSV — accept a single .csv via drag-drop on its label.
  const dzDec = $("dz-decisions");
  ["dragenter","dragover"].forEach(ev =>
    dzDec.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation();
      dzDec.classList.add("dragover");
    })
  );
  ["dragleave","drop"].forEach(ev =>
    dzDec.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation();
      dzDec.classList.remove("dragover");
    })
  );
  dzDec.addEventListener("drop", (e) => {
    const f = [...e.dataTransfer.files].find(f => /\.csv$/i.test(f.name));
    if (f) ingestDecisions(f).catch(err => {
      console.error(err); setStatus("status-decisions", "parse error: " + err.message, "err");
    });
  });

  // Crops folder — accept a folder OR a multi-file drop. Walk
  // DataTransferItem entries to recurse into directories.
  const dzCrops = $("dz-crops");
  ["dragenter","dragover"].forEach(ev =>
    dzCrops.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation();
      dzCrops.classList.add("dragover");
    })
  );
  ["dragleave","drop"].forEach(ev =>
    dzCrops.addEventListener(ev, (e) => {
      e.preventDefault(); e.stopPropagation();
      dzCrops.classList.remove("dragover");
    })
  );
  // PDF — accept a single .pdf via drag-drop on its label.
  const dzPdf = $("dz-pdf");
  if (dzPdf) {
    ["dragenter","dragover"].forEach(ev =>
      dzPdf.addEventListener(ev, (e) => {
        e.preventDefault(); e.stopPropagation();
        dzPdf.classList.add("dragover");
      })
    );
    ["dragleave","drop"].forEach(ev =>
      dzPdf.addEventListener(ev, (e) => {
        e.preventDefault(); e.stopPropagation();
        dzPdf.classList.remove("dragover");
      })
    );
    dzPdf.addEventListener("drop", (e) => {
      const f = [...e.dataTransfer.files].find(f => /\.pdf$/i.test(f.name));
      if (f) ingestPdf(f);
    });
  }

  dzCrops.addEventListener("drop", async (e) => {
    setStatus("status-crops", "indexing…");
    const items = e.dataTransfer.items;
    const files = [];
    if (items && items.length && items[0].webkitGetAsEntry) {
      const entries = [];
      for (const item of items) {
        const ent = item.webkitGetAsEntry();
        if (ent) entries.push(ent);
      }
      await Promise.all(entries.map(ent => walkEntry(ent, files)));
    } else {
      // fallback: flat file list
      for (const f of e.dataTransfer.files) files.push(f);
    }
    if (files.length) ingestCrops(files);
    else setStatus("status-crops", "no PNGs found in drop", "err");
  });
}

function walkEntry(entry, out) {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file(f => { out.push(f); resolve(); }, () => resolve());
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      const readBatch = () => reader.readEntries(async (es) => {
        if (!es.length) {
          await Promise.all(all.map(e => walkEntry(e, out)));
          resolve();
        } else {
          all.push(...es);
          readBatch();
        }
      }, () => resolve());
      readBatch();
    } else {
      resolve();
    }
  });
}

/* ---------- review policy controls ---------- */

function restorePolicyFromLocalStorage() {
  try {
    const t = parseFloat(localStorage.getItem("review-threshold") || "");
    if (Number.isFinite(t) && t >= 0 && t <= 1) state.threshold = t;
  } catch (_) {}
  try {
    const f = localStorage.getItem("review-filter");
    if (f) state.queueFilter = f;
  } catch (_) {}
  try {
    const lcs = parseInt(localStorage.getItem("review-lonely-col") || "", 10);
    if (Number.isFinite(lcs) && lcs >= 1 && lcs <= 10) state.lonelyColSize = lcs;
  } catch (_) {}
  try {
    const lc = parseFloat(localStorage.getItem("review-lonely-conf") || "");
    if (Number.isFinite(lc) && lc >= 0 && lc <= 1) state.lonelyConf = lc;
  } catch (_) {}
  // Reflect into UI.
  const sl = $("opt-threshold"), num = $("opt-threshold-num"), sel = $("opt-filter");
  if (sl) sl.value = state.threshold;
  if (num) num.value = state.threshold;
  if (sel) sel.value = state.queueFilter;
  const lcSl = $("opt-lonely-col"), lcNum = $("opt-lonely-col-num");
  if (lcSl) lcSl.value = state.lonelyColSize;
  if (lcNum) lcNum.value = state.lonelyColSize;
  const lconfSl = $("opt-lonely-conf"), lconfNum = $("opt-lonely-conf-num");
  if (lconfSl) lconfSl.value = state.lonelyConf;
  if (lconfNum) lconfNum.value = state.lonelyConf;
}

function bindPolicyControls() {
  const sl = $("opt-threshold"), num = $("opt-threshold-num"), sel = $("opt-filter");
  if (sl) {
    sl.addEventListener("input", () => {
      const v = parseFloat(sl.value);
      if (!Number.isFinite(v)) return;
      state.threshold = v;
      if (num) num.value = v.toFixed(2);
      try { localStorage.setItem("review-threshold", String(v)); } catch (_) {}
      recomputeStats();
    });
  }
  if (num) {
    num.addEventListener("change", () => {
      let v = parseFloat(num.value);
      if (!Number.isFinite(v)) return;
      v = Math.max(0, Math.min(1, v));
      state.threshold = v;
      num.value = v.toFixed(2);
      if (sl) sl.value = v;
      try { localStorage.setItem("review-threshold", String(v)); } catch (_) {}
      recomputeStats();
    });
  }
  if (sel) {
    sel.addEventListener("change", () => {
      state.queueFilter = sel.value;
      try { localStorage.setItem("review-filter", sel.value); } catch (_) {}
      recomputeStats();
    });
  }

  // Auto-artifact: max words/column (integer 1-10)
  const lcSl = $("opt-lonely-col"), lcNum = $("opt-lonely-col-num");
  const applyLonelyCol = (v) => {
    if (!Number.isFinite(v)) return;
    v = Math.max(1, Math.min(10, Math.round(v)));
    state.lonelyColSize = v;
    if (lcSl) lcSl.value = v;
    if (lcNum) lcNum.value = v;
    try { localStorage.setItem("review-lonely-col", String(v)); } catch (_) {}
    recomputeStats();
  };
  if (lcSl) lcSl.addEventListener("input", () => applyLonelyCol(parseInt(lcSl.value, 10)));
  if (lcNum) lcNum.addEventListener("change", () => applyLonelyCol(parseInt(lcNum.value, 10)));

  // Auto-artifact: max confidence (float 0-1)
  const lconfSl = $("opt-lonely-conf"), lconfNum = $("opt-lonely-conf-num");
  const applyLonelyConf = (v) => {
    if (!Number.isFinite(v)) return;
    v = Math.max(0, Math.min(1, v));
    state.lonelyConf = v;
    if (lconfSl) lconfSl.value = v;
    if (lconfNum) lconfNum.value = v.toFixed(2);
    try { localStorage.setItem("review-lonely-conf", String(v)); } catch (_) {}
    recomputeStats();
  };
  if (lconfSl) lconfSl.addEventListener("input", () => applyLonelyConf(parseFloat(lconfSl.value)));
  if (lconfNum) lconfNum.addEventListener("change", () => applyLonelyConf(parseFloat(lconfNum.value)));
}

/* ---------- wire up ---------- */

function wire() {
  ensureReviewer();
  loadDictionary();   // fires-and-forgets; lookups before it resolves return null
  restorePolicyFromLocalStorage();
  bindPolicyControls();
  $("change-reviewer").addEventListener("click", (e) => { e.preventDefault(); changeReviewer(); });

  $("file-decisions").addEventListener("change", e => {
    if (e.target.files[0]) ingestDecisions(e.target.files[0]).catch(err => {
      console.error(err); setStatus("status-decisions", "parse error: " + err.message, "err");
    });
  });
  $("file-crops").addEventListener("change", e => {
    if (e.target.files && e.target.files.length) ingestCrops(e.target.files);
  });
  $("file-pdf").addEventListener("change", e => {
    if (e.target.files[0]) ingestPdf(e.target.files[0]);
  });

  $("btn-start").addEventListener("click", () => {
    if (!state.queue.length) { toast("Nothing to review — queue is empty."); return; }
    $("setup").classList.add("hidden");
    $("review").classList.remove("hidden");
    if (state.queueIdx >= state.queue.length) state.queueIdx = 0;
    renderSlot();
  });
  $("btn-back-setup").addEventListener("click", () => {
    $("review").classList.add("hidden");
    $("setup").classList.remove("hidden");
    recomputeStats();
  });
  $("btn-prev").addEventListener("click", prev);
  $("btn-skip").addEventListener("click", next);
  $("btn-clear").addEventListener("click", () => recordDecision("clear"));
  $("btn-artifact").addEventListener("click", () => recordDecision("artifact"));
  $("btn-download").addEventListener("click", downloadCSV);
  $("btn-download-2").addEventListener("click", downloadCSV);

  const pdfBtn = $("btn-pdf-toggle");
  if (pdfBtn) pdfBtn.addEventListener("click", togglePdfPanel);
  const pdfPrev = $("btn-pdf-prev");
  if (pdfPrev) pdfPrev.addEventListener("click", () => nudgePdf(-1));
  const pdfNext = $("btn-pdf-next");
  if (pdfNext) pdfNext.addEventListener("click", () => nudgePdf(+1));
  const pdfReset = $("btn-pdf-reset");
  if (pdfReset) pdfReset.addEventListener("click", resetPdfOffset);

  // Re-fit PDF to the new viewport on resize. Debounced so a drag isn't
  // amplified into a render storm. Cache is cleared because the previous
  // bitmaps no longer match the target size.
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    if (!state.pdfDoc || !state.pdfPanelOpen) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      for (const bm of state.pdfCache.values()) { if (bm && bm.close) bm.close(); }
      state.pdfCache.clear();
      renderPdfForCurrent();
    }, 200);
  });

  bindStreamClicks();
  bindOverride();
  bindKeys();
  bindDragDrop();
}

document.addEventListener("DOMContentLoaded", wire);
