import { apiFetch, checkHealth, fetchResumeFileBase64 } from "./api.js";

const el = (id) => document.getElementById(id);

function switchPanelTab(tabRadioId) {
  const radio = el(tabRadioId);
  if (radio) radio.checked = true;
}

function updateJobContextPreview() {
  const preview = el("jobContextPreview");
  if (!preview) return;
  const company = (el("company") && el("company").value.trim()) || "";
  const title = (el("jobTitle") && el("jobTitle").value.trim()) || "";
  if (company || title) {
    preview.textContent = [company, title].filter(Boolean).join(" · ");
    preview.classList.remove("empty");
  } else {
    preview.textContent = "Company · title — use Extract or type below";
    preview.classList.add("empty");
  }
}

let lastSavedDir = null;
let lastSavedDirCompany = null;
// The most recently rendered tailored resume PDF, so Auto Fill can attach it on Workday
// without the user needing to separately re-locate the file on disk. Cleared implicitly by
// just being overwritten on the next render — there's no cross-job staleness risk since a new
// render for a different job always replaces it before Auto Fill would ever read it.
let lastGeneratedPdf = null; // { base64, filename }

// Format API cost/usage from companion responses (OpenAI / Claude / Ollama).
function formatApiCostLine(data) {
  if (!data || typeof data !== "object") return "";
  const parts = [];
  if (typeof data.total_cost_usd === "number" && Number.isFinite(data.total_cost_usd)) {
    parts.push(`~$${data.total_cost_usd.toFixed(4)}`);
  }
  const u = data.usage || {};
  const inn = u.prompt_tokens ?? u.input_tokens;
  const out = u.completion_tokens ?? u.output_tokens;
  if (inn != null || out != null) {
    parts.push(`${inn ?? "?"}/${out ?? "?"} tokens`);
  }
  if (data.model) parts.push(String(data.model));
  return parts.length ? ` Cost: ${parts.join(" · ")}.` : "";
}

function emptyApiCostAcc() {
  return { cost: 0, inTokens: 0, outTokens: 0, model: null, calls: 0 };
}

function addApiCost(acc, data) {
  if (!acc || !data) return;
  acc.calls += 1;
  if (typeof data.total_cost_usd === "number" && Number.isFinite(data.total_cost_usd)) {
    acc.cost += data.total_cost_usd;
  }
  const u = data.usage || {};
  const inn = u.prompt_tokens ?? u.input_tokens;
  const out = u.completion_tokens ?? u.output_tokens;
  if (typeof inn === "number") acc.inTokens += inn;
  if (typeof out === "number") acc.outTokens += out;
  if (data.model) acc.model = data.model;
}

function formatApiCostAcc(acc) {
  if (!acc || !acc.calls) return "";
  return formatApiCostLine({
    total_cost_usd: acc.cost,
    usage: { prompt_tokens: acc.inTokens, completion_tokens: acc.outTokens },
    model: acc.model,
  });
}

// Workday hosts every applicant-facing posting on a `myworkdayjobs.com` (or, for some older
// tenants, `myworkday.com`) subdomain — used to scope the auto-attach-resume behavior below to
// Workday only, per explicit instruction: other ATSs' file-upload fields are left for the user
// to handle manually (e.g. they may want to pick a different file there than what's active
// here, or the field simply isn't reliably identifiable enough elsewhere yet).
function isWorkdayHostname(hostname) {
  return /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(hostname || "");
}

// Read synchronously from this panel's own URL (background.js's makeSidePanelPerTab bakes it in
// as ?tabId=<id> at the exact moment it assigns this panel to that specific tab) - NOT derived
// via chrome.tabs.query("the active tab right now"), which an earlier version used. CONFIRMED
// LIVE: that query-based approach raced against the user switching tabs while a panel was still
// initializing, occasionally resolving with the WRONG tab's id, so two panels could both end up
// believing they owned the same tab - a single keyboard shortcut then fired in both at once
// (pressing it once opened 2 ChatGPT tabs instead of 1, only for whichever tab was second in
// that race). Reading it straight from the URL has no such timing dependency at all.
const myTabId = Number(new URLSearchParams(location.search).get("tabId")) || null;

// Recaptcha / about:blank / chrome-internal documents are never the application form.
// Confirmed live globalalliant-bamboohr-com-20260818T142654Z: Auto Fill ran in those frames
// (and in a still-blank main document), reported 0 fields, and about:blank iframes that inherit
// the parent origin wiped the real run's sessionStorage console buffer via clearAutoFillConsoleLog.
function isSkippableAutofillUrl(url) {
  const u = String(url || "");
  if (!u || /^about:/i.test(u) || /^chrome(-extension)?:/i.test(u) || /^blob:/i.test(u) || /^data:/i.test(u)) {
    return true;
  }
  return /google\.com\/recaptcha|recaptcha\/(?:api2|enterprise)|hcaptcha\.com|challenges\.cloudflare\.com|comeet\.co\/jobs\/[^?#]*\/social/i.test(
    u
  );
}

async function getPanelTab() {
  if (myTabId) {
    try {
      const tab = await chrome.tabs.get(myTabId);
      if (tab && tab.id !== undefined) return tab;
    } catch {
      /* tab closed */
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function waitForTabDocument(tabId, timeoutMs = 10000) {
  const ready = (t) => t && t.status === "complete" && t.url && !isSkippableAutofillUrl(t.url);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (ready(tab)) return tab;
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = async () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      try {
        resolve(await chrome.tabs.get(tabId));
      } catch {
        resolve(null);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    function onUpdated(id, info, updated) {
      if (id !== tabId) return;
      if (ready(updated)) finish();
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (ready(t)) finish();
      })
      .catch(() => finish());
  });
}

async function applicationFrameIds(tabId) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    return (frames || [])
      .filter((f) => /^https?:/i.test(f.url || "") && !isSkippableAutofillUrl(f.url))
      .map((f) => f.frameId);
  } catch {
    return null;
  }
}

async function scriptTarget(tabId, { applicationOnly = false } = {}) {
  if (!applicationOnly) return { tabId, allFrames: true };
  let frameIds = await applicationFrameIds(tabId);
  if (frameIds && !frameIds.length) {
    await waitForTabDocument(tabId);
    frameIds = await applicationFrameIds(tabId);
  }
  if (frameIds && frameIds.length) return { tabId, frameIds };
  return { tabId, allFrames: true };
}

async function executeInTab(tabId, details, { applicationOnly = false } = {}) {
  const target = await scriptTarget(tabId, { applicationOnly });
  try {
    return await chrome.scripting.executeScript({ target, ...details });
  } catch (err) {
    if (applicationOnly && target.frameIds) {
      return chrome.scripting.executeScript({ target: { tabId, allFrames: true }, ...details });
    }
    throw err;
  }
}

// console-capture.js must load before field-detector.js so [Auto Fill] logs are buffered for
// Save Sample and post-mortem debugging on real ATS pages.
function installMainWorldTomSelectBridge() {
  if (window.__afTomSelectBridge) return;
  window.__afTomSelectBridge = true;
  window.addEventListener("message", (ev) => {
    if (!ev || !ev.data || ev.data.source !== "__af_tomselect") return;
    const { token, selectId, company } = ev.data;
    let ok = false;
    try {
      const el = document.getElementById(selectId);
      const ts = el && el.tomselect;
      if (ts && typeof ts.addOption === "function" && typeof ts.setValue === "function") {
        const value = String(company || "").trim();
        if (value) {
          ts.addOption({ value, text: value });
          ts.setValue(value, true);
          const cur = String((typeof ts.getValue === "function" && ts.getValue()) || el.value || "");
          ok = cur === value || cur.toLowerCase() === value.toLowerCase();
          if (!ok && typeof ts.createItem === "function") {
            try {
              ts.createItem(value);
              const cur2 = String((typeof ts.getValue === "function" && ts.getValue()) || el.value || "");
              ok = cur2 === value || cur2.toLowerCase().includes(value.toLowerCase());
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      ok = false;
    }
    window.postMessage({ type: token, ok }, "*");
  });
}

async function injectPageScripts(tabId, { applicationOnly = false } = {}) {
  const target = await scriptTarget(tabId, { applicationOnly });
  // console-capture → field-detector → autofill-widgets (shared async typeahead / Workday ready)
  const pageFiles = ["console-capture.js", "field-detector.js", "autofill-widgets.js"];
  try {
    for (const file of pageFiles) {
      await chrome.scripting.executeScript({ target, files: [file] });
    }
    // Dropbox Tom Select lives in the page (MAIN) world — isolated injects cannot see
    // el.tomselect, and inline <script> bridges are blocked by CSP
    // (www-dropbox-jobs-20261201T201856Z: typed company then Enter closed empty dropdown).
    await chrome.scripting.executeScript({
      target,
      world: "MAIN",
      func: installMainWorldTomSelectBridge,
    });
  } catch (err) {
    if (applicationOnly && target.frameIds) {
      const fallback = { tabId, allFrames: true };
      for (const file of pageFiles) {
        await chrome.scripting.executeScript({ target: fallback, files: [file] });
      }
      try {
        await chrome.scripting.executeScript({
          target: fallback,
          world: "MAIN",
          func: installMainWorldTomSelectBridge,
        });
      } catch {
        /* MAIN bridge optional */
      }
      return;
    }
    throw err;
  }
}

// Snapshot [Auto Fill] console output right after a run so Save Sample still gets logs even
// if Ashby/Greenhouse remounts an iframe before the user clicks Save Sample.
let lastAutoFillConsoleSnapshot = null; // { tabId, frames: Map<frameId, string> }

async function snapshotConsoleLogsFromTab(tabId) {
  try {
    await injectPageScripts(tabId, { applicationOnly: true });
    const injections = await executeInTab(
      tabId,
      { func: () => (typeof window.getAutoFillConsoleLog === "function" ? window.getAutoFillConsoleLog() : "") },
      { applicationOnly: true }
    );
    const frames = new Map();
    for (const injection of injections) {
      const log = String(injection.result || "").trim();
      if (log) frames.set(injection.frameId, log);
    }
    lastAutoFillConsoleSnapshot = { tabId, frames };
    return frames;
  } catch {
    return new Map();
  }
}

function consoleLogForFrame(tabId, frameId, liveLog) {
  const live = String(liveLog || "").trim();
  if (live) return live;
  const snap = lastAutoFillConsoleSnapshot;
  if (snap && snap.tabId === tabId && snap.frames.has(frameId)) {
    return snap.frames.get(frameId);
  }
  return "";
}

// Always a new tab — reusing one previously (see git history) meant generating a PDF for a
// *different* job silently replaced the tab still showing the last job's PDF, which read as
// data loss/confusion rather than a convenience.
async function openPdfPreview(pdfBase64) {
  const dataUrl = `data:application/pdf;base64,${pdfBase64}`;
  // Opened in the background (active: false), not focused - explicitly requested, so it doesn't
  // interrupt whatever tab the user is actually looking at. The tab is still there, ready to
  // switch to whenever they actually want to look at the PDF.
  await chrome.tabs.create({ url: dataUrl, active: false });
}

// Mirrors the companion-service's own strip_json_fences (app/utils.py) - a model's raw text
// reply is often wrapped in a ```json ... ``` fence even when explicitly asked not to.
function stripJsonFences(text) {
  let t = (text || "").trim();
  if (t.startsWith("```")) {
    t = t.replace(/^```[a-zA-Z]*\n/, "");
    t = t.replace(/\n```$/, "");
  }
  return t.trim();
}

// Application-form Q/A answers must be plain text. ChatGPT (and the tab extract path that
// re-adds ** from <strong>) sometimes still returns markdown inside answer strings — strip
// common markers before filling fields. Resume JSON generation keeps markdown on purpose.
function stripFormAnswerMarkdown(text) {
  if (typeof text !== "string") return text;
  let s = text;
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/__([^_]+)__/g, "$1");
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,]|$)/g, "$1$2");
  s = s.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,]|$)/g, "$1$2");
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/^\s*[-*+]\s+/gm, "");
  return s.trim();
}

// Defensive second layer against the exact bug confirmed live: a raw newline (or other
// control character) landing INSIDE a JSON string value, which JSON.parse rejects outright
// ("Bad control character in string literal"). The whitespace BETWEEN tokens (indentation,
// the newlines separating object keys) is completely fine and must be left alone - only
// control characters found while inside a quoted string are the problem. Walks the text
// tracking whether the current position is inside a string (respecting \" escapes) and
// escapes any raw control character found there to its standard JSON escape sequence.
function sanitizeJsonControlChars(text) {
  let result = "";
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString && !escaped && ch.charCodeAt(0) < 0x20) {
      if (ch === "\n") result += "\\n";
      else if (ch === "\r") result += "\\r";
      else if (ch === "\t") result += "\\t";
      else result += "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0");
      continue;
    }
    result += ch;
    if (escaped) {
      escaped = false;
    } else if (ch === "\\" && inString) {
      escaped = true;
    } else if (ch === '"') {
      inString = !inString;
    }
  }
  return result;
}

// Confirmed live: ChatGPT's reply is sometimes a genuinely valid JSON object followed by a
// stray trailing fragment (e.g. `{"answers":[...]}_]().`  - looks like a truncated/duplicated
// markdown artifact tacked on after the real answer). JSON.parse rejects the WHOLE string the
// moment there's anything after the closing brace, discarding an otherwise-perfectly-good,
// fully-parsed batch of answers over a few stray trailing characters. Scans from the first `{`
// or `[`, tracking bracket depth (ignoring braces/brackets found inside string literals) until
// depth returns to zero, and returns just that balanced span - trailing garbage after it is
// simply never included, rather than being reason to throw the whole response away.
function extractFirstJsonValue(text) {
  const s = text || "";
  const start = s.search(/[{[]/);
  if (start === -1) return s;
  const open = s[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return s.slice(start); // unbalanced - hand back what we have and let JSON.parse report why
}

// ONE shared GPT-tab flow for resume Generate JSON, Auto Fill answers, remaining-fields
// GPT, and cover letter. Same open→ready→send→poll→delete→close path; only expectKind
// changes which reply shape is accepted. Fix ready/Send/paste here once — all callers benefit.
//
// Send / poll / delete are separate short injects: ChatGPT's SPA often navigates `/` → `/c/<uuid>`
// right after Send, which kills a single long-lived executeScript (empty result, no delete).
//
// Click the ChatGPT Send control without chrome.debugger (no yellow automation banner).
function trustedClickTab(tabId, x, y) {
  return new Promise((resolve) => {
    try {
      if (!chrome.scripting || typeof chrome.scripting.executeScript !== "function") {
        resolve(false);
        return;
      }
      chrome.scripting.executeScript(
        {
          target: { tabId },
          world: "MAIN",
          args: [x, y],
          func: (cx, cy) => {
            const el = document.elementFromPoint(cx, cy);
            if (!el) return false;
            const opts = {
              bubbles: true,
              cancelable: true,
              view: window,
              button: 0,
              clientX: cx,
              clientY: cy,
            };
            const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
            if (typeof PointerEvent === "function") {
              el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
            }
            el.dispatchEvent(new MouseEvent("mousedown", opts));
            if (typeof PointerEvent === "function") {
              el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
            }
            el.dispatchEvent(new MouseEvent("mouseup", opts));
            el.dispatchEvent(new MouseEvent("click", opts));
            try {
              el.click();
            } catch {
              /* ignore */
            }
            return true;
          },
        },
        (results) => {
          if (chrome.runtime.lastError) resolve(false);
          else resolve(Boolean(results && results[0] && results[0].result));
        }
      );
    } catch {
      resolve(false);
    }
  });
}

function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer);
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label || "operation"} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

// gpt-auto writeback: deliver resume/cover fields to the originating job panel by baked tabId,
// even if the user focused the ChatGPT tab mid-run (side panel UI may not be the one on screen).
const PANEL_FIELD_UPDATE_TYPE = "PANEL_FIELD_UPDATE";
const PANEL_FIELD_UPDATE_TTL_MS = 15 * 60 * 1000;

function panelFieldUpdateStorageKey(ownerTabId) {
  return `panelFieldUpdate:${ownerTabId}`;
}

async function publishPanelFieldUpdate(ownerTabId, fields) {
  if (ownerTabId == null || !fields || typeof fields !== "object") return;
  const entry = { ...fields, ownerTabId, ts: Date.now() };
  const key = panelFieldUpdateStorageKey(ownerTabId);
  try {
    await chrome.storage.session.set({ [key]: entry });
  } catch {
    try {
      await chrome.storage.local.set({ [key]: entry });
    } catch {
      /* ignore */
    }
  }
  try {
    chrome.runtime.sendMessage({ type: PANEL_FIELD_UPDATE_TYPE, ownerTabId, ...fields });
  } catch {
    /* no receiver yet — storage reclaim covers that */
  }
}

async function clearPanelFieldUpdate(ownerTabId) {
  if (ownerTabId == null) return;
  const key = panelFieldUpdateStorageKey(ownerTabId);
  try {
    await chrome.storage.session.remove(key);
  } catch {
    /* ignore */
  }
  try {
    await chrome.storage.local.remove(key);
  } catch {
    /* ignore */
  }
}

function applyPanelFieldUpdate(fields) {
  if (!fields || typeof fields !== "object") return false;
  let applied = false;
  if (fields.resumeJson != null && el("resumeJson")) {
    el("resumeJson").value = String(fields.resumeJson);
    if (typeof updateRenderButtonState === "function") updateRenderButtonState();
    applied = true;
  }
  if (fields.coverLetter != null && el("coverLetter")) {
    el("coverLetter").value = String(fields.coverLetter);
    applied = true;
  }
  if (fields.generateStatus != null && el("generateResult")) {
    el("generateResult").textContent = String(fields.generateStatus);
    applied = true;
  }
  if (fields.switchToTab && typeof switchPanelTab === "function") {
    try {
      switchPanelTab(fields.switchToTab);
    } catch {
      /* ignore */
    }
  }
  return applied;
}

async function reclaimPendingPanelFields() {
  if (myTabId == null) return;
  const key = panelFieldUpdateStorageKey(myTabId);
  let entry = null;
  try {
    const bag = await chrome.storage.session.get(key);
    entry = bag && bag[key];
  } catch {
    entry = null;
  }
  if (!entry) {
    try {
      const bag = await chrome.storage.local.get(key);
      entry = bag && bag[key];
    } catch {
      entry = null;
    }
  }
  if (!entry || !entry.ts || Date.now() - entry.ts > PANEL_FIELD_UPDATE_TTL_MS) return;
  // Only reclaim into empty fields so we don't clobber edits the user already made.
  const resumeEmpty = !(el("resumeJson") && el("resumeJson").value.trim());
  const coverEmpty = !(el("coverLetter") && el("coverLetter").value.trim());
  const filtered = { ...entry };
  if (!resumeEmpty) delete filtered.resumeJson;
  if (!coverEmpty) delete filtered.coverLetter;
  if (!filtered.resumeJson && !filtered.coverLetter && !filtered.generateStatus) return;
  if (applyPanelFieldUpdate(filtered)) {
    await clearPanelFieldUpdate(myTabId);
  }
}

// gpt-auto lifecycle log — kept on the JOB tab's side panel (myTabId), not the transient
// chatgpt.com tab. Flushed to the company save folder + included in Save Sample.
const GPT_RUN_LOG_STORAGE_PREFIX = "gptRunLog:";
const GPT_RUN_HTML_MAX = 900000;
let activeGptRunLog = null; // { ownerTabId, expectKind, startedAt, lines: string[], snapshots: [] }
// Serialize chatgpt.com tabs — parallel Auto Fill (3 jobs) each open a background GPT tab and
// starve each other's SPA hydrate (20261210T0535*: ~40s no-composer with bodyLen~124–267).
let gptRunChain = Promise.resolve();
function enqueueGptRun(task) {
  const run = gptRunChain.then(task, task);
  gptRunChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function gptRunLogStorageKey(ownerTabId) {
  return `${GPT_RUN_LOG_STORAGE_PREFIX}${ownerTabId == null ? "none" : ownerTabId}`;
}

function clipForGptLog(text, max) {
  const s = String(text == null ? "" : text);
  const n = typeof max === "number" ? max : 4000;
  if (s.length <= n) return s;
  return `${s.slice(0, n)}\n…[truncated ${s.length - n} chars]`;
}

function startGptRunLog(expectKind, prompt) {
  activeGptRunLog = {
    ownerTabId: myTabId,
    expectKind: expectKind || "resume",
    startedAt: new Date().toISOString(),
    lines: [],
    snapshots: [],
  };
  appendGptRunLog(
    `START expect=${expectKind} ownerTabId=${myTabId} promptChars=${String(prompt || "").length}`
  );
  appendGptRunLog(`PROMPT_HEAD:\n${clipForGptLog(prompt, 6000)}`);
  return activeGptRunLog;
}

function appendGptRunLog(message, detail) {
  if (!activeGptRunLog) return;
  const ts = new Date().toISOString();
  let line = `${ts} ${message}`;
  if (detail != null && detail !== "") {
    try {
      line +=
        typeof detail === "string"
          ? `\n${clipForGptLog(detail, 8000)}`
          : `\n${clipForGptLog(JSON.stringify(detail), 8000)}`;
    } catch {
      line += `\n${clipForGptLog(String(detail), 4000)}`;
    }
  }
  activeGptRunLog.lines.push(line);
  if (activeGptRunLog.lines.length > 4000) {
    activeGptRunLog.lines.splice(0, activeGptRunLog.lines.length - 4000);
  }
}

async function snapshotGptTabHtml(tabId, phase) {
  if (!activeGptRunLog || tabId == null) return;
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: location.href || "",
        title: document.title || "",
        readyState: document.readyState || "",
        bodyLen: ((document.body && document.body.innerText) || "").length,
        html: document.documentElement ? document.documentElement.outerHTML : "",
      }),
    });
    const r = inj && inj.result;
    if (!r) {
      appendGptRunLog(`HTML_SNAPSHOT ${phase} FAILED empty inject`);
      return;
    }
    let html = String(r.html || "");
    if (html.length > GPT_RUN_HTML_MAX) {
      html = `${html.slice(0, GPT_RUN_HTML_MAX)}\n<!-- truncated -->\n`;
    }
    activeGptRunLog.snapshots.push({
      phase: String(phase || "snap"),
      url: r.url || "",
      html,
    });
    // Keep at most 5 HTML dumps per run (ready / after-send / capture / fail / close).
    if (activeGptRunLog.snapshots.length > 5) {
      activeGptRunLog.snapshots.splice(0, activeGptRunLog.snapshots.length - 5);
    }
    appendGptRunLog(`HTML_SNAPSHOT ${phase}`, {
      url: r.url,
      title: r.title,
      readyState: r.readyState,
      bodyLen: r.bodyLen,
      htmlChars: html.length,
    });
  } catch (err) {
    appendGptRunLog(`HTML_SNAPSHOT ${phase} FAILED`, err && err.message ? err.message : err);
  }
}

function formatGptRunLogText(log) {
  if (!log) return "";
  return [
    `ownerTabId=${log.ownerTabId}`,
    `expectKind=${log.expectKind}`,
    `startedAt=${log.startedAt}`,
    `endedAt=${log.endedAt || ""}`,
    "",
    ...log.lines,
  ].join("\n");
}

async function persistGptRunLogLocal(log) {
  if (!log) return;
  const key = gptRunLogStorageKey(log.ownerTabId);
  const entry = {
    ownerTabId: log.ownerTabId,
    expectKind: log.expectKind,
    startedAt: log.startedAt,
    endedAt: log.endedAt,
    text: formatGptRunLogText(log),
    ts: Date.now(),
  };
  try {
    await chrome.storage.session.set({ [key]: entry });
  } catch {
    try {
      await chrome.storage.local.set({ [key]: entry });
    } catch {
      /* ignore */
    }
  }
}

async function getStoredGptRunLogText(ownerTabId) {
  const key = gptRunLogStorageKey(ownerTabId);
  try {
    const bag = await chrome.storage.session.get(key);
    if (bag && bag[key] && bag[key].text) return bag[key].text;
  } catch {
    /* ignore */
  }
  try {
    const bag = await chrome.storage.local.get(key);
    if (bag && bag[key] && bag[key].text) return bag[key].text;
  } catch {
    /* ignore */
  }
  return "";
}

async function flushGptRunLogToDisk(log, { company, jobUrl } = {}) {
  if (!log) return null;
  log.endedAt = new Date().toISOString();
  await persistGptRunLogLocal(log);
  const companyName =
    (company && String(company).trim()) ||
    (el("company") && el("company").value.trim()) ||
    "unknown-company";
  try {
    const result = await apiFetch("/gpt-run-log", {
      method: "POST",
      body: JSON.stringify({
        company: companyName,
        job_url: jobUrl || (el("jobUrl") && el("jobUrl").value.trim()) || null,
        expect_kind: log.expectKind,
        log_text: formatGptRunLogText(log),
        html_snapshots: (log.snapshots || []).map((s) => ({
          phase: s.phase,
          url: s.url || null,
          html: s.html || "",
        })),
      }),
    });
    appendGptRunLog(`FLUSH_OK saved_dir=${result && result.saved_dir} files=${JSON.stringify((result && result.saved) || [])}`);
    await persistGptRunLogLocal(log);
    if (result && result.saved_dir) {
      lastSavedDir = result.saved_dir;
      lastSavedDirCompany = companyName;
    }
    return result;
  } catch (err) {
    appendGptRunLog(`FLUSH_FAILED`, err && err.message ? err.message : err);
    await persistGptRunLogLocal(log);
    return null;
  }
}

// expectKind: "resume" | "answers" | "cover". Shared lifecycle for every gpt-auto caller.
async function runChatGptPrompt(prompt, deleteConversation = true, onProgress, expectKind = "resume") {
  return enqueueGptRun(() => runChatGptPromptExclusive(prompt, deleteConversation, onProgress, expectKind));
}

async function runChatGptPromptExclusive(prompt, deleteConversation = true, onProgress, expectKind = "resume") {
  startGptRunLog(expectKind, prompt);
  const notify = (msg) => {
    try {
      appendGptRunLog(msg);
    } catch {
      /* ignore */
    }
    try {
      if (onProgress) onProgress(msg);
    } catch {
      // Never let a progress-reporting bug affect the actual generation.
    }
  };
  const wantAnswers = expectKind === "answers";
  const wantCover = expectKind === "cover";
  // Prefer the panel's baked job-tab id as the restore target (stable if user focuses GPT mid-run).
  let previousTabId = myTabId;
  let previousWindowId = null;
  try {
    if (previousTabId != null) {
      const owned = await chrome.tabs.get(previousTabId);
      if (owned && owned.windowId != null) previousWindowId = owned.windowId;
    }
  } catch {
    previousTabId = null;
  }
  if (previousTabId == null) {
    try {
      const [prev] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (prev && prev.id != null) {
        previousTabId = prev.id;
        previousWindowId = prev.windowId != null ? prev.windowId : null;
      }
    } catch {
      /* ignore */
    }
  }

  notify(`creating tab (expect=${expectKind})...`);
  // Background tab — do not steal focus from the caller's window (multi-window: clicking
  // window 2/3 must not snap back to window 1's original tab).
  const tab = await chrome.tabs.create({ url: "https://chatgpt.com/", active: false });
  notify(`tab ${tab.id} created (background — not stealing focus)`);

  // If the user (or Chrome) closes the ChatGPT tab mid-run, stop the job-tab waiter
  // immediately — do not keep polling "No tab with id" until the 180s deadline.
  let gptTabClosed = false;
  let resolveGptTabClosed = null;
  const gptTabClosedPromise = new Promise((resolve) => {
    resolveGptTabClosed = resolve;
  });
  function markGptTabClosed(source) {
    if (gptTabClosed) return;
    gptTabClosed = true;
    appendGptRunLog(`TAB_CLOSED (${source || "unknown"}) tab=${tab.id}`);
    try {
      if (resolveGptTabClosed) resolveGptTabClosed(source || "closed");
    } catch {
      /* ignore */
    }
  }
  function onGptTabRemoved(tabId) {
    if (tabId === tab.id) markGptTabClosed("tabs.onRemoved");
  }
  try {
    chrome.tabs.onRemoved.addListener(onGptTabRemoved);
  } catch {
    /* ignore */
  }
  function assertGptTabOpen(phase) {
    if (!gptTabClosed) return;
    throw new Error(
      `ChatGPT tab was closed — stopped ${expectKind} wait${phase ? ` (${phase})` : ""}. Close is enough; no need to wait out the timeout.`
    );
  }
  function isMissingTabError(err) {
    const msg = err && err.message ? err.message : String(err || "");
    return /No tab with id/i.test(msg) || /Receiving end does not exist/i.test(msg);
  }

  // Background hydrate nudge only — NEVER activate the GPT tab or focus the browser window.
  // Focus-steal (tabs.update active / windows.update focused) blocked other apps while GPT
  // opened; removed completely per user request.
  async function nudgeGptInBackground() {
    appendGptRunLog(`BG_NUDGE chatgpt tab ${tab.id} (no focus steal)`);
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          try {
            window.dispatchEvent(new Event("focus"));
          } catch {
            /* ignore */
          }
          try {
            document.dispatchEvent(new Event("visibilitychange"));
          } catch {
            /* ignore */
          }
          try {
            window.scrollBy(0, 1);
            window.scrollBy(0, -1);
          } catch {
            /* ignore */
          }
        },
      });
    } catch (err) {
      appendGptRunLog(`BG_NUDGE failed`, err && err.message ? err.message : err);
    }
  }

  async function deleteConversationBestEffort(label) {
    if (!deleteConversation) {
      notify(`${label}: delete skipped (setting off)`);
      return;
    }
    notify(`${label}: deleting conversation (max 8s, then close anyway)...`);
    try {
      const delInj = await withTimeout(
        chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: deleteChatGptConversationInPage,
        }),
        8000,
        "ChatGPT delete conversation"
      );
      const deleteResult = delInj && delInj[0] && delInj[0].result;
      notify(`${label} delete result: ${JSON.stringify(deleteResult || null)}`);
      if (!(deleteResult && deleteResult.deleted)) {
        notify(`${label}: delete UI miss — still closing the ChatGPT tab`);
      }
    } catch (err) {
      notify(`${label}: delete skipped (${err && err.message ? err.message : err}) — still closing`);
    }
  }

  let gptRunOutcome = "unknown";
  let gptRunError = null;
  try {
    try {
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch {
      /* ignore */
    }
    notify("waiting for tab document to finish loading...");
    await new Promise((resolve) => {
      let settled = false;
      let timer = null;
      function finish() {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        if (timer) clearTimeout(timer);
        resolve();
      }
      function onUpdated(tabId, info) {
        if (tabId === tab.id && info.status === "complete") finish();
        if (tabId === tab.id && info.url) {
          appendGptRunLog(`TAB_URL ${info.url}`);
        }
      }
      chrome.tabs.onUpdated.addListener(onUpdated);
      gptTabClosedPromise.then(() => finish());
      chrome.tabs
        .get(tab.id)
        .then((t) => {
          if (t.status === "complete") finish();
        })
        .catch(() => {
          markGptTabClosed("tabs.get-during-load");
          finish();
        });
      timer = setTimeout(finish, 20000);
    });
    assertGptTabOpen("document-load");
    notify("document complete — waiting for ChatGPT UI to be ready (not typing yet)...");
    await snapshotGptTabHtml(tab.id, "doc-complete");

    // document.complete is NOT "ChatGPT ready". The SPA can still be mounting; typing into a
    // half-loaded / blank page hangs on "typing prompt". Wait until composer is real + stable.
    {
      const readyDeadline = Date.now() + 120000;
      let lastProbe = null;
      let ready = false;
      let blankStreak = 0;
      let noComposerStreak = 0;
      let wakeCount = 0;
      let lastReadyNotify = "";
      while (Date.now() < readyDeadline) {
        assertGptTabOpen("ready-wait");
        try {
          const [inj] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: probeChatGptReadyInPage,
          });
          lastProbe = inj && inj.result;
          if (lastProbe && lastProbe.ready) {
            ready = true;
            break;
          }
          if (lastProbe && lastProbe.blankPage) blankStreak += 1;
          else blankStreak = 0;
          // Shell HTML can be large while body text stays tiny and composer missing
          // (20261210T0535*: blank=false, bodyLen~124–267, reason=no-composer for ~30–40s).
          // Old wake only fired on blankPage (bodyLen<60) — so we never focused and GPT
          // sat half-loaded in the background.
          const stuckNoComposer =
            lastProbe &&
            !lastProbe.composer &&
            !lastProbe.looksLikeLogin &&
            (lastProbe.reason === "no-composer" || (Number(lastProbe.bodyLen) || 0) < 800);
          if (stuckNoComposer) noComposerStreak += 1;
          else noComposerStreak = 0;
          // Never activate/focus the GPT tab while waiting — that steals the OS/Chrome focus
          // and blocks using other apps (user report). Nudge in the background only.
          const shouldNudge =
            wakeCount < 3 &&
            ((blankStreak >= 4 && wakeCount === 0) ||
              noComposerStreak >= (wakeCount === 0 ? 6 : 10));
          if (shouldNudge) {
            wakeCount += 1;
            blankStreak = 0;
            noComposerStreak = 0;
            notify(
              wakeCount === 1
                ? "ChatGPT composer not ready — background nudge (no focus steal)..."
                : `ChatGPT still not ready — background nudge #${wakeCount}...`
            );
            await nudgeGptInBackground();
            await new Promise((resolve) => setTimeout(resolve, 800));
            assertGptTabOpen("ready-nudge");
            await snapshotGptTabHtml(tab.id, wakeCount === 1 ? "blank-nudge" : `ready-nudge-${wakeCount}`);
          }
          const readyLine = JSON.stringify({
            composer: Boolean(lastProbe && lastProbe.composer),
            stable: Boolean(lastProbe && lastProbe.stable),
            login: Boolean(lastProbe && lastProbe.looksLikeLogin),
            blank: Boolean(lastProbe && lastProbe.blankPage),
            reason: (lastProbe && lastProbe.reason) || "?",
            bodyLen: lastProbe && lastProbe.bodyLen,
          });
          // UI progress every tick; log only when the probe summary changes (avoid 180 identical lines).
          try {
            if (onProgress) onProgress(`waiting for ChatGPT ready... ${readyLine}`);
          } catch {
            /* ignore */
          }
          if (readyLine !== lastReadyNotify) {
            appendGptRunLog(`waiting for ChatGPT ready... ${readyLine}`);
            lastReadyNotify = readyLine;
          }
        } catch (err) {
          if (gptTabClosed || isMissingTabError(err)) {
            markGptTabClosed("ready-probe-missing-tab");
            assertGptTabOpen("ready-probe");
          }
          notify(`ready probe threw: ${err && err.message ? err.message : err}`);
        }
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, 500)),
          gptTabClosedPromise,
        ]);
      }
      assertGptTabOpen("ready-wait-end");
      if (!ready) {
        await snapshotGptTabHtml(tab.id, "not-ready");
        gptRunOutcome = "not-ready";
        throw new Error(
          `ChatGPT UI did not become ready in time (${JSON.stringify(lastProbe || null)}). Try again when chatgpt.com is fully loaded / logged in.`
        );
      }
      notify(`ChatGPT UI ready: ${JSON.stringify(lastProbe)}`);
      await snapshotGptTabHtml(tab.id, "ui-ready");
    }

    notify("phase1: typing prompt (ChatGPT already ready)...");
    let sendResult = null;
    try {
      const sendInj = await withTimeout(
        Promise.race([
          chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: sendChatGptPromptInPage,
            args: [prompt],
          }),
          gptTabClosedPromise.then(() => {
            throw new Error(`ChatGPT tab was closed during paste/send`);
          }),
        ]),
        120000,
        "ChatGPT prompt paste/send"
      );
      sendResult = sendInj && sendInj[0] && sendInj[0].result;
    } catch (err) {
      if (gptTabClosed || isMissingTabError(err) || /closed during paste/i.test(err && err.message ? err.message : "")) {
        markGptTabClosed("phase1-paste");
        gptRunOutcome = "tab-closed";
        assertGptTabOpen("phase1-paste");
      }
      notify(`phase1 executeScript threw: ${err && err.message ? err.message : err}`);
    }
    notify(`phase1 prepare: ${JSON.stringify(sendResult || null)}`);
    if (sendResult) {
      appendGptRunLog("COMPOSER_AFTER_PASTE", {
        composerChars: sendResult.composerChars,
        promptChars: String(prompt || "").length,
        submitted: sendResult.submitted,
        generating: sendResult.generating,
        href: sendResult.href,
        error: sendResult.error || null,
      });
    }
    if (!sendResult || !sendResult.ok) {
      await snapshotGptTabHtml(tab.id, "send-failed");
      gptRunOutcome = "send-failed";
      throw new Error(
        (sendResult && sendResult.error) ||
          "Could not send the prompt to ChatGPT (tab may not be logged in, or the page layout changed)."
      );
    }
    let submitted = Boolean(sendResult.submitted);
    if (!submitted && sendResult.sendX != null && sendResult.sendY != null) {
      notify("phase1: trusted Send click (background — no focus steal)...");
      // CDP only — never activate GPT tab / never focus the browser window.
      const clicked = await trustedClickTab(tab.id, sendResult.sendX, sendResult.sendY);
      notify(`phase1: trusted Send click -> ${clicked ? "ok" : "failed"}`);
      await new Promise((resolve) => setTimeout(resolve, 450));
      try {
        const [verifyInj] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: checkChatGptSubmissionInPage,
          args: [sendResult.hrefBefore || "", sendResult.userBubblesBefore || 0],
        });
        const verify = verifyInj && verifyInj.result;
        notify(`phase1 verify: ${JSON.stringify(verify || null)}`);
        submitted = Boolean(verify && verify.started);
      } catch (err) {
        notify(`phase1 verify threw: ${err && err.message ? err.message : err}`);
      }
    }
    if (!submitted) {
      await snapshotGptTabHtml(tab.id, "not-submitted");
      gptRunOutcome = "not-submitted";
      throw new Error(
        "Typed the prompt but ChatGPT did not start generating — Send may need a manual click (reload the extension after updating)."
      );
    }
    await snapshotGptTabHtml(tab.id, "after-send");

    notify(`phase2: polling for ${wantAnswers ? "answers" : wantCover ? "cover letter" : "resume"}...`);
    let text = "";
    let lastPollSummary = "";
    let seenGenerating = Boolean(sendResult && sendResult.generating);
    const pollDeadline = Date.now() + 180000;
    let pollIndex = 0;
    while (Date.now() < pollDeadline) {
      assertGptTabOpen("phase2-poll");
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 1000)),
        gptTabClosedPromise,
      ]);
      assertGptTabOpen("phase2-poll");
      pollIndex += 1;
      let pollResult = null;
      try {
        const [pollInj] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: pollChatGptResponseInPage,
        });
        pollResult = pollInj && pollInj.result;
      } catch (err) {
        if (gptTabClosed || isMissingTabError(err)) {
          markGptTabClosed("phase2-missing-tab");
          gptRunOutcome = "tab-closed";
          notify(`phase2 poll#${pollIndex}: ChatGPT tab gone — aborting wait`);
          assertGptTabOpen("phase2-poll");
        }
        notify(`phase2 poll#${pollIndex} threw: ${err && err.message ? err.message : err}`);
        continue;
      }
      if (!pollResult) {
        // Empty inject can be SPA nav; a closed tab is fatal (handled above). One miss is OK.
        notify(`phase2 poll#${pollIndex}: empty inject result (SPA navigation?)`);
        continue;
      }
      if (pollResult.generating) seenGenerating = true;
      const summary = `gen=${pollResult.generating} msgs=${pollResult.assistantCount} len=${(pollResult.text || "").length} kind=${pollResult.kind || "none"} via=${pollResult.via || "?"} probe=${JSON.stringify(pollResult.probe || {})}`;
      if (summary !== lastPollSummary) {
        notify(`phase2 poll#${pollIndex}: ${summary}`);
        lastPollSummary = summary;
      }
      // Accept only the shape this call asked for — never the schema example from our own prompt.
      const matched = wantAnswers
        ? pollResult.kind === "answers" && pollResult.isRealAnswers
        : wantCover
          ? Boolean(
              pollResult.text &&
                pollResult.text.length > 80 &&
                !pollResult.generating &&
                !pollResult.isRealResume &&
                !pollResult.isRealAnswers &&
                (pollResult.isPlainCover || pollResult.kind === "cover" || pollResult.kind == null)
            )
          : pollResult.kind === "resume" && pollResult.isRealResume;
      if (matched && pollResult.text) {
        if (!seenGenerating && pollIndex < 8) continue;
        if (pollResult.generating) continue;
        // Cover letters: require the plain text to stay stable briefly (avoids mid-stream capture).
        if (wantCover && !pollResult.stableComplete && pollIndex < 12) continue;
        text = pollResult.text;
        notify(`phase2: ${expectKind} captured (${text.length} chars, via=${pollResult.via})`);
        appendGptRunLog(`REPLY_HEAD (${text.length} chars):\n${clipForGptLog(text, 8000)}`);
        await snapshotGptTabHtml(tab.id, "captured");
        break;
      }
      // Resume/answers: ChatGPT sometimes refuses in prose ("I can tailor… but I can't invent…")
      // instead of JSON. Don't wait the full 180s — fail fast; finally still closes the GPT tab.
      if (!wantCover && !pollResult.generating && pollResult.stableComplete && pollResult.text && pollIndex >= 6) {
        const reply = String(pollResult.text || "");
        const looksLikeJson =
          /^\s*[{[]/.test(reply) ||
          /```\s*json/i.test(reply) ||
          /"(?:basics|experience|education|answers|work|skills)"\s*:/i.test(reply);
        if (!pollResult.isRealResume && !pollResult.isRealAnswers && !looksLikeJson) {
          notify(`phase2: non-JSON reply settled (${reply.length} chars) — closing GPT tab`);
          appendGptRunLog(`NON_JSON_REPLY (${reply.length} chars):\n${clipForGptLog(reply, 8000)}`);
          await snapshotGptTabHtml(tab.id, "non-json");
          gptRunOutcome = "non-json";
          await deleteConversationBestEffort("phase3 (non-json reply)");
          throw new Error(
            `ChatGPT replied with text instead of ${expectKind} JSON (e.g. a refusal). GPT tab closed. First words: ${reply.slice(0, 180)}`
          );
        }
      }
    }
    if (!text) {
      await snapshotGptTabHtml(tab.id, "no-response");
      gptRunOutcome = "no-response";
      await deleteConversationBestEffort("phase3 (on failure)");
      throw new Error(
        "No response came back from the ChatGPT tab. Generation may have finished in the UI, but the extension could not read the assistant message."
      );
    }

    await deleteConversationBestEffort("phase3");
    gptRunOutcome = "ok";
    return text;
  } catch (err) {
    gptRunError = err && err.message ? err.message : String(err);
    if (gptTabClosed && gptRunOutcome === "unknown") gptRunOutcome = "tab-closed";
    if (gptRunOutcome === "unknown") gptRunOutcome = "error";
    appendGptRunLog(`ERROR outcome=${gptRunOutcome}`, gptRunError);
    throw err;
  } finally {
    try {
      chrome.tabs.onRemoved.removeListener(onGptTabRemoved);
    } catch {
      /* ignore */
    }
    // Always close the automation tab (resume / answers / cover), even if delete timed out,
    // the reply wasn't JSON, or the user is focused on ChatGPT.
    // Do NOT chrome.tabs.update() back to the owning job tab: with 4 parallel Generate JSON
    // runs finishing as 2→3→1→4 that would yank focus across those job tabs. JSON still
    // lands in each job's own panel via publishPanelFieldUpdate(myTabId, ...).
    if (!gptTabClosed) {
      try {
        await chrome.tabs.remove(tab.id);
        notify(`closed ChatGPT tab ${tab.id}`);
      } catch {
        try {
          await chrome.tabs.remove(tab.id);
          notify(`closed ChatGPT tab ${tab.id} (retry)`);
        } catch {
          /* Tab may already be closed */
        }
      }
    } else {
      notify(`ChatGPT tab ${tab.id} already closed — waiter stopped`);
    }
    appendGptRunLog(`END outcome=${gptRunOutcome}`);
    // Persist on the job tab's company folder (and session storage for Save Sample).
    try {
      await flushGptRunLogToDisk(activeGptRunLog, {
        company: (el("company") && el("company").value.trim()) || "unknown-company",
        jobUrl: (el("jobUrl") && el("jobUrl").value.trim()) || null,
      });
    } catch {
      /* never let logging break the caller */
    }
  }
}

// Separate, experimental 5th provider option ("gpt-auto-headless") - companion-service's own
// out-of-band Playwright browser (app/chatgpt_automation.py), no visible tab at all. Kept
// distinct from "gpt-auto" above (which reverted to the tab-based approach - the ONLY one
// confirmed working) since this one is blocked by Cloudflare's bot-detection and/or Google's own
// OAuth sign-in protection as of this writing - not reliable enough to be anyone's default, but
// left available in case a way through ever presents itself. Requires a one-time manual login
// into that browser's own profile first (companion-service/login_chatgpt.py) - never attempts
// any login itself.
async function runChatGptPromptHeadless(prompt, deleteConversation = true) {
  const result = await apiFetch("/chatgpt-prompt", {
    method: "POST",
    body: JSON.stringify({ prompt, delete_conversation: deleteConversation }),
  });
  if (!result.ok) throw new Error(result.error || "ChatGPT automation failed.");
  return result.text;
}

async function refreshStatus() {
  const ok = await checkHealth();
  el("status").textContent = ok ? "● Online" : "○ Offline";
  el("status").title = ok
    ? "Companion service connected"
    : "Start companion (start.bat) and refresh this panel";
  el("status").className = ok ? "status ok" : "status bad";
  return ok;
}

async function applyTailorMode() {
  try {
    // Per-person, not global (separate endpoint from /settings) - confirmed live, different
    // people using this same install have different preferences (some tailor a resume per job,
    // some always use one uploaded resume as-is), so this can't be one shared flag alongside
    // provider/model settings the way it used to be - same reasoning as resume templates below.
    const [settings, tailorModeChoice] = await Promise.all([apiFetch("/settings"), apiFetch("/tailor-mode")]);
    const tailorMode = tailorModeChoice.tailor_mode !== false;
    el("tailorSection").style.display = tailorMode ? "" : "none";
    el("nonTailorSection").style.display = tailorMode ? "none" : "";
    const modeSelect = el("resumeModeSelect");
    const jobPicker = el("jobResumePicker");
    if (modeSelect && document.activeElement !== modeSelect) {
      modeSelect.value = tailorMode ? "true" : "false";
    }
    if (jobPicker) jobPicker.style.display = tailorMode ? "none" : "";
    if (!tailorMode) loadResumesForPicker();

    // "gpt" (fully manual copy/paste) is the only provider needing the separate
    // copyPromptBtn UI - "gpt-auto" still uses the same "Generate JSON" button as
    // claude/ollama, just with different logic behind it (see generateBtn's click handler).
    const isManualGpt = settings.provider === "gpt";
    el("generateBtn").style.display = isManualGpt ? "none" : "";
    el("copyPromptBtn").style.display = isManualGpt ? "" : "none";

    // These three are edited right here, not just displayed — Mode and both providers get
    // changed often enough mid-session (which job, which provider is up) that tabbing over
    // to Settings for them would be annoying. Settings keeps the deeper config (model names,
    // Ollama URL, prompt instructions) plus a "Test connection" button for each provider.
    //
    // Confirmed live: this function re-runs on every window "focus"/document "visibilitychange"
    // event, not just once on initial load - and clicking directly into an unfocused side panel
    // (e.g. the very first click on any control, including one of these) fires exactly such a
    // "focus" event on this SAME click. That triggered an applyTailorMode() re-fetch racing
    // against the click's own save still in flight, re-fetching a not-yet-updated /settings and
    // immediately stomping the control right back - reported live as "the headless checkbox
    // isn't checkable" (it visibly never seemed to register a click at all). Every control this
    // function sets is now skipped while it's the currently focused element (the standard "don't
    // overwrite what the user is actively interacting with" guard) - same class of bug, and same
    // reasoning, as loadResumesForPicker's own preserved-selection fix elsewhere in this file.
    await syncTemplateSelect();
  } catch {
    // Backend not reachable yet (e.g. not configured) — default to showing tailor mode.
  }
}

// The template catalog (/resume-templates) is the same for everyone, so its options only
// need populating once; which one is active is per-person, re-synced every time
// applyTailorMode() runs (init, focus, visibilitychange, refresh, and after a switch here).
let templateOptionsLoaded = false;

async function syncTemplateSelect() {
  const select = el("templateSelect");
  if (!select) return;
  if (!templateOptionsLoaded) {
    const templates = await apiFetch("/resume-templates");
    select.innerHTML = "";
    templates.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = t.key;
      opt.textContent = t.name;
      select.appendChild(opt);
    });
    templateOptionsLoaded = true;
  }
  const { template } = await apiFetch("/resume-template");
  select.value = template;
}

function suggestResumeIndex(resumes, jobDescription) {
  if (!jobDescription) return -1;
  const text = jobDescription.toLowerCase();
  let bestIndex = -1;
  let bestScore = 0;
  resumes.forEach((r, i) => {
    const stackWords = r.stack.toLowerCase().split(/\s+/).filter(Boolean);
    const score = stackWords.filter((w) => text.includes(w)).length;
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  });
  return bestIndex;
}

async function loadResumesForPicker() {
  const select = el("resumeSelect");
  const hint = el("resumeSuggestHint");
  try {
    const resumes = await apiFetch("/resumes");
    // Confirmed live: this function re-runs every time the panel regains focus/visibility (see
    // applyTailorMode's own callers - window "focus", document "visibilitychange") - rebuilding
    // the whole <select> from scratch and re-applying the auto-suggested resume EVERY time was
    // silently wiping out a resume the user had manually picked back to the original suggestion,
    // with no visible indication anything had changed - reported live as "I changed the resume,
    // clicked Attach, and the dropdown had reverted to the suggested one" (and, worse, it had
    // very plausibly just attached that wrong reverted file instead of the one actually chosen).
    // Preserves whatever was already selected (by id) across a rebuild, same as any of this
    // codebase's other "don't clobber the user's own in-progress choice on an unrelated
    // refresh" fixes - only actually falls back to computing a fresh suggestion when nothing was
    // selected before, or that resume no longer exists in the reloaded list (e.g. deleted).
    const previouslySelectedId = select.value || null;
    select.innerHTML = "";
    if (!resumes.length) {
      select.innerHTML = '<option value="">(none uploaded — add one in Settings)</option>';
      hint.textContent = "";
      return;
    }
    resumes.forEach((r) => {
      const opt = document.createElement("option");
      opt.value = r.id;
      opt.textContent = `${r.stack} — ${r.filename}`;
      // Kept independently retrievable from the display text - the Portal-log feature needs
      // the resume's own raw tech-stack string on its own, not concatenated with the filename.
      opt.dataset.stack = r.stack;
      // Attach uses this when Content-Disposition parsing is flaky (Starlette only sends
      // filename*= for names with spaces — see fetchResumeFileBase64). Prefer the authoritative
      // name from /resumes over whatever the file-download header happens to parse as.
      opt.dataset.filename = r.filename || "";
      select.appendChild(opt);
    });
    if (previouslySelectedId && resumes.some((r) => String(r.id) === previouslySelectedId)) {
      select.value = previouslySelectedId;
      // Clears any stale "Suggested based on..." hint left over from before - once a choice
      // (suggested or manual) is being preserved rather than freshly computed, re-showing an old
      // suggestion note next to it would be misleading if the user had since picked something
      // else entirely.
      hint.textContent = "";
      return;
    }
    const suggestedIndex = suggestResumeIndex(resumes, el("jobDescription").value.trim());
    if (suggestedIndex >= 0) {
      select.selectedIndex = suggestedIndex;
      hint.textContent = `Suggested based on the job description: "${resumes[suggestedIndex].stack}"`;
    } else {
      hint.textContent = "";
    }
  } catch (err) {
    hint.textContent = `Could not load resumes: ${err.message}`;
  }
}

// Injected into the page — must be fully self-contained. Attaches a file to whichever
// file-upload input is actually the real Resume/CV field — a real form can have several file
// inputs beyond just cover-letter/photo/portfolio-style ones: a lot of ATSs (Ashby, LinkedIn-
// style "Easy Apply", etc.) ALSO show a separate "autofill your whole application from your
// resume" convenience widget, which is a fundamentally different target — that one triggers
// the site's own parsing to fill OTHER sections, not the thing that actually gets submitted as
// the resume attachment. Grabbing the first file input blindly risks hitting that widget
// instead of the real, explicitly-labeled "Resume" field. Fetches the resume's bytes in the
// side panel first (that request needs the extension's own permissions/host access, not the
// page's — a page's CSP could otherwise block it), then passes them in as a base64 string
// since raw bytes/Files can't cross the executeScript args boundary either.
function attachResumeFileInPage(base64, filename, mimeType, isWorkday) {
  // Must match field-detector.js's cleanedText: Workable (and others) put decorative
  // <svg><desc><p>SVGs not supported by this browser.</p></desc></svg> icons next to /
  // inside upload chrome. Plain .textContent includes that fallback, so a real Resume
  // field's first label[for] (the drop-zone preview icon) resolves to ONLY that SVG
  // string — confirmed live on apply.workable.com (cavalry-freelancing capture): both
  // Photo and Resume inputs reported "SVGs not supported by this browser.", RESUME_RE
  // never matched, and the two-candidate fallback refused to guess.
  function cleanedText(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[aria-hidden="true"], svg, script, style, button').forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  // Pierces open shadow roots on custom elements (e.g. SmartRecruiters' <spl-dropzone>) the
  // same way collectShadowElements does for other field types — a plain document.querySelectorAll
  // never reaches into shadow DOM at all, regardless of open/closed. Closed shadow roots are
  // still genuinely inaccessible; those fall through as "not found", same as before.
  //
  // Confirmed live: ats.rippling.com's own resume input is real markup `type="File"` (capital
  // F) - `input[type="file"]` is a CSS ATTRIBUTE selector, which matches the literal attribute
  // VALUE case-sensitively (unlike the browser's own normalized `.type` IDL property, which
  // ALWAYS reflects as lowercase regardless of source casing) - so that selector silently missed
  // a real, working file input entirely, wrongly reporting "no Resume/CV upload field found."
  // Filtering plain `<input>` elements by the normalized `.type` property instead sidesteps this
  // class of bug entirely, matching what the browser itself actually treats as a file input.
  function collectFileInputs(root) {
    const found = [...root.querySelectorAll("input")].filter((input) => input.type === "file");
    for (const host of root.querySelectorAll("*")) {
      // Any open shadow root — not only hyphenated custom elements. Manatal careers attach the
      // resume <input type="file"> under plain `#application-root` (careers-xaba-ai-20260922T055436Z).
      if (host.shadowRoot) found.push(...collectFileInputs(host.shadowRoot));
    }
    return found;
  }

  // A `role="group"` ancestor's own `aria-labelledby` is the authoritative field identity for
  // upload widgets that offer several action buttons (Attach/Dropbox/Google Drive/Enter
  // manually) - confirmed live on Greenhouse, where every one of those buttons/labels just says
  // generic action text ("Attach"), and the REAL name ("Resume/CV") lives only on the outer
  // `<div role="group" aria-labelledby="upload-label-resume">` wrapper, not on anything directly
  // associated with the `<input>` itself. Checked first, since a `label[for]` match here would
  // otherwise win with that generic "Attach" text before ever reaching this.
  function findGroupContextLabel(input) {
    let node = input.parentElement || (input.getRootNode() && input.getRootNode().host);
    for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement || (node.getRootNode && node.getRootNode().host)) {
      if (node.getAttribute && node.getAttribute("role") === "group") {
        const labelledby = node.getAttribute("aria-labelledby");
        if (labelledby) {
          const text = labelledby
            .split(/\s+/)
            .map((id) => cleanedText(document.getElementById(id)))
            .filter(Boolean)
            .join(" ");
          if (text) return text;
        }
      }
    }
    return null;
  }

  // Signals a "parse my resume to autofill the rest of this form" convenience widget, distinct
  // from the actual Resume/CV attachment field — confirmed live on Ashby ("Autofill from
  // resume") and a LinkedIn-style "Easy Apply" flow ("Choose an option to autocomplete your
  // application"). On Workday specifically this same kind of widget IS the real, required
  // target (it's the mandatory first step of that flow), so this check is skipped there.
  const AUTOPARSE_RE = /easy apply|auto-?fill|autocomplete (your|the) (application|profile)|parse (your|the) resume/i;

  // BambooHR Fabric's own FileUpload widget stamps every real <input type="file"> with the
  // literal aria-label "file-input" — widget chrome, not the field's question. Same category
  // as a combobox's generic "Select" aria-label (see isGenericSelectPlaceholder in
  // field-detector.js): trusting it makes EVERY BambooHR upload on the page resolve to the
  // identical string "file-input", so the Resume regex never matches and the single-candidate
  // fallback also refuses to guess when a second upload (portfolio/etc.) is present.
  // Confirmed live on inibuilds.bamboohr.com/careers/35 (Resume* + a portfolio archive upload).
  function isGenericFileAriaLabel(text) {
    return /^(file[- ]?input|upload|choose file|browse|no file (chosen|selected))$/i.test((text || "").trim());
  }

  // Rippling (and similar drop-zone UIs) wrap the real <input type="File"> in a <label> whose
  // OWN visible text is only the drop-zone instruction ("Drop or select (.doc / .docx / .pdf)"),
  // while the real field title ("Résumé" / "Cover letter") lives outside that <label> and is
  // referenced via the label's aria-labelledby. Confirmed live on
  // ats.rippling.com/.../apply (aalyria-careers capture): both Resume and Cover letter resolved
  // to the identical chrome string, RESUME_RE never matched, and the single-candidate fallback
  // refused to guess between the two.
  function isGenericFileDropChrome(text) {
    const t = (text || "").trim();
    if (!t) return true;
    // Workable SVG <desc> fallback can be the entire "label" when icons aren't stripped.
    if (/svgs? not supported/i.test(t)) return true;
    // join.com Chakra FileUpload trigger/dropzone copy — confirmed live on
    // join.com/.../apply/cv (chonova capture): both Resume inputs resolved to "Upload file" /
    // "Click to browse, or drag & drop…" so RESUME_RE never matched and the two-candidate
    // fallback refused to guess.
    if (/^upload file$/i.test(t)) return true;
    if (/^click to browse\b/i.test(t)) return true;
    if (/^the file size limit\b/i.test(t)) return true;
    // Workable's dropzone button flips from "Choose file" to "Replace file" after a
    // (mis)attach. That is still widget chrome — treating it as the field name made the
    // real Resume input look unlabeled, so the Photo slot (first in the DOM, image-only
    // accept) could win. Confirmed on jobs.workable.com (sap-fioneer capture).
    if (/^replace file\b/i.test(t)) return true;
    return /^(drop or select\b|drop files?( here)?|choose files?|browse|select files?|no file (chosen|selected)|total \d+ files? selected|or drag and drop( here)?)/i.test(
      t
    );
  }

  function resolveFileInputLabel(input) {
    // Workable stamps the real upload purpose on the input itself (`data-ui="resume"` /
    // `data-ui="avatar"`). Checked early — same idea as Rippling's data-testid — so a
    // mis-resolved SVG/"Choose file" label[for] can't hide a clearly identified Resume.
    const dataUi = (input.getAttribute("data-ui") || "").trim();
    if (/^resume$/i.test(dataUi)) return "Resume";
    if (/^(avatar|photo|picture|headshot)$/i.test(dataUi)) return "Photo";

    // join.com: `[data-testid="ResumeField"]` wraps the real CV Chakra FileUpload (the visible
    // trigger only says "Upload file"). Prefer this over chrome text.
    if (input.closest && input.closest('[data-testid="ResumeField"]')) return "Resume";
    // Sibling dropzone under the same "Upload your CV" step (outside ResumeField) — still CV.
    let joinNode = input.parentElement;
    for (let d = 0; d < 8 && joinNode; d++, joinNode = joinNode.parentElement) {
      if (joinNode.querySelector && joinNode.querySelector('[data-testid="ResumeField"]')) {
        const heading = cleanedText(joinNode);
        if (/\b(upload your cv|upload your resume|resume|curriculum vitae|\bcv\b)\b/i.test(heading.slice(0, 200))) {
          return "Resume";
        }
        break;
      }
    }
    // Prefer the host's data-test / nearby section title for SmartRecruiters dropzones
    // (label="" on the custom element; real name is "Resume" in spl-typography-title).
    const dropHost =
      (input.getRootNode && input.getRootNode().host) ||
      (input.closest && input.closest("spl-dropzone"));
    if (dropHost) {
      const testId = (dropHost.getAttribute("data-test") || "").trim();
      if (/^resume-upload$/i.test(testId)) return "Resume";
      if (/apply-with-resume/i.test(testId)) return "Apply with resume";
      const section = dropHost.closest && dropHost.closest(".form-section, oc-resume-upload");
      const sectionTitle = section && cleanedText(section.querySelector('[data-test="section-title"], spl-typography-title'));
      if (sectionTitle && sectionTitle.length < 80 && !isGenericFileDropChrome(sectionTitle)) return sectionTitle;
    }

    // Manatal careers-page.com widget: real file input has no id; the "Resume" <label for>
    // points at a sibling readonly display field (careers-xaba-ai-20260922T055436Z).
    const manatalFileTestId = (input.getAttribute("data-testid") || "").trim();
    if (/^m-attachment-file-input$/i.test(manatalFileTestId)) {
      let climb = input.parentElement;
      for (let depth = 0; depth < 8 && climb; depth++, climb = climb.parentElement) {
        const lab = climb.querySelector && climb.querySelector("label");
        const labText = cleanedText(lab);
        if (labText && labText.length < 80 && !isGenericFileDropChrome(labText) && !isGenericFileAriaLabel(labText)) {
          return labText;
        }
        if (climb.getAttribute && climb.getAttribute("data-testid") === "m-attachment-container") {
          const prev = climb.parentElement && climb.parentElement.querySelector("label");
          const prevText = cleanedText(prev);
          if (prevText && !isGenericFileDropChrome(prevText)) return prevText;
        }
      }
      return "Resume";
    }

    const groupLabel = findGroupContextLabel(input);
    if (groupLabel) return groupLabel;
    if (input.id) {
      // Workable's dropzone has MULTIPLE label[for=id]: an SVG-only preview icon first,
      // then the visible "Choose file" button. querySelector returns the first (SVG), which
      // used to win with garbage text before aria-labelledby ("Resume") was ever consulted.
      // Search the control's own tree first (open shadow), then document.
      const root = (input.getRootNode && input.getRootNode()) || document;
      const scopes = root.querySelectorAll && root !== document ? [root, document] : [document];
      for (const scope of scopes) {
        for (const labelEl of scope.querySelectorAll(`label[for="${CSS.escape(input.id)}"]`)) {
          const text = cleanedText(labelEl);
          if (text && !isGenericFileDropChrome(text) && !isGenericFileAriaLabel(text)) {
            return text;
          }
        }
      }
      if (input.labels && input.labels.length) {
        for (const labelEl of input.labels) {
          const text = cleanedText(labelEl);
          if (text && !isGenericFileDropChrome(text) && !isGenericFileAriaLabel(text)) {
            return text;
          }
        }
      }
    }
    const parentLabel = input.closest("label");
    if (parentLabel) {
      // Prefer the wrapping <label>'s aria-labelledby over its textContent — see
      // isGenericFileDropChrome. Rippling's label points at both a "Total 0 file selected"
      // status node and the real title node ("Résumé"); joining them still matches RESUME_RE.
      const labelledby = parentLabel.getAttribute("aria-labelledby");
      if (labelledby) {
        const text = labelledby
          .split(/\s+/)
          .map((id) => cleanedText(document.getElementById(id)))
          .filter(Boolean)
          .join(" ");
        if (text && !isGenericFileDropChrome(text)) return text;
      }
      // data-testid="resume" / "cover_letter" on Rippling's wrapping <label> (and
      // data-testid="input-resume" on the <input> itself) is an authoritative field identity
      // when the visible title isn't reachable any other way.
      const labelTestId = (parentLabel.getAttribute("data-testid") || "").trim();
      if (/^resume$/i.test(labelTestId)) return "Resume";
      if (/^cover[_-]?letter$/i.test(labelTestId)) return "Cover letter";
      const parentText = cleanedText(parentLabel);
      if (parentText && !isGenericFileDropChrome(parentText) && !isGenericFileAriaLabel(parentText)) {
        return parentText;
      }
    }
    const inputTestId = (input.getAttribute("data-testid") || "").trim();
    if (/^input-resume$/i.test(inputTestId) || /^resume$/i.test(inputTestId)) return "Resume";
    if (/^input-cover[_-]?letter$/i.test(inputTestId) || /^cover[_-]?letter$/i.test(inputTestId)) {
      return "Cover letter";
    }
    const labelledby = input.getAttribute("aria-labelledby");
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => cleanedText(document.getElementById(id)))
        .filter((t) => t && !isGenericFileDropChrome(t) && !isGenericFileAriaLabel(t))
        .join(" ");
      if (text && !isGenericFileDropChrome(text)) return text;
    }
    const ariaLabel = input.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim() && !isGenericFileAriaLabel(ariaLabel) && !isGenericFileDropChrome(ariaLabel)) {
      return ariaLabel.trim();
    }

    // BambooHR Fabric FileUpload: the real field name is a sibling BodyText <p> ("Resume*")
    // immediately before `[data-fabric-component="FileUpload"]`, not a <label for> and not on
    // the input itself. Checked before the generic <label>-only ancestor climb below so that
    // climb's multi-file-input bail-out (two uploads share a common ancestor on this form)
    // can't skip the one signal that actually distinguishes Resume from portfolio.
    const fileUpload = input.closest && input.closest('[data-fabric-component="FileUpload"]');
    if (fileUpload) {
      const prev = fileUpload.previousElementSibling;
      const prevText = cleanedText(prev);
      if (prevText && prevText.length < 200 && !isGenericFileAriaLabel(prevText) && !isGenericFileDropChrome(prevText)) {
        return prevText;
      }
      // Hidden companion field BambooHR posts alongside the widget (`name="resumeFileId"`).
      // Useful when BodyText is missing on a future markup variant; "resumeFileId" still
      // matches RESUME_RE via the "resume" substring.
      const host = fileUpload.parentElement;
      if (host) {
        for (const hidden of host.querySelectorAll('input[type="hidden"][name]')) {
          const n = (hidden.getAttribute("name") || "").trim();
          if (n && /resume|r[ée]sum[ée]|\bcv\b/i.test(n)) return n;
        }
      }
    }

    // Dover (app.dover.com/apply) and similar MUI layouts: no <label for>, no aria-*. The real
    // title is a previous-sibling FormLabel div ("Resume *") of the upload wrapper that holds
    // the hidden <input type="file">. Without this, both Dover file inputs resolve unlabeled —
    // Autofill-from-resume + Resume* — and the two-candidate fallback refuses to guess
    // (app-dover-com-20260908T183457Z).
    {
      let climb = input.parentElement;
      for (let depth = 0; depth < 8 && climb; depth++, climb = climb.parentElement) {
        if (
          climb.querySelectorAll &&
          [...climb.querySelectorAll("input")].filter((el) => el.type === "file").length > 1
        ) {
          break;
        }
        const prev = climb.previousElementSibling;
        if (!prev) continue;
        const prevText = cleanedText(prev);
        if (
          !prevText ||
          prevText.length >= 120 ||
          isGenericFileAriaLabel(prevText) ||
          isGenericFileDropChrome(prevText)
        ) {
          continue;
        }
        const cls = (prev.className && String(prev.className)) || "";
        if (
          /FormLabel|form[-_]?label|typography__BodySmall/i.test(cls) ||
          /^(resume|r[ée]sum[ée]|cv|curriculum vitae|cover letter)\b/i.test(prevText)
        ) {
          return prevText;
        }
      }
    }

    // Ancestor proximity search, same idea as the main field's label resolver: walk up a few
    // levels looking for the nearest <label>, bailing out early if that ancestor holds more
    // than one file input at all — too ambiguous to trust which one it's actually labeling.
    // getRootNode() so this still works from inside a shadow root, where a plain parentElement
    // walk would otherwise stop dead at the shadow boundary.
    let node = input.parentElement || (input.getRootNode() && input.getRootNode().host);
    for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement || (node.getRootNode && node.getRootNode().host)) {
      // Same normalized `.type === "file"` check as collectFileInputs — a CSS
      // `input[type="file"]` attribute selector misses Rippling's real `type="File"`.
      if (node.querySelectorAll && [...node.querySelectorAll("input")].filter((el) => el.type === "file").length > 1) break;
      const label = node.querySelector && node.querySelector("label");
      if (label && cleanedText(label) && !isGenericFileDropChrome(cleanedText(label))) {
        return cleanedText(label);
      }
      // Rippling: the visible title is a sibling span (id="field-8-label") of the drop-zone
      // column, not inside the <label>. Once we've climbed to the field row, prefer a short
      // preceding title span over drop-zone chrome.
      if (node.getAttribute && node.getAttribute("data-testid") === "field") {
        const title = node.querySelector('[id$="-label"], [class*="label"]');
        const titleText = cleanedText(title);
        if (titleText && titleText.length < 80 && !isGenericFileDropChrome(titleText)) return titleText;
      }
    }
    return input.getAttribute("name") || "";
  }

  function isAutoParseWidget(input) {
    if (isWorkday) return false;
    // SmartRecruiters Easy Apply "parse resume to autofill" dropzone — distinct from the real
    // Resume section (`data-test="resume-upload"`). Confirmed live on jobs.smartrecruiters.com
    // oneclick-ui: both are <spl-dropzone>; only the latter is the CV attachment target.
    if (
      input.closest &&
      (input.closest('oc-apply-with-resume, spl-dropzone[data-test="apply-with-resume-container"]') ||
        (input.getRootNode &&
          input.getRootNode().host &&
          input.getRootNode().host.closest &&
          input.getRootNode().host.closest('oc-apply-with-resume, spl-dropzone[data-test="apply-with-resume-container"]')))
    ) {
      return true;
    }
    let node = input.parentElement || (input.getRootNode() && input.getRootNode().host);
    for (let depth = 0; depth < 4 && node; depth++, node = node.parentElement || (node.getRootNode && node.getRootNode().host)) {
      // Same guard as resolveFileInputLabel's ancestor climb: once an ancestor holds more than
      // one file input, a heading found there could belong to either one — stop rather than
      // risk attributing a DIFFERENT field's "autofill" heading to this one (confirmed via a
      // synthetic test: without this, a real "Resume" field sharing a common body-level
      // ancestor with a separate "Autofill from resume" widget got wrongly flagged too, since
      // querySelector searches the whole subtree, not just what's actually near this field).
      // Normalized `.type` — see collectFileInputs / Rippling `type="File"`.
      if (node.querySelectorAll && [...node.querySelectorAll("input")].filter((el) => el.type === "file").length > 1) break;
      // Dover puts "Autofill from resume" in a typography Heading <div>, not h1–h4/p — the old
      // tag list never matched, so both file inputs looked unlabeled and Attach Resume refused
      // to choose (app-dover-com-20260908T183457Z).
      const headingCandidates = node.querySelectorAll
        ? node.querySelectorAll("h1, h2, h3, h4, p, [class*='Heading'], [class*='heading']")
        : [];
      for (const heading of headingCandidates) {
        const t = cleanedText(heading);
        if (t && t.length < 120 && AUTOPARSE_RE.test(t)) return true;
      }
      // Also match a short previous-sibling title next to the upload card itself.
      const prev = node.previousElementSibling;
      const prevText = cleanedText(prev);
      if (prevText && prevText.length < 120 && AUTOPARSE_RE.test(prevText)) return true;
    }
    return false;
  }

  const RESUME_RE = /\b(resume|r[ée]sum[ée]|\bcv\b|curriculum vitae)\b/i;
  const EXCLUDE_RE =
    /cover letter|cover ltr|photo|picture|headshot|avatar|portfolio|writing sample|transcript|additional (file|document|attachment)|other (file|document|attachment)|references?\b/i;

  // A PDF/DOCX resume must not be assigned to an image-only <input> (Workable Photo /
  // `data-ui="avatar"` accepts .jpg/.png and then shows the red "Replace file" error).
  function fileInputAcceptsResume(input, attachFilename, attachMime) {
    const accept = (input.getAttribute("accept") || "").trim().toLowerCase();
    if (!accept) return true;
    const tokens = accept.split(",").map((s) => s.trim()).filter(Boolean);
    const ext = `.${String(attachFilename || "").split(".").pop() || ""}`.toLowerCase();
    const mime = String(attachMime || "").toLowerCase();
    const imageTok = (t) => t.startsWith("image/") || /^\.(jpg|jpeg|gif|png|webp|bmp|heic|tiff?)$/i.test(t);
    if (tokens.length && tokens.every(imageTok)) return false;
    if (tokens.some((t) => t === mime || t === ext || (mime && t.endsWith("/*") && mime.startsWith(t.slice(0, -1))))) {
      return true;
    }
    return tokens.some(
      (t) =>
        t === ".pdf" ||
        t === ".doc" ||
        t === ".docx" ||
        t === ".odt" ||
        t === ".rtf" ||
        t.includes("pdf") ||
        t.includes("msword") ||
        t.includes("officedocument") ||
        t.includes("opendocument") ||
        t.includes("rtf")
    );
  }

  // Workable stamps purpose on the input (`data-ui="resume"` vs `data-ui="avatar"`). Photo
  // is first in the DOM on jobs.workable.com apply forms, so a generic first-input / single-
  // unlabeled fallback attaches the CV to Photo. Prefer the stamped Resume input.
  function findWorkableResumeFileInput() {
    const inputs = collectFileInputs(document);
    return inputs.find((input) => /^resume$/i.test((input.getAttribute("data-ui") || "").trim())) || null;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Same normalized-property reasoning as collectFileInputs' own fix above - checks the real
  // `.type` IDL property, not a case-sensitive `[type="file"]` attribute-value match.
  function hasFileInput(el) {
    return [...el.querySelectorAll("input")].some((input) => input.type === "file");
  }

  // Confirmed live: SAP SuccessFactors' own "attachmentComponentInput" widget (a custom, styled
  // upload UI - real markup: `<div class="RCMFormField ... attachmentField">` containing a
  // `.rcmFormFieldLabel` like "Resume:" and an `.attachActions` "Add attachments" trigger with
  // its own `.addAttachments` icon) renders NO <input type="file"> anywhere in the DOM at all
  // until that trigger is clicked - collectFileInputs finds nothing on a first pass over such a
  // page, wrongly reporting "no Resume/CV upload field found" even though one is genuinely
  // there, just not revealed yet. Finds any such widget whose OWN visible label matches
  // Resume/CV (the same RESUME_RE/EXCLUDE_RE distinction already used below for real <input>
  // labels), clicks its trigger, and gives the page a moment to reveal the real file input -
  // same before/after-visibility-snapshot idea already used elsewhere in this codebase for
  // revealing hidden widgets (e.g. Portal's Company autocomplete, react-select menus).
  async function revealSuccessFactorsAttachmentInputs() {
    for (const field of document.querySelectorAll(".RCMFormField.attachmentField")) {
      if (hasFileInput(field)) continue; // already revealed
      const labelText = cleanedText(field.querySelector(".rcmFormFieldLabel"));
      if (!labelText || EXCLUDE_RE.test(labelText) || !RESUME_RE.test(labelText)) continue;
      // Confirmed live: the real onclick handler lives on `.attachActions` itself (and its own
      // `.addAttachments` icon child) - NOT on the outer `.attachmentBtn` wrapper div, which has
      // no handler of its own at all. Clicking that outer wrapper wouldn't fire anything, since a
      // click dispatched at an element never reaches handlers on its DESCENDANTS, only itself and
      // its ancestors.
      const trigger = field.querySelector(".attachActions, .addAttachments");
      if (!trigger) continue;
      trigger.click();
      for (let attempt = 0; attempt < 15 && !hasFileInput(field); attempt++) {
        await sleep(200);
      }
    }
  }

  // Confirmed live: HiBob's own Angular-based upload widget (custom element
  // `<careers-ui-upload-document-control>`, with a preceding `.label` div holding the field's
  // real name, e.g. "Resume", and a plain `<button type="button">Add file</button>` trigger)
  // ALSO renders no `<input type="file">` anywhere in the page at all until that button is
  // clicked - the same "nothing to find on a first pass" shape as SuccessFactors above, just a
  // different framework/markup entirely. Polls GLOBALLY (not just within the widget's own
  // subtree) for whatever NEW file input appears after clicking, since it isn't confirmed
  // whether Angular inserts it back inside this same custom element or elsewhere in the DOM.
  //
  // muchbetter-careers-hibob-com-20260813T124619Z: clicking the FIRST button is wrong when a
  // file is already shown — that's Delete (`#bf-delete-btn`), which opens a confirm dialog
  // ("form in a dialog") instead of revealing a file input. Only click "Add file". After that,
  // HiBob opens a CDK overlay; the real <input type=file> lives in the overlay (or behind a
  // Browse/Computer control in that overlay), not in the widget.
  function hibobOverlayRoot() {
    return document.querySelector(".cdk-overlay-container, .cdk-overlay-pane, [role='dialog']");
  }
  function hibobAddFileButton(widget) {
    const buttons = [...widget.querySelectorAll("button")];
    return (
      buttons.find((b) => /^\s*add file\s*$/i.test(b.textContent || "")) ||
      buttons.find((b) => /add file|choose file|browse|upload file/i.test((b.textContent || "").trim())) ||
      buttons.find((b) => b.getAttribute("data-icon-before") === "plus")
    );
  }
  async function revealHibobAttachmentInputs() {
    for (const widget of document.querySelectorAll("careers-ui-upload-document-control")) {
      const labelText = cleanedText(widget.querySelector(".label"));
      if (!labelText || EXCLUDE_RE.test(labelText) || !RESUME_RE.test(labelText)) continue;
      const overlayHasFile = () => {
        const overlay = hibobOverlayRoot();
        return Boolean(overlay && collectFileInputs(overlay).length);
      };
      if (hasFileInput(widget) || overlayHasFile()) continue;
      let trigger = hibobAddFileButton(widget);
      // File already shown: only Delete exists. Clicking it was opening the confirm dialog
      // instead of an upload picker. Confirm remove, then Add file.
      if (!trigger) {
        const del = widget.querySelector("#bf-delete-btn, .bf-delete-btn, button[data-icon-before='delete']");
        if (del) {
          del.click();
          for (let attempt = 0; attempt < 12 && !hibobAddFileButton(widget); attempt++) {
            await sleep(200);
            const overlay = hibobOverlayRoot();
            if (!overlay) continue;
            const yes = [...overlay.querySelectorAll("button")].find((b) =>
              /^(delete|yes|ok|confirm|remove)$/i.test((b.textContent || "").replace(/\s+/g, " ").trim())
            );
            if (yes) yes.click();
          }
          trigger = hibobAddFileButton(widget);
        }
      }
      if (!trigger) continue;
      const beforeCount = collectFileInputs(document).length;
      trigger.click();
      for (let attempt = 0; attempt < 20 && collectFileInputs(document).length === beforeCount && !overlayHasFile(); attempt++) {
        await sleep(200);
        const overlay = hibobOverlayRoot();
        if (!overlay || !(overlay.textContent || "").trim()) continue;
        const browse = [...overlay.querySelectorAll("button, [role='button'], label, a, span")].find((el) => {
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 40) return false;
          return /^(browse|upload|choose file|select file|from computer|my computer|this device|computer)$/i.test(t) ||
            /\b(browse|from computer|choose file|select file)\b/i.test(t);
        });
        if (browse) browse.click();
      }
    }
  }

  function findHibobResumeFileInput() {
    const overlay = hibobOverlayRoot();
    if (overlay) {
      const inOverlay = collectFileInputs(overlay);
      if (inOverlay.length) return inOverlay[0];
    }
    for (const widget of document.querySelectorAll("careers-ui-upload-document-control")) {
      const labelText = cleanedText(widget.querySelector(".label"));
      if (!labelText || EXCLUDE_RE.test(labelText) || !RESUME_RE.test(labelText)) continue;
      const input = collectFileInputs(widget)[0];
      if (input) return input;
    }
    return null;
  }

  // BambooHR Fabric FileUpload label lives on a sibling BodyText <p> ("Resume*"), not on the
  // <input>. Reads that sibling (or the last short BodyText among earlier siblings in the
  // same Flex parent) — shared by reveal + find below.
  function bambooFileUploadLabel(upload) {
    const prev = upload.previousElementSibling;
    const prevText = cleanedText(prev);
    if (prevText && prevText.length < 200) return prevText;
    const parent = upload.parentElement;
    if (!parent) return "";
    let last = "";
    for (const child of parent.children) {
      if (child === upload) break;
      const t = cleanedText(child);
      if (t && t.length < 200) last = t;
    }
    return last;
  }

  // Confirmed live on inibuilds.bamboohr.com: empty Resume widgets already contain a
  // tabindex=-1 <input type="file">, but some BambooHR captures (and possibly some live
  // states) show only the Choose File button until interaction. Same reveal shape as
  // SuccessFactors/HiBob — click the Resume-labeled widget's button and wait for an input.
  // Skips widgets that already show a FileUploadList (file already attached; no input left).
  async function revealBambooHrAttachmentInputs() {
    for (const upload of document.querySelectorAll('[data-fabric-component="FileUpload"]')) {
      if (hasFileInput(upload)) continue;
      if (upload.querySelector('[data-fabric-component="FileUploadList"]')) continue;
      const labelText = bambooFileUploadLabel(upload);
      if (!labelText || EXCLUDE_RE.test(labelText) || !RESUME_RE.test(labelText)) continue;
      const trigger = upload.querySelector("button");
      if (!trigger) continue;
      const beforeCount = collectFileInputs(document).length;
      trigger.click();
      for (let attempt = 0; attempt < 15 && collectFileInputs(document).length === beforeCount; attempt++) {
        await sleep(200);
      }
    }
  }

  // Prefer locating BambooHR's Resume FileUpload by its BodyText label, then taking the
  // <input type="file"> inside that widget. Does not depend on resolveFileInputLabel winning
  // past aria-label="file-input" — that path still runs as a fallback for other ATSs.
  function findBambooResumeFileInput() {
    for (const upload of document.querySelectorAll('[data-fabric-component="FileUpload"]')) {
      const labelText = bambooFileUploadLabel(upload);
      if (!labelText || EXCLUDE_RE.test(labelText) || !RESUME_RE.test(labelText)) continue;
      const input = [...upload.querySelectorAll("input")].find((el) => el.type === "file");
      if (input) return input;
    }
    return null;
  }

  // SmartRecruiters oneclick: real CV field is <spl-dropzone data-test="resume-upload">
  // (shadow file input). The Easy Apply parse widget is a different dropzone and must not win.
  function findSmartRecruitersResumeFileInput() {
    const hosts = [
      ...document.querySelectorAll('spl-dropzone[data-test="resume-upload"]'),
      ...document.querySelectorAll("oc-resume-upload spl-dropzone"),
    ];
    for (const host of hosts) {
      if (host.closest && host.closest("oc-apply-with-resume")) continue;
      if (/apply-with-resume/i.test(host.getAttribute("data-test") || "")) continue;
      const roots = [host, host.shadowRoot].filter(Boolean);
      for (const root of roots) {
        const input = [...root.querySelectorAll("input")].find((el) => el.type === "file");
        if (input) return input;
      }
      // Nested open shadows inside the dropzone
      for (const nested of host.querySelectorAll("*")) {
        if (!nested.shadowRoot) continue;
        const input = [...nested.shadowRoot.querySelectorAll("input")].find((el) => el.type === "file");
        if (input) return input;
      }
    }
    return null;
  }

  // join.com apply/cv step: Chakra FileUpload under `[data-testid="ResumeField"]` (card
  // trigger) plus a sibling dropzone — both say only "Upload file", so the generic label
  // path + two-candidate ambiguity check used to report "No Resume/CV upload field found."
  // Confirmed live on join.com/companies/chonova/.../apply/cv.
  function findJoinResumeFileInput() {
    const field = document.querySelector('[data-testid="ResumeField"]');
    if (field) {
      const input = [...field.querySelectorAll("input")].find((el) => el.type === "file");
      if (input) return input;
    }
    for (const el of document.querySelectorAll("h1, h2, h3, h4, p, span, div, legend, label")) {
      const t = cleanedText(el);
      if (!t || t.length > 40) continue;
      if (!/^(upload your (cv|resume|curriculum vitae)|your (cv|resume))$/i.test(t)) continue;
      let node = el.parentElement;
      for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
        const inputs = [...node.querySelectorAll("input")].filter((i) => i.type === "file");
        if (inputs.length) return inputs[0];
      }
    }
    return null;
  }

  return (async () => {
    await revealSuccessFactorsAttachmentInputs();
    await revealHibobAttachmentInputs();
    await revealBambooHrAttachmentInputs();

    const candidates = collectFileInputs(document);
    let target =
      findWorkableResumeFileInput() ||
      findBambooResumeFileInput() ||
      findSmartRecruitersResumeFileInput() ||
      findJoinResumeFileInput() ||
      findHibobResumeFileInput();
    if (!target) {
      target = candidates.find((input) => {
      const label = resolveFileInputLabel(input);
      return (
        !EXCLUDE_RE.test(label) &&
        !isAutoParseWidget(input) &&
        RESUME_RE.test(label) &&
        fileInputAcceptsResume(input, filename, mimeType)
      );
    });
    }
    if (target && !fileInputAcceptsResume(target, filename, mimeType)) {
      target = null;
    }
    if (!target) {
      // No explicitly resume-labeled field — fall back to whatever's left once cover-letter/
      // photo/etc.-labeled fields and (off-Workday) auto-parse widgets are ruled out, but only if
      // that leaves exactly one candidate; more than one is too ambiguous to guess between.
      // Never fall back onto an image-only Photo/avatar slot when attaching a PDF/DOCX.
      const eligible = candidates.filter(
        (input) =>
          !EXCLUDE_RE.test(resolveFileInputLabel(input)) &&
          !isAutoParseWidget(input) &&
          fileInputAcceptsResume(input, filename, mimeType)
      );
      if (eligible.length === 1) target = eligible[0];
    }
    if (!target) {
      const labels = candidates.map((input) => resolveFileInputLabel(input) || "(unlabeled)");
      const bambooUploads = [...document.querySelectorAll('[data-fabric-component="FileUpload"]')].map((u) => bambooFileUploadLabel(u) || "(no label)");
      const detail = [
        candidates.length ? `file inputs: ${labels.join("; ")}` : "no <input type=file> in DOM",
        bambooUploads.length ? `BambooHR FileUpload widgets: ${bambooUploads.join("; ")}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      return {
        attached: false,
        reason: `No Resume/CV upload field found on this page/frame.${detail ? ` (${detail})` : ""}`,
      };
    }

    const byteChars = atob(base64);
    const bytes = new Uint8Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) bytes[i] = byteChars.charCodeAt(i);
    const file = new File([bytes], filename, { type: mimeType });

    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);

    // Greenhouse remix `.file-upload`: Attach Resume used to work by setting input.files and
    // firing change — the PAGE's own onChange uploads to S3 and swaps in
    // `.file-upload__filename`. Isolated-world executeScript cannot read GH's React
    // `uploadManager` (same reason "tier 1 React fiber" never commits on these boards), so
    // waiting for fiber `uploaders.resume` always failed with "S3 presign" and never fired
    // change. #126 skipped change after `uploadFile` of undefined (race if fetchFields had
    // not finished) and painted a fake name; that also blocked the working path. Restore
    // change, retry if the widget is still empty, succeed only when GH shows the real filename.
    async function greenhouseRemixAttach(input, dt) {
      const wrap = input.closest && input.closest(".file-upload");
      if (!wrap) return { handled: false };
      input.files = dt.files;
      const fake = wrap.querySelector("[data-af-resume-name]");
      if (fake) fake.remove();
      const filenameShown = () => Boolean(wrap.querySelector(".file-upload__filename"));
      const isUploading = () => Boolean(wrap.querySelector(".file-upload__progressbar"));
      const fireChange = () => {
        input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      };
      const waitUntil = async (pred, ticks) => {
        for (let i = 0; i < ticks && !pred(); i++) await sleep(200);
        return pred();
      };
      for (let attempt = 0; attempt < 6 && !filenameShown(); attempt++) {
        if (attempt) await sleep(500);
        if (!isUploading()) fireChange();
        await waitUntil(() => filenameShown() || isUploading(), 15);
        await waitUntil(() => filenameShown() || !isUploading(), 40);
      }
      if (filenameShown()) return { handled: true, attached: true };
      return {
        handled: true,
        attached: false,
        reason: "Greenhouse resume did not attach. Try Attach Resume again after the page finishes loading.",
      };
    }

    const ghAttach = await greenhouseRemixAttach(target, dataTransfer);
    if (ghAttach.handled) {
      if (!ghAttach.attached) {
        return {
          attached: false,
          reason: ghAttach.reason || "Greenhouse resume did not attach.",
          label: resolveFileInputLabel(target) || "",
        };
      }
    } else {
      target.files = dataTransfer.files;
      // `composed: true` is required whenever `target` can be inside a shadow root (confirmed live:
      // SmartRecruiters' <spl-dropzone> resume widget) - `bubbles` alone only controls propagation
      // WITHIN a tree, not whether an event can cross a shadow boundary at all. A drop-zone-style
      // component very plausibly manages its own "file attached" state at the HOST element level
      // (outside the shadow root), not on the raw internal <input> itself - without `composed`,
      // this event is silently trapped inside the shadow tree and such a listener would never fire,
      // even though `target.files` was genuinely set correctly and everything else worked. Harmless
      // for a plain, non-shadow input (composed only matters once a shadow boundary exists at all).
      target.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      target.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    }
    // HiBob overlay: after the file is set, the dialog still needs its own Attach/Save click
    // (muchbetter-careers-hibob-com-20260813T124619Z — Add file opens a form dialog).
    const hibobDialog = target.closest && (target.closest(".cdk-overlay-pane, [role='dialog']") || hibobOverlayRoot());
    if (hibobDialog && /hibob\.com$/i.test(location.hostname || "")) {
      const confirm = [...hibobDialog.querySelectorAll("button")].find((b) => {
        const t = (b.textContent || "").replace(/\s+/g, " ").trim();
        return /^(attach|save|upload|done|ok|submit|add)$/i.test(t);
      });
      if (confirm) confirm.click();
    }
    // join.com Chakra/zag FileUpload sometimes also listens on the dropzone root; a synthetic
    // drop with the same DataTransfer helps the UI show the attached file name when change
    // alone doesn't refresh the card (harmless if no dropzone).
    const dropzone =
      (target.closest && target.closest('[data-part="root"]') &&
        target.closest('[data-part="root"]').querySelector('[data-part="dropzone"], [aria-label="dropzone"]')) ||
      (target.parentElement && target.parentElement.querySelector('[data-part="dropzone"]'));
    if (dropzone) {
      try {
        dropzone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      } catch {
        /* DragEvent/dataTransfer not constructible in some embeds — change path already ran */
      }
    }
    const upload = target.closest && target.closest('[data-fabric-component="FileUpload"]');
    return {
      attached: true,
      label:
        resolveFileInputLabel(target) ||
        (upload ? bambooFileUploadLabel(upload) : "") ||
        (target.closest && target.closest('[data-testid="ResumeField"]') ? "Resume" : "") ||
        "",
    };
  })();
}

// Injected into the page — must be fully self-contained (no closures over outer scope).
function extractPageInfo() {
  // This gets injected into EVERY frame on the page (allFrames: true, in scrapeCurrentTab
  // below) so cross-origin job-board iframes (Greenhouse-embedded-in-a-careers-page, etc.)
  // still get scraped correctly. But that also means it runs inside third-party WIDGET iframes
  // that have nothing to do with the job posting at all — confirmed live: an hCaptcha challenge
  // iframe's own frame got scraped too, and its content happened to score as "the longest job
  // description-shaped text" of any frame on the page, so its own raw JavaScript source (not
  // rendered/visible content — presumably something in how that specific enclave page is built
  // made it show up in this frame's own text either way) won the cross-frame "longest wins"
  // comparison and got used as the extracted job description. Bailing out immediately for
  // known widget-provider hosts is a precise, low-risk fix — unlike a "does this look like
  // code" content heuristic, it can't misfire on a real job posting that happens to include a
  // code snippet in its description.
  // challenges.cloudflare.com (Turnstile) is the same class of "longest junk wins" iframe as
  // hCaptcha — confirmed on outgle.com careers: a 266k challenge frame sat next to the real
  // posting. Keep it here even though applicationOnly scrape already skips it via URL filter.
  const WIDGET_HOST_RE =
    /(^|\.)hcaptcha\.com$|recaptcha|(^|\.)gstatic\.com$|captcha-assets\.|captcha-base\.|(^|\.)challenges\.cloudflare\.com$|(^|\.)platform\.twitter\.com$/i;
  // Google's own reCAPTCHA v2 checkbox iframe is served from
  // `www.google.com/recaptcha/api2/anchor` - confirmed live on a join.com posting, its raw
  // `recaptcha.anchor.Main.init(...)` payload sailed straight through the check above (a
  // hostname of "www.google.com" has nothing recaptcha-specific about it at all - "recaptcha"
  // only ever shows up in the PATH) and won the cross-frame comparison as "the longest job
  // description-shaped text", same failure mode as the hCaptcha case, just missed by that regex.
  // Checked as a separate, narrowly-scoped condition rather than folding pathname into
  // WIDGET_HOST_RE's own test string - that regex's hcaptcha/gstatic alternatives are anchored
  // with `$` (end-of-string), which only correctly means "ends with this domain" when tested
  // against the hostname alone; concatenating the pathname on would silently break that anchor
  // for every hostname-based alternative (confirmed by testing it - hcaptcha.com stopped
  // matching entirely once a path was appended after it).
  const isGoogleRecaptchaFrame = /(^|\.)google\.com$/i.test(location.hostname) && /\/recaptcha\//i.test(location.pathname);
  // Comeet embeds a Spark Hire "social" share iframe (comeet.co/jobs/.../social) with vendor
  // chrome and inline widget JS — confirmed www-comeet-com-20260828T180635Z-frame2358: it
  // returned "Spark Hire Recruit Jobs" and script blobs as the JD.
  const isComeetSocialWidgetFrame =
    /(^|\.)comeet\.co$/i.test(location.hostname || "") && /\/social\b/i.test(location.pathname || "");
  if (WIDGET_HOST_RE.test(location.hostname) || isGoogleRecaptchaFrame || isComeetSocialWidgetFrame) {
    return { jobDescription: "", company: "", jobUrl: location.href };
  }

  // Set by extractJobDescription() below when a schema.org JobPosting's own structured
  // location fields are found - see formatStructuredLocation for why that beats guessing from
  // the free-text description alone.
  let structuredLocation = "";

  function linkDensity(el) {
    const text = el.innerText || el.textContent || "";
    const total = text.length || 1;
    const linkText = [...el.querySelectorAll("a")].reduce((sum, a) => sum + (a.textContent || "").length, 0);
    return linkText / total;
  }

  function cleanedText(el) {
    const clone = el.cloneNode(true);
    clone
      .querySelectorAll(
        'nav, footer, header, script, style, form, button, svg, [role="navigation"], .welcome-message, .skip-link'
      )
      .forEach((n) => n.remove());
    return (clone.textContent || "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function pickBest(elements, minLength) {
    let best = null;
    let bestScore = 0;
    for (const el of elements) {
      const len = (el.innerText || "").trim().length;
      if (len < minLength) continue;
      const score = len * (1 - Math.min(linkDensity(el), 0.9));
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  function htmlToText(html) {
    const div = document.createElement("div");
    div.innerHTML = html;
    return (div.textContent || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  }

  function jobPostingFromJsonLd() {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent);
        const items = Array.isArray(data) ? data : data["@graph"] || [data];
        for (const item of items) {
          if (item && item["@type"] === "JobPosting" && item.description) return item;
        }
      } catch {
        // malformed JSON-LD on the page — ignore and fall through to DOM-based strategies
      }
    }
    return null;
  }

  function elementNearHeading() {
    // Many sites without JobPosting schema still clearly label the section
    // (e.g. "Job description", "About the role") right before the real content.
    const headingRe =
      /job description|job summary|about (the|this) (role|team|job|position)|in this role|responsibilities|qualifications|what you.?ll (get to|do)|we are looking for|what we.?re looking for|^summary\b/i;
    for (const h of document.querySelectorAll("h1, h2, h3, h4, strong, b")) {
      const text = (h.textContent || "").trim();
      if (!headingRe.test(text) || text.length > 60) continue;
      // Velents/crm.velents.com confirmed live: "About the role" sits inside one wrapper
      // `<p>` that already contains the whole JD. Walking only to the next sibling returns
      // the first paragraph; climb ancestors and prefer the richest posting-shaped container.
      let ancestor = h.parentElement;
      for (let depth = 0; depth < 6 && ancestor; depth++) {
        const ancestorText = (ancestor.innerText || "").trim();
        const hasPostingSections =
          /\b(responsibilit|requirement|qualification|about (the|this|our) (role|team|stack)|in this role|we are looking for|nice to have|what we look for)\b/i.test(
            ancestorText
          );
        if (ancestorText.length > 800 && hasPostingSections) return ancestor;
        ancestor = ancestor.parentElement;
      }
      for (const start of [h, h.parentElement]) {
        let node = start && start.nextElementSibling;
        while (node) {
          if ((node.innerText || "").trim().length > 200) return node;
          node = node.nextElementSibling;
        }
      }
    }
    return null;
  }

  // schema.org JobPosting's own jobLocation/jobLocationType/applicantLocationRequirements are
  // a far more reliable location source than guessing from the free-text description - confirmed
  // live on an Ashby posting ("Senior Backend Engineer (.NET)" at Ideals): the description's only
  // "remote"-shaped text was a generic company-culture perk ("Remote-first flexibility to shape
  // your ideal workday"), which the regex-based extractLocation() below correctly reads as
  // "Remote" - but says nothing about the posting's real, consequential restriction that
  // applicants must actually be based in Ukraine (jobLocationType: "TELECOMMUTE",
  // applicantLocationRequirements: {name: "Ukraine"}), which was sitting right there in the same
  // JSON-LD block the whole time. jobLocation.address is checked first (a real city/region/
  // country when the role isn't purely remote-anywhere); applicantLocationRequirements is the
  // fallback specifically for remote roles that restrict WHERE a remote applicant must be based,
  // which often has no jobLocation.address at all.
  function formatStructuredLocation(posting) {
    if (!posting) return "";
    const isRemote = posting.jobLocationType === "TELECOMMUTE";
    const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);
    const places = [];
    for (const loc of asList(posting.jobLocation)) {
      const addr = loc && loc.address;
      if (!addr) continue;
      const parts = [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(Boolean);
      if (parts.length) places.push(parts.join(", "));
    }
    if (!places.length) {
      for (const req of asList(posting.applicantLocationRequirements)) {
        if (req && req.name) places.push(req.name);
      }
    }
    const place = places.join(" / ");
    if (isRemote && place) return `Remote (${place})`;
    if (isRemote) return "Remote";
    return place;
  }

  // Rejects SPA bootstrap / config blobs that can otherwise win as "the longest text on the
  // page". Confirmed live on BambooHR careers pages (evergreenfinance.bamboohr.com/careers/136):
  // before React hydrates `#poRoot`, the page has no visible job-description text at all —
  // `document.body.innerText` is the empty string — and the old final fallback then used
  // `document.body.textContent` (because `"" || textContent` picks textContent), which includes
  // the `<script id="poData" type="application/json">` bootstrap payload. The side panel's
  // Job Description field filled with `{"payroll":{"payrollServicesHost":null},"site":...}`
  // instead of the posting. A real job description essentially never starts like a JSON object.
  function looksLikeJsonBlob(text) {
    const t = (text || "").trim();
    if (!t) return false;
    if (/^[\[{]/.test(t) && /["'][a-zA-Z0-9_]+["']\s*:/.test(t.slice(0, 400))) return true;
    if (/payrollServicesHost|"canSee"\s*:\s*\{|"gracePeriodData"/.test(t.slice(0, 800))) return true;
    return false;
  }

  // SmartRecruiters oneclick apply pages have almost no real JD — `main` is the form
  // ("First name", "Easy Apply", consent, …). Confirmed live on jobs.smartrecruiters.com
  // oneclick-ui: longest-landmark extraction filled Job Description with that form chrome
  // instead of a posting. Reject those so we fall through to quieter sources / empty.
  function looksLikeApplicationFormChrome(text) {
    const t = (text || "").toLowerCase();
    let hits = 0;
    for (const phrase of [
      "first name",
      "last name",
      "easy apply",
      "confirm your email",
      "choose an option to autocomplete",
      "message to the hiring",
      "i declare that you have read",
    ]) {
      if (t.includes(phrase)) hits++;
    }
    return hits >= 2;
  }

  // Careers marketing / listing shells (Precisely, etc.) wrap the real Greenhouse/Lever
  // posting in an iframe. Their own body.innerText is long nav + "Want to join our team?"
  // chrome that otherwise wins the cross-frame "longest JD" contest over the embed's real
  // `.job__description`. Confirmed live on precisely.com/.../job/?gh_jid=4717903005.
  // Greenhouse apply embeds also ship a "Greenhouse Verified" badge panel with no posting
  // body (mews.com capture 20260908T182053Z frame5621) — reject that so the wrapper's real
  // JD can win on length.
  function looksLikePayTransparencyChrome(el) {
    if (!el) return false;
    if (el.closest && el.closest(".content-pay-transparency, .pay-input, [class*='pay-transparency']")) {
      return true;
    }
    const t = ((el.innerText || el.textContent || "") + "").replace(/\s+/g, " ").trim();
    return /^pay\s*(&|and)?\s*benefits\b/i.test(t) && t.length < 2500;
  }

  function looksLikeCareersListingChrome(text) {
    const t = (text || "").toLowerCase();
    if (/greenhouse verified/.test(t) && !/\b(responsibilit|requirement|qualification|what you.?ll do|about the (role|job)|job description)\b/i.test(t)) {
      return true;
    }
    let hits = 0;
    for (const phrase of [
      "skip to main",
      "want to join our team",
      "see job openings",
      "check out our current job openings",
      "cookie policy",
      "privacy preference",
      "manage consent",
    ]) {
      if (t.includes(phrase)) hits++;
    }
    if (hits >= 2) return true;
    // Short meta / shell blurbs with one of those phrases and no real posting sections.
    if (
      hits >= 1 &&
      t.length < 2500 &&
      !/\b(responsibilities|requirements|qualifications|about the (role|job)|what you.?ll do|job description)\b/i.test(t)
    ) {
      return true;
    }
    return false;
  }

  function acceptDescription(text) {
    const t = (text || "").trim();
    if (t.length < 80) return "";
    if (looksLikeJsonBlob(t)) return "";
    if (looksLikeApplicationFormChrome(t)) return "";
    if (looksLikeCareersListingChrome(t)) return "";
    // Cap size for the side-panel textarea / tailor prompt. Confirmed live on
    // transcarent.darwinbox.com: without a purpose-built selector the longest generic
    // `div` (`.details-container`, ~11k of JD + Apply/Share chrome) won, then the old
    // 8k hard cut sliced mid-word ("skil…"). Prefer ATS containers below; keep a higher
    // ceiling so full postings still fit when a broader landmark is the only source.
    return t.slice(0, 25000);
  }

  // schema.org JobPosting.description is sometimes only a one-line teaser while the full
  // Job Summary / Responsibilities / Qualifications live in the page body — confirmed on
  // outgle.com/careers/devops-engineer (JSON-LD ~166 chars; `.tp-career-details-wrap` has
  // the real posting). Returning that teaser early made Extract look "successful" but empty
  // of usable JD. Keep structured location from JSON-LD; keep looking for richer DOM text.
  function looksLikeThinJobPostingDescription(text) {
    const t = (text || "").trim();
    if (!t) return true;
    if (t.length < 500) return true;
    // Bullet-heavy JobPosting HTML (BambooHR etc.) often has no "Responsibilities" heading —
    // confirmed on globalalliant.bamboohr.com/careers/692: ~1000 chars of "● Develop…" duties
    // was treated as thin, then landmark scraping returned "Privacy PolicyJob Openings…".
    const bulletHits = (t.match(/[●•▪◦]|\n\s*[-*]\s+/g) || []).length;
    if (t.length >= 800 && bulletHits >= 3) return false;
    if (
      t.length < 1200 &&
      !/\b(responsibilit|qualification|requirement|what you.?ll do|about the role|job summary|key responsibilit)\b/i.test(t)
    ) {
      return true;
    }
    return false;
  }

  // True when this document is only a host for a cross-origin job-board iframe (the JD and
  // title live in that frame, not here). Used to skip wrapper-page landmark/body scraping.
  // Some Greenhouse wrappers (Feedzai careers.feedzai.com/job_description/?gh_jid=…) host the
  // full posting on-page in a jobDescriptionContent section and only embed the apply form.
  // Others (mews.com/en/careers/jobs/…?gh_jid=…) put the full posting in <main> above a
  // Greenhouse apply-only iframe that has no .job__description — confirmed
  // www-mews-com-20260908T182053Z: blanking the wrapper left only "Greenhouse Verified" chrome
  // from the embed as the "JD".
  function hasOnPageJobDescriptionShell() {
    return !!document.querySelector(
      '[class*="jobDescriptionContent"], [class*="job-description-content"], [class*="job-description-body"], [class*="job-post-content"], [class*="job_post_content"]'
    );
  }

  function hasSubstantialOnPageJobPosting() {
    const main = document.querySelector('main, article, [role="main"]');
    if (!main) return false;
    const text = cleanedText(main);
    if (text.length < 800) return false;
    if (looksLikeApplicationFormChrome(text) || looksLikeCareersListingChrome(text)) return false;
    if (/\b(responsibilit|requirement|qualification|what you.?ll|about (the|this) (role|job|team)|we.?re looking|you.?ll work|help make)\b/i.test(text)) {
      return true;
    }
    return text.length >= 2500;
  }

  function pageHostsAtsJobEmbed() {
    if (hasOnPageJobDescriptionShell()) return false;
    if (hasSubstantialOnPageJobPosting()) return false;
    if (document.getElementById("grnhse_iframe") || document.getElementById("grnhse_app")) return true;
    for (const iframe of document.querySelectorAll("iframe[src]")) {
      const src = iframe.getAttribute("src") || "";
      // Match on the iframe's own hostname — never the full src string. Confirmed on
      // jobs.lever.co/.../apply: hCaptcha enclave URLs embed `host=jobs.lever.co` /
      // `_origin=https%3A%2F%2Fjobs.lever.co` in the query/hash, so a substring test for
      // `jobs.lever.co` falsely treated the Lever apply page itself as a "wrapper with an
      // embed" and blanked the job title.
      let host = "";
      let path = "";
      try {
        const u = new URL(src, location.href);
        host = u.hostname || "";
        path = u.pathname || "";
      } catch {
        continue;
      }
      if (/(^|\.)greenhouse\.io$/i.test(host) && /\/(embed|jobs)/i.test(path)) return true;
      if (/(^|\.)jobs\.lever\.co$/i.test(host)) return true;
      if (/(^|\.)lever\.co$/i.test(host) && /\/embed/i.test(path)) return true;
      if (/\/embed\/job/i.test(path) && /(greenhouse|lever|ashby)/i.test(host)) return true;
    }
    return false;
  }

  // RecruitCRM apply pages (recruitcrm.io/apply/...): title + company live in og:title
  // ("Apply To {title} With {company}") and the real JD is injected into a same-origin
  // #view_html_iframe at runtime — confirmed live: the shell's main/body is mostly form
  // chrome plus Next.js flight payload, while the iframe holds Summary / What You'll Do.
  function isRecruitCrmApplyPage() {
    return /(^|\.)recruitcrm\.io$/i.test(location.hostname || "") && /\/apply\//i.test(location.pathname || "");
  }

  function recruitCrmOgMeta() {
    const ogTitleEl = document.querySelector('meta[property="og:title"]');
    const raw = ogTitleEl && ogTitleEl.content && ogTitleEl.content.trim();
    if (!raw) return null;
    const m = raw.match(/^apply\s+to\s+(.+?)\s+with\s+(.+)$/i);
    if (m) return { title: m[1].trim(), company: m[2].trim() };
    return null;
  }

  function recruitCrmIframeDescription() {
    const iframe = document.getElementById("view_html_iframe");
    if (!iframe) return "";
    try {
      const doc = iframe.contentDocument || (iframe.contentWindow && iframe.contentWindow.document);
      if (!doc || !doc.body) return "";
      const text = (doc.body.innerText || doc.body.textContent || "").replace(/\s+/g, " ").trim();
      return acceptDescription(text);
    } catch {
      return "";
    }
  }

  // SmartRecruiters oneclick-ui bakes job/company into window.__OC_CONTEXT__ (no JobPosting
  // JSON-LD on the apply form). Confirmed live: title/company/location available there while
  // the visible <title> is "Easy apply - {title} - {company}".
  function smartRecruitersOcContext() {
    try {
      if (window.__OC_CONTEXT__ && typeof window.__OC_CONTEXT__ === "object") return window.__OC_CONTEXT__;
    } catch {
      /* cross-origin / blocked */
    }
    return null;
  }

  // Comeet / Spark Hire Recruit (www.comeet.com + embedded comeet.co widgets) bakes employer +
  // role into COMPANY_DATA / POSITION_DATA script assignments — confirmed live on
  // www.comeet.com/jobs/seekingalpha/.../senior-data-engineer: og:title is
  // "Job opportunity: Senior Data Engineer at Seeking Alpha", logo alt is the useless
  // "Company logo" → "Company", and the real JD lives in [data-qa=requirementFieldContent].
  function isComeetPage() {
    return /(^|\.)comeet\.(com|co)$/i.test(location.hostname || "");
  }

  function comeetDataFromPage() {
    let company = null;
    let position = null;
    function parseJsObjectAssign(source, varName) {
      const re = new RegExp(`(?:var\\s+)?${varName}\\s*=\\s*`);
      const idx = source.search(re);
      if (idx < 0) return null;
      const start = source.indexOf("{", idx);
      if (start < 0) return null;
      let depth = 0;
      for (let i = start; i < source.length; i++) {
        const ch = source[i];
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(source.slice(start, i + 1));
            } catch {
              return null;
            }
          }
        }
      }
      return null;
    }
    const text = [...document.querySelectorAll("script:not([src])")]
      .map((s) => s.textContent || "")
      .join("\n");
    if (text) {
      if (!company) company = parseJsObjectAssign(text, "COMPANY_DATA");
      if (!position) position = parseJsObjectAssign(text, "POSITION_DATA");
    }
    return { company, position };
  }

  function comeetDescriptionFromPage() {
    const parts = [];
    const { position } = comeetDataFromPage();
    if (position) {
      if (position.description) {
        const fromDesc = acceptDescription(htmlToText(htmlToText(position.description)));
        if (fromDesc) parts.push(fromDesc);
      }
      const details = position.custom_fields && position.custom_fields.details;
      if (Array.isArray(details)) {
        for (const field of details) {
          if (!field || !field.value) continue;
          const fromField = acceptDescription(htmlToText(htmlToText(field.value)));
          if (fromField) parts.push(fromField);
        }
      }
    }
    if (!parts.length) {
      for (const el of document.querySelectorAll('[data-qa="requirementFieldContent"]')) {
        const fromDom = acceptDescription(cleanedText(el));
        if (fromDom) parts.push(fromDom);
      }
    }
    return acceptDescription(parts.join("\n\n"));
  }

  // UKG Pro Recruiting (rec.pro.ukg.net, *.ukg.net) embeds the full opportunity as JSON inside
  // `new US.Opportunity.CandidateOpportunityDetail({...})` — confirmed live on Archer postings:
  // the visible `.opportunity-description` holds the real HTML JD, but generic `main` scraping
  // also pulls apply chrome, sidebar locations, and skills/behavior sections into one blob.
  function isUkgRecruitingPage() {
    return /(^|\.)ukg\.net$/i.test(location.hostname || "");
  }

  function ukgOpportunityFromPage() {
    if (!isUkgRecruitingPage()) return null;
    for (const script of document.querySelectorAll("script:not([src])")) {
      const text = script.textContent || "";
      if (!/CandidateOpportunityDetail/.test(text)) continue;
      const match = text.match(/CandidateOpportunityDetail\s*\(\s*(\{[\s\S]*?\})\s*\)/);
      if (!match) continue;
      try {
        return JSON.parse(match[1]);
      } catch {
        /* malformed bootstrap JSON — try next script */
      }
    }
    return null;
  }

  function ukgJobBoardNameFromPage() {
    if (!isUkgRecruitingPage()) return "";
    for (const script of document.querySelectorAll("script:not([src])")) {
      const text = script.textContent || "";
      const match = text.match(/"jobBoardName"\s*:\s*"([^"]+)"/);
      if (match && match[1].trim()) return match[1].trim();
    }
    const logo = document.querySelector(
      '[data-automation="navbar-large-logo"], [data-automation="navbar-small-logo"]'
    );
    const alt = logo && logo.getAttribute("alt");
    if (alt && alt.trim()) return alt.trim();
    return "";
  }

  function formatUkgLocation(opportunity) {
    if (!opportunity || !opportunity.Locations || !opportunity.Locations.length) return "";
    const names = [];
    for (const loc of opportunity.Locations) {
      if (loc && loc.LocalizedName) {
        names.push(String(loc.LocalizedName).trim());
        continue;
      }
      const addr = loc && loc.Address;
      if (!addr) continue;
      const parts = [
        addr.City || (addr.State && addr.State.Name),
        addr.Country && addr.Country.Name,
      ].filter(Boolean);
      if (parts.length) names.push(parts.join(", "));
    }
    return [...new Set(names.filter(Boolean))].join(" / ");
  }

  // og:/twitter:description often carry a usable (sometimes truncated) plain-text JD summary
  // in the pre-hydration HTML shell — confirmed on BambooHR, where those meta tags are present
  // in the initial document long before `.BambooRichText` / JobPosting JSON-LD are injected.
  // Skip obvious truncations ("...") — confirmed live on careers.abtosoftware.com where the full
  // posting lives in `.single-vacancy__content` but og:description is only the first sentence.
  function looksLikeTruncatedMetaDescription(text) {
    const t = (text || "").trim();
    if (!t) return false;
    return /(?:\.{3}|…)\s*$/.test(t) && t.length < 400;
  }

  // SPA shells often ship homepage marketing in og:description while the visible page already
  // has a real posting — confirmed live on crm.velents.com/preview/position/... where meta
  // was "Experience a new standard of efficiency with our AI tools..." but the body had the
  // full "About the role / Responsibilities / Required qualifications" block.
  function looksLikeGenericSiteMetaDescription(text) {
    const t = (text || "").trim();
    if (!t) return false;
    const body = (document.body && document.body.innerText) || "";
    const bodyLooksLikePosting = /\b(about (the|this) role|responsibilit|required qualification|nice to have|we are looking for)\b/i.test(
      body
    );
    const metaLooksLikePosting = /\b(we are looking|responsibilit|requirement|qualification|years of experience|about the role)\b/i.test(
      t
    );
    return bodyLooksLikePosting && !metaLooksLikePosting;
  }

  function metaJobDescription() {
    for (const sel of ['meta[property="og:description"]', 'meta[name="twitter:description"]', 'meta[property="twitter:description"]']) {
      const el = document.querySelector(sel);
      const content = el && el.content && el.content.trim();
      const accepted = acceptDescription(content || "");
      if (accepted && !looksLikeTruncatedMetaDescription(accepted) && !looksLikeGenericSiteMetaDescription(accepted)) {
        return accepted;
      }
    }
    return "";
  }

  function extractJobDescription() {
    // 1. schema.org JobPosting structured data — clean, authoritative when present.
    const posting = jobPostingFromJsonLd();
    if (posting) {
      structuredLocation = formatStructuredLocation(posting);
      // join.com's own JobPosting description is confirmed live to be DOUBLE HTML-encoded -
      // the raw JSON string literally contains "&lt;h2 id=&quot;...&quot;&gt;Your mission&lt;/h2&gt;"
      // (real entities, not real tags). Setting innerHTML once (htmlToText's own job) decodes
      // that ONE layer of entities, producing a plain-text string that merely LOOKS like HTML
      // markup ("<h2 id=\"...\">Your mission</h2>") - it was never actually parsed as tags, so
      // it shows up as literal, visible "<h2>"/"<p>"/"<strong>" text in the extracted
      // description instead of being stripped. Running htmlToText a second time on that result
      // parses THOSE now-literal "<" characters as real tags this time, correctly stripping them
      // down to clean text. Harmless no-op for an already-correctly-single-encoded description
      // (e.g. Ashby's real HTML) - plain text with no leftover "<"/"&" characters left after the
      // first pass just passes through the second pass completely unchanged.
      const fromLd = acceptDescription(htmlToText(htmlToText(posting.description)));
      if (fromLd && !looksLikeThinJobPostingDescription(fromLd)) return fromLd;
    }

    // Comeet: POSITION_DATA + requirement sections — before generic `main` scraping, which
    // glues nav chrome ("All Jobs", department, location) onto the real posting text.
    if (isComeetPage()) {
      const fromComeet = comeetDescriptionFromPage();
      if (fromComeet) return fromComeet;
    }

    // SmartRecruiters oneclick apply form: no JobPosting / no JD body, but __OC_CONTEXT__.job
    // still has title + workplace location — capture that for facts even when description is empty.
    if (!structuredLocation) {
      const oc = smartRecruitersOcContext();
      if (oc && oc.job && oc.job.location) structuredLocation = String(oc.job.location).trim();
    }

    // UKG Pro Recruiting: authoritative Description HTML lives in CandidateOpportunityDetail JSON.
    const ukg = ukgOpportunityFromPage();
    if (ukg) {
      if (!structuredLocation) structuredLocation = formatUkgLocation(ukg);
      if (ukg.Description) {
        const fromUkg = acceptDescription(htmlToText(htmlToText(ukg.Description)));
        if (fromUkg) return fromUkg;
      }
    }

    // RecruitCRM: JD lives in same-origin #view_html_iframe (not the shell's main/body).
    if (isRecruitCrmApplyPage()) {
      const fromIframe = recruitCrmIframeDescription();
      if (fromIframe) return fromIframe;
    }

    // Darwinbox careers (*.darwinbox.com): the real posting is in `.jd-container` /
    // `.mobile-view-jd`. Confirmed live on transcarent.darwinbox.com jobDetails: without
    // this, generic longest-div picking chose `.details-container` (JD + Apply Now + Share
    // + "Powered by darwinbox") and the description accept-cap truncated mid-sentence.
    if (/(^|\.)darwinbox\.com$/i.test(location.hostname || "")) {
      const darwinJd = pickBest(
        document.querySelectorAll(".jd-container, .mobile-view-jd, .jd"),
        200
      );
      if (darwinJd) {
        const text = acceptDescription(cleanedText(darwinJd));
        if (text) return text;
      }
    }

    // 2. ATS-specific description containers — checked BEFORE generic `main`/`article`/
    // `#content`, because those broader landmarks often wrap chrome (nav, "Privacy Policy",
    // "Job Openings", department subtitle) around the real posting. Confirmed on BambooHR:
    // `main` scored longer than `.BambooRichText` and would otherwise win with a
    // "Privacy PolicyJob Openings..." prefix glued onto the real description. Purpose-built
    // class names are more trustworthy than "longest landmark wins".
    // Outgle (and similar ThemePure career templates): full posting is in
    // `.tp-career-details-wrap` (Job Summary + Responsibilities + Qualifications). Prefer that
    // over the outer `.tp-career-details-ptb` shell, which also includes the salary sidebar and
    // apply-modal chrome.
    // Innovecs (jobs.innovecs.com) WordPress vacancies: full Overview/Requirements/
    // Responsibilities live in `.job-content` / `.box--single-vacancies-v2--body`. Without
    // these, landmark `.description` matched short perk blurb cards ("Why us? Personalized
    // benefits…", ~476 chars) and Extract returned that instead of the real posting
    // (jobs-innovecs-com-20260917T040706Z).
    let best = pickBest(
      [...document.querySelectorAll(
        ".BambooRichText, .job-description, .jobDescription, .job__description, .posting-description, .opening-description, .opportunity-description, [data-automation='job-description'], .single-vacancy__content, .single-vacancy__info, .vacancy-content, .job-content, [class*='single-vacancies-v2--body'], [class*='single-vacancies-v2--tabs'], .wrap-description, .entry-content, .post-content, [class*='jobDescriptionContent'], [class*='job-description-content'], [class*='job-description-body'], [class*='job-post-content'], .jd-container, [class*='jd-container'], .mobile-view-jd, .tp-career-details-wrap, .tp-career-details-wrapper, [class*='tp-career-details-wrap'], #job-description, .page-body.job-details #job-description, .page-body.job-details .description"
      )].filter((el) => !looksLikePayTransparencyChrome(el)),
      200
    );
    if (best) {
      const text = acceptDescription(cleanedText(best));
      if (text) return text;
    }

    // Wrapper careers pages embed Greenhouse/Lever in an iframe — JSON-LD / ATS containers
    // above already missed (they're in the child frame). Scraping this shell's main/#content/
    // body next would return 8k of marketing chrome and beat the real iframe JD on length.
    // Confirmed live: precisely.com international-jobs job page with #grnhse_iframe.
    if (pageHostsAtsJobEmbed()) return "";

    // HubSpot careers (www.hubspot.com/careers/jobs/…?gh_jid=): no JobPosting / no
    // `.job-description`. The posting lives under `#react-root-directory` (About the Team /
    // In This Role / We Are Looking For). A compensation widget uses a bare `.description`
    // class ("Pay & Benefits") that would otherwise win the landmark scan below
    // (www-hubspot-com-20260923T042611Z).
    const hubspotRoot = document.querySelector("#react-root-directory, .hsg-page-width-normal");
    if (hubspotRoot && /(^|\.)hubspot\.com$/i.test(location.hostname || "")) {
      const fromHubspot = acceptDescription(cleanedText(hubspotRoot));
      if (fromHubspot && !looksLikeThinJobPostingDescription(fromHubspot)) return fromHubspot;
    }

    // 3. Broader semantic landmarks (still more trustworthy than heading-proximity below).
    // Skip pay-transparency / compensation `.description` widgets (HubSpot) so they cannot
    // beat the real posting as "longest landmark".
    best = pickBest(
      [...document.querySelectorAll('main, article, [role="main"], #content, .description')].filter(
        (el) => !looksLikePayTransparencyChrome(el)
      ),
      200
    );
    if (best) {
      const text = acceptDescription(cleanedText(best));
      if (text) return text;
    }

    // 4. A heading like "Job description" / "About the role" right before the content —
    // fallback for pages with no semantic container at all, just a bolded label.
    const nearHeading = elementNearHeading();
    if (nearHeading) {
      const text = acceptDescription(cleanedText(nearHeading));
      if (text) return text;
    }

    // 5. Meta description — usable on SPA shells before the real DOM body hydrates (BambooHR).
    const fromMeta = metaJobDescription();
    if (fromMeta) return fromMeta;

    // 6. Fall back to scanning generic block elements for the largest low-link-density block.
    // Never use document.body.textContent — it includes <script> contents (see looksLikeJsonBlob).
    // Also treat empty innerText as missing (don't let `""` falsy-fall-through to textContent).
    best = pickBest(document.querySelectorAll("div, section, article"), 300);
    if (best) {
      const text = acceptDescription(cleanedText(best));
      if (text) return text;
    }
    return acceptDescription(document.body.innerText || "");
  }

  // Greenhouse LinkedIn-syndication boards append "-LinkedIn" to the token / title
  // ("SingleStore-LinkedIn") — that's the job-board channel, not the employer.
  function tidyExtractedCompanyName(name) {
    let s = String(name || "").replace(/\s+/g, " ").trim();
    s = s.replace(/\s+logo$/i, "").trim();
    s = s.replace(/[- ]linkedin$/i, "").trim();
    // "<Brand> Careers" / "<Brand> Jobs" title leftovers (HubSpot: "HubSpot Careers | All Openings").
    s = s.replace(/\s+(careers?|jobs?|job board)$/i, "").trim();
    if (/^(greenhouse|job application|careers?|all openings?|all open positions?)$/i.test(s)) return "";
    return s;
  }

  // WordPress/Yoast career boards often set og:site_name / title suffix to a generic product
  // label ("Jobs", "Jobs (ua)", "Careers") while the real employer is in the domain
  // (jobs.innovecs.com → Innovecs) or JSON-LD Organization. Confirmed
  // jobs-innovecs-com-20260917T040706Z: og:site_name "Jobs" won before companyFromOwnDomain.
  function isGenericCareerSiteName(name) {
    const t = String(name || "").replace(/\s+/g, " ").trim();
    if (!t) return true;
    return /^(jobs?|careers?|career|career center|job board|job openings?|vacancies|opportunities|open positions?|all openings?|all open positions?)(\s*[\-(].*)?$/i.test(
      t
    );
  }

  // Prefer a schema.org Organization whose URL matches this careers host (Innovecs JSON-LD
  // has Organization name "Innovecs" + url https://jobs.innovecs.com/ with no JobPosting).
  function organizationNameFromJsonLd() {
    const host = (location.hostname || "").replace(/^www\./i, "").toLowerCase();
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent);
        const items = Array.isArray(data) ? data : data["@graph"] || [data];
        for (const item of items) {
          if (!item || item["@type"] !== "Organization") continue;
          const name = String(item.name || "").trim();
          if (!name || isGenericCareerSiteName(name) || looksLikeJobTitleNotCompany(name)) continue;
          const orgUrl = String(item.url || item["@id"] || "");
          let orgHost = "";
          try {
            orgHost = new URL(orgUrl, location.href).hostname.replace(/^www\./i, "").toLowerCase();
          } catch {
            orgHost = "";
          }
          if (orgHost && (orgHost === host || host.endsWith("." + orgHost) || orgHost.endsWith("." + host))) {
            return tidyExtractedCompanyName(name) || name;
          }
        }
      } catch {
        /* ignore malformed JSON-LD */
      }
    }
    return "";
  }

  // Title patterns like "Senior DevOps Engineer | Kubernetes, CI/CD & …" wrongly take the
  // role (or the skill list after |) as the employer — confirmed on gurtam.com/jobs/... where
  // leading-pipe parsing returned "Senior DevOps Engineer" and never reached the gurtam.com
  // domain fallback. Reject those so logo alt / own-domain can win.
  function looksLikeJobTitleNotCompany(name) {
    const t = String(name || "").replace(/\s+/g, " ").trim();
    if (!t || t.length < 2) return true;
    if (
      /\b(engineer|developer|designer|manager|analyst|scientist|architect|consultant|specialist|intern|director|recruiter|coordinator|administrator|technician)\b/i.test(
        t
      )
    ) {
      return true;
    }
    if (/^(senior|junior|staff|principal|lead|mid[- ]?level|associate|entry[- ]?level)\b/i.test(t)) return true;
    // "Kubernetes, CI/CD & Infrastructure Automation" — skill list, not a company.
    if ((t.match(/,/g) || []).length >= 1 && /\b(ci\/?cd|kubernetes|infrastructure|automation|aws|azure|gcp|react|python|java|devops)\b/i.test(t)) {
      return true;
    }
    return false;
  }

  function companyFromLogoAlt() {
    const candidates = [];
    for (const img of document.querySelectorAll("img[alt]")) {
      const alt = String(img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
      if (!alt || alt.length > 80) continue;
      if (!/\blogo\b/i.test(alt)) continue;
      if (/secure privacy|cookie|consent|recaptcha|cloudflare|captcha|facebook|twitter|linkedin|instagram|youtube/i.test(alt)) {
        continue;
      }
      // Generic placeholder alts on Comeet and similar boards — not the employer name.
      if (/^company\s+logo$/i.test(alt) || /^powered by\b/i.test(alt)) continue;
      // Asset/filename alts ("logo-dark", "logo_white.svg") are not company names —
      // confirmed on form3.tech Greenhouse wrapper.
      if (/^logo[-_\s]?(dark|light|white|black|main|header|footer)?(\.(svg|png|webp|jpg))?$/i.test(alt)) {
        continue;
      }
      // Award / badge / customer case-study logos on marketing careers pages
      // (mews.com: "Leven Logo", "Best Place To Work Award 2025 Logo").
      if (/\b(award|badge|certified|certificate|winner|choice)\b/i.test(alt)) continue;
      if (img.closest && img.closest("footer, [class*='customer'], [class*='Customer'], [class*='award'], [class*='Award'], [class*='testimonial']")) {
        continue;
      }
      const name = tidyExtractedCompanyName(alt);
      if (name && name.length >= 2 && name.length <= 60 && !looksLikeJobTitleNotCompany(name)) {
        const inHeader = !!(img.closest && img.closest("header, nav, [role='banner'], [class*='navbar'], [class*='NavBar']"));
        candidates.push({ name, inHeader });
      }
    }
    if (!candidates.length) return "";
    const header = candidates.find((c) => c.inHeader);
    return (header || candidates[0]).name;
  }

  function companyFromOwnDomain() {
    const fullHost = location.hostname.replace(/^www\./, "");
    if (
      /greenhouse\.io|lever\.co|myworkdayjobs\.com|smartrecruiters\.com|workable\.com|bamboohr\.com|ukg\.net|recruitcrm\.io|darwinbox\.com|successfactors\.com|ashbyhq\.com|rippling\.com|comeet\.com|comeet\.co|applytojob\.com/i.test(
        fullHost
      )
    ) {
      return "";
    }
    const parts = fullHost.split(".");
    let label = parts[0] || "";
    if (/^(jobs?|careers?|career|apply|recruiting|talents?)$/i.test(label) && parts.length >= 3) {
      label = parts[1];
    }
    if (label && label.length > 1 && !/^(jobs?|careers?|career|www)$/i.test(label)) {
      return label.charAt(0).toUpperCase() + label.slice(1);
    }
    return "";
  }

  function companyFromGreenhouseTitle(title) {
    const raw = String(title || "").replace(/\s+/g, " ").trim();
    const m = raw.match(/^job application for .+ at (.+)$/i) || raw.match(/\bat\s+([A-Z][\w& .'-]{1,60})$/);
    return m ? tidyExtractedCompanyName(m[1]) : "";
  }

  function greenhouseLogoAltCompany() {
    for (const img of document.querySelectorAll("img[alt]")) {
      const alt = String(img.getAttribute("alt") || "").replace(/\s+/g, " ").trim();
      if (!alt || alt.length > 80) continue;
      if (!/\blogo\b/i.test(alt)) continue;
      const name = tidyExtractedCompanyName(alt);
      if (name && name.length >= 2) return name;
    }
    return "";
  }

  function companyFromGreenhousePath() {
    const parts = location.pathname.split("/").filter(Boolean);
    let slug = parts[0] || "";
    if (!slug || /^(embed|jobs|job)$/i.test(slug)) return "";
    slug = slug.replace(/-linkedin$/i, "");
    if (!slug) return "";
    return slug
      .split(/[-_]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
  }

  function extractCompany() {
    // 1. schema.org JobPosting structured data (most reliable when present — this is
    // what Google for Jobs requires, so many ATS platforms already include it).
    // Workday is the deliberate exception below: its hiringOrganization.name is often a
    // legal-entity string with an internal site code ("US00 Agilent Technologies Inc"),
    // not the brand name the rest of the page (and the user) uses.
    const posting = jobPostingFromJsonLd();
    const orgName = posting && posting.hiringOrganization && posting.hiringOrganization.name;
    const onWorkday = /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "");
    if (orgName && !onWorkday) return String(orgName).trim();
    // RecruitCRM apply: og:title is "Apply To {title} With {company}" — domain fallback
    // would otherwise return the ATS vendor ("Recruitcrm"), not Remote Crew etc.
    if (isRecruitCrmApplyPage()) {
      const meta = recruitCrmOgMeta();
      if (meta && meta.company) return meta.company;
    }
    // Comeet: COMPANY_DATA.name is authoritative — logo alt is "Company logo" → "Company".
    if (isComeetPage()) {
      const { company } = comeetDataFromPage();
      if (company && company.name && String(company.name).trim()) return String(company.name).trim();
    }
    // UKG Pro Recruiting: company is the job-board brand ("Archer Job Board"), not the tenant
    // subdomain (gusea1p01.rec.pro.ukg.net → "Gusea1p01"). Confirmed live on Archer postings.
    if (isUkgRecruitingPage()) {
      let board = ukgJobBoardNameFromPage();
      if (board) {
        board = board.replace(/\s+job\s*board\s*$/i, "").trim();
        if (board) return board;
      }
    }
    // SmartRecruiters oneclick apply: company lives in __OC_CONTEXT__ (branding / company.name).
    const oc = smartRecruitersOcContext();
    if (oc) {
      const fromOc =
        (oc.company && (oc.company.name || oc.company.companyIdentifier)) ||
        (oc.branding && oc.branding.name) ||
        "";
      if (fromOc && String(fromOc).trim()) return String(fromOc).trim();
    }
    // Workday job pages put the real brand in the right-rail "About {Company}" heading
    // (confirmed live on agilent.wd5.myworkdayjobs.com → "About Agilent") and in the
    // tenant subdomain (agilent.wd5.myworkdayjobs.com). Prefer those over JSON-LD's
    // "US00 Agilent Technologies Inc"-style legal name. Apply-flow pages without the
    // About rail still get the subdomain.
    if (onWorkday) {
      for (const h of document.querySelectorAll("h1, h2, h3, h4")) {
        const t = (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim();
        const about = t.match(/^about\s+(.+)$/i);
        if (!about) continue;
        const name = about[1].trim();
        if (
          name.length >= 2 &&
          name.length <= 80 &&
          !/^(us|the\s+(role|job|company|team|opportunity)|this\s+role)\b/i.test(name)
        ) {
          return name;
        }
      }
      const parts = location.hostname.replace(/^www\./i, "").split(".");
      const tenant = parts[0];
      if (tenant && !/^(wd\d+|www|jobs|career|careers)$/i.test(tenant)) {
        return tenant
          .split("-")
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
      }
      // Last Workday fallback: strip a leading "US00 "/"GB01 " site code from JSON-LD.
      if (orgName) {
        const cleaned = String(orgName).trim().replace(/^[A-Z]{2}\d{2}\s+/, "");
        if (cleaned) return cleaned;
      }
    }
    // 2. Some multi-tenant ATS platforms serve every customer from ONE shared domain with the
    // real company name only in the URL path (not a per-company subdomain) - their own
    // og:site_name is just the ATS VENDOR'S generic product branding, not the hiring company.
    // Confirmed live: ats.rippling.com/nutrient/jobs/... has
    // `<meta property="og:site_name" content="Rippling Recruiting">` (Rippling's own product
    // name), while the real company ("Nutrient") only appears in the URL path and buried in the
    // og:description text ("Your Role at Nutrient..."). Checked before the generic og:site_name
    // strategy below, and scoped to this one known shared-domain host specifically - a real
    // company's own careers site correctly using og:site_name for itself must not be
    // second-guessed this way.
    if (/^ats\.rippling\.com$/i.test(location.hostname)) {
      const slug = location.pathname.split("/").filter(Boolean)[0];
      if (slug) return slug.charAt(0).toUpperCase() + slug.slice(1);
    }
    // Greenhouse job-boards.greenhouse.io/{board}/jobs/… is the same shared-domain shape:
    // no JSON-LD hiringOrganization, no og:site_name, and the domain fallback below
    // deliberately skips greenhouse.io (would return "Greenhouse"). Confirmed live
    // job-boards-greenhouse-io-20260814T051728Z (SingleStore): <title> is
    // "Job Application for Senior Software Engineer, Helios at SingleStore-LinkedIn"
    // but the generic `\bat\s+([A-Z][\w& .]+)$` pattern rejected the hyphen, so company
    // came back empty. Prefer the title's "at {Company}", then the board-token path.
    if (/(^|\.)greenhouse\.io$/i.test(location.hostname || "")) {
      const fromGhTitle = companyFromGreenhouseTitle(document.title || "");
      if (fromGhTitle) return fromGhTitle;
      const logoAlt = greenhouseLogoAltCompany();
      if (logoAlt) return logoAlt;
      const fromPath = companyFromGreenhousePath();
      if (fromPath) return fromPath;
    }
    // JazzHR applytojob.com: shared ATS host (pearlwest.applytojob.com). Organization JSON-LD
    // name is the employer; its url often points at the company's own site (not applytojob),
    // so organizationNameFromJsonLd's host match misses it. Title pattern used to return
    // "Full" from "Full-Stack … - Pearl West - Career Page" (hyphen inside the role).
    // Confirmed pearlwest-applytojob-com-20260929T053626Z.
    if (/(^|\.)applytojob\.com$/i.test(location.hostname || "")) {
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
          const data = JSON.parse(script.textContent);
          const items = Array.isArray(data) ? data : data["@graph"] || [data];
          for (const item of items) {
            if (!item || item["@type"] !== "Organization") continue;
            const name = tidyExtractedCompanyName(String(item.name || "").trim());
            if (name && !isGenericCareerSiteName(name) && !looksLikeJobTitleNotCompany(name)) return name;
          }
        } catch {
          /* ignore */
        }
      }
      const board = (location.hostname || "").replace(/^www\./i, "").split(".")[0];
      if (board && !/^(app|apply|www)$/i.test(board)) {
        return board
          .split(/[-_]+/)
          .filter(Boolean)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
          .join(" ");
      }
    }
    // 2b. JSON-LD Organization matching this host (before generic og:site_name "Jobs").
    const fromLdOrg = organizationNameFromJsonLd();
    if (fromLdOrg) return fromLdOrg;
    // 3. og:site_name meta tag — skip generic career-board labels (see isGenericCareerSiteName).
    const ogSite = document.querySelector('meta[property="og:site_name"]');
    if (ogSite && ogSite.content && ogSite.content.trim()) {
      const ogName = ogSite.content.trim();
      if (!isGenericCareerSiteName(ogName) && !looksLikeJobTitleNotCompany(ogName)) return ogName;
    }
    // 4. Common class/attribute patterns used by various job boards/ATS.
    // SuccessFactors (confirmed live: jobs.igt.com) puts the employer on
    // `<meta itemprop="hiringOrganization" content="IGT, a Nevada Corporation">` — no
    // visible text, so innerText alone misses it. Also accept nested itemprop=name.
    const selectors = [
      "[itemprop='hiringOrganization']",
      ".company-name",
      ".employer-name",
      ".posting-company",
      ".company",
    ];
    for (const sel of selectors) {
      for (const found of document.querySelectorAll(sel)) {
        const nested = found.querySelector && found.querySelector("[itemprop='name']");
        const text = (
          (nested && (nested.getAttribute("content") || nested.innerText || nested.textContent)) ||
          found.getAttribute("content") ||
          found.innerText ||
          found.textContent ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim();
        if (text && text.length >= 2 && text.length < 100) {
          const cleaned = tidyExtractedCompanyName(text) || text;
          if (!looksLikeJobTitleNotCompany(cleaned)) return cleaned;
        }
      }
    }
    // 4b. Header logo alt ("Gurtam Logo") on first-party career sites — before title parsing,
    // which often mistakes "Role | Skills" for a company (gurtam.com capture).
    // Prefer own-domain when a random page logo disagrees (mews.com "Leven Logo" customer
    // case study vs domain brand Mews).
    const fromLogo = companyFromLogoAlt();
    const fromDomainEarly = companyFromOwnDomain();
    if (fromLogo) {
      if (!fromDomainEarly) return fromLogo;
      const logoNorm = fromLogo.toLowerCase().replace(/[^a-z0-9]/g, "");
      const domainNorm = fromDomainEarly.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (logoNorm && domainNorm && (logoNorm.includes(domainNorm) || domainNorm.includes(logoNorm))) {
        return fromLogo;
      }
    }
    // 4c. Own-domain fallback early when the host is the employer's site (gurtam.com → Gurtam).
    // Still runs again at step 6 if title patterns somehow yield nothing usable.
    // 5. Page title patterns like "Job Title at Company", "Company - Job Title", or
    // SuccessFactors "Job Title Job Details | Company".
    // Include hyphen / apostrophe — Greenhouse (and others) use "at SingleStore-LinkedIn",
    // "at Third-Party Job Posts", "O'Reilly". The old `[\w& .]` class silently dropped those.
    const title = document.title || "";
    let m = title.match(/\bat\s+([A-Z][\w& .'-]{1,60})$/);
    if (m) {
      const fromAt = tidyExtractedCompanyName(m[1].trim());
      if (fromAt && !looksLikeJobTitleNotCompany(fromAt)) return fromAt;
    }
    m = title.match(/\|\s*([A-Z][\w& .,'/-]{1,80})$/);
    if (m) {
      const fromPipe = tidyExtractedCompanyName(m[1].trim());
      // "Jobs (ua)" / "Careers" — generic board chrome, not the employer
      // (jobs-innovecs-com-20260917T040706Z title ends with "| Jobs (ua)").
      if (
        fromPipe &&
        !isGenericCareerSiteName(fromPipe) &&
        !/^(job details?|careers?|jobs?|apply)$/i.test(fromPipe) &&
        !looksLikeJobTitleNotCompany(fromPipe)
      ) {
        return fromPipe;
      }
    }
    m = title.match(/^([A-Z][\w& .'-]{1,60})\s+[-|]/);
    if (m) {
      const fromLead = tidyExtractedCompanyName(m[1].trim());
      if (fromLead && !/^(apply|application|job|careers?)$/i.test(fromLead) && !looksLikeJobTitleNotCompany(fromLead)) {
        return fromLead;
      }
    }
    if (fromDomainEarly) return fromDomainEarly;
    // 6. Last resort: derive from the page's own domain — only meaningful when the
    // company hosts the posting themselves, not on a third-party ATS's own domain
    // (which would otherwise just give back "Greenhouse", "Lever", etc).
    // careers.X.com / jobs.X.com / job.X.com → use X, not the "jobs"/"careers" label
    // (confirmed live: jobs.igt.com otherwise became company "Jobs").
    return companyFromOwnDomain();
  }

  function extractUrl() {
    // Use the page's actual URL as-is. Preferring <link rel="canonical"> used to
    // "clean" tracking params but also cut real path/query pieces (e.g. /apply,
    // board tokens) that the user still needs — reported live: extracted job URLs
    // came back shorter than what was in the address bar. Just copy location.href.
    return location.href;
  }

  // Same reliability ordering as extractCompany() - structured data first, then progressively
  // noisier sources. Checked against every real "Save Sample" capture collected so far
  // (~120 files) - confirmed live, several real failure classes needed dedicated handling:
  // - A heading OR <title> that's just generic apply-flow chrome, not the job title at all
  //   ("Apply", "Application Submitted", "Careers", "Career Center" - Rippling, PinpointHQ, a
  //   BreezyHR post-submit confirmation page, ADP, Hibob all hit this).
  // - Boilerplate as a PREFIX, not just the far more commonly-handled suffix - "Apply -
  //   Software Engineer, Retrieval" (Rippling <title>), "New Application | Senior Java Engineer
  //   (Core) | Hazelcast Careers" (PinpointHQ <title>), "Applying for Software Engineer -
  //   Identity & Access Mgmt" (ADP's own <h2> - it has no <h1> at all).
  // - og:title is frequently CLEANER than the visible <title> tag specifically once you're on
  //   an application-FORM sub-page rather than the original posting - confirmed live, Rippling's
  //   own <title> carries the "Apply -" prefix above but its og:title is the clean "Software
  //   Engineer, Retrieval | Capacity" (real title, unprefixed, just needs the trailing "|
  //   Capacity" company name stripped the same way a suffix-boilerplate <title> would).
  // - A few ATS platforms render the title in a specific known class, no heading tag at all -
  //   confirmed live on Hibob's own "apply" sub-page (no h1-h3, no og:title either, but a real
  //   `class="job-ad-title"` div holds the actual text).
  // "Job openings"/"open positions" (PeopleForce: a generic <h1> sitting above the real title,
  // which lives in a separate <h2>) added alongside the apply-flow-chrome phrases above.
  const GENERIC_TITLE_RE =
    /^(apply( now)?|application( submitted)?|new application|careers?|career center|job application|job openings?|open positions?|all open positions?|all openings?|open roles?|international openings?|current openings?|job details( page)?|.+\bopenings?)$/i;

  // JD section headings that sometimes win in embedded description iframes (RecruitCRM's first
  // <h2> is "Summary") — never treat these as the job title.
  const SECTION_HEADING_TITLE_RE =
    /^(summary|overview|about (the|this) (role|job|position)|what you[''\u2019]?(ll| will) do|what we[''\u2019]?(re| are) looking for|requirements|qualifications|responsibilities|key responsibilities)$/i;

  function isSectionHeadingTitle(text) {
    return SECTION_HEADING_TITLE_RE.test((text || "").replace(/[\u2018\u2019]/g, "'").trim());
  }

  // SmartRecruiters (and similar) inject an IE11-sunset overlay whose <h1> is often the first
  // heading in document order — confirmed live on jobs.smartrecruiters.com/QADInc/... and
  // Mirantis: "Sorry, Internet Explorer 11 is no longer supported by SmartRecruiters". Never
  // treat that (or any browser-sunset banner) as a job title, wherever it appears.
  function isUnsupportedBrowserTitle(text) {
    return /internet explorer|no longer supported|browser.+(not|no longer)\s+supported/i.test(text || "");
  }

  // Cookie-consent / CMP chrome reused Darwinbox's `.title-section .title` selector —
  // confirmed on career2.successfactors.eu: that selector returned "Required Cookies"
  // ahead of the real <h1> "Career Opportunities: Senior Backend Engineer (345)".
  function isCookieOrConsentTitle(text) {
    return /^(required|functional|performance|targeting|marketing|analytical)?\s*cookies?\b|cookie (consent|preferences|settings|manager|policy)|manage consent|privacy preference/i.test(
      (text || "").trim()
    );
  }

  // Strips a leading "Apply -"/"Apply |"/"Applying for "/"New Application |"/"Application -"/
  // "Candidate Profile -" boilerplate segment - safe to apply uniformly to headings AND
  // <title>/og:title, since it only ever matches one of these specific known apply-flow
  // phrases, never arbitrary title text. "Candidate Profile" confirmed live on an iCIMS
  // <title> ("Candidate Profile - Software Engineer (Jenkins & .NET)").
  function stripLeadingApplyBoilerplate(text) {
    // "Job Application for {title} at {company}" (Greenhouse <title>) must consume the
    // trailing "for" — otherwise stripTrailingBoilerplate leaves "for Senior …". Confirmed
    // on job-boards.greenhouse.io/embed/job_app?for=form3.
    return (text || "").replace(
      /^(easy\s*apply|apply\s+to|apply(ing for)?|apply\s*now|new\s*application|job\s*application(\s+for)?|application|candidate\s*profile)\s*[-|:]?\s*/i,
      ""
    );
  }

  // Strips a trailing "- Company"/"| Company"/"at Company"/"| Site Name" boilerplate segment -
  // ONLY safe for <title>/og:title (which commonly chain "Job Title | Company | Site" this way),
  // NOT for headings - a real <h1>/<h2> job title very often legitimately contains its own "-"
  // or "|" as part of the actual title itself (confirmed live: "Senior Software Engineer -
  // Tetragon", "Sidestream (Remote): Senior Typescript Developer (f/m/d)" - blindly applying
  // this to headings would wrongly truncate titles like that instead of leaving them alone).
  // Character class must include "," - confirmed live, Rippling's own og:title "Software
  // Engineer (ReactJS, TypeScript) |  " (a real, if malformed, empty-company templating bug on
  // their own end) failed to match AT ALL without it, since the comma inside the parenthesised
  // tech list sits before the real "|" separator - the whole regex came back null and silently
  // fell through to the untouched original text, dangling trailing pipe included.
  function stripTrailingBoilerplate(text) {
    const raw = (text || "").trim();
    // Lever (and similar) og:title / <title> is often "Company - Job Title" — the existing
    // "keep text before first dash" rule then returns only the company ("Terra" / "Lyra Health").
    // Confirmed on jobs.lever.co/terrahq/.../apply and .../lyrahealth/.../thanks. When the
    // right side looks like a role and the left does not, keep the role.
    const ROLE_WORD_RE =
      /\b(engineer|developer|manager|analyst|designer|scientist|architect|specialist|consultant|director|lead|intern|officer|coordinator)\b/i;
    const companyFirst = raw.match(/^([\w][\w& .'-]{0,40}?)\s+[-|]\s+(.+)$/);
    if (companyFirst) {
      const left = companyFirst[1].trim();
      const right = companyFirst[2].replace(/\s*[-|].*$/, "").trim();
      if (left && right && left.length <= 40 && right.length >= 8 && ROLE_WORD_RE.test(right) && !ROLE_WORD_RE.test(left)) {
        return right;
      }
    }
    // Require whitespace before "-" / "|" so compound titles like "Full-Stack Developer … -
    // Pearl West - Career Page" are not truncated to "Full" (pearlwest-applytojob-com-
    // 20260929T053626Z). Also drop a trailing "Career Page" / "Careers" site label.
    let t = raw.replace(/\s+[-|]\s+(career(s)?(\s+page)?|job board)\s*$/i, "").trim();
    const m = t.match(/^([\w][\w& .,()/+#-]{1,120}?)\s+(?:[-|]|at)\s+/i);
    return m ? m[1].trim() : t;
  }

  // Checks genericity on the RAW heading text first - confirmed live, a BreezyHR post-submit
  // page's own "Application Submitted" <h1> must be excluded as a WHOLE phrase; stripping its
  // leading "Application" boilerplate first (as done below for a real prefixed title) would
  // leave just "Submitted", which no longer matches GENERIC_TITLE_RE at all and would wrongly
  // be trusted as the real job title.
  function pickHeadingTitle(selector) {
    for (const heading of document.querySelectorAll(selector)) {
      const raw = (heading.innerText || heading.textContent || "").replace(/\s+/g, " ").trim();
      if (
        !raw ||
        GENERIC_TITLE_RE.test(raw) ||
        isSectionHeadingTitle(raw) ||
        isUnsupportedBrowserTitle(raw) ||
        isCookieOrConsentTitle(raw)
      ) {
        continue;
      }
      // A form QUESTION, not a job title - confirmed live, a join.com posting with no <h1> at
      // all has exactly one <h2> on the whole page ("What is your expected yearly compensation
      // in EUR?" - an application-form question, not any kind of title), which then won by
      // default even though the page's own <title>/og:title were both already a perfectly
      // clean, correct job title. A real job title essentially never ends with "?".
      if (/\?\s*$/.test(raw)) continue;
      const text = stripLeadingApplyBoilerplate(raw).trim();
      if (text && text.length > 2 && text.length < 150 && !GENERIC_TITLE_RE.test(text)) return text;
    }
    return "";
  }

  function extractJobTitle() {
    const posting = jobPostingFromJsonLd();
    if (posting && posting.title) return String(posting.title).trim();

    // RecruitCRM apply: clean <h1> on the shell; og:title carries company after "With …".
    if (isRecruitCrmApplyPage()) {
      const h1Title = pickHeadingTitle("h1");
      if (h1Title) return h1Title;
      const meta = recruitCrmOgMeta();
      if (meta && meta.title && !GENERIC_TITLE_RE.test(meta.title) && !isUnsupportedBrowserTitle(meta.title)) {
        return meta.title;
      }
      // Same-origin JD iframe has section <h2>s only — leave title empty so scrapeCurrentTab
      // keeps the shell frame's <h1> / og:title instead of "Summary" / "What You'll Do".
      if (!document.querySelector("h1")) return "";
    }

    // Comeet: POSITION_DATA.name — og:title is "Job opportunity: {title} at {company}".
    if (isComeetPage()) {
      const { position } = comeetDataFromPage();
      if (position && position.name) {
        const t = String(position.name).trim();
        if (t && !GENERIC_TITLE_RE.test(t) && !isUnsupportedBrowserTitle(t)) return t;
      }
      const ogTitleEl = document.querySelector('meta[property="og:title"]');
      const ogRaw = ogTitleEl && ogTitleEl.content && ogTitleEl.content.trim();
      const ogComeet = ogRaw && ogRaw.match(/^job opportunity:\s+(.+?)\s+at\s+.+$/i);
      if (ogComeet) {
        const t = ogComeet[1].trim();
        if (t && !GENERIC_TITLE_RE.test(t) && !isUnsupportedBrowserTitle(t)) return t;
      }
      const docTitle = (document.title || "").trim();
      const docAt = docTitle.match(/^(.+?)\s+at\s+.+$/i);
      if (docAt) {
        const t = docAt[1].trim();
        if (t && !GENERIC_TITLE_RE.test(t) && !isUnsupportedBrowserTitle(t)) return t;
      }
    }

    // SmartRecruiters oneclick: visible topbar title + __OC_CONTEXT__.job.title. The page also
    // has a visually-hidden <h1> whose innerText is empty (clip/sr-only), so heading search
    // misses it and <title> used to collapse to "Easy apply" via stripTrailingBoilerplate.
    // Confirmed live on jobs.smartrecruiters.com/.../oneclick-ui (O-I Financial Reporting Analyst).
    const topbar = document.querySelector('[data-test="topbar-job-title"]');
    const topbarText = topbar && (topbar.textContent || "").replace(/\s+/g, " ").trim();
    if (topbarText && topbarText.length > 2 && topbarText.length < 150 && !GENERIC_TITLE_RE.test(topbarText) && !isUnsupportedBrowserTitle(topbarText)) {
      return topbarText;
    }
    const oc = smartRecruitersOcContext();
    if (oc && oc.job && oc.job.title) {
      const t = String(oc.job.title).trim();
      if (t && !GENERIC_TITLE_RE.test(t) && !isUnsupportedBrowserTitle(t)) return t;
    }

    // UKG Pro Recruiting: Title in CandidateOpportunityDetail JSON + data-automation marker.
    const ukg = ukgOpportunityFromPage();
    if (ukg && ukg.Title) {
      const t = String(ukg.Title).trim();
      if (t && !GENERIC_TITLE_RE.test(t) && !isUnsupportedBrowserTitle(t)) return t;
    }
    const ukgTitleEl = document.querySelector('[data-automation="opportunity-title"]');
    const ukgTitleText =
      ukgTitleEl && (ukgTitleEl.innerText || ukgTitleEl.textContent || "").replace(/\s+/g, " ").trim();
    if (
      ukgTitleText &&
      ukgTitleText.length > 2 &&
      ukgTitleText.length < 150 &&
      !GENERIC_TITLE_RE.test(ukgTitleText) &&
      !isUnsupportedBrowserTitle(ukgTitleText)
    ) {
      return ukgTitleText;
    }

    // Darwinbox careers (*.darwinbox.com): no <h1>; the posting title lives in
    // `.title-section .title`. Confirmed live on transcarent.darwinbox.com jobDetails —
    // <title>/og:title are both the useless shell string "Job Details Page".
    if (/(^|\.)darwinbox\.com$/i.test(location.hostname || "")) {
      const darwinTitleEl = document.querySelector(".title-section .title, .header-section .title");
      const darwinTitle =
        darwinTitleEl && (darwinTitleEl.innerText || darwinTitleEl.textContent || "").replace(/\s+/g, " ").trim();
      if (
        darwinTitle &&
        darwinTitle.length > 2 &&
        darwinTitle.length < 150 &&
        !GENERIC_TITLE_RE.test(darwinTitle) &&
        !isUnsupportedBrowserTitle(darwinTitle)
      ) {
        return darwinTitle;
      }
    }

    // Prefer dedicated job-title markers BEFORE any generic <h1> scan — SmartRecruiters job
    // ads use `<h1 class="job-title" itemprop="title">…</h1>` inside a JobPosting microdata
    // block, while an unrelated IE11-warning <h1> sits earlier in the document. Walk every
    // match (not just the first) so a hidden/empty `.job-title` duplicate can't block a later
    // good one — confirmed live on QADInc SmartRecruiters (3 `.job-title` nodes, all the real
    // "Sr. Site Reliability Engineer - SRE"). Greenhouse embed uses `.job__title` > `h1`
    // (BEM double-underscore) — the wrapper also contains location, so prefer the inner h1.
    // Do NOT include Darwinbox's `.title-section .title` here — SuccessFactors cookie CMP
    // reuses that class for "Required Cookies" / "Functional Cookies" and would win before
    // the real <h1>. Darwinbox is handled in the dedicated block above.
    // JazzHR applytojob: real title is `.job-header h2` (no <h1>); <title>/og:title append
    // " - {Company} - Career Page" and used to truncate at the hyphen inside "Full-Stack".
    for (const sel of [
      ".job-header h2",
      ".job-title",
      ".job__title h1",
      ".job__title",
      "[itemprop='title']",
      ".job-ad-title",
    ]) {
      for (const found of document.querySelectorAll(sel)) {
        let text = (found.innerText || found.textContent || "").replace(/\s+/g, " ").trim();
        // `.job__title` wrapper: "Data Analyst … Location" — keep the heading line only.
        if (found.matches && found.matches(".job__title") && !found.matches("h1")) {
          const inner = found.querySelector("h1");
          if (inner) text = (inner.innerText || inner.textContent || "").replace(/\s+/g, " ").trim();
        }
        if (
          text &&
          text.length > 2 &&
          text.length < 150 &&
          !GENERIC_TITLE_RE.test(text) &&
          !isUnsupportedBrowserTitle(text) &&
          !isCookieOrConsentTitle(text)
        ) {
          return text;
        }
      }
    }

    // Careers pages that only host a Greenhouse/Lever iframe often have a listing-shell <h1>
    // ("International Openings") and og:title about "See job openings" — never use those;
    // the real title is in the embed frame (confirmed live: precisely.com + grnhse_iframe).
    if (pageHostsAtsJobEmbed()) return "";

    // Every real <h1> is checked (and rejected if generic/empty) BEFORE any <h2> is even
    // considered - confirmed live, a SuccessFactors page's own noscript "JavaScript is turned
    // off in your web browser..." warning happens to be an <h2> sitting BEFORE the real
    // job-title <h1> in raw document order; querySelectorAll("h1, h2") returns elements in that
    // same document order, not grouped by tag, so it would otherwise win the race purely by
    // occurring first in the markup despite an <h1> - a strictly more reliable signal - existing
    // right there on the same page. A clean, non-generic <h1> (Scopic: "Remote Senior Angular
    // Developer") wins outright regardless of anything below - confirmed live, that page's own
    // og:title/<title> both order it "Company - Job Title - Remote Job" (company FIRST), which
    // would otherwise wrongly win as just "Scopic" if checked ahead of a perfectly good <h1>.
    const hadH1 = document.querySelector("h1") !== null;
    const h1Title = pickHeadingTitle("h1");
    if (h1Title) return h1Title;

    // og:title is frequently CLEANER than the visible <title> tag specifically once you're on
    // an application-FORM sub-page rather than the original posting - confirmed live, Rippling's
    // own <title> carries an "Apply -" prefix (see stripLeadingApplyBoilerplate) but its
    // og:title is the clean "Software Engineer, Retrieval | Capacity" (real title, unprefixed,
    // just needs the trailing "| Capacity" company name stripped the same way a
    // suffix-boilerplate <title> would). Requires at least one space (i.e. more than one word) -
    // confirmed live, a Skeeled posting's own og:title is just "SLG" (its employer's own brand
    // abbreviation, nothing else at all) while its <title> tag carries the real, full "Data
    // Scientist / ML Engineer - SLG" - a bare single-word og:title is far more likely to be a
    // company/brand fragment than a genuine, complete job title.
    function tryMetaTitles() {
      const ogTitleEl = document.querySelector('meta[property="og:title"]');
      const ogTitle = ogTitleEl && ogTitleEl.content && stripTrailingBoilerplate(stripLeadingApplyBoilerplate(ogTitleEl.content));
      if (ogTitle && ogTitle.length > 2 && /\s/.test(ogTitle) && !GENERIC_TITLE_RE.test(ogTitle) && !isUnsupportedBrowserTitle(ogTitle)) return ogTitle;
      const titleText = stripTrailingBoilerplate(stripLeadingApplyBoilerplate(document.title || ""));
      if (titleText && !GENERIC_TITLE_RE.test(titleText) && !isUnsupportedBrowserTitle(titleText)) return titleText;
      return "";
    }

    // Ordering between <h2> and og:title/<title> depends on whether a (rejected-for-being-
    // generic) <h1> existed at all: a PRESENT-but-generic <h1> ("Job openings" - PeopleForce)
    // signals this page structures its real content via headings, so its own <h2> ("Senior AWS
    // Engineer") is more trustworthy than parsing an ambiguously-ordered <title>/og:title string
    // (PeopleForce's own is "SkyHighGrowth Inc. - Senior AWS Engineer" - company FIRST, same
    // wrong-order trap as Scopic above, just with no clean <h1> around to short-circuit past it
    // this time). With NO <h1> at all (join.com: an apply-flow stepper's own "Confirm your
    // CV"/"Upload your CV" <h2>, or a bare compensation-question <h2> with nothing else on the
    // page), <title>/og:title are the more reliable source and a generic-content <h2> is only a
    // last resort.
    if (hadH1) {
      const h2Title = pickHeadingTitle("h2");
      if (h2Title) return h2Title;
      const metaTitle = tryMetaTitles();
      if (metaTitle) return metaTitle;
    } else {
      const metaTitle = tryMetaTitles();
      if (metaTitle) return metaTitle;
      const h2Title = pickHeadingTitle("h2");
      if (h2Title) return h2Title;
    }
    return (document.title || "").trim().slice(0, 150);
  }

  const jobDescription = extractJobDescription(); // must run first - sets structuredLocation as a side effect
  return {
    jobDescription,
    company: extractCompany(),
    jobTitle: extractJobTitle(),
    jobUrl: extractUrl(),
    structuredLocation,
  };
}

// Injected probe: is ChatGPT's composer actually usable yet? document.complete is not enough —
// confirmed live: status said "typing prompt" while the SPA was still blank/white.
function probeChatGptReadyInPage() {
  function findComposer() {
    return (
      document.querySelector('form[data-chatgpt-composer] div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('div.ProseMirror[role="textbox"][contenteditable="true"]') ||
      document.querySelector("#prompt-textarea") ||
      document.querySelector('div#prompt-textarea[contenteditable="true"]') ||
      document.querySelector('form[data-chatgpt-composer] [contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][data-placeholder], [contenteditable="true"][aria-label*="Ask" i]')
    );
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 12) return false;
    const st = window.getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) return false;
    return true;
  }

  const bodyText = ((document.body && document.body.innerText) || "").slice(0, 2000);
  const bodyLen = ((document.body && document.body.innerText) || "").trim().length;
  // Blank white chatgpt.com shell — never treat as ready (Auto Fill "typing" while empty).
  const blankPage = bodyLen < 60 && !findComposer();
  const looksLikeLogin =
    /log in to chatgpt|create an account|sign up to continue|welcome back/i.test(bodyText) &&
    !findComposer();
  const composer = findComposer();
  const composerOk =
    Boolean(composer) &&
    isVisible(composer) &&
    (composer.getAttribute("contenteditable") === "true" ||
      composer.tagName === "TEXTAREA" ||
      composer.tagName === "INPUT");
  const form = document.querySelector("form[data-chatgpt-composer], form");
  const hasComposerChrome = Boolean(
    document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector('[aria-label="Ask ChatGPT"], [data-placeholder*="Ask" i], #prompt-textarea')
  );
  // Prefer a composer that has been the same node for consecutive probes (set on window).
  const prev = window.__afGptReadyComposer || null;
  const sameAsPrev = Boolean(prev && composer && prev === composer && composer.isConnected);
  window.__afGptReadyComposer = composer || null;
  const stableCount = sameAsPrev ? (window.__afGptReadyStableCount || 0) + 1 : composerOk ? 1 : 0;
  window.__afGptReadyStableCount = stableCount;
  const stable = stableCount >= 3; // ~3 probes from the side panel loop

  let reason = "ok";
  if (blankPage) reason = "blank-page";
  else if (looksLikeLogin) reason = "login";
  else if (!composerOk) reason = "no-composer";
  else if (!hasComposerChrome && !form) reason = "no-composer-chrome";
  else if (!stable) reason = `composer-unstable(${stableCount}/3)`;

  return {
    ready: composerOk && !looksLikeLogin && !blankPage && stable && (hasComposerChrome || Boolean(form)),
    composer: composerOk,
    stable,
    stableCount,
    looksLikeLogin,
    blankPage,
    bodyLen,
    hasComposerChrome: Boolean(hasComposerChrome),
    href: location.href,
    readyState: document.readyState,
    reason,
  };
}

// Injected into a chatgpt.com tab — must be fully self-contained. Phase 1 of gpt-auto:
// type the prompt and click Send, then return quickly so SPA navigation to /c/<uuid> cannot
// kill a long-lived wait/extract script (see runChatGptPrompt).
function sendChatGptPromptInPage(prompt) {
  function nativeSet(element, value) {
    const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function simulateClick(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
    const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  function dispatchKey(el, key, code) {
    const init = { key, code, keyCode: key === "Enter" ? 13 : 0, which: key === "Enter" ? 13 : 0, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", init));
    el.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function composerPlainText(el) {
    if (!el) return "";
    return String(el.innerText || el.textContent || "")
      .replace(/\u200b/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function pickPromptVerifyMarkers(want) {
    // Prefer structural phrases that appear in THIS prompt (no person/company hardcoding).
    const structural = [
      "Respond with ONLY",
      "CANDIDATE PROFILE",
      "JOB DESCRIPTION",
      "CRITICAL OUTPUT",
      "APPLICATION QUESTIONS",
      "SAVED Q&A BANK",
      "cover letter",
    ].filter((m) => want.includes(m));
    if (structural.length) return structural.slice(0, 5);
    // Generic: sample distinctive windows from the prompt body itself.
    const markers = [];
    const len = want.length;
    for (const frac of [0.12, 0.45, 0.78]) {
      const i = Math.min(len - 24, Math.max(0, Math.floor(len * frac)));
      const slice = want.slice(i, i + 36).replace(/\s+/g, " ").trim();
      if (slice.length >= 18) markers.push(slice);
    }
    return markers;
  }

  function promptLooksCompleteInComposer(el, text) {
    // Shared for resume + Auto Fill answers + cover. Length + markers taken from THIS prompt
    // (Bee-style content check) — never hardcode candidate/company names.
    const got = composerPlainText(el);
    const want = String(text || "");
    const wantNorm = want.replace(/\s+/g, " ").trim();
    const gotNorm = got.replace(/\s+/g, " ").trim();
    if (!gotNorm) return false;
    // Composer longer than the prompt → stacked pastes (user report: prompt copied several times).
    if (wantNorm.length > 200 && gotNorm.length > wantNorm.length * 1.35) return false;
    const minFloor = Math.min(400, Math.floor(wantNorm.length * 0.45));
    if (gotNorm.length < minFloor) return false;
    if (wantNorm.length > 600 && gotNorm.length < wantNorm.length * 0.82) return false;
    for (const m of pickPromptVerifyMarkers(want)) {
      if (!got.includes(m) && !gotNorm.toLowerCase().includes(m.toLowerCase())) return false;
    }
    return true;
  }

  function clearComposer(el) {
    el.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.addRange(range);
      }
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch {
      /* ignore */
    }
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      nativeSet(el, "");
    } else {
      // ProseMirror often ignores delete — wipe DOM and notify React.
      while (el.firstChild) el.removeChild(el.firstChild);
      const p = document.createElement("p");
      p.appendChild(document.createElement("br"));
      el.appendChild(p);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "deleteContentBackward" }));
    }
  }

  function composerSelectAll(el) {
    el.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.addRange(range);
      }
      document.execCommand("selectAll", false, null);
      return true;
    } catch {
      return false;
    }
  }

  function insertTextReplace(el, text) {
    // Bee approach: selectAll + one insertText (replace, never append).
    if (!composerSelectAll(el)) return false;
    try {
      return Boolean(document.execCommand("insertText", false, text));
    } catch {
      return false;
    }
  }

  function pasteLikeHuman(el, text) {
    // ClipboardEvent paste after a verified clear — single shot, not stacked on leftovers.
    el.focus();
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const pasteEv = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      el.dispatchEvent(pasteEv);
      return promptLooksCompleteInComposer(el, text);
    } catch {
      return false;
    }
  }

  function insertTextChunkedReplace(el, text) {
    // Only used after clearComposer. Each chunk uses selectAll on the first chunk only;
    // later chunks append into the empty-then-filled composer intentionally.
    el.focus();
    composerSelectAll(el);
    const chunkSize = 4000;
    for (let i = 0; i < text.length; i += chunkSize) {
      const chunk = text.slice(i, i + chunkSize);
      let ok = false;
      try {
        if (i === 0) composerSelectAll(el);
        ok = document.execCommand("insertText", false, chunk);
      } catch {
        ok = false;
      }
      if (!ok) {
        if (i === 0) {
          while (el.firstChild) el.removeChild(el.firstChild);
        }
        el.appendChild(document.createTextNode(chunk));
        el.dispatchEvent(
          new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: chunk })
        );
      }
    }
  }

  function setComposerText(el, text) {
    el.focus();
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
      nativeSet(el, text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
      return;
    }
    // Already complete — do not paste again (retries were duplicating the prompt).
    if (promptLooksCompleteInComposer(el, text)) return;

    clearComposer(el);
    // Bee path first: one selectAll + insertText for the whole prompt.
    if (insertTextReplace(el, text) && promptLooksCompleteInComposer(el, text)) return;

    clearComposer(el);
    if (pasteLikeHuman(el, text)) return;

    clearComposer(el);
    insertTextChunkedReplace(el, text);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertFromPaste", data: text }));
    if (promptLooksCompleteInComposer(el, text)) return;

    // Last resort: paragraph rebuild (Bee also falls back to HTML paragraphs).
    clearComposer(el);
    for (const line of String(text || "").split("\n")) {
      const p = document.createElement("p");
      p.textContent = line || "​";
      el.appendChild(p);
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertFromPaste", data: text }));
  }

  function findComposer() {
    // Same selectors as probeChatGptReadyInPage — do NOT fall back to bare
    // [contenteditable="true"] (matches unrelated nodes on a half-loaded shell).
    return (
      document.querySelector('form[data-chatgpt-composer] div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('div.ProseMirror[role="textbox"][contenteditable="true"]') ||
      document.querySelector("#prompt-textarea") ||
      document.querySelector('div#prompt-textarea[contenteditable="true"]') ||
      document.querySelector('form[data-chatgpt-composer] [contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][data-placeholder], [contenteditable="true"][aria-label*="Ask" i]') ||
      document.querySelector("form[data-chatgpt-composer] textarea")
    );
  }

  function findSendButton() {
    // Multi-style Send (captures) — shared by resume + Auto Fill gpt-auto:
    // - 20261016: aria-label="Send" / type=submit
    // - 20261110: empty composer = Start Voice / Dictate; after text, primary circle becomes Send
    //   often WITHOUT aria-label="Send"
    const selectors = [
      'form[data-chatgpt-composer] button[type="submit"][aria-label="Send"]',
      'button[data-testid="send-button"]',
      'button[data-testid="composer-submit-button"]',
      'button[data-testid*="send" i]',
      'button[type="submit"][aria-label="Send"]',
      'button[aria-label="Send"]',
      'button[aria-label*="Send prompt" i]',
      'button[aria-label*="Send message" i]',
      'button[aria-label*="Send" i]',
      'form[data-chatgpt-composer] button[type="submit"]',
      'form button[type="submit"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && !isSendDisabled(el)) return el;
    }
    const composer =
      document.querySelector("form[data-chatgpt-composer]") ||
      document.querySelector("[data-chatgpt-composer]") ||
      document.querySelector("form");
    if (composer) {
      const primary = [
        ...composer.querySelectorAll("button.bg-composer-primary, button[class*='composer-primary']"),
      ];
      for (const el of primary) {
        const label = ((el.getAttribute("aria-label") || "") + " " + (el.textContent || "")).toLowerCase();
        if (/voice|dictat|mic|speech|photo|attach|upload/.test(label)) continue;
        if (!isSendDisabled(el)) return el;
      }
      for (const el of composer.querySelectorAll("button")) {
        const label = ((el.getAttribute("aria-label") || "") + " " + (el.textContent || "")).toLowerCase();
        if (/voice|dictat|mic|speech|photo|attach|upload|plus|menu|share/.test(label)) continue;
        if (/send|submit/.test(label) && !isSendDisabled(el)) return el;
        if (el.classList.contains("bg-composer-primary") && !isSendDisabled(el) && !/voice|dictat/.test(label)) {
          return el;
        }
      }
    }
    return null;
  }

  function sendButtonCenter(btn) {
    const r = btn.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  function isSendDisabled(btn) {
    if (!btn || !btn.isConnected) return true;
    if (btn.disabled) return true;
    if (btn.getAttribute("aria-disabled") === "true") return true;
    const pe = window.getComputedStyle(btn).pointerEvents;
    return pe === "none";
  }

  function isGenerating() {
    return Boolean(
      document.querySelector(
        'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Stop streaming" i], button[aria-label*="Stop generating" i]'
      )
    );
  }

  function countUserBubbles() {
    return document.querySelectorAll('[data-user-message-bubble="true"]').length;
  }

  function submissionStarted(beforeHref, beforeBubbles) {
    if (isGenerating()) return true;
    const href = location.href || "";
    if (beforeHref && href !== beforeHref && /\/c\//.test(href)) return true;
    if (typeof beforeBubbles === "number" && countUserBubbles() > beforeBubbles) return true;
    const pm =
      (document.querySelector('form[data-chatgpt-composer] div.ProseMirror') ||
        document.querySelector("div.ProseMirror[role='textbox']")) ??
      null;
    if (pm && !(pm.textContent || "").trim()) return true;
    return false;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  return (async () => {
    // Wait until the same composer node stays connected for several ticks — pasting into a
    // node that ChatGPT remounts mid-load drops/conflicts the prompt (user report 2026-11-10).
    let composer = null;
    let stableTicks = 0;
    let lastComposer = null;
    for (let attempt = 0; attempt < 80; attempt++) {
      composer = findComposer();
      if (
        composer &&
        composer.isConnected &&
        (composer.getAttribute("contenteditable") === "true" ||
          composer.tagName === "TEXTAREA" ||
          composer.tagName === "INPUT")
      ) {
        const r = composer.getBoundingClientRect();
        if (r.width >= 20 && r.height >= 12) {
          if (composer === lastComposer) stableTicks += 1;
          else {
            lastComposer = composer;
            stableTicks = 1;
          }
          if (stableTicks >= 4) break;
        } else {
          stableTicks = 0;
          lastComposer = null;
        }
      } else {
        stableTicks = 0;
        lastComposer = null;
        composer = null;
      }
      await sleep(250);
    }
    if (!composer) {
      return {
        ok: false,
        error: "Could not find ChatGPT's message box - the page layout may have changed, or you're not logged in.",
        href: location.href,
      };
    }
    if (stableTicks < 4) {
      return {
        ok: false,
        error: "ChatGPT composer appeared but never stayed stable (page still loading). Retry once it finishes loading.",
        href: location.href,
      };
    }

    const hrefBefore = location.href;
    const userBubblesBefore = countUserBubbles();
    // Re-resolve right before paste in case of a last remount.
    composer = findComposer() || composer;
    let pasteOk = false;
    let composerLen = 0;
    const promptLen = String(prompt || "").length;
    for (let attempt = 0; attempt < 3; attempt++) {
      composer = findComposer() || composer;
      composerLen = composerPlainText(composer).length;
      // Bloated composer = prior attempt stacked the prompt — wipe before trying again.
      if (promptLen > 200 && composerLen > promptLen * 1.2) {
        clearComposer(composer);
        await sleep(120);
      }
      setComposerText(composer, prompt);
      await sleep(400 + attempt * 200);
      composer = findComposer() || composer;
      composerLen = composerPlainText(composer).length;
      pasteOk = promptLooksCompleteInComposer(composer, prompt);
      if (pasteOk) break;
      // Incomplete or duplicated — clear so the next attempt does not append.
      clearComposer(composer);
      await sleep(100);
    }
    if (!pasteOk) {
      return {
        ok: false,
        error: `Prompt paste incomplete in ChatGPT composer (composerChars=${composerLen}, promptChars=${promptLen}). Refusing to Send a truncated/duplicated prompt — retry.`,
        href: location.href,
        promptChars: promptLen,
        composerChars: composerLen,
      };
    }

    let sendBtn = null;
    for (let attempt = 0; attempt < 40 && !sendBtn; attempt++) {
      const candidate = findSendButton();
      if (candidate && !isSendDisabled(candidate)) sendBtn = candidate;
      if (!sendBtn) await sleep(200);
    }
    if (!sendBtn) {
      return { ok: false, error: "Could not find (or enable) ChatGPT's send button.", href: location.href };
    }
    const center = sendButtonCenter(sendBtn);
    if (!center) {
      return { ok: false, error: "ChatGPT Send button is not visible.", href: location.href };
    }

    async function trySubmitOnce() {
      simulateClick(sendBtn);
      await sleep(120);
      if (submissionStarted(hrefBefore, userBubblesBefore)) return true;
      try {
        sendBtn.click();
      } catch {
        /* ignore */
      }
      await sleep(120);
      if (submissionStarted(hrefBefore, userBubblesBefore)) return true;
      composer.focus();
      dispatchKey(composer, "Enter", "Enter");
      await sleep(120);
      if (submissionStarted(hrefBefore, userBubblesBefore)) return true;
      const form = sendBtn.closest && sendBtn.closest("form");
      if (form) {
        try {
          if (typeof form.requestSubmit === "function") form.requestSubmit(sendBtn);
          else form.submit();
        } catch {
          /* ignore */
        }
        await sleep(150);
      }
      return submissionStarted(hrefBefore, userBubblesBefore);
    }

    let submitted = await trySubmitOnce();
    if (!submitted) {
      submitted = await trySubmitOnce();
    }

    // Return quickly — side panel may CDP-click Send at sendX/sendY if submitted is still false
    // (confirmed live chatgpt-com-20261016T162854Z: ProseMirror + type=submit, synthetic ignored).
    await sleep(150);
    return {
      ok: true,
      submitted,
      sent: submitted,
      generating: isGenerating(),
      href: location.href,
      hrefBefore,
      userBubblesBefore,
      sendX: center.x,
      sendY: center.y,
      promptChars: String(prompt || "").length,
      composerChars: composerPlainText(findComposer() || composer).length,
      pasteVerified: true,
    };
  })();
}

function checkChatGptSubmissionInPage(beforeHref, beforeBubbles) {
  function isGenerating() {
    return Boolean(
      document.querySelector(
        'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Stop streaming" i], button[aria-label*="Stop generating" i]'
      )
    );
  }
  const bubbles = document.querySelectorAll('[data-user-message-bubble="true"]').length;
  const href = location.href || "";
  const started =
    isGenerating() ||
    (beforeHref && href !== beforeHref && /\/c\//.test(href)) ||
    (typeof beforeBubbles === "number" && bubbles > beforeBubbles);
  return { started, generating: isGenerating(), href, userBubbles: bubbles };
}

// Phase 2: one cheap DOM read. Called repeatedly from the side panel so each call is a fresh
// inject on whatever document ChatGPT currently shows (including after /c/<uuid> navigation).
function pollChatGptResponseInPage() {
  function isGenerating() {
    return Boolean(
      document.querySelector(
        'button[data-testid="stop-button"], button[aria-label*="Stop" i], button[aria-label*="Stop streaming" i], button[aria-label*="Stop generating" i]'
      )
    );
  }

  function reconstructMarkdown(node) {
    if (!node) return "";
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1) return "";
    // ChatGPT injects external-link icons marked exclude — they are not part of the reply text
    // (confirmed in chatgpt-com-20260922T043713Z.html capture).
    if (node.getAttribute && node.getAttribute("data-markdown-copy") === "exclude") return "";
    if (node.tagName === "SVG" || node.tagName === "PATH") return "";
    const tag = node.tagName;
    // Suggested-followup chips / toolbar buttons are not letter body
    // (GptRun-cover-20261204T174503Z: "Make the opening more distinctive").
    if (tag === "BUTTON") return "";
    const cls = (node.getAttribute && node.getAttribute("class")) || "";
    if (/suggested-followup|group\/suggested-followup/i.test(cls)) return "";
    if (/text-tertiary/i.test(cls)) {
      const t = String(node.textContent || "").trim();
      if (/^(writing|thinking|searching|researching|analyzing|chatgpt(\s+said)?[:.]?)$/i.test(t)) {
        return "";
      }
    }
    if (tag === "BR") return "\n";
    if (tag === "CODE" || tag === "PRE") return node.textContent;
    const inner = Array.from(node.childNodes).map(reconstructMarkdown).join("");
    if (tag === "STRONG" || tag === "B") return `**${inner}**`;
    if (tag === "EM" || tag === "I") return `_${inner}_`;
    if (tag === "A" && node.getAttribute("href")) return `[${inner}](${node.getAttribute("href")})`;
    if (tag === "P" || tag === "DIV" || tag === "LI") return `${inner}\n`;
    return inner;
  }

  // Cover letters render inside ChatGPT's writing-block; the clean body is mirrored on
  // data-markdown-copy-text (no "Writing" label / follow-up chips).
  function extractWritingBlockText(node) {
    if (!node || !node.querySelector) return "";
    const rich =
      (node.matches &&
        node.matches('[data-markdown-copy-text], [data-testid="chatgpt-writing-block"]') &&
        node) ||
      node.querySelector(
        '[data-markdown-copy="rich-block"][data-markdown-copy-text], [data-markdown-copy-text], [data-testid="chatgpt-writing-block"] [data-markdown-copy-text], [data-oai-writing-block-surface][data-markdown-copy-text]'
      );
    if (rich) {
      const attr = (rich.getAttribute("data-markdown-copy-text") || "").trim();
      if (attr.length > 40) return attr;
    }
    return "";
  }

  function looksLikeCompleteJson(text) {
    let candidate = (text || "").trim();
    if (candidate.startsWith("```")) {
      candidate = candidate.replace(/^```[a-zA-Z]*\n/, "").replace(/\n```$/, "").trim();
    }
    try {
      JSON.parse(candidate);
      return true;
    } catch {
      return false;
    }
  }

  function extractBalancedJsonObjects(text) {
    const src = text || "";
    const out = [];
    for (let start = 0; start < src.length; start++) {
      if (src[start] !== "{") continue;
      let depth = 0;
      let inString = false;
      let escape = false;
      for (let i = start; i < src.length; i++) {
        const ch = src[i];
        if (inString) {
          if (escape) escape = false;
          else if (ch === "\\") escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            const slice = src.slice(start, i + 1).trim();
            if (looksLikeCompleteJson(slice)) out.push(slice);
            start = i;
            break;
          }
        }
      }
    }
    return out;
  }

  function looksLikeResumeJson(text) {
    // Prefer a filled resume reply over schema/examples / profile JSON in the user prompt.
    if (!/"contact_line"\s*:/.test(text)) return false;
    if (!/"summary"\s*:/.test(text)) return false;
    if (!/"skills"\s*:/.test(text)) return false;
    if (!/"experience"\s*:/.test(text)) return false;
    if (!/"bullets"\s*:/.test(text)) return false;
    if (!/"education"\s*:/.test(text)) return false;
    return text.length > 600;
  }

  function looksLikeAnswersJson(text) {
    // Auto Fill Q/A batch reply: {"answers":[{question_number, answerable, answer}, ...]}
    if (!/"answers"\s*:/.test(text)) return false;
    return looksLikeCompleteJson(text) || extractBalancedJsonObjects(text).some((s) => /"answers"\s*:/.test(s));
  }

  // The schema contract embedded in our prompt is itself valid-looking JSON with
  // "name":"string", "contact_line":"string: phone | email…". That got scraped as the
  // "answer" and closed the tab before ChatGPT generated anything (live: Generated for string).
  function isSchemaOrPlaceholderResume(text) {
    if (!text) return true;
    if (/"name"\s*:\s*"string"/i.test(text)) return true;
    if (/"contact_line"\s*:\s*"string\s*:/i.test(text)) return true;
    if (/"summary"\s*:\s*"string\s*:/i.test(text)) return true;
    if (/each separated by ' \| '/i.test(text)) return true;
    if (/CRITICAL OUTPUT|MACHINE PARSE ONLY|CANDIDATE PROFILE \(JSON\)/i.test(text)) return true;
    if (/Write phone as plain text \(no markdown link/i.test(text)) return true;
    try {
      const obj = JSON.parse(
        text.trim().startsWith("```")
          ? text.trim().replace(/^```[a-zA-Z]*\n/, "").replace(/\n```$/, "").trim()
          : text.trim()
      );
      if (!obj || typeof obj !== "object") return true;
      if (obj.name === "string") return true;
      if (typeof obj.contact_line === "string" && /^string\s*:/i.test(obj.contact_line)) return true;
      if (!Array.isArray(obj.experience) || obj.experience.length === 0) return true;
      const first = obj.experience[0];
      if (!first || first.title === "string" || first.company === "string") return true;
      if (typeof obj.summary === "string" && (/^string\s*:/i.test(obj.summary) || obj.summary.length < 40)) return true;
      // Any company with bullets: [] = incomplete (same as empty skills categories).
      const allJobsHaveBullets = obj.experience.every(
        (e) => Array.isArray(e && e.bullets) && e.bullets.some((b) => typeof b === "string" && b.trim().length > 20)
      );
      if (!allJobsHaveBullets) return true;
      // Any skills category with [] (Languages/Backend/Cloud/…) = incomplete — keep polling /
      // do not treat as a finished resume reply.
      const skills = obj.skills;
      if (!skills || typeof skills !== "object" || Array.isArray(skills)) return true;
      const cats = Object.values(skills);
      if (!cats.length) return true;
      let skillCount = 0;
      for (const items of cats) {
        if (!Array.isArray(items)) return true;
        const filled = items.filter((s) => typeof s === "string" && s.trim().length > 0);
        if (!filled.length) return true;
        skillCount += filled.length;
      }
      if (skillCount < 3) return true;
    } catch {
      return true;
    }
    return false;
  }

  function parseJsonCandidate(text) {
    if (!text) return null;
    let candidate = text.trim();
    if (candidate.startsWith("```")) {
      candidate = candidate.replace(/^```[a-zA-Z]*\n/, "").replace(/\n```$/, "").trim();
    }
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  }

  // Batch Q/A schema in the prompt uses "answer": "string" or null / <the number ...> placeholders.
  function isSchemaOrPlaceholderAnswers(text) {
    if (!text) return true;
    if (/question_number.*<the number/i.test(text)) return true;
    if (/"answer"\s*:\s*"string"/i.test(text)) return true;
    if (/Each answer string MUST be plain text/i.test(text)) return true;
    if (/Respond with ONLY a single JSON object/i.test(text) && /"answers"\s*:/.test(text)) return true;
    const obj = parseJsonCandidate(text);
    if (!obj || typeof obj !== "object" || !Array.isArray(obj.answers) || obj.answers.length === 0) return true;
    for (const a of obj.answers) {
      if (!a || typeof a !== "object") return true;
      if (a.answer === "string") return true;
      if (typeof a.question_number === "string" && /</.test(a.question_number)) return true;
    }
    // At least one entry must look like a real model reply (has answerable boolean).
    const anyReal = obj.answers.some(
      (a) => typeof a.answerable === "boolean" || a.answer === null || typeof a.answer === "string"
    );
    return !anyReal;
  }

  function isRealResumeJson(text) {
    // Whole string may include trailing ChatGPT chrome after the JSON (live
    // chatgpt-com-20261110T113934Z: "...}\nThis might also interest you.MakeMyCV...") —
    // JSON.parse on the full blob then fails with "Extra data". Accept if ANY balanced
    // object inside looks like a real resume.
    if (looksLikeResumeJson(text) && looksLikeCompleteJson(text) && !isSchemaOrPlaceholderResume(text)) {
      return true;
    }
    return extractBalancedJsonObjects(text).some(
      (s) => looksLikeResumeJson(s) && looksLikeCompleteJson(s) && !isSchemaOrPlaceholderResume(s)
    );
  }

  function isRealAnswersJson(text) {
    if (!looksLikeAnswersJson(text)) return false;
    const objects = extractBalancedJsonObjects(text);
    const candidates = objects.length ? objects : looksLikeCompleteJson(text) ? [text.trim()] : [];
    for (let i = candidates.length - 1; i >= 0; i--) {
      const slice = candidates[i];
      if (!/"answers"\s*:/.test(slice)) continue;
      if (looksLikeCompleteJson(slice) && !isSchemaOrPlaceholderAnswers(slice)) return true;
    }
    return looksLikeCompleteJson(text) && !isSchemaOrPlaceholderAnswers(text);
  }

  function extractResumeJsonFromText(text, { requireMultiple }) {
    const objects = extractBalancedJsonObjects(text).filter(isRealResumeJson);
    if (!objects.length) return "";
    if (requireMultiple && objects.length < 2) return "";
    return objects[objects.length - 1];
  }

  function extractAnswersJsonFromText(text, { requireMultiple }) {
    const objects = extractBalancedJsonObjects(text).filter((s) => {
      if (!/"answers"\s*:/.test(s) || !looksLikeCompleteJson(s)) return false;
      return !isSchemaOrPlaceholderAnswers(s);
    });
    if (!objects.length) return "";
    if (requireMultiple && objects.length < 2) return "";
    return objects[objects.length - 1];
  }

  function roleOf(el) {
    if (!el) return "";
    const attr =
      el.getAttribute("data-message-author-role") ||
      el.getAttribute("data-turn") ||
      el.getAttribute("data-author") ||
      el.getAttribute("data-markdown-text-style") ||
      "";
    if (/assistant|bot/i.test(attr)) return "assistant";
    if (/user/i.test(attr)) return "user";
    const nested = el.querySelector(
      "[data-message-author-role], [data-turn], [data-author], [data-markdown-text-style], [data-user-message-bubble]"
    );
    if (nested) return roleOf(nested);
    if (el.getAttribute("data-user-message-bubble") === "true") return "user";
    return "";
  }

  // Support both ChatGPT UIs (profile-dependent):
  // - Original (chatgpt-com-20260922T045959Z): data-message-author-role="assistant"
  //   (also has a parent data-turn="assistant" — do NOT prefer that wrapper; it includes
  //   chrome/CSS that breaks JSON.parse / "Extra data")
  // - Newer Free (chatgpt-com-20260922T043713Z): data-markdown-text-style="assistant-message"
  // Pick ONE strategy — never concatenate role+turn and take .at(-1) (that regressed original).
  function findAssistantNodes() {
    const byRole = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
    if (byRole.length) return byRole;

    const byStyle = [...document.querySelectorAll('[data-markdown-text-style="assistant-message"]')];
    if (byStyle.length) return byStyle;

    const byAgentTurn = [...document.querySelectorAll("[data-chatgpt-agent-turn-start]")];
    if (byAgentTurn.length) return byAgentTurn;

    const byTurnAttr = [
      ...document.querySelectorAll('[data-turn="assistant"]'),
      ...document.querySelectorAll('article[data-turn="assistant"]'),
    ];
    if (byTurnAttr.length) return byTurnAttr;

    const turns = [
      ...document.querySelectorAll(
        'article[data-testid^="conversation-turn"], [data-testid="conversation-turn"], [data-testid^="conversation-turn-"], [data-turn], [data-message-author-role], main article'
      ),
    ];
    return turns.filter((el) => roleOf(el) === "assistant");
  }

  function pickBestJsonFromNode(reconstructed, plain) {
    // Prefer a real resume or answers object over raw markdown chrome.
    for (const candidate of [reconstructed, plain]) {
      if (isRealResumeJson(candidate)) return candidate;
      if (isRealAnswersJson(candidate)) {
        const extracted = extractAnswersJsonFromText(candidate, { requireMultiple: false });
        return extracted || candidate;
      }
    }
    const fromRebuiltResume = extractResumeJsonFromText(reconstructed, { requireMultiple: false });
    if (fromRebuiltResume) return fromRebuiltResume;
    const fromPlainResume = extractResumeJsonFromText(plain, { requireMultiple: false });
    if (fromPlainResume) return fromPlainResume;
    const fromRebuiltAnswers = extractAnswersJsonFromText(reconstructed, { requireMultiple: false });
    if (fromRebuiltAnswers) return fromRebuiltAnswers;
    const fromPlainAnswers = extractAnswersJsonFromText(plain, { requireMultiple: false });
    if (fromPlainAnswers) return fromPlainAnswers;
    return reconstructed || plain;
  }

  function readAssistantText(node) {
    // Prefer writing-block copy text for cover letters — skips "Writing" chrome + follow-ups.
    const fromBlock = extractWritingBlockText(node);
    const reconstructed = (fromBlock || reconstructMarkdown(node)).trim();
    const plain = (
      fromBlock ||
      (node.innerText || node.textContent || "")
    )
      .replace(/\u200b/g, "")
      .trim();
    return pickBestJsonFromNode(reconstructed, plain);
  }

  const generating = isGenerating();
  const probe = {
    roleAssistant: document.querySelectorAll('[data-message-author-role="assistant"]').length,
    turnAssistant: document.querySelectorAll('[data-turn="assistant"]').length,
    markdownAssistant: document.querySelectorAll('[data-markdown-text-style="assistant-message"]').length,
    agentTurn: document.querySelectorAll("[data-chatgpt-agent-turn-start]").length,
    userBubble: document.querySelectorAll('[data-user-message-bubble="true"]').length,
    turnTestId: document.querySelectorAll('[data-testid="conversation-turn"], [data-testid^="conversation-turn"]').length,
    articles: document.querySelectorAll("main article").length,
    bodyLen: ((document.body && document.body.innerText) || "").length,
  };

  const assistants = findAssistantNodes();
  let text = "";
  let via = "none";
  if (assistants.length) {
    text = readAssistantText(assistants[assistants.length - 1]);
    via = "assistant-node";
  }

  const bodyText = (document.body && document.body.innerText) || "";
  // Fallback: scrape resume or answers JSON from the page, but never the schema/profile in the prompt.
  if (!isRealResumeJson(text) && !isRealAnswersJson(text)) {
    const fromBodyResume = extractResumeJsonFromText(bodyText, { requireMultiple: generating });
    if (fromBodyResume) {
      text = fromBodyResume;
      via = "body-json-resume";
    } else {
      const fromBodyAnswers = extractAnswersJsonFromText(bodyText, { requireMultiple: generating });
      if (fromBodyAnswers) {
        text = fromBodyAnswers;
        via = "body-json-answers";
      } else if (isSchemaOrPlaceholderResume(text) || isSchemaOrPlaceholderAnswers(text)) {
        text = "";
        via = assistants.length ? "rejected-placeholder" : "no-assistant-node";
      }
    }
  }

  // If we have answers JSON embedded in a longer string, prefer the balanced object.
  if (!isRealResumeJson(text) && isRealAnswersJson(text)) {
    const extracted = extractAnswersJsonFromText(text, { requireMultiple: false });
    if (extracted) text = extracted;
  }
  if (isRealResumeJson(text) && !looksLikeCompleteJson(text)) {
    const extracted = extractResumeJsonFromText(text, { requireMultiple: false });
    if (extracted) text = extracted;
  }

  const isRealResume = isRealResumeJson(text);
  const isRealAnswers = !isRealResume && isRealAnswersJson(text);
  // Plain assistant prose for cover letters (and any non-JSON expectKind). Previously we only
  // returned text when completeJson was true, so cover-letter polls always saw text="" and the
  // tab hung until the 180s timeout (user report: Create cover letter never closes ChatGPT).
  let plainText = "";
  if (!isRealResume && !isRealAnswers && assistants.length) {
    const last = assistants[assistants.length - 1];
    plainText =
      extractWritingBlockText(last) ||
      reconstructMarkdown(last).trim() ||
      (last.innerText || last.textContent || "").replace(/\u200b/g, "").trim();
    // Drop obvious prompt chrome if the node somehow included it.
    if (/CRITICAL OUTPUT|Respond with ONLY|CANDIDATE PROFILE|MACHINE PARSE ONLY/i.test(plainText) && plainText.length < 400) {
      plainText = "";
    }
    if (via === "none" || via === "assistant-node") via = plainText ? "assistant-plain" : via;
  }
  const kind = isRealResume ? "resume" : isRealAnswers ? "answers" : plainText.length > 80 ? "cover" : null;
  const completeJson = kind === "resume" || kind === "answers";
  const outText = completeJson ? text : plainText;
  const prev = window.__afGptPollPrev || { text: "", same: 0 };
  const same = prev.text === outText && outText ? prev.same + 1 : outText ? 1 : 0;
  window.__afGptPollPrev = { text: outText, same };
  return {
    generating,
    assistantCount: assistants.length,
    text: outText,
    completeJson,
    isRealResume,
    isRealAnswers,
    isPlainCover: Boolean(kind === "cover"),
    kind,
    stableComplete: !generating && same >= 2 && Boolean(outText),
    href: location.href,
    via,
    probe,
  };
}

// Phase 3: delete the open conversation. Separate inject so a failed/killed wait never skips
// cleanup when Settings > Delete ChatGPT conversation is on.
// Supports both ChatGPT UIs (confirmed via chatgpt-com-20260922T043713Z.html Save Sample):
// - Newer: header button aria-label="Chat actions" (old conversation-options-button is gone)
// - Older: data-testid="conversation-options-button" / history-item-*-options
function deleteChatGptConversationInPage() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function simulateClick(el) {
    if (!el) return;
    try {
      el.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, cancelable: true, view: window }));
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
      el.click();
    } catch {
      try {
        el.click();
      } catch {
        /* ignore */
      }
    }
  }

  function findOptionsButtons() {
    // Multi-style ChatGPT UIs (captures 20260922 / 20261016 / 20261110): try each known
    // options entry point until a Delete menuitem appears. Order = most specific first.
    const candidates = [];
    const push = (el, via) => {
      if (el && !candidates.some((c) => c.el === el)) candidates.push({ el, via });
    };
    const pushAll = (nodes, via) => {
      for (const el of nodes || []) push(el, via);
    };

    // Style A (2026 Free+): header ••• "Chat actions"
    push(document.querySelector('button[aria-label="Chat actions"]'), "chat-actions");
    push(document.querySelector('button[aria-label*="Chat actions" i]'), "chat-actions-i");
    pushAll(document.querySelectorAll('button[aria-label*="Chat action" i]'), "chat-action-plural");

    // Style B: "More actions" near the thread header (seen alongside Chat actions in Nov 2026)
    push(document.querySelector('button[aria-label="More actions"]'), "more-actions");
    push(document.querySelector('button[aria-label*="More actions" i]'), "more-actions-i");
    push(document.querySelector('button[aria-label="More"][aria-haspopup="menu"]'), "more-haspopup");

    // Style C (older): conversation-options testids / aria
    push(document.querySelector('button[data-testid="conversation-options-button"]'), "conversation-options-testid");
    push(document.querySelector('button[data-testid*="conversation-options" i]'), "conversation-options-testid-i");
    push(document.querySelector('button[aria-label*="Open conversation options" i]'), "open-conversation-options");
    push(document.querySelector('button[aria-label*="conversation options" i]'), "conversation-options-label");
    push(document.querySelector('[data-testid="history-item-0-options"]'), "history-item-0");
    push(document.querySelector('nav [data-testid$="-options"]'), "nav-options-testid");
    pushAll(document.querySelectorAll('[data-testid*="conversation-options" i]'), "conversation-options-any");

    // Style D: active sidebar row ••• for this /c/<uuid>
    const m = (location.pathname || "").match(/\/c\/([a-z0-9-]+)/i);
    if (m) {
      const id = m[1];
      const row =
        document.querySelector(`a[href*="${id}"]`) ||
        document.querySelector(`[href*="/c/${id}"]`) ||
        [...document.querySelectorAll("nav a, nav button, aside a, aside button")].find((el) =>
          (el.getAttribute("href") || "").includes(id)
        );
      if (row) {
        const scope = row.closest("div, li, a, button") || row.parentElement;
        if (scope) {
          try {
            scope.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            scope.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
          } catch {
            /* ignore */
          }
          push(
            scope.querySelector(
              'button[aria-haspopup="menu"], button[data-testid*="options" i], button[aria-label*="options" i], button[aria-label*="More" i], button[aria-label*="Chat actions" i]'
            ),
            "sidebar-row-options"
          );
        }
      }
    }

    push(document.querySelector('nav button[aria-label*="options" i]'), "nav-options-label");
    push(document.querySelector('nav button[aria-label*="more" i]'), "nav-more");
    push(document.querySelector('button[aria-label="Chat sidebar options"]'), "chat-sidebar-options");
    return candidates;
  }

  function findMenuItemByText() {
    // Open Chat actions menu lives in a Radix popper portal (live screenshot: data-radix-
    // popper-content-wrapper with View files / Pin / Archive / Delete). Items may be
    // role=menuitem or plain buttons/divs inside that wrapper.
    const scopes = [
      ...document.querySelectorAll("[data-radix-popper-content-wrapper], [data-radix-menu-content], [role='menu']"),
      document.body,
    ];
    for (const scope of scopes) {
      if (!scope) continue;
      const nodes = [
        ...scope.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [data-radix-collection-item]'),
        ...scope.querySelectorAll("button, [role='option'], div[data-disabled], [data-highlighted]"),
      ];
      for (const item of nodes) {
        const text = (item.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
        const testId = (item.getAttribute("data-testid") || "").toLowerCase();
        const label = (item.getAttribute("aria-label") || "").toLowerCase();
        // Exact "Delete" in the actions menu (not "Delete chat" — that is the confirm button).
        if (text === "delete" || label === "delete" || /^delete$/i.test(testId)) return item;
        if (
          /^delete(\s+chat)?$/.test(text) ||
          /^delete(\s+chat)?$/.test(label) ||
          (testId.includes("delete") && !testId.includes("all"))
        ) {
          return item;
        }
      }
    }
    return null;
  }

  function findDialogConfirmButton() {
    // Live confirm HTML (user-provided 2026-09-22): role=dialog.codex-dialog with
    // <button type="submit">Delete chat</button> (NOT plain "Delete").
    const dialogs = [
      ...document.querySelectorAll('[role="dialog"].codex-dialog, .codex-dialog[role="dialog"]'),
      ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
    ];
    for (const dialog of dialogs) {
      const heading = (dialog.textContent || "").toLowerCase();
      if (heading && !/delete\s+chat/i.test(heading) && !/permanently delete/i.test(heading)) {
        // Prefer dialogs that are clearly the delete confirmation when several are open.
      }
      const submit = dialog.querySelector('button[type="submit"]');
      if (submit) {
        const t = (submit.textContent || "").replace(/\s+/g, " ").trim();
        if (/^delete(\s+chat)?$/i.test(t)) return submit;
      }
      for (const btn of dialog.querySelectorAll("button")) {
        const text = (btn.textContent || "").replace(/\s+/g, " ").trim();
        const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
        if (/^cancel$/i.test(text) || /close dialog/i.test(text)) continue;
        if (
          /^delete(\s+chat)?$/i.test(text) ||
          /^confirm$/i.test(text) ||
          testId.includes("delete")
        ) {
          return btn;
        }
      }
    }
    return null;
  }

  return (async () => {
    const candidates = findOptionsButtons();
    if (!candidates.length) {
      return {
        ok: false,
        deleted: false,
        step: "options-button-missing",
        href: location.href,
        tried: [],
      };
    }

    const tried = [];
    for (const { el, via } of candidates) {
      tried.push(via);
      simulateClick(el);
      let deleteItem = null;
      for (let attempt = 0; attempt < 12 && !deleteItem; attempt++) {
        deleteItem = findMenuItemByText();
        if (!deleteItem) await sleep(150);
      }
      if (!deleteItem) {
        // Close a wrong menu (Escape) before trying the next candidate.
        try {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        } catch {
          /* ignore */
        }
        await sleep(100);
        continue;
      }
      simulateClick(deleteItem);

      let confirmBtn = null;
      for (let attempt = 0; attempt < 15 && !confirmBtn; attempt++) {
        confirmBtn = findDialogConfirmButton();
        if (!confirmBtn) await sleep(150);
      }
      if (!confirmBtn) {
        return {
          ok: false,
          deleted: false,
          step: "confirm-missing",
          via,
          tried,
          href: location.href,
        };
      }
      simulateClick(confirmBtn);
      await sleep(400);
      return { ok: true, deleted: true, step: "done", via, tried, href: location.href };
    }

    return {
      ok: false,
      deleted: false,
      step: "menu-delete-missing",
      tried,
      href: location.href,
    };
  })();
}

// Injected into the page — must be fully self-contained (no closures over outer scope).
// Detection, matching, and known-answer filling all happen in this single execution because
// DOM element references can't be returned across separate chrome.scripting.executeScript
// calls — only serializable data survives that boundary. Fields with no profile/QA-bank
// match that are safe to auto-generate (free text, not consequential — see isConsequential)
// get stamped with a `data-af-idx` attribute and returned as `unmatched` with
// `canGenerate: true`; the side panel calls /generate-answer for those (a network call the
// page's own CSP might block, so it has to happen in the panel, not here), then runs
// fillGeneratedAnswersInPage as a second pass to fill them back in by that same idx.

// Injected on its own on BambooHR (before runAutofillInPage) — must be self-contained. Nested
// helpers inside runAutofillInPage are not always reachable when Chrome serializes that closure.
function bambooCountryFillInPage(countryName, tabId) {
  const BUILD = "20261018-v3";
  const FAB_MENU_OPTION_SEL =
    '.fab-MenuOption[role="menuitem"], .fab-MenuOption, [role="menuitem"].fab-MenuOption';
  const textOf =
    typeof cleanedText === "function"
      ? cleanedText
      : (el) => String((el && (el.textContent || el.innerText)) || "").replace(/\s+/g, " ").trim();

  function simulateClick(el) {
    if (!el) return;
    const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
    const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  // Synthetic only — never chrome.debugger on the job tab (banner flash).
  function trustedClick(el) {
    return new Promise((resolve) => {
      if (!el || typeof el.getBoundingClientRect !== "function") {
        resolve(false);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        resolve(false);
        return;
      }
      try {
        simulateClick(el);
        resolve(true);
      } catch {
        resolve(false);
      }
    });
  }

  function nativeSet(element, value) {
    const proto =
      element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    if (setter) setter.call(element, value);
    else element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fabricDisplay(toggle) {
    const valueNode = toggle.querySelector(".fab-SelectToggle__value, [class*='fab-SelectToggle__value']");
    if (valueNode) {
      const t = textOf(valueNode);
      if (t && !/^[\u2013\u2014-]?\s*select\s*[\u2013\u2014-]?$/i.test(t)) return t;
    }
    return "";
  }

  function committed(toggle, want) {
    const w = want.toLowerCase();
    const aria = String((toggle && toggle.getAttribute && toggle.getAttribute("aria-label")) || "").trim();
    const ariaTail = aria.replace(/^country\s*[\u2013\u2014-]\s*/i, "").trim().toLowerCase();
    if (
      ariaTail &&
      !/^[\u2013\u2014-]?\s*select\s*[\u2013\u2014-]?$/.test(ariaTail) &&
      (ariaTail === w || ariaTail.includes(w))
    ) {
      return true;
    }
    const d = fabricDisplay(toggle).toLowerCase();
    if (d && (d === w || d.includes(w))) return true;
    const scope =
      toggle.closest('[data-fabric-component="Select"]') || toggle.closest(".fab-Select") || toggle.parentElement;
    const sel =
      scope &&
      scope.querySelector('select[name="countryId.value"], select[name="country.value"], select.chzn-ignore');
    if (sel && sel.selectedIndex >= 0) {
      const t = textOf(sel.options[sel.selectedIndex]);
      if (t && sel.options[sel.selectedIndex].value && (t.toLowerCase() === w || t.toLowerCase().includes(w))) {
        return true;
      }
    }
    return false;
  }

  function menuOpen() {
    if (document.querySelector(".fab-SelectToggle[aria-expanded='true']")) return true;
    for (const m of document.querySelectorAll(".fab-MenuVessel, .fab-Menu")) {
      const r = m.getBoundingClientRect();
      if (r.width > 8 && r.height > 8) return true;
    }
    return false;
  }

  function closeMenu() {
    const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent("keydown", esc));
    document.dispatchEvent(new KeyboardEvent("keyup", esc));
  }

  function fabOptionText(opt) {
    const row = opt && opt.querySelector(".fab-MenuOption__row");
    return textOf(row || opt);
  }

  function visibleMenuRoot(toggle) {
    const isVisible = (node) => {
      const r = node.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    };
    const menuId = toggle && toggle.getAttribute("data-menu-id");
    if (menuId) {
      const byId = document.getElementById(menuId);
      if (byId) {
        const vessel = byId.closest(".fab-MenuVessel") || byId;
        if (isVisible(vessel)) return vessel;
      }
    }
    for (const v of document.querySelectorAll(".fab-MenuVessel")) {
      if (!isVisible(v)) continue;
      if (v.querySelector(`${FAB_MENU_OPTION_SEL}, input.fab-MenuSearch__input`)) return v;
    }
    return null;
  }

  return (async () => {
    console.info(
      `[Auto Fill][bamboo-country] build=${BUILD} tabId=${tabId != null ? tabId : "?"} want=${JSON.stringify(countryName)}`
    );
    if (!/(^|\.)bamboohr\.com$/i.test(location.hostname || "")) {
      return { ok: false, skipped: true, reason: "not-bamboohr" };
    }
    const want = String(countryName || "").trim();
    if (!want) return { ok: false, error: "empty country" };

    const toggle =
      document.querySelector('button.fab-SelectToggle[aria-label*="Country" i]') ||
      (() => {
        const h = document.querySelector('select[name="countryId.value"], select[name="country.value"]');
        const scope = h && h.closest('[data-fabric-component="Select"]');
        return scope && scope.querySelector("button.fab-SelectToggle");
      })();
    if (!toggle) return { ok: false, error: "Country fab-SelectToggle not found" };

    if (committed(toggle, want)) {
      console.info(`[Auto Fill][bamboo-country] already "${fabricDisplay(toggle) || want}"`);
      return { ok: true, already: true, display: fabricDisplay(toggle) || want };
    }

    toggle.focus();
    simulateClick(toggle);
    await new Promise((r) => setTimeout(r, 250));
    let opened = toggle.getAttribute("aria-expanded") === "true" || menuOpen();
    if (!opened && (await trustedClick(toggle))) {
      await new Promise((r) => setTimeout(r, 300));
      opened = toggle.getAttribute("aria-expanded") === "true" || menuOpen();
    }
    console.info(`[Auto Fill][bamboo-country] menu opened=${opened}`);
    if (!opened) return { ok: false, error: "Fabric Country menu did not open", display: fabricDisplay(toggle) };

    const menuRoot = visibleMenuRoot(toggle);
    const filter =
      (menuRoot && menuRoot.querySelector("input.fab-MenuSearch__input")) ||
      (menuRoot && menuRoot.querySelector("input[type='search'], input[type='text']"));
    if (filter) {
      filter.focus();
      try {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      } catch {
        /* ignore */
      }
      nativeSet(filter, want);
      filter.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: want })
      );
      filter.dispatchEvent(new Event("change", { bubbles: true }));
    }

    const pickFromOptions = () => {
      const roots = [];
      if (menuRoot) roots.push(menuRoot);
      for (const m of document.querySelectorAll(".fab-MenuVessel")) {
        const r = m.getBoundingClientRect();
        if (r.width > 8 && r.height > 8 && !roots.includes(m)) roots.push(m);
      }
      const wantLow = want.toLowerCase();
      for (const root of roots) {
        for (const opt of root.querySelectorAll(FAB_MENU_OPTION_SEL)) {
          const r = opt.getBoundingClientRect();
          if (r.width <= 1 || r.height <= 1) continue;
          const t = fabOptionText(opt).toLowerCase();
          if (t === wantLow || t.startsWith(wantLow + " ") || t.includes(wantLow)) return opt;
        }
      }
      return null;
    };

    let match = null;
    const pickDeadline = Date.now() + 2400;
    while (Date.now() < pickDeadline && !match) {
      match = pickFromOptions();
      if (!match) await new Promise((r) => setTimeout(r, 120));
    }
    if (match) {
      const clickTarget = match.querySelector(".fab-MenuOption__row") || match;
      simulateClick(clickTarget);
      await new Promise((r) => setTimeout(r, 180));
      if (!committed(toggle, want) && (await trustedClick(clickTarget))) {
        await new Promise((r) => setTimeout(r, 220));
      }
    }

    const ok = committed(toggle, want);
    console.info(`[Auto Fill][bamboo-country] pick -> ${ok ? "ok" : "FAILED"} display="${fabricDisplay(toggle)}"`);
    if (menuOpen()) closeMenu();
    return { ok, display: fabricDisplay(toggle) };
  })();
}

async function runAutofillInPage(profile, qaBank, options = {}) {
  const onlyPhoneCountry = Boolean(options && options.onlyPhoneCountry);
  const autofillTabId = options && options.autofillTabId;
  let bambooCountryPrefilled = Boolean(options && options.bambooCountryPrefilled);
  const bambooPrefillSummary =
    options && options.bambooPrefillSummary != null ? String(options.bambooPrefillSummary) : "";
  const coverLetterText =
    options && options.coverLetterText != null ? String(options.coverLetterText).trim() : "";
  const autofillNoticeWeeks =
    options && Number(options.noticeWeeks) === 2 ? 2 : 1;
  const autofillSnapMonday = !(options && options.availabilitySnapMonday === false);
  const availabilityPrefs = { noticeWeeks: autofillNoticeWeeks, availabilitySnapMonday: autofillSnapMonday };
  const href = location.href || "";
  const unusableFrame =
    !href ||
    /^about:/i.test(href) ||
    /google\.com\/recaptcha|recaptcha\/(?:api2|enterprise)|hcaptcha\.com|challenges\.cloudflare\.com/i.test(href);
  if (unusableFrame) {
    return { filled: [], unmatched: [] };
  }
  // about:blank iframes inherit the parent origin and share sessionStorage — clearing from a
  // child frame wipes the real application document's Auto Fill log (BambooHR recaptcha/blank
  // frames on globalalliant-bamboohr-com-20260818T142654Z).
  let isTop = true;
  try {
    isTop = window.top === window;
  } catch {
    isTop = true;
  }
  if (isTop && typeof window.clearAutoFillConsoleLog === "function") window.clearAutoFillConsoleLog();
  const domainMode = typeof detectDomainMode === "function" ? detectDomainMode() : "generic";
  console.info(
    `[Auto Fill][run] start ${location.href}${onlyPhoneCountry ? " (phone-country-only)" : ""} mode=${domainMode} build=bamboo-split-v4 noticeWeeks=${autofillNoticeWeeks} monday=${autofillSnapMonday} prefilled=${bambooCountryPrefilled}${bambooPrefillSummary ? ` pre-inject=${bambooPrefillSummary}` : ""}`
  );
  console.info(
    `[Auto Fill][profile] country=${JSON.stringify((profile && profile.contact && profile.contact.country) || null)} city=${JSON.stringify((profile && profile.contact && profile.contact.city) || null)} phone=${JSON.stringify((profile && profile.contact && profile.contact.phone) || null)}`
  );
  if (window.__afWidgets && typeof window.__afWidgets.waitForWorkdayReady === "function") {
    await window.__afWidgets.waitForWorkdayReady(8000);
  }

  // Label resolution, visibility checks, honeypot/combobox detection, and group/native/shadow
  // field collection (cleanedText, normalizeLabel, resolveOwnLabel, labelForElement, isVisible,
  // isHoneypot, looksLikeComboboxPick, collectFormFields, ...) all come from field-detector.js,
  // injected into this page before this function runs (see the autofillBtn handler) - the SAME
  // code runLearnInPage uses, so a field this function finds is a field Learn finds too, with
  // the same label. Only the autofill-specific matching/generation-eligibility/fill mechanics
  // below are still local to this function.

  function normalizeForMatch(text) {
    return (text || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  }

  function wordOverlapScore(a, b) {
    const wordsA = new Set(normalizeForMatch(a).split(" ").filter((w) => w.length > 2));
    const wordsB = new Set(normalizeForMatch(b).split(" ").filter((w) => w.length > 2));
    if (!wordsA.size || !wordsB.size) return 0;
    let overlap = 0;
    for (const w of wordsA) if (wordsB.has(w)) overlap++;
    return overlap / Math.min(wordsA.size, wordsB.size);
  }

  // Radix/shadcn Select keeps a real <select aria-hidden> beside the visible combobox button
  // (confirmed live: apply.bruntworkcareers.co RAM picker) — read options without opening.
  function findRadixHiddenSelectOptions(element) {
    const scope =
      (element.closest && element.closest(".py-2, .mb-6, .mb-8, .mb-10")) || element.parentElement;
    if (!scope) return [];
    const sel =
      scope.querySelector &&
      scope.querySelector('select[aria-hidden="true"], select[tabindex="-1"]');
    if (!sel) return [];
    return [...sel.options]
      .map((o) => cleanedText(o).trim())
      .filter((t) => t && !isGenericSelectPlaceholder(t));
  }

  // Generation (a real Ollama call) is reserved for fields the form actually blocks submission
  // on without an answer - optional free-text questions get skipped instead of generated, since
  // an AI guess costs real GPU time for a field the applicant could've just left blank anyway.
  // `element.required`/`aria-required` is the reliable signal when present; when it's absent
  // (many ATS custom fields carry neither), the raw, pre-normalizeLabel label text is checked
  // for the same required-marker glyphs normalizeLabel already strips for display ("*", "✱",
  // "(required)") - deliberately NOT checked the other way (treating an unmarked field as
  // required by default), since a false "not required" just means one fewer generation call,
  // while a false "required" spends GPU time on a field the applicant didn't need filled.
  function isRequiredField(element, host) {
    // SmartRecruiters screening: GitHub is required:false (no asterisk, aria-required=false)
    // while English/EU eligibility are required:true. Check that JSON/host flag BEFORE
    // native/error-chrome heuristics — an empty required select shows "Value is required"
    // which must not mark a neighbouring optional field, and must not be ignored on the
    // required one. Confirmed live jobs-smartrecruiters-com-20260813T160201Z.
    if (typeof isSmartRecruitersRequiredField === "function") {
      const srReq = isSmartRecruitersRequiredField(element, host);
      if (srReq === true) return true;
      if (srReq === false) return false;
    }
    // Pinpoint HQ: Country / Right to Work use `.external-form__label--required` (no native
    // required on the react-select input). Without this, residence Country was treated as
    // optional and never overwritten (Poland left while profile is Romania) —
    // careers-pod-point-com-20260813T181131Z.
    if (typeof isPinpointRequiredField === "function") {
      const ppReq = isPinpointRequiredField(element, host);
      if (ppReq === true) return true;
      if (ppReq === false) return false;
    }
    if (typeof isWorkableRequiredField === "function") {
      const wkReq = isWorkableRequiredField(element, host);
      if (wkReq === true) return true;
      if (wkReq === false) return false;
    }
    if (element.required) return true;
    if (element.getAttribute && element.getAttribute("aria-required") === "true") return true;
    if (host && host !== element && host.getAttribute && host.getAttribute("aria-required") === "true") return true;
    // Workday "Select One" buttons encode required in aria-label ("Gender Select One Required")
    // rather than aria-required / a visible * alone. Confirmed live on agilent.wd5.
    const ariaLabel = ((element.getAttribute && element.getAttribute("aria-label")) || "").trim();
    if (/\brequired\b/i.test(ariaLabel)) return true;
    // The visual required-asterisk is very commonly wrapped in a decorative aria-hidden span (so
    // a screen reader doesn't read a bare "*" aloud) - confirmed live on BambooHR's "Fabric"
    // design system, EVERY required field's own <label for="..."> carries
    // <span aria-hidden="true">*</span>, and cleanedText() (used internally by resolveOwnLabel's
    // own label[for=id] lookup, a few lines below) already strips anything aria-hidden before
    // this function ever sees the text - the "*"-in-raw-text check below never caught it, so
    // EVERY BambooHR question silently read as "not required" and got skipped ahead of
    // generation entirely, regardless of how genuinely free-text/generatable it otherwise was
    // ("Detail your DevOps experience with...", "How much notice would you need...", etc. all
    // reported as needing manual input instead of ever reaching GPT). Reads the associated
    // <label>'s RAW (un-stripped) textContent directly here, bypassing cleanedText, specifically
    // to still see markers that are legitimately hidden from assistive tech but very much still
    // real, visible required indicators for a sighted applicant filling the form.
    if (element.id) {
      const labelEl = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      if (labelEl && /[*•✱]/.test(labelEl.textContent || "")) return true;
    }
    // Zoho Recruit career-site screening forms: required is ONLY marked via
    // `<span class="crc-form-mandatory" aria-hidden="true">*</span>` on a sibling
    // `<label class="crm-from-label" id="crc-label-{name}">` (no `for=`, no native
    // `required`/`aria-required` on the textarea) and/or a `mandatoryField` class on the
    // Lyte wrapper. Confirmed live on easyslotbooking.zohorecruit.in (20260804T084156Z):
    // five mandatory free-text screening questions were detected as unmatched but
    // `canGenerate` stayed false, so gpt-auto never opened a ChatGPT tab.
    const row =
      (element.closest && element.closest(".crc-form-row")) ||
      (host && host.closest && host.closest(".crc-form-row"));
    if (row) {
      if (row.querySelector(".crc-form-mandatory, .mandatoryField")) return true;
      const rowLabel = row.querySelector("label.crm-from-label, label");
      if (rowLabel && /[*•✱]/.test(rowLabel.textContent || "")) return true;
    }
    if (element.closest && element.closest(".mandatoryField")) return true;
    if (host && host.closest && host.closest(".mandatoryField")) return true;
    if (typeof isAshbyRequiredField === "function" && isAshbyRequiredField(element)) return true;
    const zohoName = element.name || (host && host.id) || "";
    if (zohoName) {
      const zohoLabel = document.getElementById(`crc-label-${zohoName}`);
      if (zohoLabel && (/[*•✱]/.test(zohoLabel.textContent || "") || zohoLabel.querySelector(".crc-form-mandatory"))) {
        return true;
      }
    }
    // All Jobs Pro (alljobspro.com) and similar Bootstrap forms: required is shown via
    // `.form-group.has-error`, `.card.border-danger`, and/or `.alert.alert-danger` validation
    // messages — no native `required`, no asterisk. Confirmed live on neals-yard apply
    // (20260806): Q1–Q3, UK work entitlement, source dropdown, and terms consent all stayed
    // "needs input" because `canGenerate`/`isRequiredField` never fired, so gpt-auto never
    // opened a ChatGPT tab.
    const validationAlertRe = /please\s+(answer|read|choose|select|agree)/i;
    const validationScope =
      (element.closest && element.closest(".form-group.has-error, .card.border-danger")) ||
      (host && host.closest && host.closest(".form-group.has-error, .card.border-danger"));
    if (validationScope) {
      const alert = validationScope.querySelector(".alert-danger, .alert.alert-danger");
      if (alert && validationAlertRe.test(alert.textContent || "")) return true;
      if (validationScope.classList.contains("border-danger")) return true;
    }
    const formGroup = element.closest && element.closest(".form-group");
    if (formGroup) {
      const alert = formGroup.querySelector(".alert-danger, .alert.alert-danger");
      if (alert && validationAlertRe.test(alert.textContent || "")) return true;
    }
    // shadcn/ui + React Hook Form (apply.bruntworkcareers.co and similar): no native
    // `required`/`*` — validation uses `aria-invalid="true"` and a sibling
    // `<p class="text-destructive">… is required</p>` / "Please select an option".
    if (element.id && element.getAttribute && element.getAttribute("aria-invalid") === "true") {
      const labelEl = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      if (!labelEl || !/\(\s*optional\s*\)/i.test(labelEl.textContent || "")) {
        const describedBy = (element.getAttribute("aria-describedby") || "").split(/\s+/);
        for (const msgId of describedBy) {
          const msgEl = msgId && document.getElementById(msgId);
          if (
            msgEl &&
            (msgEl.classList.contains("text-destructive") ||
              (msgEl.className && /text-destructive/.test(msgEl.className))) &&
            (msgEl.textContent || "").trim()
          ) {
            return true;
          }
        }
        const wrap =
          (element.closest && element.closest(".py-2, .mb-6, .mb-8, .mb-10")) || element.parentElement;
        const err =
          wrap &&
          wrap.querySelector('[id$="-form-item-message"], [class*="text-destructive"], .text-destructive');
        if (err && (err.textContent || "").trim()) return true;
      }
    }
    const raw = `${resolveOwnLabel(element, host)} ${findGroupContextLabel(host || element) || ""}`;
    if (/\(\s*required\s*\)/i.test(raw) || /[*•✱]/.test(raw)) return true;
    // PeopleForce career application: required is `class="required"` on the <label>, but the
    // label's `for` points at the question text, NOT the real input id (`field_store_data_*`),
    // so the label[for=id] asterisk check above never fires. Confirmed live on fotc.peopleforce.io:
    // every custom screening question stayed canGenerate:false, so gpt-auto never opened.
    let pfNode = element.parentElement;
    for (let depth = 0; depth < 8 && pfNode; depth++, pfNode = pfNode.parentElement) {
      const pfLabel = pfNode.querySelector(":scope > label.required, label.required");
      if (!pfLabel || !pfNode.contains(element) || pfLabel.contains(element)) continue;
      const controls = pfNode.querySelectorAll(
        'input:not([type="hidden"]):not([type="file"]):not([type="submit"]):not([type="button"]), textarea, select'
      );
      if ([...controls].includes(element)) return true;
      break;
    }
    return false;
  }

  // ---- consequential fields: never guess these, only fill from a structured/QA-bank match ----
  // Confirmed live: "Are you a taxpayer in Poland?", "...B2B contract?", and "...able to travel
  // for work?" were all missing from this list entirely and got sent to generation, which
  // returned generic "why I'm a good fit" filler instead of an actual answer to any of them —
  // exactly the class of question this list exists to protect (contract type, tax residency,
  // and travel/relocation willingness are all real, consequential commitments, same as
  // salary/visa/availability already covered below).
  // "Desired Pay" (BambooHR) confirmed missing too — same salary-adjacent category as the
  // "salary"/"compensation" wording already covered, just phrased differently.
  // "Remuneration" (GR8_TECH's own Greenhouse form: "Enter your remuneration expectations")
  // confirmed missing too — a real synonym for salary that let this go all the way to
  // generation instead of being blocked ahead of it, exactly the outcome this list exists to
  // prevent (an AI-invented figure almost got submitted as a real compensation expectation).
  const CONSEQUENTIAL_RE =
    /salary|compensation|remuneration|day\s*rate|hourly\s*rate|rate\s*per|weekly\s*capacity|hours?\s*per\s*week|availability|notice\s*period|start\s*date|visa|sponsor|work\s*permit|authori[sz]e|\bcitizen|security\s*clearance|right\s*to\s*work|tax\s*(payer|resident)|b2b|contract\s*type|\btravel\b|relocat|onboard|desired\s*pay|expected\s*pay|pay\s*rate|pay\s*expect/i;
  function isConsequential(label) {
    return CONSEQUENTIAL_RE.test(label);
  }

  // Legal-consent questions ("I agree to the Privacy Policy") are a stricter case than an
  // ordinary consequential field: reusing a QA-bank answer is fine for "are you authorized to
  // work in Poland" (a stable fact regardless of company), but wrong for "I agree to Company
  // A's privacy policy" being reused against Company B's different policy document — each
  // consent is supposed to be a fresh, deliberate action, not a reusable stored answer. Blocks
  // every fill source (QA-bank included), not just generation.
  // "Do you agree to share your CV (without personal data) with our clients..." - a real,
  // per-company data-sharing consent question - only matched "i agree" before, missing this
  // equally common second-person phrasing of the exact same kind of consent decision.
  // Phenom Adobe (20260813T100512Z): required "I hereby certify … true and accurate" has
  // neither agree/consent/privacy in the sentence — still a per-application acknowledgement.
  const CONSENT_RE =
    /\b(i|you) agree\b|\bi accept\b|\bconsent\b|privacy polic|privacy notice|you declare that you have read|terms (and|&)? ?conditions|terms of service|share your (cv|resume|data|information)|\b(i hereby )?certify\b|\btrue and accurate\b/i;
  function isConsentField(label) {
    return CONSENT_RE.test(label);
  }

  // Greenhouse consent dropdowns often land on the real affirmative option ("YES, I consent",
  // long "I have read … and I consent …") while the fill path was aiming at a short synonym
  // like "Confirm". Treat that display as success so we don't clear it and retry N times —
  // confirmed suvoda.com Greenhouse embed 20260904T175600Z.
  function looksLikeAffirmativeConsentDisplay(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t || isGenericSelectPlaceholder(t)) return false;
    if (/\b(do not|don't|decline|disagree|not consent|no,? i do not)\b/i.test(t)) return false;
    return /\b(i\s+)?(consent|agree|confirm|accept)\b|^yes\b/i.test(t);
  }

  function pickAffirmativeConsentOption(optionLabels) {
    const labels = (optionLabels || []).map((t) => String(t || "").trim()).filter(Boolean);
    return (
      labels.find((t) => /^(i\s+)?(confirm|agree|accept)$/i.test(t)) ||
      labels.find(
        (t) =>
          /confirm|agree|accept|consent/i.test(t) &&
          !/do not|don't|decline|not confirm|not agree|not consent/i.test(t)
      ) ||
      (labels.length === 1 ? labels[0] : null)
    );
  }

  // Optional marketing / talent-pool / "keep my data for 2 years" opt-ins. These match
  // CONSENT_RE ("I agree…") but are deliberately not required — auto-ticking them opts the
  // applicant into retention/marketing they never asked for (Sumsub Teamtailor
  // careers-sumsub-com-20260729T165702Z: "store my personal data for two years… I understand
  // this is optional"). Never fill, never report.
  function isOptionalOptInConsent(label) {
    const t = String(label || "");
    if (/i understand this is optional|this is optional/i.test(t)) return true;
    if (
      /store (my |your )?(personal )?data for|keep (my |your )?(application|data|information) for|retain (my |your )?(personal )?(data|information) for/i.test(
        t
      ) &&
      /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+years?\b|future job|contacting me|talent (pool|community|network)/i.test(
        t
      )
    ) {
      return true;
    }
    // SMS/text opt-in sitting under a required phone field (Breezy `smsConsent`: "By
    // providing your phone number you agree to receive informational text messages…") — the
    // phone field's own asterisk made it read as required (skyspecs-breezy-hr-20260814T111134Z).
    if (/\b(text messages?|sms)\b/i.test(t) && /\b(receive|opt[- ]?in|agree)\b/i.test(t)) return true;
    return /future job opportunit|talent (pool|community|network)|willing to be contacted|talent[- ]related communications|receive (email |marketing )?updates|newsletter|marketing communications|join our talent/i.test(
      t
    );
  }
  function shouldAutoCheckLoneCheckbox(element, label) {
    // Optional retention/marketing opt-ins: leave blank even when the label says "I agree".
    if (isOptionalOptInConsent(label)) return false;
    // Voluntary EEO self-ID is never an acknowledgement to tick.
    if (element && element.closest && element.closest('[data-section="eeoc"], .eeoc-form-container')) {
      return false;
    }
    // A radio is one option among several, so "this control is required" only ever means the
    // GROUP needs an answer — ticking the one we happened to reach is a guess, and on Breezy
    // it picked the first EEO option outright (White / Male / protected veteran). Radios only
    // auto-tick when their own text is a genuine acknowledgement, handled below.
    const isRadio = String((element && element.type) || "").toLowerCase() === "radio";
    // SmartRecruiters oneclick consent: <spl-checkbox data-test="consent-box" required>
    if (
      element &&
      ((element.getAttribute && element.getAttribute("data-test") === "consent-box") ||
        (element.closest && element.closest('spl-checkbox[data-test="consent-box"], [data-test="consent-box"]')))
    ) {
      return true;
    }
    // Never treat bare Yes/No (or other MCQ option rows) as "required consent" just because
    // the parent Lever question is required — when grouping misses `.application-label`,
    // Autofill checked BOTH Yes and No (jobs-lever-co-20260813T202607Z).
    if (/^(yes|no)$/i.test(String(label || "").trim())) return false;
    if (
      element &&
      element.closest &&
      element.closest("ul.options-list, .options-list, .application-answer, #candidatePronounsCheckboxes")
    ) {
      return false;
    }
    // Only auto-tick when the form actually requires it. Optional "I agree to store my data
    // for 2 years" / newsletter boxes used to match isConsentField and get checked with no
    // required check (careers-sumsub-com-20260729T165702Z).
    if (isConsentField(label) || /\b(hereby\s+)?certify\b|\btrue and accurate\b|\backnowledge that providing false/i.test(label)) {
      if (typeof isRequiredField === "function" && isRequiredField(element, element)) return true;
      // Some forms never mark the privacy acknowledgement required and instead keep Submit
      // disabled until it is ticked (Playrix), so requiring a marker leaves an unsubmittable
      // form. Ticking a plain privacy/terms acknowledgement is safe here; optional retention
      // and marketing opt-ins already returned false at the top of this function.
      return /\bprivacy (notice|policy|statement)\b|\bterms (and conditions|of (use|service))\b|\bdata (will be|is|are) process/i.test(
        String(label || "")
      );
    }
    if (isRadio) return false;
    // Required lone boxes (Phenom marketing * + privacy + certify) — same Workday-style
    // "required acknowledgement, tick it" rule. Optional newsletter boxes stay untouched.
    return typeof isRequiredField === "function" && isRequiredField(element, element);
  }

  async function checkSmartRecruitersConsentBox() {
    // Live capture jobs-smartrecruiters-com-20261130T162618Z: oc-checkbox[data-test=consent-box]
    // wraps <spl-checkbox id=noPolicy value="false" class=ng-invalid>. Older code clicked the
    // oc host / set the shadow input .checked and treated that as success — Angular never got
    // value="true", Submit still showed the required consent error, and Auto Fill falsely
    // reported consent filled. Commit = spl value="true" AND ng-invalid cleared.
    const nodes = [
      ...((typeof querySelectorAllDeep === "function" &&
        querySelectorAllDeep(
          '[data-test="consent-box"], oc-checkbox[data-test="consent-box"], spl-checkbox#noPolicy, #noPolicy'
        )) ||
        []),
      ...document.querySelectorAll(
        '[data-test="consent-box"], oc-checkbox[data-test="consent-box"], spl-checkbox#noPolicy, input#noPolicy'
      ),
    ];
    let ocHost = null;
    let spl = null;
    for (const n of nodes) {
      if (!n) continue;
      if (!ocHost && n.matches && n.matches('[data-test="consent-box"], oc-checkbox')) ocHost = n;
      if (!spl && n.tagName === "SPL-CHECKBOX") spl = n;
      if (!spl && n.closest) {
        const s = n.closest("spl-checkbox");
        if (s) spl = s;
      }
    }
    if (!spl && ocHost && ocHost.querySelector) spl = ocHost.querySelector("spl-checkbox");
    if (!spl && !ocHost) return false;
    if (!spl) spl = ocHost;

    const labelNode =
      (ocHost &&
        ocHost.querySelector &&
        ocHost.querySelector('[data-test="consent-text"], [data-test="checkbox-label"]')) ||
      ocHost ||
      spl;
    const labelText =
      ((labelNode && labelNode.textContent) || "").replace(/\s+/g, " ").trim() || "privacy notice consent";

    function shadowInput(root) {
      if (!root) return null;
      if (root.shadowRoot) {
        const inn = root.shadowRoot.querySelector('input[type="checkbox"]');
        if (inn) return inn;
      }
      if (root.querySelector) {
        const inn = root.querySelector('input[type="checkbox"]');
        if (inn) return inn;
      }
      return null;
    }

    function consentCommitted() {
      const input = shadowInput(spl) || shadowInput(ocHost);
      const valueTrue =
        (spl && spl.getAttribute && spl.getAttribute("value") === "true") ||
        (ocHost && ocHost.getAttribute && ocHost.getAttribute("value") === "true");
      const invalid =
        (spl && spl.classList && spl.classList.contains("ng-invalid")) ||
        (ocHost && ocHost.classList && ocHost.classList.contains("ng-invalid")) ||
        (spl && spl.closest && spl.closest(".ng-invalid"));
      // Native .checked alone is NOT enough (20261130T162618Z false positive).
      return Boolean(valueTrue && !invalid && input && input.checked);
    }

    if (consentCommitted()) return true;

    async function clickSeq(el) {
      if (!el) return;
      try {
        el.scrollIntoView({ block: "center", inline: "nearest" });
      } catch {
        /* ignore */
      }
      simulateClick(el);
      try {
        el.click();
      } catch {
        /* ignore */
      }
    }

    for (let attempt = 0; attempt < 4 && !consentCommitted(); attempt++) {
      const input = shadowInput(spl) || shadowInput(ocHost);
      const wrapper =
        (spl && spl.shadowRoot && spl.shadowRoot.querySelector(".c-spl-checkbox-wrapper, .c-spl-checkbox")) ||
        null;
      const shadowLabel =
        (spl && spl.shadowRoot && spl.shadowRoot.querySelector("label[for], label")) || null;
      const lightLabel =
        (ocHost && ocHost.querySelector && ocHost.querySelector('[data-test="consent-text"], [data-test="checkbox-label"]')) ||
        null;

      await clickSeq(lightLabel);
      await clickSeq(shadowLabel);
      await clickSeq(wrapper);
      await clickSeq(input);
      await clickSeq(spl);
      await clickSeq(ocHost);

      if (input && typeof nativeSetChecked === "function") {
        nativeSetChecked(input, true);
      }
      if (spl) {
        try {
          spl.setAttribute("value", "true");
        } catch {
          /* ignore */
        }
        try {
          spl.value = true;
        } catch {
          /* ignore */
        }
        try {
          spl.dispatchEvent(new Event("input", { bubbles: true }));
          spl.dispatchEvent(new Event("change", { bubbles: true }));
        } catch {
          /* ignore */
        }
      }
      if (ocHost && ocHost !== spl) {
        try {
          ocHost.dispatchEvent(new Event("input", { bubbles: true }));
          ocHost.dispatchEvent(new Event("change", { bubbles: true }));
        } catch {
          /* ignore */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 180 + attempt * 80));
    }

    // Last resort: CDP trusted click (same path Bamboo Fabric needs). Synthetic clicks often
    // flip the shadow input without Angular's formControl updating value/ng-invalid.
    if (!consentCommitted() && typeof trustedClick === "function") {
      const trustTarget =
        (spl &&
          spl.shadowRoot &&
          spl.shadowRoot.querySelector(".c-spl-checkbox-wrapper, input.c-spl-checkbox__input, input[type='checkbox']")) ||
        (ocHost &&
          ocHost.querySelector &&
          ocHost.querySelector('[data-test="consent-text"], [data-test="checkbox-label"]')) ||
        spl ||
        ocHost;
      console.info("[Auto Fill] consent SR trying trustedClick on privacy checkbox");
      await trustedClick(trustTarget);
      await new Promise((resolve) => setTimeout(resolve, 280));
    }

    const ok = consentCommitted();
    console.info(
      `[Auto Fill] consent SR privacy checkbox -> ${ok ? "yes" : "FAILED"} ("${labelText.slice(0, 60)}") value=${
        (spl && spl.getAttribute && spl.getAttribute("value")) || "?"
      } invalid=${Boolean(
        (spl && spl.classList && spl.classList.contains("ng-invalid")) ||
          (ocHost && ocHost.classList && ocHost.classList.contains("ng-invalid"))
      )}`
    );
    return ok;
  }

  // ---- MATCH: structured profile fields ----
  // Picks the most recent job out of profile.experience for "current company"/"headline"
  // lookups below — prefers an entry with no end date or an explicit "Present"/"Current" end
  // date (a genuinely still-ongoing role) over just assuming index 0 is newest, since that
  // ordering isn't guaranteed by the schema itself.
  function currentExperience(p) {
    const exp = p.experience || [];
    return exp.find((e) => !e.end_date || /present|current/i.test(e.end_date)) || exp[0] || null;
  }

  // Workday splits phone into a separate "Country Phone Code" picker plus a plain "Phone
  // Number" field that wants ONLY the local digits — confirmed live, filling that second field
  // with the profile's full "+48694542078" duplicates the "+48" the other field already
  // carries. Reads the calling code straight off whatever Workday's own country-code field is
  // already showing ("1 item selected, Poland (+48)") rather than guessing how many leading
  // digits of the stored number are the country code, since that's genuinely ambiguous from the
  // digit string alone (some calling codes are 1 digit, some 2, some 3).
  function findCountryCallingCode() {
    for (const sel of document.querySelectorAll("select")) {
      const ac = (sel.getAttribute("autocomplete") || "").toLowerCase();
      const id = sel.id || "";
      if (ac !== "tel-country-code" && !/countryPhoneCode|country-phone-code/i.test(id)) continue;
      const opt = sel.selectedOptions && sel.selectedOptions[0];
      const m = opt && (opt.textContent || "").match(/\+\d{1,4}/);
      if (m) return m[0];
    }
    for (const el of document.querySelectorAll(
      '[data-automation-id="promptAriaInstruction"], [data-automation-id="selectedItem"], [data-automation-id="promptOption"]'
    )) {
      const m = cleanedText(el).match(/\+\d{1,4}/);
      if (m) return m[0];
    }
    // Zoho Recruit <crux-phone-component>: selected dial code is shown as "(+40)" on
    // `.flag-drop-code` (and often also in its aria-label "Mobile : Romania (+40)").
    for (const el of document.querySelectorAll(
      '[lt-prop-user-value="dial_code"] .flag-drop-code, crux-phone-component .flag-drop-code'
    )) {
      const fromText = cleanedText(el).match(/\+\d{1,4}/);
      if (fromText) return fromText[0];
      const fromAria = ((el.getAttribute && el.getAttribute("aria-label")) || "").match(/\+\d{1,4}/);
      if (fromAria) return fromAria[0];
    }
    return null;
  }
  function hasSeparateCountryCodeField() {
    if (
      [...document.querySelectorAll("label")].some((l) =>
        /country.{0,15}code|dial(ing)?\s*code|calling\s*code/i.test(cleanedText(l))
      )
    ) {
      return true;
    }
    // Zoho Recruit: dial-code picker is a <lyte-dropdown lt-prop-user-value="dial_code">
    // sibling of the number input — no <label> text that matches the Workday-style patterns
    // above. Confirmed live on manningglobal.zohorecruit.eu (Mobile field).
    if (document.querySelector('[lt-prop-user-value="dial_code"], crux-phone-component')) return true;
    // Greenhouse remix: Country dial combobox (#country in .select-shell) sits beside
    // intl-tel-input — confirmed live lokainc 20260813T112331Z. Without this, setPhoneValue's
    // DOM fallback still opened the 240-country iti flag list even after Country was already set.
    if (
      /greenhouse\.io$/i.test(location.hostname || "") &&
      document.querySelector("input#country[role='combobox'], .select-shell #country") &&
      document.querySelector(".iti__tel-input, .iti")
    ) {
      return true;
    }
    return false;
  }

  // Workday "Voivodeship / Province" / State listbox — candidates to try against option text.
  // myhrabc 20261201T191135Z + sonoco 20261201T191207Z left "Select One" as already-set.
  function resolveProvinceFillCandidates(p) {
    const c = (p && p.contact) || {};
    const out = [];
    const push = (v) => {
      const t = String(v || "")
        .replace(/\s+/g, " ")
        .trim();
      if (!t || out.some((x) => x.toLowerCase() === t.toLowerCase())) return;
      out.push(t);
    };
    push(c.state);
    // "Warsaw, Masovian Voivodeship, Poland" / "Warsaw, Mazowieckie, Poland"
    const loc = String(c.location || "").trim();
    if (loc && loc.includes(",")) {
      const parts = loc.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) push(parts[1]);
      if (parts.length >= 3) push(parts[parts.length - 2]);
    }
    const city = String(c.city || "").toLowerCase().trim();
    const country = String(c.country || "").toLowerCase().trim();
    if ((/poland|polska/.test(country) || /warsaw|warszawa/.test(city)) && /warsaw|warszawa/.test(city || loc.toLowerCase())) {
      for (const alias of [
        "Mazowieckie",
        "Masovian",
        "Masovia",
        "Mazovia",
        "Masovian Voivodeship",
        "Mazowieckie Voivodeship",
        "woj. mazowieckie",
      ]) {
        push(alias);
      }
    }
    return out;
  }

  function isProvinceRegionLabel(text) {
    const t = String(text || "").trim();
    return /^(state|province|region|county|voivodeship)(\s*\/\s*(state|province|region|county|voivodeship))?\s*$/i.test(
      t
    );
  }

  const STRUCTURED_PATTERNS = [
    { re: /^(retype\s+)?e-?mail(\s*address)?\s*$/i, get: (p) => p.contact.email },
    // Negative lookahead excludes "Country Phone Code"/"Phone Device Type"/"Phone Extension" -
    // confirmed live, the plain `phone|mobile|telephone` match swallowed "Country Phone Code"
    // too and typed the full phone number into what's actually a country-code picker.
    // Bare `\bmobile\b` removed — Cloudbeds Greenhouse 20260813T085822Z matched "Hands-on
    // experience with modern mobile or frontend…" and filled +48573503853 into a Yes/No skill
    // dropdown (~7s of failed tiers). Keep "mobile phone" / "mobile number" / "cell phone".
    {
      re: /^(?!.*\b(code|type|extension|device)\b).*\b(phone|telephone|mobile\s*(phone|number)|cell\s*phone)\b/i,
      get: (p, element) => {
        const phone = p.contact.phone || "";
        if (!phone) return phone;
        // Zoho Recruit's <crux-phone-component> splits dial-code + local number; setPhoneValue
        // drives both from the full "+CC..." string against the widget's own country list.
        // Passing the already-stripped local digits would leave a wrong pre-selected dial
        // code (e.g. Romania +40 on a Polish +48 profile) untouched. Confirmed live on
        // manningglobal.zohorecruit.eu.
        if (document.querySelector("crux-phone-component, [lt-prop-user-value='dial_code']")) return phone;
        if (element && element.closest && element.closest('[data-component="pf-phone-number"]')) return phone;
        // intl-tel-input (`.iti`, e.g. Greenhouse's own "Phone" field) auto-derives its own
        // embedded country flag by parsing the FULL "+CC…" string itself via setPhoneValue's
        // iti.setNumber() call — stripping the code away here first would leave it with no way
        // to detect the country at all, defaulting to whatever it initializes with instead of
        // the real one. Only Workday-style plain inputs (no auto-parsing of their own) actually
        // want the pre-stripped local digits handed to them directly.
        if (element && element.closest && element.closest(".iti, [class*='PhoneInput']")) return phone;
        if (!hasSeparateCountryCodeField()) return phone;
        const code = findCountryCallingCode();
        return code && phone.startsWith(code) ? phone.slice(code.length).trim() : phone;
      },
    },
    // Only fields whose SUBJECT is a LinkedIn profile/URL — not questions that merely mention
    // LinkedIn as an example source (apaleo GH 20260813T100213Z: "How did you hear… LinkedIn,
    // or other sources" got the profile URL).
    { re: /linkedin\s*(profile|url|link|address)|^(linked\s*in|linkedin)\s*$/i, get: (p) => p.contact.linkedin },
    {
      re: /github\s*(user\s*name|username|handle|profile|url|link)|please (enter|add) your github|^github\s*$/i,
      get: (p, _el, fieldLabel) =>
        (typeof githubValueFromProfile === "function" && githubValueFromProfile(p, fieldLabel)) || null,
    },
    // Must be a field ASKING for a website/portfolio, not a sentence that names one as an
    // example source. Confirmed live apaleo 20260813T124048Z: "How did you hear… (e.g., Apaleo
    // website, WeAreDevelopers, LinkedIn…)" matched /website/ and filled the profile URL.
    // Website ≠ LinkedIn — never fall back to LinkedIn, and never use a website value that
    // is itself a LinkedIn URL (Stefan profile had website=linkedin on Redcare SR).
    {
      re: /^(personal\s+)?website(\s*(url|link))?$|\bpersonal\s+website\b|^(online\s+)?portfolio(\s*(url|link|website))?$/i,
      get: (p) => {
        const w = String((p.contact && p.contact.website) || "").trim();
        if (w && !/linkedin\.com/i.test(w)) return w;
        // No website on the profile: a GitHub profile is the candidate's own public page and
        // the honest answer here — LinkedIn still stays off website fields (finding 132).
        // jobs-ashbyhq-com-20260814T075709Z left "Website URL" in "need your input".
        return (
          (typeof githubValueFromProfile === "function" && githubValueFromProfile(p, "url")) || null
        );
      },
    },
    {
      re: /^links?\b/i,
      get: (p) => [p.contact.linkedin, p.contact.website].filter(Boolean).join(", ") || null,
    },
    // Split out from a single combined "city|location|address" -> location pattern after a
    // real form asked for "Address" and "City" as two separate fields, both of which got
    // filled with the same value ("Warsaw") since both matched the one combined pattern.
    // Order matters here: more specific patterns are checked first, since a broader one
    // (e.g. "location") would otherwise swallow a field a later, narrower pattern should
    // have matched instead.
    { re: /postal\s*code|zip\s*code|\bzip\b|\bpostcode\b|\bpost\s*code\b/i, get: (p) => p.contact.postal_code },
    // "Home Address" / "Address Line 1" — not "Home Address Line 2" (UKG apply-ukg-com-20261201T174339Z
    // left line 1 for GPT and stuffed the street into line 2 via a learned QA).
    {
      re: /^(home\s+)?address(?:\s*line\s*1)?$|^street\b|address\s*line\s*1\b/i,
      get: (p) => p.contact.street_address,
    },
    // Broadened beyond a bare leading "City" after a real Greenhouse form's "Enter your current
    // location city" fell through unmatched - "city" is the LAST word, not the first, in that
    // phrasing, so the anchored-to-start pattern never matched it even though it's asking for
    // exactly the same profile fact.
    { re: /^city\b|\bcity\s*$|^town\b|\btown\s*$/i, get: (p) => p.contact.city },
    // ContactInfo.state was originally left out of structured matching entirely - some "State"
    // questions carry form-specific conditions a profile value can't know about (e.g. "select
    // N/A unless you live in the US or Australia"). Reported live: BambooHR's plain "Province"
    // field (a real text input, no dropdown/cascading logic at all) was left unmatched as a
    // direct result, meaning it either needed manual input or risked an UNGROUNDED AI guess via
    // generation - a worse outcome than just using the real profile value for the common case.
    // Requires the WHOLE (normalized) label to be just "State"/"Province" and nothing else - an
    // earlier version anchored only to the start (`^(state|province)\b`), which a synthetic test
    // caught matching "State (select N/A unless you live in the US or Australia)" too, since
    // that label genuinely starts with "State" - exactly the conditional-wording risk this was
    // supposed to avoid. Requiring the ENTIRE label correctly excludes any trailing qualifier
    // text, falling through to the old safe behavior (QA bank / manual) for those.
    {
      re: /^(state|province|region|county|voivodeship)(\s*\/\s*(state|province|region|county|voivodeship))?\s*$/i,
      // Prefer contact.state; also region from location / Warsaw→Mazowieckie aliases
      // (myhrabc Workday "Voivodeship / Province" stayed Select One — 20261201T191135Z).
      get: (p) => resolveProvinceFillCandidates(p)[0] || null,
    },
    // Excludes "Country Phone Code" - confirmed live, that field starts with "Country" too and,
    // once excluded from the phone pattern above, would otherwise fall through and get filled
    // with "Poland" (the residence country) instead of being left for the dial-code picker.
    { re: /^country\b(?!.*\b(phone|code|dial)\b)/i, get: (p) => p.contact.country },
    { re: /country of residence|current country of residence/i, get: (p) => p.contact.country },
    { re: /what country are you currently based|country you(?:'re| are) currently based in/i, get: (p) => p.contact.country },
    // Country-of-work wording (Ashby et al.) — any "country … work/job/role" ask maps to
    // contact.country, not a city Places query (jobs-ashbyhq-com-20261210T053537Z).
    {
      re: /\bcountry\b.{0,60}\b(work|working|job|role|employ)/i,
      get: (p) => (p.contact && p.contact.country) || null,
    },
    // "Where are you currently based?" (Ashby Pennylane et al.) is usually a COUNTRY list —
    // prefer country over free-text location/city. Confirmed jobs-ashbyhq-com-20260921T175058Z:
    // contact.location/city "Warsaw" burned ~3 min of Places pacing before "Poland" stuck.
    {
      re: /where.*(you|currently).*(located|based)/i,
      get: (p) => (p.contact && (p.contact.country || p.contact.location || p.contact.city)) || null,
    },
    // Broadened beyond a bare leading "Location" after a Recruitee form's "Where are you
    // currently located? (City, country)" fell through to generation and got answered with the
    // candidate's own tech stack instead (a small local model, given a job description that
    // heavily repeats React/TypeScript/etc., producing a wrong, off-topic non-sequitur for a
    // plain personal-info question) - the same "broaden structured coverage so generation is
    // never even reached" fix as the Workday alias above, not a smarter/costlier check on
    // whatever the model happens to generate.
    { re: /^location\b|current(ly)?\s+located/i, get: (p) => p.contact.location },
    // "Given Name(s)"/"Family Name" are Workday's own terms for first/last name - confirmed
    // live, without these aliases neither pattern matched, so the field fell through to Ollama
    // generation, which returned "Polish" (the candidate's nationality, from the QA bank) for
    // "Family Name" instead of the actual surname - a small local model has no way to reliably
    // resolve a vaguely-worded label a plain profile lookup answers correctly and for free.
    // One input asking for both halves wants the whole name: Playrix labels its single name
    // field "Last and first name*", which matched neither the first- nor the last-name pattern,
    // so the applicant was asked for it (playrix-com-20260815T072339Z).
    {
      re: /^(first|last)\s+and\s+(last|first)\s*names?\b|\bname\s*\(\s*(first and last|last and first)\s*\)/i,
      get: (p) => p.contact.name,
    },
    { re: /^first\s*name|^given\s*name|\bname\s*-\s*first\b|^first$/i, get: (p) => (p.contact.name || "").split(" ")[0] || "" },
    { re: /^preferred(\s+first)?\s*name$/i, get: (p) => (p.contact.name || "").split(" ")[0] || "" },
    { re: /^last\s*name|^family\s*name|^surname\b|\bname\s*-\s*last\b|^last$/i, get: (p) => (p.contact.name || "").split(" ").slice(1).join(" ") },
    // Greenhouse Oportun-style: "Please add your Legal Name (first and middle)…" / Legal Last Name /
    // preferred name — none of the anchored first/last patterns match these long labels.
    // Do NOT match Workday's optional "I have a preferred name" checkbox
    // (leidos/palo/entrust/myhrabc/sonoco 20261201T191xxxZ) — that was filled with "Antoni".
    {
      re: /^(?!.*\bi have a preferred name\b).*(?:\blegal\s+name\b|\blegal\s+first\b|\bpreferred\s+(first\s+)?name\b|\bname in use\b)/i,
      get: (p) => {
        const parts = String(p.contact.name || "").trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return null;
        // Legal/preferred "first and middle" → everything except the last token.
        return parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
      },
    },
    {
      re: /\blegal\s+last\s*name\b|\bpreferred\s+last\s*name\b|\bpaternal\s+surname\b/i,
      get: (p) => {
        const parts = String(p.contact.name || "").trim().split(/\s+/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : null;
      },
    },
    // Excludes referral/nomination-context questions - confirmed live, a real Greenhouse form's
    // "Enter the full name of our employee who suggested this job opportunity" (explicitly
    // described as "Only if the job opportunity was suggested to you by one of our employees")
    // was wrongly filled with the APPLICANT'S OWN name via this pattern, since "full name"
    // appears in the sentence regardless of whose name is actually being asked for - a real,
    // actively wrong answer (implying self-referral / corrupting the referrer field), not just
    // a missed field.
    { re: /^(?!.*\b(referr\w*|recommend\w*|suggest\w*|nominat\w*)\b).*\bfull\s*name\b|^name$/i, get: (p) => p.contact.name },
    { re: /^typed\s*signature\b/i, get: (p) => p.contact.name },
    // "Current company" / "Headline" are plain lookups into the most recent experience entry,
    // not something to hand to Ollama — confirmed live, generation answered these with a full
    // sentence ("I am currently working at X where...") when the form wanted just "X", since a
    // free-text prompt has no way to know a field wants one word instead of a paragraph. Direct
    // profile lookup is also instant and free, unlike a generation call.
    {
      re: /current\s*(company|employer)|^employer$/i,
      get: (p) => (currentExperience(p) || {}).company || null,
    },
    {
      re: /headline|current\s*(job\s*)?title|current\s*position/i,
      get: (p) => {
        const e = currentExperience(p);
        return e ? `${e.title} at ${e.company}` : null;
      },
    },
    { re: /^summary\b/i, get: (p) => p.summary || "" },
  ];

  // Returns whether `label` matches a structured category at all (email/phone/name/...) as
  // well as the profile's value for it. A label matching the category but with no profile
  // value (e.g. no phone on file) must never fall through to generation — a missing factual
  // detail should be asked for, not invented, same as a missing resume fact.
  function isPhoneDialCodePicker(element) {
    if (!element) return false;
    if (element.closest && element.closest(".phone-input__country")) return true;
    // Oracle HCM Candidate Experience: dial-code cx-select sits in `.phone-row__prefix` with
    // id `country-codes-dropdownphoneNumber` but inherits the group label "Phone Number" —
    // confirmed live fa-euwp-saasfaprod1…oraclecloud.com 20260812T182256Z: Auto Fill tried the
    // full E.164 number as a combobox pick and discovery found 0 options for ~10s.
    if (element.id && /^country-codes-dropdown/i.test(element.id)) return true;
    // Phenom (careers.adobe.com 20260813T100512Z): native <select id="phoneWidget.countryPhoneCode"
    // autocomplete="tel-country-code"> labeled "Country Phone Code" — not Greenhouse/Oracle
    // combobox chrome, so the widget checks above never fired and the required dial-code
    // select stayed on "Please Select".
    if (element.id && /countryPhoneCode|country-phone-code|phone-country-code/i.test(element.id)) return true;
    const testId = (element.getAttribute && element.getAttribute("data-test-id")) || "";
    const wrapTestId =
      (element.closest &&
        element.closest("[data-test-id]") &&
        element.closest("[data-test-id]").getAttribute("data-test-id")) ||
      "";
    // UKG (apply.ukg.com): dial picker inherits legend "Phone" but aria-label/placeholder are
    // "Country code" / "Select country code" (apply-ukg-com-20261201T174339Z).
    if (/phone-country-code|country-code|countryPhoneCode/i.test(`${testId} ${wrapTestId}`)) return true;
    const autocomplete = (element.getAttribute && element.getAttribute("autocomplete")) || "";
    if (/^tel-country-code$/i.test(autocomplete)) return true;
    // Greenhouse remix job-boards: bare "Country" combobox id=country next to iti phone
    // (lokainc 20260813T112331Z) — not wrapped in .phone-input__country.
    if (
      element.id === "country" &&
      /greenhouse\.io$/i.test(location.hostname || "") &&
      document.querySelector(".iti__tel-input, .iti")
    ) {
      return true;
    }
    if (element.closest && element.closest(".phone-row__prefix, .cx-select-container")) {
      const hint =
        (element.getAttribute("aria-label") || "") +
        " " +
        ((element.closest(".cx-select-container") &&
          element.closest(".cx-select-container").querySelector(".input-field__label") &&
          element.closest(".cx-select-container").querySelector(".input-field__label").textContent) ||
          "");
      if (/country\s*code|dial\s*code|calling\s*code/i.test(hint)) return true;
    }
    const own =
      (typeof resolveOwnLabel === "function" && normalizeLabel(resolveOwnLabel(element) || "")) || "";
    const aria = (element.getAttribute && element.getAttribute("aria-label")) || "";
    const ph = element.placeholder || "";
    const hints = `${own} ${aria} ${ph}`;
    if (/country\s*(phone\s*)?code|phone\s*country\s*code|dial(ing)?\s*code|calling\s*code|select country code/i.test(hints)) {
      return true;
    }
    return false;
  }

  function matchStructuredField(label, element) {
    const hearAbout =
      (typeof detectCategory === "function" && detectCategory(label) === "hear_about") ||
      /\b(how|where) did you (?:first |initially |originally |ever )?hear\b|\bwhere you found the job\b|\bfound the job posting\b/i.test(label || "");
    for (const { re, get } of STRUCTURED_PATTERNS) {
      if (re.test(label)) {
        // Greenhouse phone widget: bare "Country" is the dial-code picker, not residence.
        if (/^country\b/i.test(label) && isPhoneDialCodePicker(element)) continue;
        const value = get(profile, element, label);
        if (hearAbout && value && (/^https?:\/\//i.test(String(value)) || /linkedin\.com\/in\//i.test(String(value)))) {
          continue;
        }
        // GitHub is structured only when the profile actually has a handle/URL. A null
        // match used to set isStructuredCategory and block GPT (Redcare SR screening
        // "Please add your GitHub link" → need your input).
        if (!value && /github/i.test(label || "")) continue;
        return { isStructuredCategory: true, value: value || null };
      }
    }
    // Canonical key fallback for labels STRUCTURED_PATTERNS missed
    // (e.g. "street name", "what country do you currently reside").
    if (typeof canonicalFieldKey === "function" && typeof profileValueForCanonicalKey === "function") {
      const key = canonicalFieldKey(label);
      if (key && !(key === "country" && isPhoneDialCodePicker(element))) {
        let value = profileValueForCanonicalKey(profile, key);
        if (key === "phone" && value && element) {
          // Reuse phone stripping rules from the dedicated phone STRUCTURED pattern when possible.
          const phonePat = STRUCTURED_PATTERNS.find((p) => /phone\|telephone/.test(String(p.re)));
          if (phonePat) value = phonePat.get(profile, element, label) || value;
        }
        if (hearAbout && value && (/^https?:\/\//i.test(String(value)) || /linkedin\.com\/in\//i.test(String(value)))) {
          value = null;
        }
        if (value) return { isStructuredCategory: true, value };
        if (key === "github" || key === "cover_letter") {
          // No GitHub handle / no cover-letter text on the profile — leave for side-panel
          // cover letter field or GPT. Marking empty cover_letter structured blocked
          // canGenerate (apply-workable-com-20261130T164815Z: detected, never filled).
        } else if (key !== "phone") {
          // Known personal-info category with empty profile: still mark structured so we
          // don't burn GPT on "City" when the profile simply has no city yet.
          return { isStructuredCategory: true, value: null };
        }
      }
    }
    // PeopleForce pf-phone-number: visible tel id uses brackets (`career_application_form[phone_numbers][]`)
    // so label[for=id] never links — resolveOwnLabel usually recovers "Phone numbers", but when it
    // doesn't (Vue mount timing), still treat any input inside the widget as the profile phone.
    if (element && element.closest && element.closest('[data-component="pf-phone-number"]')) {
      const phone = (profile.contact && profile.contact.phone) || "";
      if (phone) return { isStructuredCategory: true, value: phone };
    }
    return { isStructuredCategory: false, value: null };
  }

  // A handful of application-boilerplate questions recur on nearly every ATS but with the
  // company's own name filled into an otherwise-identical template — "Have you ever been
  // employed by New Relic?" vs. a generic stored answer for "Have you ever worked at this
  // company before?" share almost no literal words (employed≠worked, New Relic≠company), so
  // plain word-overlap can never bridge them. Matched by category via regex instead, same
  // idea as STRUCTURED_PATTERNS but for QA-bank lookups.
  const CATEGORY_PATTERNS = [
    // Employment-at-this-company only — requires at/for/here/employed-by, NOT "worked with"
    // (tech/tool) or bare "worked on". Confirmed live: "Have you worked with AI?" must not
    // reuse a saved "worked at this company → No".
    {
      key: "worked_here_before",
      re: /(?:have you|did you).{0,50}(?:worked\s+(?:at|for|here)\b|been\s+employed\b)|(?:previously|prior).{0,20}(?:employed|worked)\s+(?:at|for|by|here)\b|\bemployed\s+by\b/i,
    },
    { key: "currently_employed_here", re: /(are you )?currently (working|employed)\b/i },
    {
      key: "familiar_with_employer",
      re: /familiar with .{0,80}before (seeing|applying)|heard of (us|this (company|employer)|the company) before/i,
    },
    // "Eligible to work" confirmed live as a real wording variant (Globalization Partners'
    // Greenhouse form: "Are you currently eligible to work in the country where this role is
    // posted without visa sponsorship?") that "authorized to work" alone didn't catch, meaning
    // a saved answer for the same underlying question never got reused via category match.
    // ABB Workday 20260813T185959Z: "Are you legally entitled to work…" — bare "right to work"
    // also matched the conditional "If yes… describes your right to work" status picklist, so
    // keep entitled/authorized wording and drop the bare phrase (status field has its own pick).
    {
      key: "authorized_to_work",
      re: /authori[sz]ed to work|legally authorised to work|legally entitled to work|\bentitled to work\b|(?:have|do) you.{0,40}right to work|right to work in (?:this|the)/i,
    },
    { key: "eligible_to_work", re: /eligible to work/i },
    { key: "requires_sponsorship", re: /(require|need|will).{0,25}(sponsorship|visa)/i },
    {
      key: "salary_expectations",
      re: /\bsalary\b|\bcompensation\b|\bremuneration\b|\b(?:pay|rate)\b.{0,20}\bexpect|\bmonthly\s*rate\b|\bdesired\s+(?:net|pay)\b|\bexpected\s+(?:pay|salary)\b/i,
    },
    // Broadened beyond "related to anyone|relative…(at|with|of)" — confirmed live Oportun:
    // "Do you have any relatives employed by Oportun or Digit?" never category-matched, so it
    // stayed in "need your input" instead of reusing the default No.
    {
      key: "related_to_employee",
      re: /\brelatives?\b|\brelated to anyone\b|\bfamilial\b|\bfamily\b.{0,40}(?:employ|work|at|with|member|\bin\b)|\bknow anyone\b.{0,30}(?:work|employ)|\brelationship\b.{0,40}(?:family|relative|employ|within|at)|personal or familial relationships/i,
    },
    // Pinpoint HQ boolean: "Have you been referred to this role?" — default No like relatives.
    // Confirmed live newfireglobal.pinpointhq.com 20260812T161501Z.
    {
      key: "employee_referral",
      re: /been referred|referred (you )?(for|to) (this|the) role|employee (or contractor )?from the company referred|employee referral/i,
    },
    // Screening: "Have you ever lived in the US/Canada for more than 6 months…"
    { key: "lived_abroad", re: /have you (ever )?lived in\b|lived in .{0,40}for more than/i },
    {
      key: "notice_period",
      re: /\bnotice period\b|how much notice|notice would you need|when can you start|earliest (start|availability)|\bavailable from\b|\bavailable to start\b|\bstart date\b|^date available$|\bdate available\b/i,
    },
    { key: "b2b_contract", re: /\bb2b\b.*\b(model|contract|arrangement)\b|\bb2b\s+or\s+b2c\b|\bcontract\s*type\b/i },
    { key: "nationality", re: /\bnationality\b/i },
    {
      key: "english_proficiency",
      re: /\benglish\b.*\b(level|proficiency|fluency|language)\b|\bfluency in english\b|\bdo you have english\b/i,
    },
    {
      key: "polish_proficiency",
      re: /\bpolish\b.*\b(level|proficiency|fluency|language)\b|\bproficiency in polish\b/i,
    },
    {
      key: "years_experience",
      re: /\bhow many years\b.*\bexperience\b|\byears of experience\b.*\b(field|role|have)\b/i,
    },
    {
      key: "hear_about",
      // "How did you FIRST hear about SurveyMonkey?" (jobs-ashbyhq-com-20260814T075709Z): the
      // adverb between "you" and "hear" broke the match, so no hear-about handling ran at all
      // and the Ashby source combobox landed in "need your input".
      re: /\b(where|how) did you (?:first|initially|originally|ever)?\s*(hear|find out|learn)\b|\bhow did you (?:find|discover) (?:us|about|this|our)\b|\breferral source\b|\bapplication source\b|\bfirst find out about this (job|role|position)\b/i,
    },
    {
      key: "reasonable_accommodation",
      re: /\baccommodat|reasonable (support|adjustments)\b/i,
    },
    { key: "relocation", re: /\brelocat|willing to (move|relocate)/i },
    { key: "gender", re: /\bgender\b/i },
    { key: "hispanic_latino", re: /\bhispanic\b|\blatino\b/i },
    { key: "veteran_status", re: /veteran self-ident|\bveteran status\b|protected veteran|are you (a |an )?(protected )?veteran\b/i },
    { key: "disability_status", re: /\bdisabilit/i },
    { key: "race_ethnicity", re: /\brace\b|\bethnicity\b/i },
    { key: "skill_experience", re: /\bexperience\s+(?:working\s+)?with\b|\b(?:do you have|have you)\s+(?:professional\s+)?experience\s+with\b|\bexperience\s+(?:owning|including|building|in|using)\b|\bhands-?on experience\b/i },
  ];
  function detectCategory(text) {
    for (const { key, re } of CATEGORY_PATTERNS) {
      if (re.test(text)) return key;
    }
    return null;
  }

  // Optional EEO / equality-monitoring widgets (Gender, Ethnicity, Sexuality, …) must not be
  // opened even when the QA bank has an answer — confirmed live careers-pod-point-com-
  // 20260813T181131Z: optional Gender/Ethnicity each burned open/discovery/GPT while required
  // Right to Work was skipped. Required Disability Confident stays fillable via isRequiredField.
  function shouldSkipOptionalDemographic(label, element, host) {
    // Voluntary self-identification block ("You are requested (not required) to complete the
    // personal data below"). Checked BEFORE the required gate on purpose: Breezy's EEO radios
    // are Angular `ng-required="!eeoc.gender"`, so while unanswered they carry a real
    // `required` attribute and read as required — which is how Auto Fill came to tick White /
    // Male / "I IDENTIFY AS … PROTECTED VETERAN" on skyspecs-breezy-hr-20260814T111134Z.
    if (element && element.closest && element.closest('[data-section="eeoc"], .eeoc-form-container')) {
      return true;
    }
    if (typeof isRequiredField === "function" && isRequiredField(element, host)) return false;
    const id = (element && element.id) || "";
    const name = (element && element.name) || "";
    if (/equality_monitoring/i.test(`${id} ${name}`)) return true;
    if (element && element.closest && element.closest("[id*='Equalitymonitoring']")) return true;
    // Lever voluntary EEO + diversity survey (jobs-lever-co-20260813T202607Z).
    if (/^eeo\[/i.test(name) || /^surveysResponses\[/i.test(name) || /^pronouns$/i.test(name)) return true;
    if (element && element.closest && element.closest("#candidatePronounsCheckboxes, [data-qa='candidatePronounsCheckboxes']")) {
      return true;
    }
    const cat = detectCategory(label || "");
    if (
      cat === "gender" ||
      cat === "race_ethnicity" ||
      cat === "hispanic_latino" ||
      cat === "veteran_status"
    ) {
      return true;
    }
    // Optional disability self-ID under EEO (not required Disability Confident screening).
    if (cat === "disability_status") return true;
    if (
      /\b(sexuality|sexual orientation|gender identity|religion or belief|age bracket|pronouns?)\b/i.test(
        label || ""
      ) ||
      /\bfluent in any of the following languages\b|\bidentify as lgbtq/i.test(label || "") ||
      /^(he\/him|she\/her|they\/them|prefer not to answer)$/i.test(String(label || "").trim())
    ) {
      return true;
    }
    return false;
  }

  // Salary / notice / available-from answers are form-specific (currency, monthly vs yearly,
  // days vs date). Never reuse the Q&A bank for them — GPT answers each field for that form,
  // and Learn never persists those values.
  function isFormSpecificCompField(label) {
    const cat = detectCategory(label);
    return cat === "salary_expectations" || cat === "notice_period";
  }

  function isPlausibleQaComboboxAnswer(label, answer) {
    const a = String(answer || "").trim();
    if (!a) return false;
    // Screen-reader / aria-live chrome accidentally learned as a "Salutation" answer —
    // confirmed live on Zoho Recruit: Auto Fill tried to pick
    // "One or more results available. Press Up or Down Arrow Keys…" as the Salutation value.
    if (/one or more results available|press (up or down|alt \+|enter to select)|resize the selection list/i.test(a)) {
      return false;
    }
    // Zoho "-None-" / generic empty picklist defaults are not answers — confirmed live:
    // optional Current Job Title QA-matched to "-None-" and still opened the dropdown twice.
    if (typeof isGenericSelectPlaceholder === "function" && isGenericSelectPlaceholder(a)) return false;
    if (/^-*\s*none\s*-*$/i.test(a)) return false;
    if (a.length > 120) return false;
    // Residence "Country" must never reuse a phone dial-code ("+48") learned from Greenhouse's
    // phone-input Country picker — confirmed live Oportun question_* Country ArrowDown thrash.
    if (/^country\b/i.test(String(label || "").trim()) && /^\+\d{1,4}$/.test(a)) return false;
    const cat = detectCategory(label);
    // "How did you hear" free-text must never reuse a profile LinkedIn URL.
    if (cat === "hear_about" && /^https?:\/\//i.test(a)) return false;
    if (cat === "authorized_to_work" || cat === "requires_sponsorship") {
      if (/^\+\d{1,4}$/.test(a) || /^\d+$/.test(a)) return false;
      // Pinpoint "Right to Work in the UK status" is a visa-status list, not Yes/No.
      // Confirmed live careers-pod-point-com-20260813T152008Z: QA "No" was a learned miss.
      if (/^(yes|no)$/i.test(a) && /right to work/i.test(String(label || ""))) return false;
    }
    if (cat === "nationality" && /^none$/i.test(a)) return false;
    if (cat === "disability_status" && /^\d+$/.test(a)) return false;
    // Workable locale switcher text is not an English proficiency answer
    // (apply.workable.com 20260813T101015Z: conversation level ← "English US (English US)").
    if (
      (cat === "english_proficiency" ||
        cat === "polish_proficiency" ||
        (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label))) &&
      typeof isUiLocaleAnswer === "function" &&
      isUiLocaleAnswer(a)
    ) {
      return false;
    }
    // Place-shaped QA answers are not language levels
    // (apply-workable-com-20261210T053550Z: "English Level" ← "Warsaw, Poland").
    if (
      (cat === "english_proficiency" ||
        cat === "polish_proficiency" ||
        (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label))) &&
      /,\s*[A-Za-z]/.test(a) &&
      !/\b(native|fluent|advanced|intermediate|basic|beginner|proficient|conversational|read|write|speak|level)\b/i.test(
        a
      )
    ) {
      return false;
    }
    // EEO / demographic Yes-No must never reuse a place name left in a combobox filter
    // (easyship GH 20260813T094934Z: Hispanic got QA "Warsaw" after the Places path typed it).
    if (cat === "hispanic_latino" && !/^(yes|no)\b|decline|prefer not|do not (wish|want)|not hispanic|not latino/i.test(a)) {
      return false;
    }
    if (
      (cat === "gender" || cat === "race_ethnicity" || cat === "veteran_status" || cat === "disability_status") &&
      /^[A-Z][a-z]+(?:\s*,\s*[A-Za-z].*)?$/.test(a) &&
      !/veteran|disabilit|decline|prefer not|white|asian|black|hispanic|latino|male|female|non-?binary/i.test(a)
    ) {
      return false;
    }
    // Never put a phone number into a non-phone combobox (Yes/No skill questions, etc.).
    if (/^\+?\d[\d\s().-]{6,}$/.test(a) && !/\b(phone|telephone|mobile\s*(phone|number)|cell)\b/i.test(String(label || ""))) {
      return false;
    }
    // Discharge date Month/Day/Year ≠ veteran status answer.
    if (
      /discharge\s+date|militaryDischargeDate/i.test(String(label || "")) &&
      /veteran|not applicable|^n\/?a$/i.test(a) &&
      !/\d{4}|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(a)
    ) {
      return false;
    }
    return true;
  }

  // "what"/"your" recur across nearly every boilerplate application question ("What is your
  // ___?"), so two genuinely unrelated questions phrased that way can share only these two
  // words and still clear the overlap bar below purely from sentence-template overlap, not
  // actual meaning - confirmed live, "What is your current location?" and "What is your salary
  // expectation...?" both got silently filled with a saved "What is your preferred messenger?
  // Please provide your ID/name" answer this way. Excluded explicitly since neither is filtered
  // by length alone (both 4 chars).

  const MATCH_QA_STOPWORDS = new Set(["what", "your"]);
  function matchQaBank(label, element) {
    if (isFormSpecificCompField(label)) return null;
    const normLabel = normalizeForMatch(label);
    if (normLabel === "country" && element && element.closest && element.closest(".phone-input__country")) {
      return null;
    }
    const labelWords = new Set(normLabel.split(" ").filter((w) => w.length > 2 && !MATCH_QA_STOPWORDS.has(w)));
    const labelCategory = detectCategory(label);
    let best = null;
    let bestScore = 0;
    for (const entry of qaBank) {
      // Never reuse salary/notice bank entries even if another label somehow category-matched.
      if (isFormSpecificCompField(entry.question)) continue;
      if (
        typeof isUiLocaleAnswer === "function" &&
        isUiLocaleAnswer(entry.answer) &&
        (labelCategory === "english_proficiency" ||
          labelCategory === "polish_proficiency" ||
          (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label)))
      ) {
        continue;
      }
      const normQuestion = normalizeForMatch(entry.question);
      // Exact match (after normalizing) always wins outright — this is what makes a
      // legitimately short label like "Country" matchable against a QA-bank entry also
      // titled "Country", without opening the door to it matching any longer question that
      // merely happens to mention the word "country" once (see the general path below).
      if (normLabel && normLabel === normQuestion) return entry;
      // Same recurring boilerplate category, even though the literal wording differs
      // (a different company name filled into the same underlying question).
      // skill_experience is skill-specific — never reuse across different tools/domains
      // (Cloudbeds GH 20260813T085822Z: "Experience with payment processing…" reused a saved
      // "5+ years, including complex production applications" from another skill question and
      // burned failed Yes/No tiers). Fall through to word-overlap instead.
      if (
        labelCategory &&
        labelCategory !== "skill_experience" &&
        detectCategory(entry.question) === labelCategory
      ) {
        return entry;
      }
      const qWords = new Set(normQuestion.split(" ").filter((w) => w.length > 2 && !MATCH_QA_STOPWORDS.has(w)));
      if (!labelWords.size || !qWords.size) continue;
      let overlap = 0;
      for (const w of labelWords) if (qWords.has(w)) overlap++;
      const score = overlap / Math.min(labelWords.size, qWords.size);
      // A ratio/count bar alone isn't enough: two DIFFERENT specific instances of the same
      // boilerplate template ("What's your proficiency level in X?", "...seniority level
      // associated with X?") share every significant word except X and still clear a high
      // ratio, since X is the only thing that ever differs - confirmed live, a saved "English
      // proficiency: Advanced" answer would otherwise get reused for a separate "Polish
      // proficiency" question on the same form (overlap=2, score=0.67), and a saved "Java and
      // Spring Boot" seniority answer for a separate "AWS" seniority question (overlap=5,
      // score=0.83) - both would misrepresent real skills/language claims to an employer.
      // Requiring the combined vocabulary to differ by at most one word closes that gap.
      const unionSize = new Set([...labelWords, ...qWords]).size;
      // Require at least 2 shared significant words — a single shared word is too easy to
      // hit by coincidence (e.g. "country" alone matching an unrelated visa question).
      if (overlap >= 2 && score >= 0.5 && unionSize - overlap <= 1 && score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    return best;
  }

  // ---- FILL ----
  function nativeSet(element, value) {
    // Prefer shared field-detector commit (React-safe write) for plain text.
    if (typeof commitControlValue === "function" && typeof classifyControlType === "function") {
      const ct = classifyControlType(element);
      if (ct === "input" || ct === "textarea" || ct === "quill") {
        commitControlValue(element, value);
        return;
      }
    }
    // React (and similar) tracks input values through its own property setter; a plain
    // `element.value = x` write is invisible to it and gets silently reverted on the next
    // render. Calling the native setter directly, then dispatching input/change, is the
    // standard workaround for filling React-controlled fields (common across modern ATSs).
    const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    const str = value == null ? "" : String(value);
    // Focus first so a subsequent blur is a real focus→blur pair. Ashby application forms
    // (jobs.ashbyhq.com) keep the committed answer in React state and only persist it to their
    // backend via a 500ms-debounced GraphQL mutation that flushes immediately on blur —
    // confirmed live on emergence/.../application (20260804T085520Z): Auto Fill left Name /
    // Email / salary looking filled in the DOM, but Submit reported "Missing entry for
    // required field" until the user clicked each field once (focus) and submitted again
    // (blur). Without this focus/blur, the mutation never ran and server-side validation
    // still saw empty values.
    // Exception: Zoho Recruit <lyte-autocomplete> (Zip/City/State) opens its suggestion list
    // on focus (`lt-prop-open-on-focus="true"`). Focusing here caused visible open/close
    // churn on every address field fill — confirmed live on 3m-consultancy after the fake
    // combobox chrome was already excluded. Skip focus; set value + events is enough.
    const zohoAutocomplete = element.closest && element.closest("lyte-autocomplete");
    if (!zohoAutocomplete) {
      try {
        element.focus();
      } catch {
        /* not focusable */
      }
    }
    // Workday questionnaire textareas (ABB 20260813T185959Z) and Ashby application
    // textareas (jobs-ashbyhq-com-20260814T053828Z): a paste-style nativeSet left the
    // DOM looking filled, but React never updated, so Submit reported "Missing entry
    // for required field". execCommand('insertText') produces a trusted input event
    // Chrome treats as typing; Ashby only persists that to GraphQL on blur.
    const onWorkday = /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "");
    const onAshby = /(^|\.)ashbyhq\.com$/i.test(location.hostname || "");
    const needsInsertTextCommit =
      (onWorkday || onAshby) &&
      (element.tagName === "TEXTAREA" ||
        (element.tagName === "INPUT" &&
          /^(text|email|tel|search|url|password|)$/i.test(String(element.type || "text"))));
    if (needsInsertTextCommit) {
      const tracker = element._valueTracker;
      if (tracker) {
        try {
          tracker.setValue(element.value);
        } catch {
          /* ignore */
        }
      }
      if (setter) setter.call(element, "");
      else element.value = "";
      if (typeof InputEvent === "function") {
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      }
      let committed = false;
      try {
        if (typeof document.execCommand === "function") {
          document.execCommand("selectAll", false, null);
          committed = document.execCommand("insertText", false, str);
        }
      } catch {
        committed = false;
      }
      if (!committed || String(element.value || "") !== str) {
        if (tracker) {
          try {
            tracker.setValue(element.value);
          } catch {
            /* ignore */
          }
        }
        if (setter) setter.call(element, str);
        else element.value = str;
        if (typeof InputEvent === "function") {
          try {
            element.dispatchEvent(
              new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
            );
          } catch {
            /* ignore */
          }
          element.dispatchEvent(
            new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
          );
        } else {
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      element.dispatchEvent(new Event("change", { bubbles: true }));
      try {
        element.blur();
      } catch {
        /* ignore */
      }
      return;
    }
    // React's `_valueTracker` caches the last value it saw — without resetting it to the
    // PRE-change value, a native setter write often never fires onChange, so Ashby keeps
    // empty form state while the DOM looks filled. Confirmed live Ashby 20260812T152002Z:
    // Full Name + "authorised to work" showed on screen but Submit reported "Missing entry".
    // Kept in sync with fillGeneratedAnswersInPage.nativeSet (which already had this).
    const prev = element.value;
    const tracker = element._valueTracker;
    if (tracker) {
      try {
        tracker.setValue(prev);
      } catch {
        /* ignore */
      }
    }
    if (setter) setter.call(element, str);
    else element.value = str;
    // InputEvent (not a plain Event) — closer to what a real keystroke/paste produces; Ashby's
    // text wrapper reads e.target.value off the change handler React wires from onChange.
    if (typeof InputEvent === "function") {
      element.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertFromPaste", data: str })
      );
    } else {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    element.dispatchEvent(new Event("change", { bubbles: true }));
    // Some widgets sync their own internal model off keyboard events specifically, not input/
    // change - confirmed live, a Zoho Recruit phone field's own component binds its handlers via
    // keypress="..."/keyup="..."/paste="..." attributes and nothing else, so the value set above
    // (even via the native setter, with input/change already dispatched) was invisible to it and
    // got silently reverted to empty on its next re-render - Auto Fill reported the field filled
    // while the real page showed it blank. A generic keyup (bubbles, harmless to anything that
    // doesn't specifically listen for it) covers this without needing to know the exact
    // framework or which key it expects.
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
    if (zohoAutocomplete) {
      const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", esc));
      element.dispatchEvent(new KeyboardEvent("keyup", esc));
    }
    try {
      element.blur();
    } catch {
      /* ignore */
    }
  }

  // Like nativeSet, but MUST NOT blur — Greenhouse Location (City) / Places cancels its
  // async search on blur (confirmed live Tatari: type→blur→24s empty wait→close, never saw
  // "Warsaw" stay in the box). Keep focus until an option is clicked.
  function setComboboxFilterText(element, value, { keepFocus = false } = {}) {
    const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    const str = value == null ? "" : String(value);
    try {
      element.focus();
    } catch {
      /* ignore */
    }
    if (setter) setter.call(element, str);
    else element.value = str;
    if (typeof InputEvent === "function") {
      element.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
      );
    } else {
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
    if (!keepFocus) {
      try {
        element.blur();
      } catch {
        /* ignore */
      }
    }
  }

  // Same reasoning as nativeSet above, just for `checked` instead of `value` - React (and
  // similar) tracks a controlled checkbox/radio's checked state through its own overridden
  // property setter too, not just its own value setter. A plain `element.checked = x` write
  // goes through THAT SAME overridden setter, silently updating React's own internal tracked
  // state to already match - so the change/input events dispatched right after get compared
  // against a tracked value that ALREADY agrees, and React sees no real change to react to.
  // Confirmed live: a required consent checkbox on Atolls' own application form visually
  // ticked correctly (a real, genuine DOM-level checked state change did happen) but the
  // site's own validation (`aria-invalid`, a visible "Please accept the terms to proceed."
  // error) never cleared - exactly the "looks filled, framework never noticed" symptom
  // nativeSet already exists to prevent for text fields, just never applied to checked before.
  function nativeSetChecked(element, checked) {
    const want = Boolean(checked);
    // Workday (and native checkboxes generally) treat a synthetic click as a TOGGLE. Confirmed
    // live on intapp.wd1.myworkdayjobs.com: "I currently work here" was already correctly
    // checked for a Present role; setting checked=true then firing click flipped it OFF and
    // cleared/broke the paired To date. If aria-checked/checked already matches, do nothing.
    const isOn =
      Boolean(element.checked) ||
      element.getAttribute("ischecked") === "true" ||
      element.getAttribute("aria-checked") === "true";
    if (isOn === want) {
      if (want && element.getAttribute("ischecked") != null) element.setAttribute("ischecked", "true");
      return;
    }
    // Phenom Career Connect: wrapping <label> click is what flips `ischecked`.
    const wrap = element.closest && element.closest("label");
    if (wrap && want) {
      wrap.click();
      if (element.getAttribute("ischecked") != null) element.setAttribute("ischecked", "true");
      if (element.checked || element.getAttribute("ischecked") === "true") return;
    }
    // HiBob (and similar): visible control is <label for="id" tabindex="0">, input is not wrapped.
    if (want && element.id) {
      let forLab = null;
      try {
        forLab = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      } catch {
        forLab = null;
      }
      if (forLab) {
        forLab.click();
        if (element.checked || element.getAttribute("aria-checked") === "true") return;
      }
    }
    // Same `_valueTracker` reset as nativeSet — React caches checkbox/radio as String(checked).
    // Without resetting to the PRE-change value, onChange can be skipped (DOM looks ticked,
    // framework state empty) — same class of failure as Ashby Full Name 20260812T152002Z.
    const tracker = element._valueTracker;
    if (tracker) {
      try {
        tracker.setValue(String(Boolean(element.checked)));
      } catch {
        /* ignore */
      }
    }
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked") &&
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked").set;
    if (setter) setter.call(element, want);
    else element.checked = want;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    // Some widgets listen for a real click specifically, not input/change (the same category
    // of gap nativeSet's own trailing keyup covers for text fields) - a full mousedown/mouseup/
    // click sequence is the closest synthetic equivalent to a real user click, cheap insurance
    // even where it isn't strictly needed.
    for (const type of ["mousedown", "mouseup", "click"]) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
    if (element.getAttribute("ischecked") != null) {
      element.setAttribute("ischecked", want ? "true" : "false");
    }
  }

  // intl-tel-input replaces the plain phone <input> with a widget that tracks its own
  // country selector separately from the input's raw text. Setting .value directly (even
  // via nativeSet) bypasses the library's own number-parsing entirely, leaving the flag on
  // its default country while the raw "+48..." text sits in the field unparsed — its own
  // setNumber() API is what actually syncs both. Falls back to a plain fill if this isn't
  // an intl-tel-input field (or the library's global isn't reachable on this page).
  // Async: the DOM fallback must wait for the country list to open before clicking a row —
  // opening via `.iti__selected-flag` then immediately clicking raced the dropdown (reported
  // live after that toggle selector was widened for Workable).
  async function setPhoneValue(element, value) {
    // React tracks controlled inputs via a `_valueTracker` that caches the last value IT saw -
    // intl-tel-input's setNumber() writes `.value` through its OWN internal DOM assignment, with
    // no idea a React component might also be watching this same input, so it never touches that
    // tracker. If the tracker's cached value already equals whatever setNumber() just wrote (or
    // simply never gets told a change happened), React's synthetic event system can decide "this
    // input event doesn't represent an actual change" and skip invoking the component's own
    // onChange - meaning React's OWN internal state for this field never updates to match what's
    // now visibly on screen. The DOM looks right until ANY unrelated later re-render (opening a
    // completely different select/combobox elsewhere on the page is enough to trigger one) causes
    // React to re-render this input from its own (still-stale, pre-fill) state, silently reverting
    // the visible value - confirmed live: reported as "I open a totally unrelated dropdown further
    // down the form, and the phone number field suddenly changes back." Resetting the tracker to
    // the PRE-change value right before setNumber() runs (same trick nativeSet already uses for
    // plain text inputs) makes React see a genuine transition and update its own state to match,
    // so a later re-render has nothing stale left to revert to.
    const resetTracker = () => {
      const tracker = element._valueTracker;
      if (tracker) {
        try {
          tracker.setValue(element.value);
        } catch {
          /* ignore */
        }
      }
    };
    try {
      const globals = window.intlTelInputGlobals;
      if (globals && typeof globals.getInstance === "function") {
        const iti = globals.getInstance(element);
        if (iti && typeof iti.setNumber === "function") {
          resetTracker();
          iti.setNumber(value);
          element.dispatchEvent(new Event("input", { bubbles: true }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
      }
      if (window.jQuery) {
        const plugin = window.jQuery(element).data && window.jQuery(element).data("plugin_intlTelInput");
        if (plugin && typeof plugin.setNumber === "function") {
          resetTracker();
          plugin.setNumber(value);
          element.dispatchEvent(new Event("input", { bubbles: true }));
          element.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
      }
      // Neither JS API was reachable — common in bundled SPA builds (confirmed live on a
      // Workable form) that import the library as a private module and never attach it to
      // `window` or jQuery at all. Fall back to driving the widget's own DOM directly: its
      // country-list <li> items carry the dial code as a data attribute regardless of
      // whether the dropdown is currently open, so the right country can be selected with
      // simulated clicks — the same interaction path a real user would take — without any
      // JS hook into the page's internals.
      const wrapper = element.closest(".iti");
      const digitsMatch = String(value).match(/^\+(\d+)/);
      if (wrapper && digitsMatch) {
        // Calling codes are 1-3 digits with no way to know the boundary from the digits
        // alone (e.g. "+48573503853" could a priori split as "4"+"8573503853" or
        // "48"+"573503853" or "485"+"73503853") — resolve the ambiguity against the page's
        // own list of real dial codes instead of guessing, trying the longest prefix first.
        const digits = digitsMatch[1];
        let countryItem = null;
        let dialCodeLen = 0;
        for (let len = Math.min(3, digits.length); len >= 1; len--) {
          const item = wrapper.querySelector(`li[data-dial-code="${digits.slice(0, len)}"]`);
          if (item) {
            countryItem = item;
            dialCodeLen = len;
            break;
          }
        }
        // No matching dial code found in this widget's own list at all — the guess would
        // just corrupt the number, so leave it alone and fall through to a plain fill of
        // the untouched original value below rather than a wrongly-split one.
        if (countryItem) {
          const localNumber = String(value).slice(1 + dialCodeLen).trim();
          // Greenhouse remix already has a separate Country combobox. Opening iti's 240-row
          // flag list here is what the user saw as phone focus / open-close looping
          // (lokainc 20260813T112331Z). Write local digits only; Country is filled elsewhere.
          if (
            (typeof hasSeparateCountryCodeField === "function" && hasSeparateCountryCodeField()) ||
            document.querySelector("input#country[role='combobox'], .select-shell #country")
          ) {
            nativeSet(element, localNumber);
            return true;
          }
          const list = wrapper.querySelector(".iti__country-list");
          const listAlreadyOpen =
            list &&
            !list.classList.contains("iti__hide") &&
            list.getAttribute("aria-expanded") !== "false" &&
            list.getBoundingClientRect().height > 0;
          if (!listAlreadyOpen) {
            const toggle = wrapper.querySelector(
              ".iti__selected-flag, .iti__selected-country, [class*='selected-country'], [class*='selected-flag']"
            );
            if (toggle) {
              toggle.click();
              for (let attempt = 0; attempt < 25; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 40));
                const open =
                  list &&
                  !list.classList.contains("iti__hide") &&
                  list.getBoundingClientRect().height > 0;
                const rowVisible =
                  countryItem.getBoundingClientRect().width > 0 &&
                  countryItem.getBoundingClientRect().height > 0;
                if (open || rowVisible) break;
              }
              // Settle after the list paints — phone country needs this longer than generic selects.
              await new Promise((resolve) => setTimeout(resolve, 180));
            }
          }
          countryItem.click();
          await new Promise((resolve) => setTimeout(resolve, 100));
          nativeSet(element, localNumber);
          return true;
        }
      }
    } catch {
      // Fall through to a plain value-set below rather than leaving the field untouched.
    }
    return false;
  }

  function setSelectValue(select, value) {
    let desired = String(value).trim();
    const options = [...select.options];
    const optionTexts = options.map((o) => cleanedText(o)).filter((t) => t && !isGenericSelectPlaceholder(t));
    // QA bank often stores plain "Fluent"/"Advanced" while Personio/Ashby use CEFR labels
    // ("C1 - Advanced", "B2 - Upper Intermediate", …) — map common synonyms before matching.
    if (
      optionTexts.some((t) => /\bA1\b/i.test(t) || /\bC1\b/i.test(t)) &&
      /fluent|native|proficient|advanced|c1|c2|mastery/i.test(desired.toLowerCase())
    ) {
      const cefr =
        optionTexts.find((t) => /\bC2\b/i.test(t) && /mastery|proficient/i.test(t)) ||
        optionTexts.find((t) => /\bC1\b/i.test(t)) ||
        optionTexts.find((t) => /advanced/i.test(t)) ||
        optionTexts.find((t) => /upper intermediate/i.test(t));
      if (cefr) desired = cefr;
    } else if (
      optionTexts.some((t) => /\bB1\b/i.test(t)) &&
      /\bintermediate\b/i.test(desired.toLowerCase()) &&
      !/upper/i.test(desired.toLowerCase())
    ) {
      const b = optionTexts.find((t) => /\bB1\b/i.test(t) || /intermediate/i.test(t));
      if (b) desired = b;
    } else if (
      optionTexts.some((t) => /\bA1\b/i.test(t)) &&
      /\b(beginner|elementary|basic)\b/i.test(desired.toLowerCase())
    ) {
      const a = optionTexts.find((t) => /\bA1\b/i.test(t) || /beginner/i.test(t));
      if (a) desired = a;
    }
    const target = desired.toLowerCase();
    let matches = options.filter((o) => cleanedText(o).toLowerCase() === target);
    if (!matches.length) {
      // Large country lists: never use target.includes(option) ("romania" matches "oman").
      if (options.length > 40) {
        matches = options.filter((o) => {
          const t = cleanedText(o).toLowerCase();
          return t.startsWith(target) || t.includes(target);
        });
      } else {
        matches = options.filter(
          (o) => cleanedText(o).toLowerCase().includes(target) || target.includes(cleanedText(o).toLowerCase())
        );
      }
    }
    if (!matches.length) return false;
    if (select.multiple) {
      options.forEach((o) => {
        o.selected = matches.includes(o);
      });
    } else {
      select.value = matches[0].value;
    }
    // select2 (and similar) listen for the underlying <select>'s native change event to
    // resync their fake UI — no extra library-specific call needed beyond this.
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function clickGroupOption(options, desiredText) {
    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    let best = options.find((o) => norm(o.optionLabel) === target);
    if (!best && /^(yes|true|y)$/i.test(target)) best = options.find((o) => /^yes$/i.test(norm(o.optionLabel)));
    if (!best && /^(no|false|n)$/i.test(target)) best = options.find((o) => /^no$/i.test(norm(o.optionLabel)));
    if (!best) {
      // Numbers carry the whole meaning of a bucket answer, and wordOverlapScore drops tokens
      // of 2 characters or less — so "7+ years" vs "5-6 Years" compares {years} against
      // {years} and scores a perfect 1.0, handing every "N years" answer to whichever bucket
      // happens to come first. Confirmed live skyspecs-breezy-hr-20260814T131823Z: a saved
      // "7+ years" ticked "5-6 Years" out of [5-6, 4-5, 2-4]. When both sides name numbers
      // and share none, they are different answers — leave it for a real option pick.
      const numsIn = (s) => (String(s || "").match(/\d+/g) || []);
      const wantNums = numsIn(desiredText);
      let bestScore = 0;
      for (const o of options) {
        const optNums = numsIn(o.optionLabel);
        if (wantNums.length && optNums.length && !optNums.some((n) => wantNums.includes(n))) continue;
        const score = wordOverlapScore(o.optionLabel, desiredText);
        if (score > bestScore) {
          bestScore = score;
          best = o;
        }
      }
      if (bestScore < 0.5) best = null;
    }
    if (!best) return false;
    const el = best.element;
    if (el.tagName === "BUTTON") {
      // Ashby Yes/No options use type="submit" — clicking as-is can submit the whole form.
      const parent = el.parentElement;
      const siblingLabels = parent
        ? [...parent.children].filter((c) => c.tagName === "BUTTON").map((c) => (c.textContent || "").trim().toLowerCase())
        : [];
      const isYesNoPair =
        siblingLabels.length === 2 && siblingLabels.includes("yes") && siblingLabels.includes("no");
      // `el.type` reads "submit" even with no type attribute (that's the default), so
      // restoring through the property stamps an explicit type="submit" onto markup that
      // never had one — Ashby's Yes/No buttons are bare <button>s. Restore the attribute.
      const hadTypeAttr = el.hasAttribute("type");
      const savedTypeAttr = hadTypeAttr ? el.getAttribute("type") : null;
      const neutralizeSubmit = isYesNoPair && (el.type === "submit" || el.type === "reset");
      if (neutralizeSubmit) {
        try {
          el.setAttribute("type", "button");
        } catch {
          /* ignore */
        }
      }
      el.click();
      if (neutralizeSubmit) {
        try {
          if (hadTypeAttr) el.setAttribute("type", savedTypeAttr);
          else el.removeAttribute("type");
        } catch {
          /* ignore */
        }
      }
    } else if (el.tagName === "A") {
      el.click();
    } else if (el.tagName === "SPL-RADIO" || (el.getAttribute && el.getAttribute("role") === "radio" && el.tagName.includes("-"))) {
      el.click();
    } else {
      // UKG radio/checkbox modules: click the painted selector (input is opacity:0 overlay).
      // Label-only clicks left Yes/No + I Accept unchecked (apply-ukg-com-20261201T174339Z).
      const ukgSel =
        el.closest &&
        el.closest(
          ".radio-module_selector__tTwv3, .checkbox-module_selector__iBN7W, [class*='radio-module_selector'], [class*='checkbox-module_selector']"
        );
      // Workable custom checkbox: aria-hidden input under div[role=checkbox] inside label[data-checked]
      // (apply-workable-com-20261201T182203Z skills "Select all that apply").
      const workableBox =
        el.closest &&
        (el.closest('[role="checkbox"]') ||
          el.closest('label[data-checked], label[aria-labelledby*="_label"]'));
      if (ukgSel) {
        try {
          if (typeof simulateClick === "function") simulateClick(ukgSel);
          else ukgSel.click();
        } catch {
          /* ignore */
        }
        if (!el.checked) nativeSetChecked(el, true);
      } else if (workableBox) {
        try {
          if (typeof simulateClick === "function") simulateClick(workableBox);
          else workableBox.click();
        } catch {
          try {
            workableBox.click();
          } catch {
            /* ignore */
          }
        }
        if (!el.checked) {
          const lab = el.closest && el.closest("label");
          if (lab && lab !== workableBox) {
            try {
              lab.click();
            } catch {
              /* ignore */
            }
          }
          if (!el.checked) nativeSetChecked(el, true);
        }
      } else {
        // Comeet (and similar) zero-size styled radios: Angular binds via the visible
        // label/option-title click, not a programmatic `.checked` write. Prefer the label.
        const label =
          (el.id &&
            (() => {
              try {
                return document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
              } catch {
                return null;
              }
            })()) ||
          (el.closest && el.closest("li") && el.closest("li").querySelector("label.checkboxLabel, label")) ||
          (el.closest && el.closest("label"));
        if (label) {
          label.click();
        } else if (el.closest && el.closest('[role="radio"]')) {
          el.closest('[role="radio"]').click();
        } else {
          // Confirmed live: setting `.checked = true` and THEN calling the real `.click()`
          // afterward used to unconditionally flip it right back to unchecked - a genuine
          // `.click()` on a checkbox always TOGGLES its current state, regardless of how that
          // state got there. nativeSetChecked is the one and only place `checked` gets set now,
          // so there's no second toggle left to undo it (see its own comment for why it's needed
          // at all, over a plain assignment).
          nativeSetChecked(el, true);
        }
      }
    }
    // Lever (and similar) Yes/No use checkboxes with a shared name — both can stay checked.
    // After picking Yes, explicitly clear No (and vice versa)
    // (jobs-lever-co-20260813T202607Z had both filled when grouping was broken).
    if (el && (el.type || "").toLowerCase() === "checkbox") {
      const yesNoOpts = options.filter((o) => /^(yes|no)$/i.test(String(o.optionLabel || "").trim()));
      if (yesNoOpts.length === 2) {
        for (const o of options) {
          if (!o.element || o.element === el) continue;
          if ((o.element.type || "").toLowerCase() !== "checkbox") continue;
          if (!/^(yes|no)$/i.test(String(o.optionLabel || "").trim())) continue;
          if (o.element.checked) nativeSetChecked(o.element, false);
        }
      }
    }
    return true;
  }

  // react-select-style comboboxes don't expose a real <select> — picking an option means
  // opening the dropdown and clicking the rendered option, same as a real user would. Its
  // menu/option elements share the same classNamePrefix already visible on the closed
  // control (e.g. "select__control", "select__value-container") — react-select always
  // derives every sub-element's class from that one prefix, so once we've seen it on the
  // control, "{prefix}__menu"/"{prefix}__option" is a reliable target, not a guess about
  // custom site markup. Falls back to a generic `[role="listbox"]`/`[role="option"]` search
  // if no prefixed classes are found (covers non-react-select comboboxes built differently).
  // react-select's control opens its menu on `mousedown`, not `click` — a well-known quirk
  // (it's why testing tools for react-select all document the same workaround). A
  // programmatic `.click()` only ever fires a "click" event, which react-select's own
  // handlers never see, so the menu silently never opens — confirmed live: it looked like
  // filling silently failed on a real page even with a correct QA-bank match, and this was
  // why. Firing the full mousedown/mouseup/click sequence a real click naturally produces
  // fixes it, and is harmless for anything that listens for plain "click" instead.
  //
  // Also fires the matching PointerEvent pair (a real click dispatches pointerdown/pointerup
  // ahead of the mouse events, in that order) - confirmed live on TWO structurally unrelated
  // widget frameworks (a react-select combobox on Greenhouse, and Zoho Recruit's own
  // proprietary "Lyte" dropdown component) that the exact same symptom occurs: the menu opens,
  // typing filters it, aria-activedescendant correctly tracks the right option (the widget's
  // own lightweight hover/focus-highlight, which DOES respond to the mouse events already being
  // sent) - but the actual pick is never committed. Since this spans two unrelated frameworks
  // rather than one library's specific quirk, the likely gap is that the handler which commits
  // a selection (as opposed to just highlighting it) is bound to PointerEvent, which this
  // function never sent before now. Unverified without a live click test - if this doesn't fix
  // it, the next thing to check is whether the widget's handler specifically checks
  // event.isTrusted (unfakeable from a content script; no synthetic event could satisfy it).
  function simulateClick(el) {
    const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
    // PointerEvent's own `isPrimary` defaults to false unless explicitly set - a real mouse
    // click always produces isPrimary:true, and a component library built pointer-event-first
    // (confirmed live: BambooHR's "Fabric" design-system Select button - a manual click opens
    // it normally, but this same dispatch sequence silently did nothing) can reasonably gate
    // its own open/activate logic on exactly that check, silently ignoring a pointerdown that
    // reports isPrimary:false as a secondary/synthetic touch point rather than a real click.
    // pointerId/pointerType filled in the same way a genuine mouse-originated pointer event
    // would have them, not left at PointerEventInit's own defaults (pointerId 0, pointerType "").
    const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  // Synthetic-only click for Auto Fill. Never attach chrome.debugger here — the yellow
  // "Chrome is being controlled by automated test software" banner flashes on every
  // TRUSTED_CLICK attach/detach (Ashby location 20261210T060542Z). GPT Send still uses
  // trustedClickTab on the ChatGPT tab only.
  function trustedClick(el) {
    return new Promise((resolve) => {
      if (!el || typeof el.getBoundingClientRect !== "function") {
        resolve(false);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        resolve(false);
        return;
      }
      try {
        simulateClick(el);
        resolve(true);
      } catch {
        resolve(false);
      }
    });
  }

  // Finds whatever rendered as the option list after opening a combobox, trying
  // increasingly generic strategies so a site that follows neither react-select's own
  // naming convention nor standard ARIA roles still has a chance of working: (1) this
  // control's own classNamePrefix convention, most targeted since it's specific to this
  // exact widget; (2) standard `role="listbox"`/`role="option"` ARIA, followed by any
  // `role="option"` at all; (3) fully generic — whatever short, visible, newly-appeared
  // element showed up after the click, regardless of how this particular site built its
  // dropdown. `before` is a snapshot of every element present prior to opening, so tier 3
  // reacts to what actually changed on the page rather than assuming any convention.
  // A page with several react-select instances sharing the same classNamePrefix (very
  // common — Country, State, "Country of residence" and more all use the same "select__"
  // convention on the New Relic form) can have an EARLIER field's menu/options still
  // technically present in the DOM (closed visually, e.g. via CSS or a pending removal
  // animation, but not actually detached) at the moment a LATER field's dropdown gets
  // opened. An unscoped `document.querySelector` for "the first menu/option on the page"
  // has no way to tell that apart from the one just opened for THIS field — confirmed live:
  // an already-correctly-filled phone country code silently changed to a different one while
  // a *different* combobox was being filled later in the same run. Filtering every candidate
  // by `!before.has(...)` (present before this click, so definitely not the fresh one) at
  // the *option* level, not just the outermost container, closes that gap for all three
  // tiers instead of only the generic fallback.
  // Light-DOM querySelectorAll cannot see open shadow trees. SmartRecruiters' City widget
  // (`<spl-autocomplete>`) renders suggestions as `<spl-select-option>` / `.c-spl-dropdown-item`
  // inside nested open shadow roots — confirmed from oneclick-ui vendor.js + live capture
  // jobs-smartrecruiters-com-20260804T081827Z (typed "bucharest", suggestions open): outerHTML
  // only shows an empty `<spl-autocomplete>…</spl-autocomplete>` with no "Bucharest" text at all.
  // Without piercing shadow, findComboboxOptions returned nothing useful / wrong light-DOM leaves
  // and the location pick never stuck.
  function querySelectorAllDeep(selector, root) {
    const out = [];
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      out.push(...node.querySelectorAll(selector));
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root || document);
    return out;
  }

  function collectVisibleDeep(root) {
    const visible = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      for (const el of node.querySelectorAll("*")) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) visible.add(el);
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root || document);
    return visible;
  }

  function isDisabledComboboxOption(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")) return true;
    if (el.classList && (el.classList.contains("c-spl-dropdown-item--disabled") || el.classList.contains("c-spl-load-more"))) {
      return true;
    }
    const id = `${el.getAttribute("value") || ""} ${el.getAttribute("data-sr-id") || ""} ${el.id || ""}`;
    if (/#spl-no-match|no-match-option|no_match/i.test(id)) return true;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (/^no matches?( found)?$/i.test(text)) return true;
    return false;
  }

  // SmartRecruiters wires @click on the inner `.c-spl-dropdown-item` (shadow), not on the
  // Prefer the interactive option row over an inner text leaf (span/div). Clicking only the
  // leaf often highlights but never commits the pick — menu opens then closes with no value
  // (reported live as an open/close loop on job-board selects). Also pierces SmartRecruiters
  // `<spl-select-option>` shadow for the real `.c-spl-dropdown-item` hit target.
  function resolveOptionClickTarget(el) {
    if (!el) return el;
    const optionish =
      (el.closest &&
        el.closest(
          '[role="option"], [role="treeitem"], [role="menuitem"], [class*="__option"], .c-spl-dropdown-item, spl-dropdown-item, a.notBranded, .dropdown-menu li > a, li[id*="react-select"]'
        )) ||
      el;
    if (optionish.matches && optionish.matches(".c-spl-dropdown-item, spl-dropdown-item, [role='option']")) {
      return optionish;
    }
    if (optionish.shadowRoot) {
      const inner = optionish.shadowRoot.querySelector(".c-spl-dropdown-item, spl-dropdown-item, [role='option']");
      if (inner) return inner;
    }
    const host = optionish.closest && optionish.closest("spl-select-option, spl-dropdown-item");
    if (host && host.shadowRoot) {
      const inner = host.shadowRoot.querySelector(".c-spl-dropdown-item, [role='option']");
      if (inner) return inner;
    }
    return optionish;
  }

  // Commit a combobox suggestion. Ashby Places remounts the option on pick — treat leaving
  // the DOM as a success signal, and use mouseenter→click then ArrowDown+Enter (same shape
  // as competing autofillers on jobs.ashbyhq.com; 20261210T064132Z highlight ≠ commit).
  async function commitComboboxOption(match, controlEl) {
    const clickEl = resolveOptionClickTarget(match);
    if (!clickEl) return false;
    const desiredText = (match.textContent || "").trim();
    const comboEl = () =>
      (controlEl && controlEl.closest && controlEl.closest('[role="combobox"]')) ||
      controlEl ||
      null;
    const want = desiredText.replace(/\s+/g, " ").trim().toLowerCase();
    const combo = comboEl();
    const menuOpen = Boolean(combo && combo.getAttribute && combo.getAttribute("aria-expanded") === "true");
    // Ashby marks the highlighted row aria-selected=true while the menu is still open —
    // that is NOT a commit (20261210T064132Z: returned early, never clicked Masovian).
    if (
      clickEl.getAttribute &&
      clickEl.getAttribute("aria-selected") === "true" &&
      !menuOpen
    ) {
      return true;
    }
    const already = (reactSelectDisplayValue(combo) || "")
      .toLowerCase()
      .split(/,\s*/)
      .filter(Boolean);
    // UKG Ultimate (apply-ukg-com-20261201T182254Z): typed "Poland" looked committed while
    // the Country option stayed aria-selected=false — must still click.
    if (want && already.some((p) => p === want) && !menuOpen) return true;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const readLive = () =>
      String(
        (typeof reactSelectDisplayValue === "function" ? reactSelectDisplayValue(comboEl()) : "") ||
          (comboEl() && comboEl().value) ||
          ""
      )
        .replace(/\s+/g, " ")
        .trim();
    // Place-shaped value (comma) means Ashby/Places already committed — stop immediately.
    // Further parent clicks / ArrowDown+focus reopen the menu (20261210T065703Z).
    const placeCommitted = () => {
      if (comboboxValueCommitted(comboEl(), desiredText)) return true;
      const live = readLive();
      return Boolean(live && /,/.test(live) && live.length > 5);
    };
    const optionStillMounted = () =>
      Boolean(clickEl.isConnected && document.body && document.body.contains(clickEl));
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0 };
    // Click the option row first; only then one wrapper. Do NOT walk many parents — after a
    // successful Ashby pick the portal is gone and later clicks land on the input and reopen it.
    const clickTargets = [];
    const pushTarget = (node) => {
      if (node && node instanceof HTMLElement && !clickTargets.includes(node)) clickTargets.push(node);
    };
    pushTarget(clickEl);
    if (clickEl.parentElement) pushTarget(clickEl.parentElement);
    if (match && match !== clickEl) pushTarget(match);
    for (const target of clickTargets) {
      if (placeCommitted() && !optionStillMounted()) return true;
      if (placeCommitted() && comboEl() && comboEl().getAttribute("aria-expanded") !== "true") {
        return true;
      }
      try {
        if (target.scrollIntoView) target.scrollIntoView({ block: "nearest", behavior: "auto" });
      } catch {
        /* ignore */
      }
      await sleep(40);
      try {
        target.dispatchEvent(new MouseEvent("mouseenter", mouseOpts));
        target.dispatchEvent(new MouseEvent("mouseover", mouseOpts));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new MouseEvent("mouseup", mouseOpts));
        target.click();
      } catch {
        /* ignore */
      }
      await sleep(180);
      if (placeCommitted()) return true;
      if (!optionStillMounted()) {
        await sleep(120);
        if (placeCommitted()) return true;
      }
    }
    if (placeCommitted()) return true;
    if (await trustedClick(clickEl)) {
      await sleep(120);
    }
    if (placeCommitted()) return true;
    // ArrowDown+Enter only when still open and not yet place-committed — focusing the input
    // after a good pick reopens Ashby's listbox (20261210T065703Z).
    if (comboEl() && comboEl().getAttribute("aria-expanded") === "true" && !placeCommitted()) {
      const enterTarget = comboEl() || clickEl;
      try {
        if (enterTarget && enterTarget.focus) enterTarget.focus();
        enterTarget.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            code: "ArrowDown",
            keyCode: 40,
            which: 40,
            bubbles: true,
            cancelable: true,
            composed: true,
          })
        );
        await sleep(100);
        for (const type of ["keydown", "keypress", "keyup"]) {
          enterTarget.dispatchEvent(
            new KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
        }
        await sleep(180);
      } catch {
        /* ignore */
      }
    }
    return placeCommitted();
  }

  // SAP SuccessFactors RCM paginated picklists (`rcmpaginatedselectinput` inside
  // `.sfCascadingPicklist`) — confirmed live on career4.successfactors.com: every screening
  // question is a type-to-filter combobox backed by a hidden `tor__f*` input, not a native
  // <select>. Generic fillReactSelectByClick missed options (no react-select menu) and clicking
  // `fd-input-group--control` was the wrong open target.
  function isSuccessFactorsPicklist(element) {
    return Boolean(
      element &&
        element.classList &&
        (element.classList.contains("rcmpaginatedselectinput") ||
          (element.closest && element.closest(".sfCascadingPicklist, .paginatedPicklistContainer")))
    );
  }

  // Oracle HCM Candidate Experience (fa-*.oraclecloud.com / hcmUI/CandidateExperience):
  // React `cx-select` behind Knockout — visible `<input class="cx-select-input" role="combobox"
  // aria-haspopup="grid">` plus a sibling `#${id}-toggle-button`. Listbox mounts only after
  // open (`#${id}-listbox`). Confirmed live 20260812T182256Z: discovery always found 0 options
  // because the menu never opened via a plain input click and display reads used textContent.
  function isOracleCxSelect(element) {
    return Boolean(
      element &&
        ((element.classList && element.classList.contains("cx-select-input")) ||
          (element.closest && element.closest(".cx-select-container")))
    );
  }

  function oracleCxSelectOpenTarget(element) {
    if (!element) return element;
    if (element.id) {
      const byId = document.getElementById(`${element.id}-toggle-button`);
      if (byId) return byId;
    }
    const container = element.closest && element.closest(".cx-select-container");
    const btn =
      container &&
      container.querySelector(
        'button.icon-dropdown-arrow, button[id$="-toggle-button"], button[aria-label*="drop-down" i], button[title*="drop-down" i]'
      );
    return btn || element;
  }

  function findOracleCxSelectOptions(element, before) {
    const isVisibleLocal = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const usable = (el) => {
      if (!el || el === element) return false;
      if (el.tagName === "INPUT" || el.tagName === "BUTTON") return false;
      if (!isVisibleLocal(el)) return false;
      if (isDisabledComboboxOption(el)) return false;
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 120) return false;
      if (isGenericSelectPlaceholder(t)) return false;
      return true;
    };
    const collect = (root) => {
      if (!root) return [];
      return [...root.querySelectorAll('[role="option"], [role="gridcell"], [role="row"], li, div, span, a')].filter(
        (el) => usable(el) && (!before || !before.has(el) || isVisibleLocal(el))
      );
    };
    const listId =
      (element.getAttribute && element.getAttribute("aria-controls")) ||
      (element.id ? `${element.id}-listbox` : "");
    if (listId) {
      const list = document.getElementById(listId);
      const scoped = collect(list);
      if (scoped.length) {
        return scoped.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
      }
    }
    // Portaled popups (listbox id may not match until React mounts).
    for (const list of document.querySelectorAll('[role="listbox"], [role="grid"], [id$="-listbox"]')) {
      if (listId && list.id && list.id !== listId) continue;
      const scoped = collect(list);
      if (scoped.length) {
        return scoped.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
      }
    }
    return [];
  }

  function successFactorsPicklistOpenTarget(element) {
    const container =
      (element.closest && element.closest(".paginatedPicklistContainer, .sfCascadingPicklist")) || element;
    const button = container.querySelector && container.querySelector(".rcmpaginatedselectbutton");
    return button || element;
  }

  function successFactorsHiddenInput(element) {
    const host = element.closest && element.closest("[id^='picklist_']");
    return host && host.querySelector('input[type="hidden"][id^="tor__"]');
  }

  function successFactorsPicklistAlreadySet(element, desiredText) {
    const title = (element.getAttribute && element.getAttribute("title")) || "";
    const placeholder = (element.getAttribute && element.getAttribute("placeholder")) || "";
    if (!title || /^no\s+selection$/i.test(title.trim()) || title === placeholder) return false;
    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    const current = norm(title);
    if (!target || !current) return false;
    if (current === target || current.startsWith(target + ":") || current.includes(target)) {
      const hidden = successFactorsHiddenInput(element);
      return !hidden || Boolean(String(hidden.value || "").trim());
    }
    return false;
  }

  function findSuccessFactorsPicklistOptions(element, before) {
    const isVisibleLocal = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const usableText = (text) => {
      const t = (text || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 120) return false;
      if (/^no\s+selection$/i.test(t)) return false;
      if (/one or more results available/i.test(t)) return false;
      if (/press up or down arrow/i.test(t)) return false;
      return !isGenericSelectPlaceholder(t);
    };
    const usable = (el) => {
      if (!el || el === element) return false;
      if (el.tagName === "INPUT" || el.tagName === "BUTTON") return false;
      if (el.classList && el.classList.contains("rcmpaginatedselectinput")) return false;
      if (!isVisibleLocal(el)) return false;
      if (isDisabledComboboxOption(el)) return false;
      return usableText(el.textContent);
    };

    const owns = element.getAttribute && element.getAttribute("aria-owns");
    if (owns) {
      const list = document.getElementById(owns);
      if (list) {
        const opts = [...list.querySelectorAll('[role="option"], tr, li, div, span, a')].filter(
          (el) => usable(el) && (!before || !before.has(el))
        );
        if (opts.length) {
          return opts.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
        }
      }
    }

    const listOpts = [...document.querySelectorAll('[id$="_listSelect"] tr, [id$="_listSelect"] li, [id$="_listSelect"] [role="option"]')].filter(
      (el) => usable(el) && (!before || !before.has(el))
    );
    if (listOpts.length) return listOpts;

    return [];
  }

  // Greenhouse (and other react-select builds): each combobox input points at its own menu via
  // aria-controls (e.g. "react-select-candidate-location-listbox"). Without scoping to that
  // menu, findComboboxOptions can grab the intl-tel-input country list or another field's open
  // menu on the same page — confirmed live on job-boards.greenhouse.io/vonage: Location (City)
  // flashed open/closed with no pick because options were read from the wrong listbox.
  function reactSelectMenuForElement(element) {
    const controlsId = element && element.getAttribute && element.getAttribute("aria-controls");
    if (!controlsId) return null;
    const listbox = document.getElementById(controlsId);
    if (!listbox) return null;
    return listbox.closest('[class*="__menu"]') || listbox;
  }

  function menuBelongsToElement(menu, element) {
    if (!element || !menu) return true;
    const own = reactSelectMenuForElement(element);
    if (!own) return true;
    return menu === own || own.contains(menu) || menu.contains(own);
  }

  function isPhoneCountryListbox(listbox) {
    if (!listbox) return false;
    if (listbox.id && /^iti-/i.test(listbox.id)) return true;
    if (listbox.classList && listbox.classList.contains("iti__country-list")) return true;
    return Boolean(listbox.closest && listbox.closest(".iti, .iti--container"));
  }

  // Pinpoint Address Country often ships with a wrong default (Poland) while profile is Romania.
  // react-select will not type-to-filter until the existing chip is cleared — confirmed live
  // careers-pod-point-com-20260813T184058Z: open/fill "Romania" left display "Poland", then
  // discovery wrongly treated Poland as already-set.
  function clearReactSelectSelection(element) {
    if (!element || !element.closest) return false;
    let node = element;
    for (let depth = 0; depth < 8 && node; depth++, node = node.parentElement) {
      const clearBtn =
        node.querySelector &&
        node.querySelector(
          '[class*="clear-indicator"], [class*="__clear-indicator"], [aria-label*="clear" i]'
        );
      if (clearBtn) {
        simulateClick(clearBtn);
        return true;
      }
    }
    return false;
  }

  function findPinpointCountryNativeSelect(element) {
    if (!element || !element.closest) return null;
    const wrap =
      element.closest("#address-country") ||
      element.closest("[id*='Form::Address']") ||
      (element.closest(".react-select") && element.closest(".react-select").parentElement);
    if (!wrap) return null;
    const selects = [...wrap.querySelectorAll("select")];
    return (
      selects.find((s) => /country/i.test(`${s.id || ""} ${s.name || ""}`)) || selects[0] || null
    );
  }

  // Force residence Country to profile.contact.country. Pinpoint/Chrome often write a wrong
  // country (Poland) while earlier fields are filled — confirmed live careers-pod-point-com-
  // 20260813T184058Z: Autofill itself left Country as Poland even though we requested Romania.
  // Exact option match only (never "romania"⊇"oman" fuzzy).
  async function forceResidenceCountryValue(element, countryName) {
    const want = String(countryName || "").trim();
    if (!want || !element) return false;
    const wantLow = want.toLowerCase();
    if (comboboxValueCommitted(element, want) || isReactSelectAlreadySet(element, want)) {
      return true;
    }
    if (
      onBambooHr &&
      element.classList &&
      element.classList.contains("fab-SelectToggle") &&
      typeof fillBambooFabricSelect === "function"
    ) {
      return fillBambooFabricSelect(element, want);
    }
    try {
      if (element.setAttribute) element.setAttribute("autocomplete", "off");
    } catch {
      /* ignore */
    }
    clearReactSelectSelection(element);
    await new Promise((resolve) => setTimeout(resolve, 120));

    const nativeSel = findPinpointCountryNativeSelect(element);
    if (nativeSel) {
      const opts = [...nativeSel.options];
      const exact =
        opts.find((o) => cleanedText(o).toLowerCase() === wantLow) ||
        opts.find((o) => cleanedText(o).toLowerCase().startsWith(wantLow + " "));
      if (exact) {
        nativeSel.value = exact.value;
        nativeSel.dispatchEvent(new Event("input", { bubbles: true }));
        nativeSel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const wrap =
        element.closest("#address-country") ||
        element.closest("[id*='Form::Address']") ||
        (element.closest(".react-select") && element.closest(".react-select").parentElement);
      const hidden =
        wrap &&
        wrap.querySelector(
          'input[type="hidden"][name*="[country]"], input[type="hidden"][name*="country"]'
        );
      if (hidden && exact) {
        const tracker = hidden._valueTracker;
        if (tracker) {
          try {
            tracker.setValue(hidden.value);
          } catch {
            /* ignore */
          }
        }
        hidden.value = exact.value;
        hidden.dispatchEvent(new Event("input", { bubbles: true }));
        hidden.dispatchEvent(new Event("change", { bubbles: true }));
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (comboboxValueCommitted(element, want) || isReactSelectAlreadySet(element, want)) {
        console.info(`[Auto Fill][country] native/hidden committed -> "${want}"`);
        return true;
      }
    }

    // react-select / UKG Ultimate: open, type exact name, click exact option only.
    const control =
      (element.closest && element.closest('[class*="__control"], [class*="select-module_select-input-wrapper"], .dropdown-module_reference-wrapper__6alfI')) ||
      element;
    simulateClick(control);
    element.focus();
    await new Promise((resolve) => setTimeout(resolve, 180));
    nativeSet(element, want);
    await new Promise((resolve) => setTimeout(resolve, 350));

    const listId = (element.getAttribute && element.getAttribute("aria-controls")) || "";
    const scopedList = listId ? document.getElementById(listId) : null;
    const optionSelector =
      '[class*="__option"], [role="option"], [id*="-option-"], button.menuItem-module_menu-item-button__-RdU7, button[class*="menuItem-module_menu-item-button"]';
    const collectOptions = () => {
      const nodes = scopedList
        ? [...scopedList.querySelectorAll(optionSelector)]
        : [...document.querySelectorAll(optionSelector)];
      return nodes.filter((node) => {
        if (isDisabledComboboxOption(node)) return false;
        const r = node.getBoundingClientRect();
        // UKG options can report 0x0 briefly while animating open — still clickable via title.
        if (r.width > 0 && r.height > 0) return true;
        return Boolean(node.getAttribute && node.getAttribute("role") === "option");
      });
    };

    let options = collectOptions();
    for (let poll = 0; poll < 8 && !options.length; poll++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      options = collectOptions();
    }
    let match =
      options.find((o) => cleanedText(o).toLowerCase() === wantLow) ||
      options.find((o) => ((o.getAttribute && o.getAttribute("title")) || "").toLowerCase() === wantLow) ||
      options.find((o) => cleanedText(o).toLowerCase().startsWith(wantLow));
    if (match) {
      // Prefer the real UKG <button role="option"> over a wrapping <li role="presentation">.
      if (match.getAttribute && match.getAttribute("role") !== "option") {
        const btn =
          (match.matches && match.matches('button[role="option"]') && match) ||
          match.querySelector && match.querySelector('button[role="option"], [role="option"]');
        if (btn) match = btn;
      }
      await commitComboboxOption(match, control);
      await new Promise((resolve) => setTimeout(resolve, 200));
    } else {
      // Highlighted single match: Enter often commits UKG Ultimate selects.
      try {
        element.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            bubbles: true,
            cancelable: true,
          })
        );
        element.dispatchEvent(
          new KeyboardEvent("keyup", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            bubbles: true,
            cancelable: true,
          })
        );
        await new Promise((resolve) => setTimeout(resolve, 200));
      } catch {
        /* ignore */
      }
    }

    // Still open with an exact option → force another click (commitComboboxOption used to
    // short-circuit on typed display text).
    if (element.getAttribute && element.getAttribute("aria-expanded") === "true") {
      options = collectOptions();
      match =
        options.find((o) => cleanedText(o).toLowerCase() === wantLow) ||
        options.find((o) => ((o.getAttribute && o.getAttribute("title")) || "").toLowerCase() === wantLow);
      if (match) {
        const clickEl =
          (match.matches && match.matches('button[role="option"], [role="option"]') && match) ||
          (match.querySelector && match.querySelector('button[role="option"], [role="option"]')) ||
          match;
        try {
          if (typeof simulateClick === "function") simulateClick(clickEl);
          clickEl.click();
        } catch {
          /* ignore */
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    const closed =
      !element.getAttribute || element.getAttribute("aria-expanded") !== "true";
    const ok =
      (comboboxValueCommitted(element, want) || isReactSelectAlreadySet(element, want)) &&
      (closed ||
        ![...document.querySelectorAll('[role="option"][aria-selected="false"]')].some(
          (o) => cleanedText(o).toLowerCase() === wantLow
        ));
    console.info(
      `[Auto Fill][country] force "${want}" -> ${ok ? "ok" : "FAILED"} (display="${reactSelectDisplayValue(element)}" expanded=${element.getAttribute && element.getAttribute("aria-expanded")})`
    );
    return ok;
  }

  // Workday multiselect display: committed value is selectedItem chip /
  // promptSelectionLabel — never the Search input .value (sonoco 20261201T203536Z left
  // Poland (+48) chip in place while display read "" and retyped into Search).
  function workdayMultiSelectDisplay(element) {
    if (!element || !element.closest) return "";
    const root =
      element.closest('[data-automation-id="multiSelectContainer"]') ||
      element.closest('[data-uxi-widget-type="multiselect"]') ||
      element.closest('[data-automation-id="multiselectInputContainer"]');
    if (!root) return "";
    const chips = [...root.querySelectorAll('[data-automation-id="selectedItem"]')]
      .map((n) => {
        const aria = String(n.getAttribute("aria-label") || "")
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        const text = cleanedText(n)
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        return aria || text;
      })
      .filter((t) => t && !isGenericSelectPlaceholder(t) && !/^\d+\s+items?\s+selected$/i.test(t));
    if (chips.length) return chips.join(", ");
    const labelEl = root.querySelector('[data-automation-id="promptSelectionLabel"]');
    const label = labelEl && cleanedText(labelEl);
    if (label && !isGenericSelectPlaceholder(label)) return label;
    return "";
  }

  function reactSelectDisplayValue(element) {
    const wdChip = workdayMultiSelectDisplay(element);
    if (wdChip) return wdChip;
    if (element && element.classList && element.classList.contains("fab-SelectToggle")) {
      const valueNode =
        element.querySelector(".fab-SelectToggle__value") ||
        element.querySelector("[class*='fab-SelectToggle__value']");
      if (valueNode) {
        const t = cleanedText(valueNode);
        if (t && !isGenericSelectPlaceholder(t)) return t;
      }
      const placeholder = element.querySelector(".fab-SelectToggle__placeholder");
      if (placeholder && cleanedText(placeholder)) {
        const t = cleanedText(placeholder);
        if (t && !/^[\u2013\u2014-]?\s*select\s*[\u2013\u2014-]?$/i.test(t.replace(/\u2013/g, "-"))) {
          return t;
        }
      }
      return "";
    }
    if (isSuccessFactorsPicklist(element)) {
      const title = (element.getAttribute && element.getAttribute("title")) || "";
      const placeholder = (element.getAttribute && element.getAttribute("placeholder")) || "";
      if (title && title !== placeholder && !/^no\s+selection$/i.test(title.trim())) {
        return title.trim();
      }
      return "";
    }
    // Workday questionnaire: <button aria-haspopup="listbox">Yes</button> — committed value is
    // the button's own text (or aria-label minus "Required"). Without this, Yes clicks looked
    // uncommitted and Autofill burned ~50s then left the field unmatched
    // (abb-wd3…20260813T185959Z "legally entitled to work").
    if (
      element &&
      element.tagName === "BUTTON" &&
      (element.getAttribute("aria-haspopup") === "listbox" || element.getAttribute("aria-haspopup") === "true")
    ) {
      const raw = String(element.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      // Bare "Select One" OR "Field Title Select One" (Workday aria-label) = empty
      // (sonoco/entrust/myhrabc 20261201T191xxxZ skipped required dropdowns as already-set).
      if (raw && !isGenericSelectPlaceholder(raw) && !/\bselect\s+one\b/i.test(raw)) {
        return raw.replace(/[;,\s]+$/g, "").trim() || raw;
      }
      const aria = ((element.getAttribute("aria-label") || "") + "")
        .replace(/\s*required\s*$/i, "")
        .replace(/\s+/g, " ")
        .trim();
      if (aria && !isGenericSelectPlaceholder(aria) && !/\bselect\s+one\b/i.test(aria)) {
        return aria.replace(/[;,\s]+$/g, "").trim() || aria;
      }
      return "";
    }
    // Committed react-select value is the chip / single-value, never the filter <input>.
    // Reading `.value` first treated typed "LinkedIn Post" as committed, then the next
    // attempt typed "LinkedIn Ad" / "LinkedIn Jobs" and each click toggled a multi-select
    // chip off/on (lokainc hear-about).
    const control = element && element.closest && element.closest('[class*="__control"]');
    if (control) {
      const single = control.querySelector('[class*="__single-value"]');
      if (single && cleanedText(single)) return cleanedText(single);
      const multi = [...control.querySelectorAll('[class*="__multi-value__label"]')]
        .map((el) => cleanedText(el))
        .filter(Boolean);
      if (multi.length) return multi.join(", ");
    }
    // Oracle cx-select (and other ARIA combobox <input>s): the committed answer lives in
    // `.value`, not textContent — cleanedText() always returned "" so every fill looked
    // uncommitted (fa-euwp…oraclecloud.com 20260812T182256Z).
    const reactSelectFilter =
      element &&
      element.closest &&
      element.closest(".select-shell, [class*='__control']");
    // UKG Ultimate select-module: while aria-expanded=true, `.value` is filter text only
    // (apply-ukg-com-20261201T182254Z Country "Poland" still showing an unselected option).
    const ukgSelectFilterOpen =
      element &&
      element.getAttribute &&
      element.getAttribute("role") === "combobox" &&
      element.getAttribute("aria-expanded") === "true" &&
      element.closest &&
      element.closest('[class*="select-module_select"], [data-test-id*="country" i], [id*="q_country"]');
    // Workday Search box .value is filter text only — not the committed display.
    const isWorkdaySearchBox =
      element &&
      element.getAttribute &&
      (element.getAttribute("data-automation-id") === "searchBox" ||
        element.getAttribute("data-uxi-widget-type") === "selectinput" ||
        Boolean(element.closest && element.closest('[data-automation-id="multiSelectContainer"]')));
    // Workable QA illustrated-input: `.value` is type-to-filter text only until React commits
    // the hidden mirror (apply-workable-com-20261204T173741Z: "B2B contract" shown, still required).
    const isWorkableQaFilter =
      typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element);
    if (isWorkableQaFilter) {
      if (typeof workableQaSelectCommitted === "function" && workableQaSelectCommitted(element)) {
        const v = String(element.value || "").trim();
        if (v && !isGenericSelectPlaceholder(v)) return v;
      }
      return "";
    }
    if (
      !reactSelectFilter &&
      !ukgSelectFilterOpen &&
      !isWorkdaySearchBox &&
      element &&
      (element.tagName === "INPUT" || element.tagName === "TEXTAREA") &&
      String(element.value || "").trim()
    ) {
      const v = String(element.value).trim();
      const ph = (element.getAttribute("placeholder") || "").trim();
      const hint =
        (element.closest &&
          element.closest(".cx-select-container") &&
          element.closest(".cx-select-container").querySelector(".input-field__label") &&
          element.closest(".cx-select-container").querySelector(".input-field__label").textContent) ||
        "";
      if (v && v !== ph && !isGenericSelectPlaceholder(v) && !/country\s*code/i.test(v)) {
        // Ashby/Places typeahead: `.value` is filter text while the menu is open — including
        // "Warsaw, Poland" (comma present). Treating that as display made SUCCESS fire without
        // a real option commit (jobs-ashbyhq-com-20261210T053526Z: expanded stayed true, final
        // value=""). Only trust `.value` after the list closes.
        const locationTypeahead =
          typeof isLocationTypeaheadInput === "function" && isLocationTypeaheadInput(element);
        if (locationTypeahead && element.getAttribute && element.getAttribute("aria-expanded") === "true") {
          return "";
        }
        if (locationTypeahead && !/,/.test(v)) {
          return "";
        }
        if (!hint || v.toLowerCase() !== String(hint).trim().toLowerCase()) {
          return v;
        }
      }
    }
    // Rippling ATS (ats.rippling.com): the combobox div itself holds the selected label
    // (e.g. id=field-59 text "8 to 10 Years") — no react-select __single-value. Without this,
    // comboboxValueCommitted always saw "" and discovery retry tried every years-band for ~7s
    // each while the menu stayed open (confirmed live).
    if (element && element.getAttribute && element.getAttribute("role") === "combobox") {
      const own = cleanedText(element);
      if (
        own &&
        !isGenericSelectPlaceholder(own) &&
        !/^(select|choose)(\s+\.{0,3})?$/i.test(own.trim())
      ) {
        const ariaLabel = ((element.getAttribute("aria-label") || "") + "").trim();
        if (!ariaLabel || own.toLowerCase() !== ariaLabel.toLowerCase()) return own;
      }
    }
    return "";
  }

  // Places picks expand the profile city ("Warsaw, Poland" → "Warsaw, Masovian Voivodeship,
  // Poland"). Neither string includes the other, so a naive includes() treated a good pick as
  // uncommitted and clearReactSelectSelection wiped it before refill (20261210T060542Z).
  function locationPlacesDisplayMatches(display, desiredText) {
    const cur = String(display || "").toLowerCase().trim();
    const want = String(desiredText || "").toLowerCase().trim();
    if (!cur || !want) return false;
    if (cur === want || cur.includes(want) || want.includes(cur)) return true;
    if (cur.startsWith(want + ",") || cur.startsWith(want + " ")) return true;
    if (want.startsWith(cur + ",") || want.startsWith(cur + " ")) return true;
    const cityWant = want.split(",")[0].trim();
    const cityCur = cur.split(",")[0].trim();
    if (
      cityWant &&
      cityCur &&
      cityWant === cityCur &&
      (/,/.test(cur) || cur.length >= cityWant.length)
    ) {
      return true;
    }
    return false;
  }

  function comboboxValueCommitted(element, desiredText) {
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      return true;
    }
    if (isReactSelectAlreadySet(element, desiredText)) return true;
    // Workable: typed filter text ≠ selected. Require hidden QA_* mirror + no data-error
    // (apply-workable-com-20261204T173741Z).
    if (typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element)) {
      if (typeof workableQaSelectCommitted === "function" && !workableQaSelectCommitted(element)) {
        return false;
      }
    }
    // UKG Ultimate Country/etc.: open menu + typed filter is not a commit
    // (apply-ukg-com-20261201T182254Z).
    if (
      element &&
      element.getAttribute &&
      element.getAttribute("role") === "combobox" &&
      element.getAttribute("aria-expanded") === "true" &&
      element.closest &&
      element.closest('[class*="select-module_select"], [data-test-id*="country" i], [id*="q_country"]')
    ) {
      return false;
    }
    // Ashby/Places typeahead: open + typed filter is not a commit
    // (jobs-ashbyhq-com-20261210T053526Z SUCCESS while expanded=true → empty value).
    if (
      element &&
      element.getAttribute &&
      element.getAttribute("aria-expanded") === "true" &&
      typeof isLocationTypeaheadInput === "function" &&
      isLocationTypeaheadInput(element)
    ) {
      return false;
    }
    const display = reactSelectDisplayValue(element);
    if (!display || isGenericSelectPlaceholder(display)) return false;
    if (!desiredText) return true;
    const target = (desiredText || "").toLowerCase().trim();
    const cur = display.toLowerCase();
    if (cur === target || cur.startsWith(target + ",") || cur.startsWith(target + " ")) return true;
    if (
      typeof isLocationTypeaheadInput === "function" &&
      isLocationTypeaheadInput(element) &&
      locationPlacesDisplayMatches(display, desiredText)
    ) {
      return true;
    }
    const isDialPicker =
      (element.closest && element.closest(".phone-input__country")) ||
      (typeof isPhoneDialCodePicker === "function" && isPhoneDialCodePicker(element));
    if (isDialPicker) {
      const digits = String(
        (typeof profile !== "undefined" && profile && profile.contact && profile.contact.phone) || ""
      ).replace(/[^\d+]/g, "");
      const code = display.trim();
      if (/^\+\d{1,4}$/.test(code)) {
        // Any +NN used to count as committed (lokainc 20260813T112331Z: +1 skipped Poland re-fill).
        if (digits.startsWith(code)) return true;
        const bare = code.replace(/^\+/, "");
        const digitsOnly = digits.replace(/^\+/, "");
        if (bare && digitsOnly.startsWith(bare)) return true;
        return false;
      }
      const bareCountry = cur.replace(/\s*\+\d{1,4}\s*$/, "").trim();
      if (bareCountry && (bareCountry === target || bareCountry.startsWith(target) || target.includes(bareCountry))) {
        return true;
      }
    }
    if (
      /linkedin/i.test(target) &&
      !/^https?:/i.test(target) &&
      /linkedin/i.test(cur) &&
      !/^https?:/i.test(cur)
    ) {
      return true;
    }
    return cur.includes(target) || target.includes(cur);
  }

  function comboboxFieldLabel(element) {
    if (!element) return "";
    const af = element.getAttribute && element.getAttribute("data-af-label");
    if (af) return af;
    const labelledBy = element.getAttribute && element.getAttribute("aria-labelledby");
    if (labelledBy && typeof document !== "undefined") {
      const id = String(labelledBy).split(/\s+/).find(Boolean);
      const node = id && document.getElementById(id);
      const text = node && (node.textContent || "").replace(/\s*\*\s*$/, "").trim();
      if (text) return text;
    }
    return (element.id || "") + "";
  }

  function comboboxHasDisplayValue(element) {
    const display = reactSelectDisplayValue(element);
    return Boolean(display && !isGenericSelectPlaceholder(display));
  }

  function answerCouldMatchOptions(answer, optionLabels) {
    const a = String(answer || "").toLowerCase().trim();
    if (!a) return false;
    if (!optionLabels || !optionLabels.length) return true;
    return optionLabels.some((o) => {
      const t = String(o).toLowerCase().trim();
      return (
        t === a ||
        t.startsWith(a + ",") ||
        t.startsWith(a + " ") ||
        t.startsWith(a) ||
        a.startsWith(t) ||
        t.includes(a) ||
        a.includes(t)
      );
    });
  }

  function comboboxTrace(element, event, detail) {
    const label = comboboxFieldLabel(element) || "(no label)";
    const id = (element && element.id) || "?";
    const display = reactSelectDisplayValue(element);
    console.info(`[Auto Fill][combobox] "${label}" id=${id} ${event}`, { display, ...(detail || {}) });
  }

  function watchComboboxDisplay(element, reason) {
    const label = comboboxFieldLabel(element) || "(no label)";
    let lastSeen = reactSelectDisplayValue(element);
    let watchTicks = 0;
    comboboxTrace(element, `watch start (${reason})`, { displayBefore: lastSeen });
    const watchId = setInterval(() => {
      watchTicks++;
      const now = reactSelectDisplayValue(element);
      if (now !== lastSeen) {
        console.warn(
          `[Auto Fill][combobox-watch] "${label}" id=${element.id || "?"} display changed: "${lastSeen}" -> "${now}" (${reason}, ~${watchTicks * 400}ms)`
        );
        lastSeen = now;
      }
      if (watchTicks >= 300) clearInterval(watchId);
    }, 400);
  }



  // Greenhouse remix react-select keeps options + onChange on React fibers — readable without
  // opening menus (executeScript-injected funcs cannot rely on module-level helpers; must live
  // inside runAutofillInPage / fillGeneratedAnswersInPage).
  function greenhouseReactFiberKey(el) {
    return Object.keys(el || {}).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
  }

  function flattenGreenhouseSelectOptions(opts) {
    const out = [];
    for (const o of opts || []) {
      if (!o) continue;
      if (Array.isArray(o.options)) out.push(...flattenGreenhouseSelectOptions(o.options));
      else out.push(o);
    }
    return out;
  }

  function greenhouseSelectStateFromProps(p) {
    const sp = p && p.selectProps;
    const onChange = (sp && typeof sp.onChange === "function" && sp.onChange) || p.onChange;
    if (typeof onChange !== "function") return null;
    const rawOpts = (sp && sp.options) || p.options;
    const hasSelectShape =
      Array.isArray(rawOpts) ||
      p.classNamePrefix === "select" ||
      (sp && (sp.classNamePrefix === "select" || typeof sp.onChange === "function"));
    if (!hasSelectShape) return null;
    return {
      onChange,
      options: flattenGreenhouseSelectOptions(rawOpts || []),
      isMulti: Boolean((sp && sp.isMulti) || p.isMulti),
      value: sp && "value" in sp ? sp.value : p.value,
    };
  }

  function findGreenhouseReactSelect(element) {
    const roots = [element];
    const shell = element.closest && element.closest(".select-shell");
    const control = element.closest && element.closest('[class*="__control"]');
    if (shell) roots.push(shell);
    if (control) roots.push(control);
    for (const root of roots) {
      const key = greenhouseReactFiberKey(root);
      if (!key) continue;
      let fiber = root[key];
      while (fiber) {
        const p = fiber.memoizedProps || fiber.pendingProps || {};
        const state = greenhouseSelectStateFromProps(p);
        if (state) return state;
        fiber = fiber.return;
      }
    }
    return null;
  }

  function pickGreenhouseReactOption(rs, desiredText) {
    const want = String(desiredText || "").trim();
    const wantLow = want.toLowerCase();
    const opts = flattenGreenhouseSelectOptions(rs.options || []);
    return (
      opts.find((o) => String(o.label || "").trim().toLowerCase() === wantLow) ||
      opts.find((o) => String(o.value ?? "").toString().toLowerCase() === wantLow) ||
      opts.find((o) => {
        const lab = String(o.label || "").trim().toLowerCase();
        return lab && (lab.includes(wantLow) || wantLow.includes(lab));
      }) ||
      null
    );
  }

  function fillGreenhouseViaReactFiber(element, desiredText) {
    if (!element.closest || !element.closest(".select-shell")) return false;
    const rs = findGreenhouseReactSelect(element);
    if (!rs) return false;
    const picked = pickGreenhouseReactOption(rs, desiredText);
    if (!picked) return false;
    try {
      // react-select isMulti onChange expects an array. Passing a single option object is a
      // no-op — display stays empty, verify fails, menu reopens (lokainc hear-about `[]`).
      if (rs.isMulti) {
        const cur = Array.isArray(rs.value) ? rs.value.filter(Boolean) : rs.value ? [rs.value] : [];
        const same = (a, b) =>
          a &&
          b &&
          (a === b ||
            String(a.value ?? "") === String(b.value ?? "") ||
            String(a.label || "").toLowerCase() === String(b.label || "").toLowerCase());
        const next = cur.some((v) => same(v, picked)) ? cur : cur.concat([picked]);
        rs.onChange(next, { action: "select-option", option: picked });
      } else {
        rs.onChange(picked, { action: "select-option", option: picked });
      }
      return comboboxValueCommitted(element, desiredText);
    } catch {
      return false;
    }
  }

  function discoverGreenhouseOptionsFromFiber(element) {
    const rs = findGreenhouseReactSelect(element);
    if (!rs || !rs.options || !rs.options.length) return [];
    const seen = new Set();
    const out = [];
    for (const o of flattenGreenhouseSelectOptions(rs.options)) {
      const t = String(o.label || o.value || "").trim();
      if (!t || isGenericSelectPlaceholder(t) || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  function isReactSelectAlreadySet(element, desiredText) {
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      return true;
    }
    const current = reactSelectDisplayValue(element);
    if (!current || isGenericSelectPlaceholder(current)) return false;
    // Greenhouse's phone dial-code picker (see isPhoneDialCodePicker) always commits as a bare
    // "+NN" display (flag + calling code) no matter whether it was picked by typing the code OR
    // the country name - comparing that against a country-name target ("poland") can never find
    // any textual overlap, so every genuinely successful pick on this widget kept reading back
    // as "not committed" here, forcing tryGreenhouseRemixSelect through all 4 fallback tiers
    // every single run even though tier 2's very first click already landed correctly. Confirmed
    // live via console logs showing a real click committed on poll #0 yet still reported failed.
    // Checking the SHAPE alone ("does this look like some +NN code") isn't enough by itself -
    // confirmed live, Greenhouse's own app can reset this field to a DIFFERENT but still
    // validly-shaped code (e.g. "+374" for Armenia) at some point during a run. Without the
    // stricter check, this would wrongly report "already correct" the moment ANYTHING later
    // calls fillReactSelectByClick on this element again (a re-fill attempt, or the final
    // reverify pass), short-circuiting before ever attempting to click the real target and
    // silently leaving the wrong value in place. Any GENUINELY correct calling code must be a
    // literal PREFIX of the profile's own full phone number, so checking that directly verifies
    // the actual value, not just its shape.
    if (isPhoneDialCodePicker(element)) {
      const digits = String((profile && profile.contact && profile.contact.phone) || "").replace(/[^\d+]/g, "");
      const code = current.trim();
      if (/^\+\d{1,4}$/.test(code)) {
        if (digits.startsWith(code)) return true;
        const bare = code.replace(/^\+/, "");
        const digitsOnly = digits.replace(/^\+/, "");
        if (bare && digitsOnly.startsWith(bare)) return true;
      }
    }
    const target = (desiredText || "").toLowerCase().trim();
    const cur = current.toLowerCase();
    if (!target) return false;
    if (cur === target || cur.startsWith(target + ",") || cur.startsWith(target + " ")) return true;
    if (cur.includes(target) || target.includes(cur)) return true;
    const countryHint = ((profile && profile.contact && profile.contact.country) || "").toLowerCase().trim();
    if (countryHint && cur.includes(target) && cur.includes(countryHint)) return true;
    // Location autocomplete often commits a richer place string than the query
    // ("Warsaw, Poland" → "Warsaw, Mazovia, Poland"). Treat city(+country) match as done so a
    // second Auto Fill pass doesn't reopen the City dropdown (SmartRecruiters 20261130T174056Z).
    const cityOnly = target.split(",")[0].trim();
    if (
      cityOnly &&
      cityOnly.length >= 2 &&
      (cur === cityOnly || cur.startsWith(cityOnly + ",") || cur.startsWith(cityOnly + " "))
    ) {
      if (!countryHint || cur.includes(countryHint)) return true;
    }
    return false;
  }

  function comboboxOpenTarget(element) {
    if (isSuccessFactorsPicklist(element)) return successFactorsPicklistOpenTarget(element);
    if (isOracleCxSelect(element)) return oracleCxSelectOpenTarget(element);
    const control = element.closest && element.closest('[class*="__control"]');
    if (control && element.closest(".select-shell, .select__container")) {
      const toggle = control.querySelector(
        'button[aria-label*="Toggle" i], button[aria-label*="flyout" i], .select__indicators button'
      );
      if (toggle) return toggle;
    }
    return control || element;
  }

  function findComboboxOptions(prefix, before, element = null) {
    const isVisibleLocal = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const isFreshAndVisible = (el) => !before.has(el) && isVisibleLocal(el) && !isDisabledComboboxOption(el);

    if (element && isSuccessFactorsPicklist(element)) {
      const sfOpts = findSuccessFactorsPicklistOptions(element, before);
      if (sfOpts.length) return sfOpts;
    }
    if (element && isOracleCxSelect(element)) {
      const cxOpts = findOracleCxSelectOptions(element, before);
      if (cxOpts.length) return cxOpts;
    }

    const collectSrOptions = (root, requireFresh) => {
      const vis = isVisibleLocal;
      const raw = querySelectorAllDeep(
        "spl-select-option, spl-dropdown-item, .c-spl-dropdown-item, .c-spl-autocomplete-default-option",
        root
      ).filter((el) => (!requireFresh || !before.has(el)) && !isDisabledComboboxOption(el));
      const hosts = [];
      const seen = new Set();
      for (const o of raw) {
        const clickable = resolveOptionClickTarget(o);
        if (seen.has(clickable) || isDisabledComboboxOption(clickable)) continue;
        if (!vis(clickable) && !vis(o)) continue;
        seen.add(clickable);
        hosts.push(clickable);
      }
      return hosts;
    };

    const ownMenu = element && reactSelectMenuForElement(element);
    if (ownMenu) {
      const scoped = [...ownMenu.querySelectorAll('[class*="__option"], [role="option"]')].filter(isFreshAndVisible);
      if (scoped.length) return scoped;
      // SmartRecruiters <spl-select-option> puts role=option in shadow, so the light-DOM
      // query above is empty. Menu is often already open (not "fresh"). Without this,
      // aria-expanded early-return yielded 0 options (jobs-smartrecruiters-com-20260813T160201Z).
      const srInMenu = collectSrOptions(ownMenu, false);
      if (srInMenu.length) return srInMenu;
      const isSrCombo =
        (element.closest && element.closest("spl-autocomplete")) ||
        (typeof closestCrossingShadow === "function" && closestCrossingShadow(element, "spl-autocomplete"));
      // Async react-select menus (Greenhouse Location/City): listbox exists but options load
      // after typing — keep polling instead of falling through to another field's listbox.
      if (element.getAttribute("aria-expanded") === "true" && !isSrCombo) return [];
    }

    // Prefer SmartRecruiters autocomplete rows before generic leaf heuristics.
    const srRaw = collectSrOptions(null, true);
    if (srRaw.length) return srRaw;
    // SR select menus often keep <spl-select-option> in the DOM (not "fresh") — confirmed live
    // IFS 20260813T184723Z: hear-about discovery -> 0 while LinkedIn options existed.
    if (
      element &&
      (element.getAttribute("aria-expanded") === "true" ||
        /smartrecruiters\.com$/i.test(location.hostname || ""))
    ) {
      const srAny = collectSrOptions(null, false);
      if (srAny.length) return srAny;
    }

    if (prefix) {
      for (const menu of querySelectorAllDeep(`[class*="${prefix}__menu"]`)) {
        if (!menuBelongsToElement(menu, element)) continue;
        const opts = [...menu.querySelectorAll(`[class*="${prefix}__option"]`)].filter(isFreshAndVisible);
        if (opts.length) return opts;
      }
    }
    // Some ARIA comboboxes use the "tree" popup pattern (`aria-haspopup="tree"`, a legitimate
    // APG variant) instead of the more common "listbox" one — options are `role="treeitem"`
    // inside a `role="tree"` container, not `role="option"` inside `role="listbox"`. Confirmed
    // live on an Angular CDK-based ATS "Country" field built exactly this way. `role="menu"`/
    // `role="menuitem"` covers a Homerun-style ATS "select all that apply" dropdown that
    // repurposes the ARIA menu pattern for a pick-list instead of navigation.
    for (const listbox of querySelectorAllDeep('[role="listbox"], [role="grid"], [cmdk-list], [role="tree"], [role="menu"]')) {
      if (isPhoneCountryListbox(listbox)) continue;
      const opts = [...listbox.querySelectorAll('[role="option"], [role="gridcell"], [role="row"], [cmdk-item], [role="treeitem"], [role="menuitem"]')].filter(isFreshAndVisible);
      if (opts.length) return opts;
    }
    // Comeet / Bootstrap `dropdown-menu`: options are `<li><a><div class="option-title">…`.
    // No ARIA listbox roles. Prefer the clickable `<a>` (ng-click sets the answer).
    const bootstrapItems = [];
    for (const menu of document.querySelectorAll(".dropdown-menu, [uib-dropdown-menu], ul.dropdown-menu")) {
      for (const a of menu.querySelectorAll("li a, a.notBranded")) {
        if (!isFreshAndVisible(a) || isDisabledComboboxOption(a)) continue;
        const text = (a.textContent || "").trim();
        if (!text || text.length > 80) continue;
        bootstrapItems.push(a);
      }
    }
    if (bootstrapItems.length) return bootstrapItems;
    const anyOptionRole = querySelectorAllDeep('[role="option"], [role="treeitem"], [role="menuitem"]').filter(isFreshAndVisible);
    if (anyOptionRole.length) return anyOptionRole;
    // Workday prompt listbox rows (data-automation-id=promptOption) — often lack role=option
    // until fully painted; leaf heuristic below can return a single unrelated node
    // (abb-wd3…20260813T185959Z entitled discovery → 1 option).
    const promptOpts = querySelectorAllDeep('[data-automation-id="promptOption"]').filter(isFreshAndVisible);
    if (promptOpts.length) return promptOpts;
    return querySelectorAllDeep("li, div, span, button").filter((el) => {
      if (before.has(el)) return false; // only elements that appeared after the click
      if (el.closest && el.closest(".iti, .iti--container")) return false;
      if (el.children.length > 2) return false; // leaf-ish only, not a whole container
      const text = (el.textContent || "").trim();
      if (!text || text.length > 80) return false; // an option is short text, not a paragraph
      return isVisibleLocal(el) && !isDisabledComboboxOption(el);
    });
  }

  // Long option lists (a full country picker, especially) are often virtualized — only the
  // items currently scrolled into view actually exist in the DOM at all, so a target far down
  // an alphabetical list (e.g. "Poland") is genuinely absent right after opening, no matter how
  // thorough the option search is. Confirmed live: an Angular CDK-based ATS renders its
  // "Country" options inside a `cdk-virtual-scroll-viewport` and only ~20 (Afghanistan..Austria)
  // exist in the DOM at the initial scroll position. That same panel renders its own fresh
  // "Search" input once opened (distinct from the field's closed-state control, which never
  // appears in `before`) — typing into it, the same narrowing a real user would do, is what
  // actually renders the matching option into the DOM. react-select's own control input isn't
  // "fresh" (it existed before the click) and gets excluded via `excludeEl`, so this is a no-op
  // for comboboxes that don't have a separate filter box.
  function findFreshFilterInput(before, excludeEl) {
    const candidates = [...document.querySelectorAll('input[type="search"], input[type="text"], input:not([type])')];
    return (
      candidates.find((el) => {
        if (el === excludeEl || before.has(el)) return false;
        // A react-select build can render its own hidden native-validation proxy input right
        // alongside the real one - confirmed live on Greenhouse's "remix" flavor:
        // `<input required="" tabindex="-1" aria-hidden="true" class="...requiredInput"
        // value="">`, no `type` attribute at all, so it matches this same candidate selector.
        // Without excluding it, this proxy can get mistaken for the field's own fresh filter
        // box - the desired text gets typed into an invisible, non-functional decoy instead of
        // the field the user actually sees, leaving the REAL input (and the option search that
        // depends on it) never actually triggered, silently, with no error and no visible typed
        // text anywhere on the page. `rect.width <= 1 || rect.height <= 1` (not just `> 0`)
        // catches the same near-zero-but-technically-nonzero decoy sizing already handled
        // elsewhere (field-detector.js's isVisible has the identical guard, for the same reason).
        if (el.getAttribute("aria-hidden") === "true" || (el.closest && el.closest('[aria-hidden="true"]'))) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
      }) || null
    );
  }


  async function dismissOpenGreenhouseComboboxes(exceptEl) {
    for (const combo of document.querySelectorAll('[role="combobox"]')) {
      if (exceptEl && combo === exceptEl) continue;
      if (!combo.closest(".select-shell") && !combo.closest(".phone-input__country")) continue;
      if (
        exceptEl &&
        exceptEl.closest &&
        combo.closest(".select-shell") &&
        exceptEl.closest(".select-shell") === combo.closest(".select-shell")
      ) {
        continue;
      }
      const control = combo.closest('[class*="__control"]');
      const expanded =
        combo.getAttribute("aria-expanded") === "true" ||
        (control && control.getAttribute("aria-expanded") === "true");
      if (!expanded) continue;
      const init = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      combo.dispatchEvent(new KeyboardEvent("keydown", init));
      combo.dispatchEvent(new KeyboardEvent("keyup", init));
      const closedLabel = comboboxFieldLabel(combo) || combo.id || "?";
      const closedDisplay = reactSelectDisplayValue(combo);
      combo.blur();
      await new Promise((resolve) => setTimeout(resolve, 80));
      console.info(
        `[Auto Fill][combobox-dismiss] closed other open menu: "${closedLabel}" id=${combo.id || "?"} display="${closedDisplay}"`
      );
    }
  }

  function isDialCodeTargetReasonable(desiredText) {
    const want = String(desiredText || "").trim();
    if (!want) return false;
    if (/^\+\d{1,4}$/.test(want)) return true;
    if (/^(yes|no)$/i.test(want)) return true;
    const country = ((profile && profile.contact && profile.contact.country) || "").trim();
    if (!country) return true;
    const w = want.toLowerCase();
    const c = country.toLowerCase();
    return w === c || w.startsWith(c) || c.startsWith(w) || c.includes(w) || w.includes(c);
  }

  // Greenhouse Location (City) / Google Places react-select:
  // click → type query (keep focus) → wait until search finishes → pick top result → close.
  // nativeSet blurs after typing which cancels Places (confirmed live: open/close with no
  // visible "Warsaw" typing and empty waits).
  async function fillGreenhouseLocationPlaces(element, desiredText, controlEl) {
    const desiredRaw = String(desiredText || "").trim();
    let query = desiredRaw;
    // Greenhouse Places: "Warsaw, Poland" returns 0 predictions for ~35s; bare city maps to
    // "Warsaw, Mazowieckie, Poland" immediately (lokainc 20260813T112331Z).
    if (
      (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
      /location\s*\(\s*city\s*\)/i.test((element.getAttribute && element.getAttribute("aria-label")) || "") ||
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element))
    ) {
      const city = query.split(",")[0].trim();
      if (city) query = city;
    }
    const log = (step, extra) => {
      console.info(`[Auto Fill][location] ${step}`, {
        query,
        id: element.id || "?",
        expanded: element.getAttribute("aria-expanded"),
        display: reactSelectDisplayValue(element),
        inputValue: element.value || "",
        ...(extra || {}),
      });
    };
    if (!query) {
      log("abort - empty query");
      return false;
    }
    const readLive = () =>
      String(reactSelectDisplayValue(element) || element.value || "")
        .replace(/\s+/g, " ")
        .trim();
    // Match profile "Warsaw, Poland" OR city "Warsaw" against Places "Warsaw, Masovian…".
    // Also honor data-af-places-committed so GPT/second passes never reopen (20261210T062547Z).
    if (
      element.getAttribute("data-af-places-committed") === "1" ||
      comboboxValueCommitted(element, desiredRaw) ||
      comboboxValueCommitted(element, query) ||
      locationPlacesDisplayMatches(readLive(), desiredRaw) ||
      locationPlacesDisplayMatches(readLive(), query)
    ) {
      log("already committed");
      try {
        element.setAttribute("data-af-places-committed", "1");
      } catch {
        /* ignore */
      }
      // Close a leftover open listbox without clearing the committed place.
      if (element.getAttribute("aria-expanded") === "true") {
        const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", esc));
        element.dispatchEvent(new KeyboardEvent("keyup", esc));
        try {
          element.blur();
        } catch {
          /* ignore */
        }
      }
      return true;
    }

    const isUnusable = (text) => {
      const t = (text || "").trim();
      if (!t) return true;
      return /^(loading(\.{0,3}|…)?|searching(\.{0,3}|…)?|no options?( found)?|no matches?( found)?|type to search|start typing)/i.test(t);
    };
    const isVisibleLocal = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const collectOpts = (root) => {
      if (!root) return [];
      return [...root.querySelectorAll('.select__option, [class*="__option"], [role="option"], [id*="-option-"]')].filter(
        (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node) && !isUnusable(node.textContent)
      );
    };
    const readOptions = () => {
      const shell = element.closest && element.closest(".select-shell");
      if (shell) {
        const inShell = collectOpts(shell);
        if (inShell.length) return inShell;
      }
      const controlsId = element.getAttribute && element.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) {
          const scoped = collectOpts(listbox.closest('[class*="__menu"]') || listbox);
          if (scoped.length) return scoped;
        }
      }
      if (element.getAttribute("aria-expanded") === "true") {
        const comboId = element.id || "";
        if (comboId) {
          try {
            const idOpts = [...document.querySelectorAll(`[id^="react-select-${CSS.escape(comboId)}-option-"]`)].filter(
              (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node) && !isUnusable(node.textContent)
            );
            if (idOpts.length) return idOpts;
          } catch {
            /* ignore */
          }
        }
        const portaled = [];
        for (const menu of document.querySelectorAll(
          '[class*="__menu"], [class*="-menu"], [class*="menu-list"], .select__menu, [role="listbox"]'
        )) {
          const rect = menu.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          portaled.push(...collectOpts(menu));
        }
        if (portaled.length) return portaled;
      }
      return [];
    };
    const menuLoading = () => {
      // Scope to THIS widget. A document-wide query matches leftover spinners on Country /
      // other react-selects and then we never read Places options (lokainc 20260813T133621Z).
      const roots = [];
      const shell = element.closest && element.closest(".select-shell");
      if (shell) roots.push(shell);
      const control =
        (element.closest && element.closest('[class*="__control"]')) || element.parentElement;
      if (control) roots.push(control);
      const controlsId = element.getAttribute && element.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) roots.push(listbox.closest('[class*="__menu"]') || listbox);
      }
      const sel =
        '[class*="__loadingIndicator"], [class*="__loading-indicator"], [class*="loading-indicator"]';
      for (const root of roots) {
        if (!root || !root.querySelector) continue;
        const spin = root.querySelector(sel);
        if (!spin) continue;
        const rect = spin.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
      }
      return false;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const ashbyLoc = typeof isAshbyLocationField === "function" && isAshbyLocationField(element);
    // Ashby: try city then country tokens until one Places pick commits (competing autofillers
    // on ashbyhq do the same — Warsaw alone can yield only a highlight).
    const locationSearchTerms = (() => {
      if (!ashbyLoc) return [query];
      const seen = new Set();
      const out = [];
      const add = (term) => {
        const t = String(term || "").trim();
        if (!t || t.length <= 2 || /^\d+$/i.test(t)) return;
        const key = t.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(t);
      };
      add(query);
      for (const part of desiredRaw.split(/[\s,/|_]+/)) add(part);
      return out.slice(0, 4);
    })();

    // Ashby autocomplete opens on typing, not on click — click/open/click again reopens an
    // empty menu after a good pick (20261210T062547Z: SUCCESS then value="" expanded=true).
    if (ashbyLoc) {
      log("1 ashby focus (no open-click)", { searchTerms: locationSearchTerms });
      try {
        element.focus();
      } catch {
        /* ignore */
      }
      await sleep(80);
    } else {
      log("1 open");
      const toggle = controlEl || comboboxOpenTarget(element) || element;
      try {
        element.focus();
      } catch {
        /* ignore */
      }
      simulateClick(toggle);
      await sleep(220);
      if (element.getAttribute("aria-expanded") !== "true") {
        log("1b not expanded - click again");
        simulateClick(toggle);
        await sleep(280);
      }
      log("1c after open");
    }

    const readDisp = () =>
      String(reactSelectDisplayValue(element) || element.value || "")
        .replace(/\s+/g, " ")
        .trim();
    // Real Places commit looks like "Warsaw, Masovian…" — bare typed "Warsaw" is NOT a commit
    // (20261210T064132Z false SUCCESS with inputValue=Warsaw while menu still open).
    const looksLikePlacePick = (text, term, pickText) => {
      const t = String(text || "").trim();
      if (!t) return false;
      const low = t.toLowerCase();
      const termLow = String(term || "").toLowerCase();
      const cityOnly = termLow.split(",")[0].trim();
      if (low === termLow || low === cityOnly) return false;
      if (pickText && locationPlacesDisplayMatches(t, pickText)) return true;
      if (cityOnly && low.includes(cityOnly) && /,/.test(t) && t.length > cityOnly.length + 2) {
        return true;
      }
      return false;
    };
    const pressEnterOnInput = async () => {
      try {
        // If a place is already committed, do not focus/ArrowDown — that reopens Ashby's
        // listbox on the filled value (20261210T065703Z).
        const liveNow = String(element.value || reactSelectDisplayValue(element) || "").trim();
        if (ashbyLoc && /,/.test(liveNow) && liveNow.length > 5) {
          const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
          element.dispatchEvent(new KeyboardEvent("keydown", esc));
          element.dispatchEvent(new KeyboardEvent("keyup", esc));
          element.blur();
          return;
        }
        element.focus();
        if (ashbyLoc) {
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ArrowDown",
              code: "ArrowDown",
              keyCode: 40,
              which: 40,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
          await sleep(150);
        }
        for (const type of ["keydown", "keypress", "keyup"]) {
          element.dispatchEvent(
            new KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
        }
      } catch {
        /* ignore */
      }
      await sleep(220);
    };

    let ok = false;
    let lastDisplay = "";
    let lastInputVal = "";
    let lastStillOpen = false;

    for (const term of locationSearchTerms) {
      query = term;
      log(`2 type "${term}" (keep focus, no blur)`);
      setComboboxFilterText(element, "", { keepFocus: true });
      await sleep(ashbyLoc ? 40 : 80);
      setComboboxFilterText(element, term, { keepFocus: true });
      log("3 waiting for search results");

      let options = [];
      let stable = 0;
      let lastSig = "";
      // Always read options even while the spinner is up — Bucharest often appears around
      // poll#8 while `__loadingIndicator` is still visible (lokainc 20260813T130714Z success
      // vs 20260813T133621Z: 12-poll cap aborted at poll#10 still-loading). Empty
      // (non-loading) waits still abort quickly so misrouted selects don't burn 8s.
      let emptyPolls = 0;
      const pollLimit = ashbyLoc ? 30 : 50;
      const pollMs = ashbyLoc ? 120 : 200;
      for (let poll = 0; poll < pollLimit; poll++) {
        await sleep(pollMs);
        const found = readOptions();
        const loading = !found.length && menuLoading();
        if (loading) {
          if (poll % 5 === 0) log(`3 poll#${poll} still loading`);
          stable = 0;
          lastSig = "";
          options = [];
          emptyPolls = 0;
          continue;
        }
        const sig = found.map((o) => (o.textContent || "").trim()).join("\0");
        if (!found.length) {
          emptyPolls += 1;
          if (poll % 5 === 0) log(`3 poll#${poll} 0 options`);
          stable = 0;
          lastSig = "";
          options = [];
          if (emptyPolls >= (ashbyLoc ? 8 : 6)) {
            log(`3 abort term - ${emptyPolls} empty polls`);
            break;
          }
          continue;
        }
        if (sig === lastSig) {
          stable += 1;
          options = found;
          if (stable >= 2) {
            log(`3 poll#${poll} stable ${found.length} option(s)`, {
              sample: found.slice(0, 5).map((o) => (o.textContent || "").replace(/\s+/g, " ").trim()),
            });
            break;
          }
        } else {
          lastSig = sig;
          stable = 1;
          options = found;
          log(`3 poll#${poll} saw ${found.length} option(s)`, {
            sample: found.slice(0, 3).map((o) => (o.textContent || "").replace(/\s+/g, " ").trim()),
          });
        }
      }

      if (!options.length) {
        log(`3 no options for term "${term}" — trying next`);
        continue;
      }

      const q = term.toLowerCase();
      const cityOnly = q.split(",")[0].trim();
      const match =
        options.find((o) => (o.textContent || "").trim().toLowerCase() === q) ||
        options.find((o) => {
          const t = (o.textContent || "").trim().toLowerCase();
          return t.startsWith(cityOnly + ",") || t.startsWith(cityOnly + " ");
        }) ||
        options.find((o) => (o.textContent || "").toLowerCase().includes(cityOnly)) ||
        options[0];
      const pickText = (match.textContent || "").replace(/\s+/g, " ").trim();
      log(`4 selecting "${pickText}"`);
      const optionRef = match;
      await commitComboboxOption(match, controlEl || element);
      await sleep(200);
      let afterPick = readDisp();
      // Ashby: option row is often only highlighted — ArrowDown+Enter on the input commits it.
      if (!looksLikePlacePick(afterPick, term, pickText) && element.getAttribute("aria-expanded") === "true") {
        log("4b ArrowDown+Enter to commit highlighted option");
        await pressEnterOnInput();
        afterPick = readDisp();
      }
      if (!looksLikePlacePick(afterPick, term, pickText) && element.getAttribute("aria-expanded") === "true") {
        if (optionRef.isConnected) simulateClick(optionRef);
        await sleep(100);
        await pressEnterOnInput();
        afterPick = readDisp();
      }
      // Option unmounted after a real Ashby Places pick even if display lags briefly.
      if (!looksLikePlacePick(afterPick, term, pickText) && !optionRef.isConnected) {
        await sleep(250);
        afterPick = readDisp();
      }
      if (looksLikePlacePick(afterPick, term, pickText)) {
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await sleep(ashbyLoc ? 550 : 180);
      }
      await sleep(120);
      lastStillOpen = element.getAttribute("aria-expanded") === "true";
      lastDisplay = reactSelectDisplayValue(element);
      lastInputVal = String(element.value || "").trim();
      ok =
        looksLikePlacePick(lastDisplay, term, pickText) ||
        looksLikePlacePick(lastInputVal, term, pickText) ||
        (!lastStillOpen &&
          (comboboxValueCommitted(element, pickText) ||
            (Boolean(lastInputVal) && /,/.test(lastInputVal) && lastInputVal.toLowerCase().includes(cityOnly))));
      log(
        ok
          ? `5 SUCCESS term="${term}" display="${lastDisplay || lastInputVal}"`
          : `5 FAILED term="${term}" display="${lastDisplay}" input="${lastInputVal}" expanded=${lastStillOpen}`
      );
      if (ok) break;
    }

    if (!ok && !locationSearchTerms.length) {
      log("FAILED - empty search terms");
    } else if (!ok) {
      log("FAILED - no Places commit after search terms", { searchTerms: locationSearchTerms });
    }
    if (ok) {
      try {
        element.setAttribute("data-af-places-committed", "1");
      } catch {
        /* ignore */
      }
      if (ashbyLoc) {
        // Ashby floating-ui reopens if the input keeps focus after a pick (20261210T065703Z:
        // SUCCESS expanded=false then dropdown open again with committed=1). Escape + blur +
        // move focus to the next field; never leave the location combobox focused.
        const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
        for (let dismissTry = 0; dismissTry < 4; dismissTry += 1) {
          try {
            element.dispatchEvent(new KeyboardEvent("keydown", esc));
            element.dispatchEvent(new KeyboardEvent("keyup", esc));
            element.blur();
          } catch {
            /* ignore */
          }
          await sleep(80);
          if (element.getAttribute("aria-expanded") !== "true") break;
          try {
            const fieldEntry =
              element.closest &&
              element.closest(".ashby-application-form-field-entry, [data-field-path]");
            const nextEntry = fieldEntry && fieldEntry.nextElementSibling;
            const nextFocus =
              (nextEntry &&
                nextEntry.querySelector &&
                nextEntry.querySelector(
                  'button, input:not([type="hidden"]), textarea, [role="combobox"]'
                )) ||
              null;
            if (nextFocus && nextFocus.focus) nextFocus.focus();
            else if (document.body && document.body.tabIndex >= -1) {
              try {
                document.body.tabIndex = -1;
              } catch {
                /* ignore */
              }
              document.body.focus();
            }
            document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
          } catch {
            /* ignore */
          }
          await sleep(80);
        }
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await sleep(120);
        if (element.getAttribute("aria-expanded") === "true") {
          log("5b WARN menu still open after dismiss — forcing Escape");
          element.dispatchEvent(new KeyboardEvent("keydown", esc));
          element.dispatchEvent(new KeyboardEvent("keyup", esc));
          try {
            element.blur();
          } catch {
            /* ignore */
          }
        }
      } else {
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await dismissOpenGreenhouseComboboxes(element);
      }
    } else {
      const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", esc));
      element.dispatchEvent(new KeyboardEvent("keyup", esc));
      try {
        element.removeAttribute("data-af-places-committed");
      } catch {
        /* ignore */
      }
    }
    return Boolean(ok);
  }

  // RecruitCRM apply forms: Radix dialog + cmdk country search (aria-haspopup="dialog").
  // Confirmed live: closed display is "Not Selected"; typing a city name into the country
  // list never matches — profile.contact.country is the value that commits.
  async function tryFillRecruitCrmCmdkCombobox(element, desiredText) {
    if (!/(^|\.)recruitcrm\.io$/i.test(location.hostname || "") || !/\/apply\//i.test(location.pathname || "")) {
      return false;
    }
    const trigger =
      element && element.getAttribute && element.getAttribute("role") === "combobox"
        ? element
        : element.closest && element.closest('[role="combobox"]');
    if (!trigger || trigger.getAttribute("aria-haspopup") !== "dialog") return false;
    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    if (!target) return false;
    if (comboboxValueCommitted(trigger, desiredText)) return true;

    const openIfNeeded = async () => {
      if (trigger.getAttribute("aria-expanded") === "true") return true;
      simulateClick(trigger);
      trigger.focus();
      await new Promise((resolve) => setTimeout(resolve, 280));
      return trigger.getAttribute("aria-expanded") === "true";
    };
    const findSearchInput = () => {
      const dialogId = trigger.getAttribute("aria-controls");
      const dialog = dialogId && document.getElementById(dialogId);
      if (dialog) {
        const inp = dialog.querySelector('input[cmdk-input], [cmdk-input-wrapper] input');
        if (inp) return inp;
      }
      return document.querySelector('input[cmdk-input]');
    };
    const pickFromCmdk = async (query) => {
      const q = String(query || "").trim();
      if (!q) return false;
      const input = findSearchInput();
      if (!input) return false;
      nativeSet(input, q);
      input.focus();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const items = [...document.querySelectorAll('[cmdk-item][role="option"], [cmdk-item]')].filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const want = norm(q);
      const match =
        items.find((el) => norm(el.textContent) === want) ||
        items.find((el) => norm(el.textContent).startsWith(want)) ||
        items.find((el) => norm(el.textContent).includes(want) || want.includes(norm(el.textContent)));
      if (!match) return false;
      match.click();
      await new Promise((resolve) => setTimeout(resolve, 280));
      return comboboxValueCommitted(trigger, desiredText) || comboboxValueCommitted(trigger, match.textContent);
    };

    const candidates = [desiredText];
    const fieldLabel = comboboxFieldLabel(trigger) || "";
    if (/^location\b/i.test(fieldLabel)) {
      const country =
        (typeof profile !== "undefined" && profile && profile.contact && profile.contact.country
          ? String(profile.contact.country).trim()
          : "") ||
        (String(desiredText).includes(",") ? String(desiredText).split(",").pop().trim() : "");
      if (country && norm(country) !== target) candidates.push(country);
    }
    for (const pick of [...new Set(candidates.map(String).filter(Boolean))]) {
      if (!(await openIfNeeded())) continue;
      if (await pickFromCmdk(pick)) return true;
    }
    return false;
  }

  async function fillReactSelectByClick(element, desiredText) {
    // Workday dial chrome like "1 item selected, Poland (+48)" is not a search query.
    desiredText = String(desiredText || "")
      .replace(/^\d+\s+items?\s+selected,?\s*/i, "")
      .trim();
    // Filled once = stop. Never reopen Places/Ashby location that already has a place value.
    if (typeof locationFieldAlreadyFilled === "function" && locationFieldAlreadyFilled(element, desiredText)) {
      comboboxTrace(element, `skip location already filled -> "${desiredText}"`, {
        displayAtStart: reactSelectDisplayValue(element),
      });
      return true;
    }
    // Diagnostic only (temporary, not a fix): the previous fix (closing this widget down after
    // its own commit) did NOT stop the phone/country picker from being changed by a LATER field's
    // own retry - meaning either (a) some GLOBAL keyboard-routing mechanism is still delivering a
    // later field's own ArrowDown presses to this widget despite it being closed, or (b) the
    // LATER field's own fillReactSelectByClick call is somehow being handed THIS widget's element
    // directly (a stale/colliding data-af-idx stamp resolving to the wrong DOM node, same shape
    // as the earlier findElementByLabel bug) rather than its own intended element. Logging the
    // actual element identity (id + whether it's inside .phone-input__country) every call tells
    // these two apart directly instead of guessing again.
    if (
      (element && element.closest && element.closest(".phone-input__country")) ||
      (typeof isPhoneDialCodePicker === "function" && isPhoneDialCodePicker(element))
    ) {
      console.warn(
        `[Auto Fill][phone-watch] fillReactSelectByClick called on the COUNTRY PICKER itself with desiredText="${desiredText}" (element id="${element.id || ""}")`
      );
      if (typeof isDialCodeTargetReasonable === "function" && !isDialCodeTargetReasonable(desiredText)) {
        console.warn(
          `[Auto Fill][phone-watch] refusing non-country value "${desiredText}" on dial-code picker (id="${element.id || ""}")`
        );
        return false;
      }
    }
    if (await tryFillRecruitCrmCmdkCombobox(element, desiredText)) {
      comboboxTrace(element, `recruitcrm cmdk committed -> "${desiredText}"`, {});
      return true;
    }
    if (onBambooHr && element.classList && element.classList.contains("fab-SelectToggle")) {
      const fabOk = await fillBambooFabricSelect(element, desiredText);
      comboboxTrace(element, fabOk ? `bamboo fabric committed -> "${desiredText}"` : `bamboo fabric FAILED -> "${desiredText}"`, {
        displayAfter: reactSelectDisplayValue(element),
      });
      return fabOk;
    }
    const displayAtStart = reactSelectDisplayValue(element);
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      comboboxTrace(element, `skip SF already set -> "${desiredText}"`, { displayAtStart });
      return true;
    }
    if (isReactSelectAlreadySet(element, desiredText)) {
      comboboxTrace(element, `skip react-select already set -> "${desiredText}"`, { displayAtStart });
      return true;
    }
    if (comboboxHasDisplayValue(element) && comboboxValueCommitted(element, desiredText)) {
      comboboxTrace(element, `skip display already committed -> "${desiredText}"`, { displayAtStart });
      return true;
    }
    // Places/Ashby location before clear/open — a prior Masovian pick must not be wiped
    // because "Warsaw, Poland" ≠ display string (20261210T060542Z).
    {
      const earlyPlaces =
        (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
        (typeof isLocationTypeaheadInput === "function" &&
          isLocationTypeaheadInput(element) &&
          !(typeof isAshbyFixedAutocompleteField === "function" && isAshbyFixedAutocompleteField(element))) ||
        (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
        (element.closest &&
          element.closest(
            'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
          )) ||
        (/location\s*\(\s*city\s*\)/i.test(comboboxFieldLabel(element) || "") &&
          !/relocat|plans|based (in|outside)|willing to (move|relocate)/i.test(
            comboboxFieldLabel(element) || ""
          ));
      if (earlyPlaces) {
        if (
          element.getAttribute &&
          element.getAttribute("data-af-places-committed") === "1" &&
          ((typeof locationFieldAlreadyFilled === "function" &&
            locationFieldAlreadyFilled(element, desiredText)) ||
            /,/.test(String(displayAtStart || element.value || "")))
        ) {
          comboboxTrace(element, `skip Places — already committed -> "${displayAtStart || element.value}"`, {
            displayAtStart,
          });
          return true;
        }
        comboboxTrace(element, `early Places path -> "${desiredText}"`, { displayAtStart });
        return await fillGreenhouseLocationPlaces(element, desiredText, comboboxOpenTarget(element));
      }
    }
    const hearAboutField =
      (typeof detectCategory === "function" && detectCategory(comboboxFieldLabel(element)) === "hear_about") ||
      /\bfirst find out about this (job|role|position)\b/i.test(comboboxFieldLabel(element) || "");
    if (hearAboutField && /linkedin/i.test(displayAtStart) && !/^https?:/i.test(displayAtStart)) {
      comboboxTrace(element, `skip hear-about LinkedIn already picked -> "${displayAtStart}"`, {});
      return true;
    }
    if (hearAboutField && element.getAttribute) {
      const attempts = Number(element.getAttribute("data-af-hear-about-attempts") || "0") || 0;
      // Allow async typeahead to run while under the 2-attempt cap; block type-to-filter spam.
      if (attempts >= 2 && element.getAttribute("data-af-hear-about-tried") === "1") {
        comboboxTrace(element, `skip hear-about — ${attempts}/2 attempts already used`, {
          displayAtStart,
        });
        return Boolean(displayAtStart && !isGenericSelectPlaceholder(displayAtStart));
      }
    }
    if (hearAboutField && element.setAttribute) element.setAttribute("data-af-hear-about-tried", "1");
    // Shared async typeahead: type → Enter → pick (max 2 attempts inside the helper).
    if (window.__afWidgets && typeof window.__afWidgets.fillAsyncTypeahead === "function") {
      const asyncOk = await window.__afWidgets.fillAsyncTypeahead(element, desiredText, {
        force: hearAboutField,
      });
      if (asyncOk === true) {
        comboboxTrace(element, `async-typeahead committed -> "${desiredText}"`, {
          displayAfter: reactSelectDisplayValue(element),
        });
        return true;
      }
      // false = attempted search/listbox and failed — stop (no type-to-filter spam).
      // null = not a Search moniker — fall through to normal listbox pick (sonoco Select One).
      if (hearAboutField && asyncOk === false) {
        comboboxTrace(element, `hear-about async failed after capped retries — stop`, {});
        return false;
      }
    }
    comboboxTrace(element, `open/fill attempt -> "${desiredText}"`, { displayBefore: displayAtStart });
    // Wrong chip already selected (Pinpoint Country default Poland vs profile Romania): clear
    // first — otherwise type-to-filter never replaces the single-value.
    // Never clear Places/Ashby location here — "Warsaw, Poland" vs committed
    // "Warsaw, Masovian…" used to fail the match and wipe a good pick (20261210T060542Z).
    if (
      displayAtStart &&
      !isGenericSelectPlaceholder(displayAtStart) &&
      !comboboxValueCommitted(element, desiredText) &&
      !isPhoneDialCodePicker(element) &&
      !(typeof isLocationTypeaheadInput === "function" && isLocationTypeaheadInput(element))
    ) {
      // Consent synonym retries ("Confirm" → "I Confirm" → "I agree") must not wipe a real
      // affirmative option that already committed (Suvoda: cleared "YES, I consent" thrice).
      if (
        looksLikeAffirmativeConsentDisplay(displayAtStart) &&
        /^(i\s+)?(confirm|agree|accept|yes)$/i.test(String(desiredText || "").trim())
      ) {
        comboboxTrace(element, `skip clear affirmative consent before synonym "${desiredText}"`, {
          displayAtStart,
        });
        return true;
      }
      if (clearReactSelectSelection(element)) {
        comboboxTrace(element, `cleared existing "${displayAtStart}" before "${desiredText}"`, {});
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    // Pinpoint Address: native <select class="hide-at-sm-block"> mirrors Country — set it when
    // the label is residence Country so React/hidden input can sync even if the menu path fails.
    if (
      /^country\b/i.test(String(comboboxFieldLabel(element) || "").trim()) &&
      !isPhoneDialCodePicker(element)
    ) {
      const nativeSel = findPinpointCountryNativeSelect(element);
      if (nativeSel && setSelectValue(nativeSel, desiredText)) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        if (comboboxValueCommitted(element, desiredText) || isReactSelectAlreadySet(element, desiredText)) {
          comboboxTrace(element, `pinpoint native <select> committed -> "${desiredText}"`, {
            displayAfter: reactSelectDisplayValue(element),
          });
          return true;
        }
      }
    }
    // Residence Country must never try a phone dial-code — opens the list and ArrowDowns
    // through unrelated options (confirmed live Oportun question_* Country with "+48").
    if (
      /^\+\d{1,4}$/.test(String(desiredText || "").trim()) &&
      !isPhoneDialCodePicker(element) &&
      /^country\b/i.test(String(comboboxFieldLabel(element) || "").trim())
    ) {
      comboboxTrace(element, `skip dial-code on residence Country -> "${desiredText}"`, {
        displayBefore: displayAtStart,
      });
      return false;
    }
    if (element.closest && element.closest(".select-shell") && fillGreenhouseViaReactFiber(element, desiredText)) {
      const displayAfter = reactSelectDisplayValue(element);
      comboboxTrace(element, `fiber committed -> "${desiredText}"`, { displayBefore: displayAtStart, displayAfter });
      await dismissOpenGreenhouseComboboxes(element);
      watchComboboxDisplay(element, `after fiber commit "${desiredText}"`);
      return true;
    }
    const sfPick = isSuccessFactorsPicklist(element);
    const controlEl = comboboxOpenTarget(element);
    const prefixMatch = !sfPick && controlEl && controlEl.className.match(/(\S+)__control\b/);
    const prefix = prefixMatch ? prefixMatch[1] : null;
    function findGreenhouseMenuOptions(el) {
      if (!el || !el.closest) return [];
      const isVisibleLocal = (node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const collect = (root) => {
        if (!root) return [];
        return [...root.querySelectorAll(
          '.select__option, [class*="__option"], [role="option"], [id*="-option-"]'
        )].filter((node) => isVisibleLocal(node) && !isDisabledComboboxOption(node));
      };
      const shell = el.closest(".select-shell");
      if (shell) {
        const inShell = collect(shell);
        if (inShell.length) return inShell;
      }
      const ownMenu = reactSelectMenuForElement(el);
      if (ownMenu) {
        const scoped = collect(ownMenu);
        if (scoped.length) return scoped;
      }
      const controlsId = el.getAttribute && el.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) {
          const scoped = collect(listbox);
          if (scoped.length) return scoped;
        }
      }
      // Live Greenhouse remix react-select portals menus to document.body — offline HTML
      // fixtures inject menus inside .select-shell, so jsdom tests miss this gap.
      if (el.getAttribute && el.getAttribute("aria-expanded") === "true") {
        const comboId = el.id || "";
        if (comboId) {
          try {
            const idOpts = [...document.querySelectorAll(`[id^="react-select-${CSS.escape(comboId)}-option-"]`)].filter(
              (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node)
            );
            if (idOpts.length) return idOpts;
          } catch {
            /* ignore */
          }
        }
        const portaled = [];
        for (const menu of document.querySelectorAll(
          '[class*="__menu"], [class*="-menu"], [class*="menu-list"], .select__menu, [role="listbox"]'
        )) {
          const rect = menu.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          portaled.push(...collect(menu));
        }
        if (portaled.length) return portaled;
        const live = [...document.querySelectorAll(
          '.select__option, [class*="__option"], [role="option"], [id*="-option-"]'
        )].filter((node) => isVisibleLocal(node) && !isDisabledComboboxOption(node));
        if (live.length) return live;
      }
      return [];
    }
    function comboboxExpanded(el, control) {
      const combo = el && el.getAttribute && el.getAttribute("role") === "combobox" ? el : null;
      const fromCombo = combo && combo.getAttribute("aria-expanded") === "true";
      const fromControl = control && control.getAttribute && control.getAttribute("aria-expanded") === "true";
      return Boolean(fromCombo || fromControl);
    }
    async function tryGreenhouseRemixSelect(element, desiredText, control, isUnusableOptionText) {
      // Diagnostic-only step/attempt logging - explicitly requested, to see WHY this takes
      // several fallback tiers instead of committing on the first one. Tagged per call with the
      // desired text so parallel/sequential attempts (e.g. dial-code retry then country-name
      // retry) can be told apart in the console.
      const fieldLabel =
        (typeof comboboxFieldLabel === "function" && comboboxFieldLabel(element)) ||
        (element && element.getAttribute && element.getAttribute("data-af-label")) ||
        (element && element.id) ||
        "?";
      const tag = `[Auto Fill][combobox-retry field="${fieldLabel}" id=${element.id || "?"} -> "${desiredText}"]`;
      if (!element.closest || !element.closest(".select-shell")) return false;
      const displayBefore = reactSelectDisplayValue(element);
      if (comboboxValueCommitted(element, desiredText)) {
        console.info(`${tag} skip - already committed (display="${displayBefore}")`);
        return true;
      }
      if (typeof comboboxTrace === "function") {
        comboboxTrace(element, `tier start -> "${desiredText}"`, { displayBefore });
      }
      const fiberOk = fillGreenhouseViaReactFiber(element, desiredText);
      console.info(`${tag} tier 1 (React fiber direct) -> ${fiberOk ? "COMMITTED" : "no match/failed"}`);
      if (fiberOk) {
        await dismissOpenGreenhouseComboboxes(element);
        return true;
      }
      const norm = (s) => (s || "").toLowerCase().trim();
      const target = norm(desiredText);
      if (!target) return false;
      const greenhouseToggle = () => {
        const shell = element.closest(".select-shell");
        return (
          (shell &&
            shell.querySelector('button[aria-label*="Toggle" i], button[aria-label*="flyout" i]')) ||
          control ||
          element
        );
      };
      const dispatchKey = (key) => {
        const init = { key, code: key, bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", init));
        element.dispatchEvent(new KeyboardEvent("keyup", init));
      };
      const liveOptions = () =>
        findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
      const matchOption = (options) => {
        if (!options.length) return null;
        return (
          options.find((o) => norm(o.textContent) === target) ||
          options.find((o) => norm(o.textContent).startsWith(target + ",") || norm(o.textContent).startsWith(target + " ")) ||
          options.find((o) => norm(o.textContent).startsWith(target)) ||
          options.find((o) => {
            const t = norm(o.textContent);
            if (
              /linkedin/i.test(target) &&
              /linkedin/i.test(t) &&
              !/^linkedin$/i.test(target) &&
              t !== target
            ) {
              return false;
            }
            return t.includes(target) || target.includes(t);
          }) ||
          (/^(yes|no)$/i.test(target) && options.find((o) => norm(o.textContent) === target)) ||
          (/^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target) &&
            options.find(
              (o) => /agree|accept|consent|confirm/i.test(norm(o.textContent)) && !/do not|don't|decline|not agree|not confirm/i.test(norm(o.textContent))
            )) ||
          (/^linkedin$/i.test(target) &&
            !/^https?:/i.test(target) &&
            (options.find((o) => /linkedin\s*post/i.test(norm(o.textContent))) ||
              options.find((o) => /linkedin/i.test(norm(o.textContent)) && !/^https?:/i.test(norm(o.textContent))))) ||
          null
        );
      };
      const ensureOpen = async () => {
        if (comboboxExpanded(element, control)) return true;
        const toggle = greenhouseToggle();
        element.focus();
        // Prefer cheap synthetic open first — trustedClick (debugger) is slow and was the
        // main open/close thrash on apaleo GH 20260813T100213Z. One trusted retry is enough.
        simulateClick(toggle);
        await new Promise((resolve) => setTimeout(resolve, 180));
        if (comboboxExpanded(element, control)) return true;
        dispatchKey("ArrowDown");
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (comboboxExpanded(element, control)) return true;
        if (await trustedClick(toggle)) {
          await new Promise((resolve) => setTimeout(resolve, 220));
        }
        return comboboxExpanded(element, control);
      };
      const opened = await ensureOpen();
      console.info(`${tag} tier 2 open (click/keyboard toggle) -> ${opened ? "opened" : "FAILED to open"}`);
      if (!opened) return false;
      let pollMatchedAt = null;
      for (let poll = 0; poll < 3; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        const match = matchOption(liveOptions());
        if (!match) continue;
        pollMatchedAt = poll;
        if (await commitComboboxOption(match, control || element)) {
          // Greenhouse remix often lags the single-value label after a real option click —
          // confirmed live Bloomreach "Where did you hear…": LinkedIn was selected, verify
          // failed on the first 200ms read, then tier-4 cleanup wiped it with nativeSet("").
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (comboboxValueCommitted(element, desiredText)) {
            const displayAfterCommit = reactSelectDisplayValue(element);
            console.info(`${tag} tier 2 click-poll -> COMMITTED (found match on poll #${poll}, display="${displayAfterCommit}")`);
            await dismissOpenGreenhouseComboboxes(element);
            watchComboboxDisplay(element, `after tier-2 commit "${desiredText}"`);
            return true;
          }
          // Click landed a real option whose label is a fuzzy sibling of desiredText
          // ("LinkedIn" vs "LinkedIn / Social") — treat as committed rather than wiping.
          const displayAfterClick = reactSelectDisplayValue(element);
          if (
            displayAfterClick &&
            !isGenericSelectPlaceholder(displayAfterClick) &&
            answerCouldMatchOptions(desiredText, [displayAfterClick])
          ) {
            console.info(
              `${tag} tier 2 click-poll -> COMMITTED via display "${displayAfterClick}" (desired="${desiredText}")`
            );
            await dismissOpenGreenhouseComboboxes(element);
            watchComboboxDisplay(element, `after tier-2 fuzzy commit "${desiredText}"`);
            return true;
          }
        }
      }
      console.info(
        `${tag} tier 2 click-poll -> no committed match after 3 polls (~0.2s)${pollMatchedAt !== null ? ` (matched text on poll #${pollMatchedAt} but commit/verify failed)` : ""}`
      );
      // Don't ArrowDown when the desired string isn't any visible option (confirmed live:
      // "No disability" vs OFCCP long labels — keyboard-nav just walks Yes/No/Decline uselessly).
      {
        const visible = liveOptions();
        if (visible.length && !matchOption(visible)) {
          // Greenhouse School/Company lists render one page (~100) of thousands, so "not on
          // this page" says nothing about whether the option exists — only typing narrows it
          // (singlestore GH 20260814T080943Z: School "University of Helsinki" was declared a
          // no-match against page 1). Short lists (Yes/No, OFCCP wording) really have no
          // match, so they keep returning immediately instead of paying for a search.
          if (visible.length >= 25 && /[a-z]/i.test(desiredText) && element.tagName === "INPUT") {
            nativeSet(element, desiredText);
            let typedMatch = null;
            for (let poll = 0; poll < 10 && !typedMatch; poll++) {
              await new Promise((resolve) => setTimeout(resolve, 120));
              typedMatch = matchOption(liveOptions());
            }
            if (typedMatch && (await commitComboboxOption(typedMatch, control || element))) {
              await new Promise((resolve) => setTimeout(resolve, 350));
              const displayAfterSearch = reactSelectDisplayValue(element);
              if (
                comboboxValueCommitted(element, desiredText) ||
                (displayAfterSearch &&
                  !isGenericSelectPlaceholder(displayAfterSearch) &&
                  answerCouldMatchOptions(desiredText, [displayAfterSearch]))
              ) {
                console.info(`${tag} tier 2b type-to-search -> COMMITTED (display="${displayAfterSearch}")`);
                await dismissOpenGreenhouseComboboxes(element);
                watchComboboxDisplay(element, `after tier-2b commit "${desiredText}"`);
                return true;
              }
            }
            // Leave no typed query behind — a stuck filter looks like a half-filled field.
            nativeSet(element, "");
          }
          console.info(
            `${tag} tier 3 keyboard-nav skipped - "${desiredText}" matches none of ${visible.length} visible option(s)`
          );
          await dismissOpenGreenhouseComboboxes(element);
          // Sentinel: caller must NOT fall through to the generic open/type path (~7s).
          // Confirmed live Cloudbeds GH 20260813T085822Z (phone / "5+ years…" on Yes/No).
          return "no-match";
        }
      }
      await dismissOpenGreenhouseComboboxes(element);
      element.focus();
      await ensureOpen();
      const seen = new Set();
      let keyboardSteps = 0;
      for (let step = 0; step < 8; step++) {
        keyboardSteps = step + 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const activeId = element.getAttribute("aria-activedescendant");
        const activeNode = activeId && element.ownerDocument.getElementById(activeId);
        const text = activeNode ? norm(activeNode.textContent) : "";
        if (text) {
          if (seen.has(text) && step > seen.size + 2) break;
          seen.add(text);
          if (text === target || text.includes(target) || target.includes(text)) {
            dispatchKey("Enter");
            await new Promise((resolve) => setTimeout(resolve, 200));
            if (comboboxValueCommitted(element, desiredText)) {
              const displayAfterKb = reactSelectDisplayValue(element);
              console.info(`${tag} tier 3 keyboard-nav -> COMMITTED (matched "${text}" after ${keyboardSteps} step(s), display="${displayAfterKb}")`);
              await dismissOpenGreenhouseComboboxes(element);
              watchComboboxDisplay(element, `after tier-3 commit "${desiredText}"`);
              return true;
            }
          }
        }
        if (!comboboxExpanded(element, control)) break;
        // Diagnostic only (temporary, not a fix): dispatchKey fires KeyboardEvents directly ON
        // `element` via dispatchEvent(), but that's not the same thing as REAL browser focus -
        // if Greenhouse's own app routes keyboard nav based on document.activeElement (a common
        // pattern for widget libraries that add their own document-level listener rather than
        // relying purely on React's per-component event target routing) rather than the event's
        // dispatch target, these ArrowDown presses could land on WHATEVER actually holds real
        // focus regardless of which element we dispatched them on - a live candidate for how the
        // phone/country picker keeps changing during a completely different field's own retry,
        // given #94 already ruled out fillReactSelectByClick being called on the wrong element
        // directly. Logging only on mismatch to avoid noise when focus is exactly where expected.
        if (document.activeElement !== element) {
          const ae = document.activeElement;
          console.warn(
            `${tag} tier 3 step ${keyboardSteps}: document.activeElement is NOT this element before ArrowDown (actual: ${ae ? `${ae.tagName}#${ae.id || ""}.${ae.className || ""}` : "null"})`
          );
          // Confirmed live: ArrowDown meant for hear-about / other selects landed on the phone
          // dial-code picker and walked it toward Greenhouse's US default (+1). Refocus before
          // sending keys; if focus is stuck on the dial picker, abort keyboard nav entirely.
          if (ae && ae.closest && ae.closest(".phone-input__country") && !isPhoneDialCodePicker(element)) {
            console.warn(`${tag} tier 3 aborted - focus is on phone dial-code picker`);
            break;
          }
          try {
            element.focus();
          } catch {
            /* ignore */
          }
        }
        dispatchKey("ArrowDown");
      }
      console.info(
        `${tag} tier 3 keyboard-nav -> no committed match after ${keyboardSteps} step(s), saw: [${[...seen].join(", ")}]`
      );
      // Type-to-filter + pick (confirmed live GH remix: sponsorship Yes/No, experience levels).
      // Hear-about is a fixed option list. Typing "LinkedIn Post" then "LinkedIn Ad" then
      // "LinkedIn Jobs" into the filter (and clicking each) toggles multi-select chips.
      {
        const hearLabel = comboboxFieldLabel(element) || "";
        const hearChip = reactSelectDisplayValue(element);
        if (
          (typeof detectCategory === "function" && detectCategory(hearLabel) === "hear_about") ||
          /\bfirst find out about this (job|role|position)\b/i.test(hearLabel)
        ) {
          await dismissOpenGreenhouseComboboxes(element);
          if (/linkedin/i.test(hearChip) && !/^https?:/i.test(hearChip)) {
            console.info(`${tag} hear-about already has LinkedIn chip "${hearChip}" - stop`);
            return true;
          }
          console.info(`${tag} hear-about skip type-to-filter (would type sibling LinkedIn labels)`);
          return "no-match";
        }
      }
      element.focus();
      await ensureOpen();
      nativeSet(element, String(desiredText).trim());
      await new Promise((resolve) => setTimeout(resolve, 400));
      const typedMatch = matchOption(liveOptions());
      if (typedMatch && (await commitComboboxOption(typedMatch, control || element))) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (comboboxValueCommitted(element, desiredText)) {
          console.info(`${tag} tier 4 type-to-filter -> COMMITTED (typed "${desiredText}", matched "${typedMatch.textContent.trim()}")`);
          return true;
        }
      }
      // Close the open menu without wiping a value that already committed. Confirmed live
      // Bloomreach Greenhouse "Where did you hear about Bloomreach?": tier 2 clicked LinkedIn,
      // verify raced, then nativeSet("") here cleared the selection — GPT later re-selected
      // the same option (select → remove → select again). Only clear the typed filter text when
      // the display is still empty/placeholder; never blank a real single-value.
      // Also Escape-only (no ArrowDown leftovers) so a failed hear-about retry can't walk the
      // still-active phone dial-code picker toward the US default (+1).
      const displayBeforeCleanup = reactSelectDisplayValue(element);
      if (
        displayBeforeCleanup &&
        !isGenericSelectPlaceholder(displayBeforeCleanup) &&
        (comboboxValueCommitted(element, desiredText) ||
          answerCouldMatchOptions(desiredText, [displayBeforeCleanup]))
      ) {
        const escapeKeep = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", escapeKeep));
        element.dispatchEvent(new KeyboardEvent("keyup", escapeKeep));
        element.blur();
        await dismissOpenGreenhouseComboboxes(element);
        console.info(
          `${tag} tier 4 keep existing display="${displayBeforeCleanup}" (desired="${desiredText}")`
        );
        return true;
      }
      const escapeInit = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", escapeInit));
      element.dispatchEvent(new KeyboardEvent("keyup", escapeInit));
      // Only clear filter text when nothing real is selected — never nativeSet("") on a
      // phone dial-code picker (wiping it remounts Greenhouse's default +1).
      if (!isPhoneDialCodePicker(element) && !comboboxHasDisplayValue(element)) {
        nativeSet(element, "");
      }
      element.blur();
      await dismissOpenGreenhouseComboboxes(element);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const displayAfterFail = reactSelectDisplayValue(element);
      console.warn(`${tag} tier 4 FAILED - closed cleanly (display before="${displayBefore}", after="${displayAfterFail}")`);
      // Menu opened and options were visible (otherwise we already returned "no-match" at
      // the matchOption-null skip). Returning false used to fall through to generic
      // type/wait: ~45 clicks + trustedClick ≈ 90s of the same flyout reopening
      // (lokainc 20260813T130714Z hear-about "LinkedIn" vs multi-select "LinkedIn Ad").
      // Consent synonym path: keyboard-nav often lands the real affirmative option even when
      // desiredText was "Confirm" — treat that as success (suvoda 20260904T175600Z).
      if (typeof looksLikeAffirmativeConsentDisplay === "function" && looksLikeAffirmativeConsentDisplay(displayAfterFail)) {
        console.info(`${tag} tier 4 FAILED but affirmative consent display kept -> "${displayAfterFail}"`);
        return true;
      }
      return "no-match";
    }
    // "Fresh" means "was not VISIBLE before this click", not "was not PRESENT in the DOM before
    // this click" - those aren't the same thing, and conflating them was confirmed live to break
    // a Homerun-style ATS "select all that apply" dropdown: its option buttons are already
    // sitting in the DOM at page load, just CSS-hidden (a plain `hidden` class hiding the whole
    // menu, no lazy mount-on-open at all), so a presence-based snapshot already contains them
    // before the click - every one then reads as "not fresh" and gets excluded by
    // findComboboxOptions, leaving zero options found even though the menu genuinely opened.
    // Snapshotting visibility instead of mere presence still correctly excludes anything that
    // really was already open/visible (the original problem this snapshot was built to solve -
    // an earlier field's stale, already-open menu), while no longer wrongly excluding options
    // that were present-but-invisible and only just became visible. Pierces open shadow roots
    // so SmartRecruiters suggestion rows aren't treated as "always fresh" noise either.
    const before = collectVisibleDeep(document);
    // Classify before open so each step can use a different budget:
    //   location  → long after-type wait (debounce/geocode)
    //   country   → medium open + after-open settle (phone dial / nationality lists)
    //   other     → short open/type; click as soon as options are stable
    const labelIds = (element.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    const labelFromIds = labelIds
      .map((id) => {
        const node = document.getElementById(id);
        return node ? (node.textContent || "").replace(/\s+/g, " ").trim() : "";
      })
      .filter(Boolean)
      .join(" ");
    const fieldHint = [
      labelFromIds,
      element.getAttribute("aria-label"),
      element.getAttribute("placeholder"),
      element.getAttribute("name"),
      element.id,
      element.getAttribute("data-af-label"),
      typeof ashbyFieldQuestionLabel === "function" ? ashbyFieldQuestionLabel(element) : "",
      controlEl && controlEl.getAttribute("aria-label"),
    ]
      .filter(Boolean)
      .join(" ");
    const isLocationAutocomplete = Boolean(
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
      (element.closest &&
        element.closest(
          'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
        )) ||
        // Word boundaries required: bare /city/ matched inside id `hispanic_ethnicity`
        // (ethniCITY) and routed EEO Yes/No through the Places typeahead — confirmed live
        // job-boards.greenhouse.io/easyship 20260813T094934Z (typed "Warsaw" into Hispanic).
        // Ashby fixed-list autocomplete (chevron + not `_systemfield_location`) must NOT use
        // Places pacing — jobs-ashbyhq-com-20260921T175058Z "Where are your currently based?".
        ((/\blocation\b|\bcity\b|where (are|do) you|place of residence|current (city|location)/i.test(
          fieldHint
        ) &&
          !(typeof isAshbyFixedAutocompleteField === "function" && isAshbyFixedAutocompleteField(element))))
    ) && !/relocat|relocation\s*plans|based (in|outside) the|willing to (move|relocate)/i.test(fieldHint);
    // True geocode/Places widgets only — NOT fixed Greenhouse selects that merely mention
    // location (apaleo 20260813T100213Z: "Current location and relocation plans" options are
    // "Based in Germany|…" but Places typed "Poland" for ~9s with 0 hits).
    const isGeocodePlacesField = Boolean(
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
        (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
        (element.closest &&
          element.closest(
            'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
          )) ||
        (/location\s*\(\s*city\s*\)/i.test(fieldHint) &&
          !/relocat|plans|based (in|outside)|willing to (move|relocate)/i.test(fieldHint))
    );
    const isCountryOrPhonePicker = Boolean(
      (element.closest && element.closest(".iti, crux-phone-component, [class*='phone-input'], [class*='PhoneInput']")) ||
        /^(country|nationality)\b|\b(dial|calling|phone)\s*code\b|\bcountry\s*code\b/i.test(fieldHint)
    );
    const isGreenhouseSelect = Boolean(element.closest && element.closest(".select-shell"));
    // Original working ~0.5s profile for combobox pacing.
    const hasAriaListbox = Boolean(element.getAttribute && element.getAttribute("aria-controls"));

    // Greenhouse Location (City) Places: dedicated path — click, type (no blur), wait, top result.
    // Ashby `_systemfield_location` is the same geocode typeahead (no .select-shell).
    if (isGeocodePlacesField) {
      return await fillGreenhouseLocationPlaces(element, desiredText, controlEl);
    }

    const pace = sfPick
      ? { open: 200, preType: 100, typeHead: 400, poll: 120, stable: 3, maxPolls: 50, trustedRetry: 25 }
      : isLocationAutocomplete
      ? {
          open: 150,
          preType: 100,
          // Greenhouse Places menus often need >1s after typing before options appear
          // (confirmed live Tatari Location City: 400ms type-head saw []).
          typeHead: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 1200 : 450,
          poll: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 180 : 120,
          stable: 2,
          maxPolls: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 70 : 50,
          trustedRetry: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 35 : 25,
        }
      : isCountryOrPhonePicker
        ? { open: 150, preType: 80, typeHead: 280, poll: 100, stable: 2, maxPolls: 40, trustedRetry: 15 }
        : isGreenhouseSelect && !hasAriaListbox
          ? { open: 200, preType: 100, typeHead: 350, poll: 120, stable: 2, maxPolls: 55, trustedRetry: 30 }
        : hasAriaListbox
          ? { open: 120, preType: 80, typeHead: 300, poll: 100, stable: 2, maxPolls: 45, trustedRetry: 20 }
          : { open: 120, preType: 80, typeHead: 200, poll: 80, stable: 2, maxPolls: 40, trustedRetry: 15 };

    const isUnusableOptionText = (text) => {
      const t = (text || "").trim();
      if (!t) return true;
      // Workable validation copy was scraped as the only "option" (apply-workable-com-20261204T173741Z).
      if (/^this field is required\.?$/i.test(t) || /^please select(\s+an?\s+option)?\.?$/i.test(t)) {
        return true;
      }
      return /^(loading(\.{0,3}|…)?|searching(\.{0,3}|…)?|no options?( found)?|no matches?( found)?|type to search|start typing)/i.test(t);
    };

    const isGreenhouseSearchable =
      isLocationAutocomplete ||
      isCountryOrPhonePicker ||
      /current country|country of residence|current residence|\bresidence\b|\bstate\b|location\s*\(city\)/i.test(fieldHint);
    if (isGreenhouseSelect) {
      // Async Greenhouse Location (City) / Places: remix open+poll sees [] until text is typed
      // (confirmed live Tatari). Skip remix and fall through to type-and-wait below.
      if (!isLocationAutocomplete) {
        const remixResult = await tryGreenhouseRemixSelect(element, desiredText, controlEl, isUnusableOptionText);
        if (remixResult === true) return true;
        // Remix already proved desiredText matches no visible option — falling through only
        // re-opens the menu and burns ~7s (Cloudbeds GH skill Yes/No + wrong QA/phone).
        // Still fall through when remix merely failed to open (false) so GPT labels can retry.
        if (remixResult === "no-match") return false;
      }
    }

    simulateClick(controlEl || element);
    element.focus();
    // Open → wait (short for static lists; a bit longer for country/location menus).
    await new Promise((resolve) => setTimeout(resolve, pace.open));
    // Ashby fixed autocomplete: the text box alone often opens nothing — chevron reveals the
    // real option list (same as discoverComboboxOptions). Without this, "Where are your
    // currently based?" typed Warsaw/Poland with no menu for the full Places budget
    // (jobs-ashbyhq-com-20260921T175058Z).
    if (
      typeof isAshbyFixedAutocompleteField === "function" &&
      isAshbyFixedAutocompleteField(element) &&
      !findComboboxOptions(prefix, before, element).length
    ) {
      const chevron =
        (typeof ashbyComboboxChevronButton === "function" && ashbyComboboxChevronButton(element)) ||
        (typeof comboboxChevronButton === "function" && comboboxChevronButton(element));
      if (chevron) {
        simulateClick(chevron);
        await new Promise((resolve) => setTimeout(resolve, pace.poll * 2));
      }
    }
    if (
      isGreenhouseSelect &&
      !findComboboxOptions(prefix, before, element).length &&
      !findGreenhouseMenuOptions(element).length
    ) {
      // Only trusted-open when still closed — a second click on an already-open GH control
      // toggles the menu shut (confirmed live: GPT second pass looked like open/close with no pick).
      if (!comboboxExpanded(element, controlEl)) {
        await trustedClick(controlEl || element);
      }
      await new Promise((resolve) => setTimeout(resolve, pace.poll * 3));
    }

    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    const textOf = (o) => norm((o.textContent || "").trim());
    const isGreenhouseStatic =
      isGreenhouseSelect && !isLocationAutocomplete && !isCountryOrPhonePicker && !hasAriaListbox;
    const readOpenOptions = () => {
      const fromFresh = findComboboxOptions(prefix, before, element).filter(
        (o) => !isUnusableOptionText(o.textContent)
      );
      if (fromFresh.length) return fromFresh;
      return findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
    };
    const matchOpenOption = (options) => {
      if (!options.length) return null;
      return (
        options.find((o) => textOf(o) === target) ||
        options.find((o) => textOf(o).startsWith(target + ",") || textOf(o).startsWith(target + " ")) ||
        options.find((o) => textOf(o).startsWith(target)) ||
        options.find((o) => {
          const t = textOf(o);
          if (
            /linkedin/i.test(target) &&
            /linkedin/i.test(t) &&
            !/^linkedin$/i.test(target) &&
            t !== target
          ) {
            return false;
          }
          return t.includes(target) || target.includes(t);
        }) ||
        (/^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target) &&
          options.find((o) => /agree|accept|consent|confirm/i.test(textOf(o)) && !/do not|don't|decline|not agree|not confirm/i.test(textOf(o)))) ||
        (/^linkedin$/i.test(target) &&
          !/^https?:/i.test(target) &&
          (options.find((o) => /linkedin\s*post/i.test(textOf(o))) ||
            options.find((o) => /linkedin/i.test(textOf(o)) && !/^https?:/i.test(textOf(o))))) ||
        null
      );
    };
    const tryDirectOptionPick = async (maxAttempts) => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, pace.poll));
        const match = matchOpenOption(readOpenOptions());
        if (!match) continue;
        if (await commitComboboxOption(match, controlEl || element)) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return comboboxValueCommitted(element, desiredText);
        }
      }
      return false;
    };
    // Greenhouse option lists: click the GPT/profile label directly. Skip for location/Places
    // typeaheads — those have no options until text is typed (click → type → wait → top result).
    if (desiredText && isGreenhouseSelect && !isLocationAutocomplete) {
      if (await tryDirectOptionPick(pace.maxPolls)) return true;
      if (isGreenhouseStatic && !isGreenhouseSearchable) {
        element.blur();
        return false;
      }
    }

    // A "select all that apply" combobox (aria-multiselectable="true" - confirmed live on a
    // Homerun-style ATS dropdown-trigger widget backing a real, hidden checkbox group) needs
    // EVERY matching option clicked, not just the first. Its options are a fixed, already-
    // rendered list rather than a filtered autocomplete, so typing the whole joined answer into
    // a filter box (the single-select path below) would be meaningless - there usually isn't one
    // - so this skips straight to finding and clicking each match in turn instead. Options are
    // re-queried fresh on every iteration rather than reusing one snapshot, since some widgets
    // re-render an option after picking it (e.g. to add a checkmark), which would make a stale
    // element reference from an earlier query go silently inert on the next click.
    if (element.getAttribute("aria-multiselectable") === "true") {
      const targets = String(desiredText)
        .split(/[,;]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!targets.length) {
        element.blur();
        return false;
      }
      let options = [];
      // Same widened budget as the single-select path below (10 -> 30 attempts) for
      // consistency - a fixed "select all that apply" list usually renders fast, but there's no
      // strong reason to give it a shorter window than everything else, and polling still stops
      // the moment options actually appear either way.
      for (let attempt = 0; attempt < 30 && !options.length; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        options = findComboboxOptions(null, before, element);
      }
      if (!options.length) {
        element.blur();
        return false;
      }
      let allMatched = true;
      for (const target of targets) {
        const current = findComboboxOptions(null, before, element);
        let match = current.find((o) => (o.textContent || "").toLowerCase().trim() === target);
        if (!match) {
          match = current.find(
            (o) => (o.textContent || "").toLowerCase().trim().includes(target) || target.includes((o.textContent || "").toLowerCase().trim())
          );
        }
        if (!match) {
          allMatched = false;
          continue;
        }
        await commitComboboxOption(match, controlEl || element);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      element.blur();
      return allMatched;
    }

    // Open settle → type (preType is tiny; the long wait is after typing for location only).
    await new Promise((resolve) => setTimeout(resolve, pace.preType));
    const filterInput = findFreshFilterInput(before, element);
    const typedInto = filterInput || (element.tagName === "INPUT" || element.tagName === "TEXTAREA" ? element : null);
    // No separate filter box appeared — some comboboxes are a type-to-search autocomplete
    // where the same visible control you clicked IS the search box (e.g. Ashby's "Location"
    // field, a Google-Places-style widget: nothing renders until you type). Only reached when
    // findFreshFilterInput found nothing, so this never double-types alongside a real
    // separate filter input.
    // react-select's own filter input must keep focus: nativeSet blurs when it's done, and
    // react-select answers a blur by closing the menu AND clearing the query, so by the time
    // options are read there is nothing open to read. Confirmed live on Playrix's Country
    // field, whose menu only ever renders after typing (a click on the control alone renders
    // no options at all): every attempt saw zero options and the field was left blank even
    // though "Poland" is on its 15-country list.
    if (typedInto) {
      const isReactSelectFilter = Boolean(typedInto.closest && typedInto.closest('[class*="__control"]'));
      if (isReactSelectFilter) setComboboxFilterText(typedInto, desiredText, { keepFocus: true });
      else nativeSet(typedInto, desiredText);
    }

    // A rejected match (no options, or nothing close enough) used to leave the typed search
    // text sitting in the box with the menu stuck open on "No options" — confirmed live, this
    // left a required react-select combobox looking filled but with no real selection made,
    // failing native form validation on submit even though the caller correctly treated the
    // field as "not filled" and moved on to ask a human or try something else.
    const revertTypedFilter = () => {
      if (typedInto) nativeSet(typedInto, "");
      element.blur();
    };

    // Type → wait: location needs debounce/geocode head-start; country medium; others short.
    const typeHeadStartMs = typedInto ? pace.typeHead : Math.min(40, pace.typeHead);
    const pollMs = pace.poll;
    const stableNeeded = pace.stable;
    const readUsableOptions = () => {
      const fromFresh = findComboboxOptions(prefix, before, element).filter(
        (o) => !isUnusableOptionText(o.textContent)
      );
      if (fromFresh.length) return fromFresh;
      if (isGreenhouseSelect) {
        return findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
      }
      return fromFresh;
    };
    const menuStillLoading = () => {
      const el = document.querySelector(
        '[class*="__loadingIndicator"], [class*="__loading-indicator"], [class*="loading-indicator"]'
      );
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const waitForStableOptions = async (maxAttempts) => {
      if (typeHeadStartMs) {
        await new Promise((resolve) => setTimeout(resolve, typeHeadStartMs));
      }
    let options = [];
      let lastSig = "";
      let stableReads = 0;
      let emptyPolls = 0;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        if (menuStillLoading()) {
          lastSig = "";
          stableReads = 0;
          options = [];
          emptyPolls = 0;
          continue;
        }
        const found = readUsableOptions();
        if (!found.length) {
          lastSig = "";
          stableReads = 0;
          options = [];
          // Places geocode can take longer; fixed lists / misrouted "location" wording must
          // not burn the full maxPolls when nothing ever appears (Ashby where-based ~96s/attempt
          // before this abort — jobs-ashbyhq-com-20260921T175058Z).
          emptyPolls += 1;
          if (!isGeocodePlacesField && emptyPolls >= 8) return [];
          continue;
        }
        emptyPolls = 0;
        const sig = found.map((o) => (o.textContent || "").trim()).join("\0");
        if (sig === lastSig) {
          stableReads += 1;
          options = found;
          if (stableReads >= stableNeeded) return options;
        } else {
          lastSig = sig;
          stableReads = 1;
          options = found;
        }
      }
      return options;
    };

    let options = await waitForStableOptions(pace.maxPolls);
    // No options ever appeared - the menu itself may never have opened at all. Confirmed live
    // on BambooHR's Country field: simulateClick's own synthetic events never open it (the
    // widget's own JS appears to check event.isTrusted, which no script can ever satisfy), even
    // though a real manual click does. Only reached when the normal, invisible path already
    // failed - trustedClick's visible debugging banner is the cost of this fallback, not the
    // default behavior.
    // Zoho Recruit: never use trustedClick. Confirmed live on 3m-consultancy.zohorecruit.com —
    // Autofill burned minutes on Zip/City/Salutation combobox retries, each trustedClick flash
    // of the "extension started debugging this browser" banner making Auto Fill unusable.
    // Zoho Lyte opens with simulateClick / focus / typing; if that fails, leave unmatched.
    const allowTrustedClick = !/(^|\.)zohorecruit\.(com|eu|in)$/i.test(location.hostname || "");
    if (!options.length) {
      if (
        allowTrustedClick &&
        !comboboxExpanded(element, controlEl) &&
        (await trustedClick(controlEl || element))
      ) {
        if (typedInto) nativeSet(typedInto, desiredText);
        options = await waitForStableOptions(pace.trustedRetry);
      } else if (comboboxExpanded(element, controlEl)) {
        options = await waitForStableOptions(Math.min(20, pace.trustedRetry));
      }
    }
    if (!options.length) {
      revertTypedFilter();
      return false;
    }

    const countryHint = norm((profile && profile.contact && profile.contact.country) || "");
    // Prefer exact, then "Warsaw, …" / "Warsaw …", then includes — and when several cities
    // share a name, bias toward the profile country (e.g. Warsaw, Poland vs Warsaw, IL).
    let match = options.find((o) => textOf(o) === target);
    if (!match) {
      const starts = options.filter((o) => {
        const t = textOf(o);
        return t.startsWith(target + ",") || t.startsWith(target + " ");
      });
      if (starts.length && countryHint) {
        match = starts.find((o) => textOf(o).includes(countryHint)) || null;
      }
      if (!match && starts.length) match = starts[0];
    }
    if (!match) {
      const includes = options.filter((o) => {
        const t = textOf(o);
        if (
          /linkedin/i.test(target) &&
          /linkedin/i.test(t) &&
          !/^linkedin$/i.test(target) &&
          t !== target
        ) {
          return false;
        }
        return t.includes(target) || target.includes(t);
      });
      if (includes.length && countryHint) {
        match = includes.find((o) => textOf(o).includes(countryHint)) || null;
      }
      if (!match && includes.length) match = includes[0];
    }
    if (!match && /^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target)) {
      match = options.find((o) => {
        const t = textOf(o);
        return /agree|accept|consent|confirm/i.test(t) && !/do not|don't|decline|not agree|not confirm/i.test(t);
      });
    }
    if (
      !match &&
      /^linkedin$/i.test(target) &&
      !/^https?:/i.test(target)
    ) {
      match =
        options.find((o) => /linkedin\s*post/i.test(textOf(o))) ||
        options.find((o) => /linkedin/i.test(textOf(o)) && !/^https?:/i.test(textOf(o))) ||
        null;
    }
    // Location / Places typeahead: after typing + search finishes, pick the top suggestion
    // (confirmed live Greenhouse candidate-location: "Warsaw" → "Warsaw, Mazowieckie, Poland").
    if (!match && options.length && isLocationAutocomplete) {
      match = options[0];
      console.info(
        `[Auto Fill][location] top result for "${desiredText}" -> "${(match.textContent || "").replace(/\s+/g, " ").trim()}"`
      );
    }
    if (
      !match &&
      options.length &&
      element.closest &&
      element.closest(
        'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
      )
    ) {
      match = options[0];
    }
    if (!match) {
      revertTypedFilter();
      return false;
    }
    await commitComboboxOption(match, controlEl || element);
    // Workable React commits the hidden QA_* mirror asynchronously after the option click.
    if (typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element)) {
      for (let wait = 0; wait < 8; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (comboboxValueCommitted(element, desiredText)) break;
      }
    }
    let committed = comboboxValueCommitted(element, desiredText);
    if (!committed && isLocationAutocomplete) {
      const typed = String(element.value || "").trim().toLowerCase();
      const city = String(desiredText || "").split(",")[0].trim().toLowerCase();
      if (city && typed.includes(city)) committed = true;
    }
    if (committed && isLocationAutocomplete) {
      console.info(
        `[Auto Fill][location] committed "${reactSelectDisplayValue(element) || element.value}" for query "${desiredText}"`
      );
    }
    // Leaving typed filter text in a Workable/illustrated combobox looks "selected" but
    // submit still says required (apply-workable-com-20261204T173741Z).
    if (!committed) {
      revertTypedFilter();
      return false;
    }
    return true;
  }

  // Ashby custom-question selects render as `_inputContainer_*` > input[role=combobox] plus a
  // chevron `_toggleButton_*`. Clicking into the text box alone renders nothing — only the
  // chevron (or typing) opens the list.
  function comboboxChevronButton(element) {
    if (!element || !element.closest) return null;
    const container =
      element.closest('[class*="_inputContainer"], [class*="inputContainer"]') || element.parentElement;
    if (!container || !container.querySelector) return null;
    const btn = container.querySelector(
      'button[class*="_toggleButton"], button[class*="toggleButton"], button[aria-label*="toggle" i]'
    );
    return btn && btn !== element ? btn : null;
  }

  // discoverComboboxOptions opens the widget the same way fillReactSelectByClick does, reads
  // whatever options render, then closes it back down WITHOUT selecting anything (discovery-only;
  // the real pick happens through fillReactSelectByClick afterward). Best-effort throughout.
  async function discoverComboboxOptions(element) {
    if (element.closest && element.closest(".select-shell")) {
      const fiberOpts = discoverGreenhouseOptionsFromFiber(element);
      if (fiberOpts.length) return fiberOpts;
    }
    const before = collectVisibleDeep(document);
    const sfPick = isSuccessFactorsPicklist(element);
    const controlEl = comboboxOpenTarget(element);
    const prefixMatch = !sfPick && controlEl && controlEl.className.match(/(\S+)__control\b/);
    const prefix = prefixMatch ? prefixMatch[1] : null;
    const asyncList = Boolean(element.getAttribute && element.getAttribute("aria-controls"));
    const isGH = Boolean(element.closest && element.closest(".select-shell"));
    try {
      // A single trustedClick + simulateClick attempt, with no retry if the flyout genuinely
      // never opened, turned out far less reliable than tryGreenhouseRemixSelect's own
      // multi-step ensureOpen() elsewhere in this file - confirmed live: 4 of 5 required
      // combobox fields on the very same page came back with 0 options discovered here,
      // including one ("Are you comfortable with the salary range?") whose real Yes/No options
      // were separately confirmed to exist and be reachable via ensureOpen's own retry chain in
      // the exact same run. Mirrors that same open-retry sequence here instead of a single shot,
      // so option discovery is exactly as reliable as the fill itself already is.
      const isOpen = () =>
        (element.getAttribute && element.getAttribute("aria-expanded") === "true") ||
        (controlEl && controlEl.getAttribute && controlEl.getAttribute("aria-expanded") === "true");
      if (isGH) {
        // Fiber already missed — open once synthetically, one trustedClick max. Confirmed live
        // apaleo 20260813T100213Z: multi trustedClick open/close burned ~25s on GDPR discovery.
        simulateClick(controlEl || element);
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (!isOpen()) {
          const init = { key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true };
          element.dispatchEvent(new KeyboardEvent("keydown", init));
          element.dispatchEvent(new KeyboardEvent("keyup", init));
          await new Promise((resolve) => setTimeout(resolve, 90));
        }
        if (!isOpen()) {
          await trustedClick(controlEl || element);
          await new Promise((resolve) => setTimeout(resolve, 180));
        }
      } else {
        simulateClick(controlEl || element);
        await new Promise((resolve) => setTimeout(resolve, sfPick ? 200 : asyncList ? 150 : 100));
      }
      let options = [];
      const isSR =
        /smartrecruiters\.com$/i.test(location.hostname || "") ||
        (element.closest && element.closest("sr-question-field-select, spl-autocomplete"));
      const maxAttempts = sfPick ? 8 : isSR ? 12 : asyncList ? 6 : 4;
      for (let attempt = 0; attempt < maxAttempts && !options.length; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, sfPick ? 80 : isSR ? 120 : asyncList ? 100 : 70));
        options = findComboboxOptions(prefix, before, element);
      }
      // Ashby source/custom-question select: the click above lands in the text box and opens
      // nothing, so discovery reported 0 options for "How did you first hear about
      // SurveyMonkey?" (jobs-ashbyhq-com-20260814T075709Z). The chevron opens the real list.
      if (!options.length) {
        const chevron = comboboxChevronButton(element);
        if (chevron) {
          simulateClick(chevron);
          for (let attempt = 0; attempt < 8 && !options.length; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 90));
            options = findComboboxOptions(prefix, before, element);
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 80));
      const seen = new Set();
      const labels = [];
      for (const o of options) {
        const text = (o.textContent || "").trim();
        if (!text || text.length > 80 || isGenericSelectPlaceholder(text) || seen.has(text)) continue;
        // Workable error banners sit near the listbox and were treated as the only option
        // (apply-workable-com-20261204T173741Z: open/fill attempt -> "This field is required.").
        if (/^this field is required\.?$/i.test(text) || /^please select(\s+an?\s+option)?\.?$/i.test(text)) {
          continue;
        }
        seen.add(text);
        labels.push(text);
      }
      return labels;
    } finally {
      // Escape closes Evergreen/Workable application *dialogs* — never send Escape inside one.
      // Do NOT re-click the control to "close" the menu: that toggles and causes an open/close
      // loop when the menu was already closed or the pick never stuck.
      const inDialog =
        element.closest && element.closest('[role="dialog"], [data-evergreen-dialog], [aria-modal="true"]');
      if (!inDialog) {
        if (
          window.__afWidgets &&
          typeof window.__afWidgets.dismissOpenWorkdayMenus === "function" &&
          /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "")
        ) {
          window.__afWidgets.dismissOpenWorkdayMenus(element);
        } else {
          element.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
          );
        }
      }
      try {
        element.blur();
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  // Zoho Recruit <crux-phone-component> — same *shape* of problem as setPhoneValue's
  // intl-tel-input `.iti` DOM fallback above (split dial-code picker + local-number input),
  // just Zoho's Lyte markup instead of iti__* classes. Deliberately mirrors that pattern
  // rather than inventing a second dropdown architecture:
  //   1. Resolve dial-code length against the widget's OWN country list (longest prefix
  //      first) — never guess from digits alone.
  //   2. If nothing in that list matches, return false and leave the value untouched
  //      (same "refuse to corrupt" rule as the .iti path).
  //   3. Open the dial-code control and click the matching option via simulateClick —
  //      NOT a raw `.click()` and NOT a second full fillReactSelectByClick open/search
  //      cycle. simulateClick's PointerEvent sequence is what Claude already confirmed
  //      Lyte needs to *commit* a pick (highlight alone responds to mouse events; commit
  //      needs pointerdown/up). A second fillReactSelectByClick would re-open menus and
  //      risk the cross-field contamination finding (filling one combobox silently
  //      changing another).
  //   4. nativeSet the remaining local digits into the number input (Zoho already needs
  //      keyup — see nativeSet).
  // The dial-code <lyte-dropdown> is intentionally excluded from detectFields (see
  // field-detector.js); this runs as a side effect of filling the Mobile number input,
  // same as iti country selection runs as a side effect of filling the phone <input>.
  async function fillZohoCruxPhone(element, value) {
    const zohoPhone = element.closest && element.closest("crux-phone-component");
    if (!zohoPhone) return false;
    const phone = String(value || "").trim();
    if (!phone) return false;

    const digitsMatch = phone.match(/^\+(\d+)/);
    // No international prefix — not a split we can drive; let setPhoneValue / nativeSet handle it.
    if (!digitsMatch) return false;

    const digits = digitsMatch[1];
    const dropdown = zohoPhone.querySelector('[lt-prop-user-value="dial_code"]');
    const combobox =
      (dropdown && dropdown.querySelector('[role="combobox"][aria-controls]')) ||
      zohoPhone.querySelector('[role="combobox"][aria-controls]');
    if (!combobox) return false;

    // Lyte teleports the country <lyte-drop-item> list out of the component into a separate
    // listbox, linked from the combobox via aria-controls="Lyte_Drop_Body_N". Querying inside
    // crux-phone-component alone finds zero options (the in-component body is just a template).
    const listboxId = combobox.getAttribute("aria-controls");
    const listbox = listboxId ? document.getElementById(listboxId) : null;
    if (!listbox) return false;
    const items = [...listbox.querySelectorAll("lyte-drop-item")];

    let countryItem = null;
    let dialCodeLen = 0;
    for (let len = Math.min(3, digits.length); len >= 1; len--) {
      const code = `+${digits.slice(0, len)}`;
      const match = items.find((item) => {
        const cc = item.querySelector(".zrc-cc");
        return cc && cleanedText(cc) === code;
      });
      if (match) {
        countryItem = match;
        dialCodeLen = len;
        break;
      }
    }
    if (!countryItem) return false;

    // Visibility snapshot before open — same contract fillReactSelectByClick uses, so a
    // freshly-revealed Lyte search box can be found without grabbing an unrelated input.
    const before = new Set(
      [...document.querySelectorAll("*")].filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
    );
    simulateClick(combobox);
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Country rows often start as lyteSearchHidden (zero-size). Prefer clicking the known
    // item once it's visible; if the 240-country list keeps it hidden, type its country
    // name into Lyte's fresh filter box (Claude's virtualized-list pattern) so the row
    // actually renders, then click that same known item — never a fuzzy re-search that
    // could land on a different option.
    let visible = countryItem.getBoundingClientRect().width > 0 && countryItem.getBoundingClientRect().height > 0;
    if (!visible) {
      for (let attempt = 0; attempt < 10 && !visible; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const rect = countryItem.getBoundingClientRect();
        visible = rect.width > 0 && rect.height > 0;
      }
    }
    // Same last-resort as fillReactSelectByClick: if the menu never opened under synthetic
    // events (isTrusted gates), try a CDP trusted click before giving up.
    if (!visible && (await trustedClick(combobox))) {
      for (let attempt = 0; attempt < 10 && !visible; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const rect = countryItem.getBoundingClientRect();
        visible = rect.width > 0 && rect.height > 0;
      }
    }
    if (!visible) {
      const countryName = cleanedText(countryItem.querySelector(".lang-cn-name"));
      const filterInput = findFreshFilterInput(before, combobox);
      if (filterInput && countryName) {
        nativeSet(filterInput, countryName);
        for (let attempt = 0; attempt < 20 && !visible; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const rect = countryItem.getBoundingClientRect();
          visible = rect.width > 0 && rect.height > 0;
        }
      }
    }
    // If the option never became clickable, do NOT write a stripped local number — same
    // refuse-to-corrupt rule as the .iti path when the country click couldn't be completed.
    if (!visible) {
      // Same as discoverComboboxOptions: Escape dismisses Workable's apply dialog.
      const inDialog =
        combobox.closest && combobox.closest('[role="dialog"], [data-evergreen-dialog], [aria-modal="true"]');
      if (!inDialog) {
        combobox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      } else {
        try {
          combobox.blur();
        } catch {
          /* ignore */
        }
      }
      return false;
    }

    simulateClick(countryItem);
    await new Promise((resolve) => setTimeout(resolve, 100));
    nativeSet(element, phone.slice(1 + dialCodeLen).trim());
    return true;
  }

  // PeopleForce <pf-phone-number> — dial-code picker (globe button + dialog) beside a visible
  // tel input, plus a hidden sync input. Confirmed live on adroiti.peopleforce.io: plain
  // nativeSet on the visible input left the widget empty because Vue never received the country
  // pick; setPhoneValue's iti path doesn't apply here.
  async function fillPeopleForcePhone(element, value) {
    const mount = element.closest && element.closest('[data-component="pf-phone-number"]');
    if (!mount) return false;
    const phone = String(value || "").trim();
    if (!phone) return false;

    const visibleInput =
      mount.querySelector('input[type="tel"]:not([hidden])') ||
      [...mount.querySelectorAll('input[type="tel"]')].find((el) => !el.hasAttribute("hidden"));
    if (!visibleInput) return false;

    const digitsMatch = phone.match(/^\+(\d+)/);
    if (!digitsMatch) {
      nativeSet(visibleInput, phone);
      return Boolean(String(visibleInput.value || "").trim());
    }

    const digits = digitsMatch[1];
    let dialCodeLen = 0;
    let dialCode = "";
    for (let len = Math.min(4, digits.length); len >= 1; len--) {
      dialCode = `+${digits.slice(0, len)}`;
      dialCodeLen = len;
      break;
    }
    const countryName = (profile.contact && profile.contact.country) || "";

    const countryBtn =
      mount.querySelector('button[aria-haspopup="dialog"]') ||
      mount.querySelector('button[id^="reka-popover-trigger"]') ||
      mount.querySelector("button");
    if (countryBtn) {
      simulateClick(countryBtn);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const scopes = [
        document.querySelector('[role="dialog"][data-state="open"]'),
        document.querySelector('[role="dialog"]'),
        document.querySelector('[data-reka-popover-content]'),
        document.body,
      ].filter(Boolean);
      let picked = false;
      const matchesDial = (t) => {
        for (let len = Math.min(4, digits.length); len >= 1; len--) {
          const code = `+${digits.slice(0, len)}`;
          if (t.includes(code) || new RegExp(`${code.replace("+", "\\+")}\\b`).test(t)) {
            dialCodeLen = len;
            dialCode = code;
            return true;
          }
        }
        return false;
      };
      for (const scope of scopes) {
        const option = [...scope.querySelectorAll("button, li, [role='option'], div, span, a")].find((el) => {
          const t = (el.textContent || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 80) return false;
          if (matchesDial(t)) return true;
          return countryName.length > 2 && t.toLowerCase().includes(countryName.toLowerCase());
        });
        if (option) {
          simulateClick(option);
          picked = true;
          await new Promise((resolve) => setTimeout(resolve, 150));
          break;
        }
        const search = scope.querySelector('input[type="search"], input[type="text"]');
        if (!picked && search && countryName) {
          nativeSet(search, countryName);
          await new Promise((resolve) => setTimeout(resolve, 300));
          const afterSearch = [...scope.querySelectorAll("button, li, [role='option'], div, span, a")].find((el) => {
            const t = (el.textContent || "").toLowerCase();
            return t.includes(countryName.toLowerCase()) || t.includes(dialCode);
          });
          if (afterSearch) {
            simulateClick(afterSearch);
            picked = true;
            await new Promise((resolve) => setTimeout(resolve, 150));
            break;
          }
        }
      }
      if (!picked) {
        const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
        document.dispatchEvent(new KeyboardEvent("keydown", esc));
        document.dispatchEvent(new KeyboardEvent("keyup", esc));
      }
    }

    const local = phone.slice(1 + dialCodeLen).trim();
    nativeSet(visibleInput, local || phone.replace(/^\+\d+/, "").trim());
    await new Promise((resolve) => setTimeout(resolve, 100));
    const hidden = mount.querySelector('input[type="tel"][hidden], input#career_application_form_phone_numbers');
    if (hidden && hidden !== visibleInput) {
      nativeSet(hidden, phone);
    }
    return Boolean(String(visibleInput.value || "").trim());
  }

  async function fillBambooAddressAfterCountry() {
    if (!onBambooHr || !profile || !profile.contact) return;
    const countryWant = profile.contact.country;
    const countryToggle = findBambooCountryToggle();
    if (countryWant && countryToggle && !bambooFabricCommitted(countryToggle, countryWant)) {
      console.info("[Auto Fill][bamboo] skip address block — Country not committed yet");
      return;
    }
    const specs = [
      { re: /^address\b/i, val: profile.contact.address || profile.contact.address_line },
      { re: /^city\b/i, val: profile.contact.city },
      { re: /^province\b|^state\b/i, val: profile.contact.state },
      { re: /^postal\s*code\b|^zip\b/i, val: profile.contact.zip || profile.contact.postal_code },
    ];
    for (const { re, val } of specs) {
      if (!val) continue;
      const hit = singles.find(({ element, host }) => re.test(normalizeLabel(resolveOwnLabel(element, host))));
      if (!hit) continue;
      const live = relocateLiveSingle(hit.element, hit.host);
      if (!live) continue;
      const lab = labelForElement(live.element, live.host);
      if (await fillSingle(live.element, String(val))) {
        filled.push({ label: lab, value: String(val), source: "profile" });
        console.info(`[Auto Fill][bamboo] address block ${lab}=${val}`);
      }
    }
  }

  // Filled once = done. Never reopen/clear/retry a Places/Ashby location that already
  // shows a real place (Masovian vs profile "Warsaw, Poland" still counts as filled).
  function locationFieldAlreadyFilled(element, desiredText) {
    if (!element) return false;
    const isLoc =
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
      (typeof isLocationTypeaheadInput === "function" && isLocationTypeaheadInput(element));
    if (!isLoc) return false;
    const want = String(desiredText || "").trim();
    const city = want.split(",")[0].trim();
    // Ashby also stores the committed place on a sibling hidden input inside the field entry.
    let hiddenLive = "";
    try {
      const entry =
        (element.closest &&
          (element.closest("[data-field-path]") ||
            element.closest(".ashby-application-form-field-entry"))) ||
        null;
      const hidden = entry && entry.querySelector && entry.querySelector('input[type="hidden"]');
      hiddenLive = String((hidden && hidden.value) || "")
        .replace(/\s+/g, " ")
        .trim();
    } catch {
      /* ignore */
    }
    const live = String(
      (typeof reactSelectDisplayValue === "function" ? reactSelectDisplayValue(element) : "") ||
        element.value ||
        ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const candidate = /,/.test(live) && live.length >= 5 ? live : hiddenLive;
    if (!candidate || isGenericSelectPlaceholder(candidate)) return false;
    // Menu still open + bare city filter is NOT filled (20261210T064132Z).
    if (
      element.getAttribute &&
      element.getAttribute("aria-expanded") === "true" &&
      !/,/.test(live) &&
      !/,/.test(hiddenLive)
    ) {
      return false;
    }
    // Require a place-shaped value (comma) — bare "Warsaw" is typed filter, not a commit.
    if (!/,/.test(candidate) || candidate.length < 5) {
      if (element.getAttribute && element.getAttribute("data-af-places-committed") === "1") {
        try {
          element.removeAttribute("data-af-places-committed");
        } catch {
          /* ignore */
        }
      }
      return false;
    }
    if (want && typeof locationPlacesDisplayMatches === "function") {
      if (
        locationPlacesDisplayMatches(candidate, want) ||
        (city && locationPlacesDisplayMatches(candidate, city))
      ) {
        return true;
      }
    }
    if (element.getAttribute && element.getAttribute("data-af-places-committed") === "1") return true;
    return comboboxValueCommitted(element, want) || comboboxValueCommitted(element, city);
  }

  async function fillSingle(element, value) {
    if (locationFieldAlreadyFilled(element, value)) {
      try {
        element.setAttribute("data-af-places-committed", "1");
      } catch {
        /* ignore */
      }
      return true;
    }
    const tag = element.tagName.toLowerCase();
    if (onBambooHr && element.classList && element.classList.contains("fab-SelectToggle")) {
      return await fillBambooFabricSelect(element, value);
    }
    if (tag === "select") return setSelectValue(element, value);
    if (element.type === "checkbox" || element.type === "radio") {
      const wantOn = Boolean(value);
      nativeSetChecked(element, wantOn);
      // UKG custom checkbox/radio modules: opacity-0 input over a painted selector; label
      // clicks / property writes often don't stick (apply-ukg-com-20261201T174339Z I Accept).
      if (wantOn && !element.checked && element.closest) {
        const sel = element.closest(
          ".checkbox-module_selector__iBN7W, .radio-module_selector__tTwv3, [class*='checkbox-module_selector'], [class*='radio-module_selector']"
        );
        if (sel) {
          try {
            if (typeof simulateClick === "function") simulateClick(sel);
            else sel.click();
          } catch {
            /* ignore */
          }
          if (!element.checked) {
            try {
              const mark =
                sel.querySelector(
                  ".checkbox-module_checkmark__Fn-U-, [class*='checkbox-module_checkmark'], [class*='radio-module_radio-button']"
                ) || sel.querySelector("label");
              if (mark) {
                if (typeof simulateClick === "function") simulateClick(mark);
                else mark.click();
              }
            } catch {
              /* ignore */
            }
          }
          if (!element.checked) nativeSetChecked(element, true);
        }
      }
      return wantOn ? Boolean(element.checked) : !element.checked;
    }
    // Zoho Recruit Mobile/phone widget — must run before the generic setPhoneValue/
    // combobox paths so the dial-code picker and local-number input stay in sync.
    if (await fillPeopleForcePhone(element, value)) return true;
    if (await fillZohoCruxPhone(element, value)) return true;
    // Not gated on element.type === "tel" — many ATS implementations of intl-tel-input
    // render the visible input as type="text", not "tel" (confirmed live: a real Workable
    // form had it as "text", so the type-gated check never even attempted this). Checking
    // for a registered iti instance is harmless on any element — it's a no-op lookup that
    // returns nothing if that exact node was never initialized with the plugin.
    if (await setPhoneValue(element, value)) return true;
    if (
      isSuccessFactorsPicklist(element) &&
      successFactorsPicklistAlreadySet(element, value)
    ) {
      return true;
    }
    // UKG / Ultimate "Select date" dialogs are role=combobox + aria-haspopup=dialog — NOT a
    // listbox of options. Combobox discovery scraped calendar chrome (38 fake options) and
    // never committed (apply-ukg-com-20261201T174339Z). Type the date instead.
    if (typeof isCalendarDatePicker === "function" && isCalendarDatePicker(element)) {
      nativeSet(element, value);
      return Boolean(String(element.value || "").trim());
    }
    if (looksLikeComboboxPick(element)) {
      const comboOk = await fillReactSelectByClick(element, value);
      return comboOk === true;
    }
    nativeSet(element, value);
    return true;
  }

  // Profile dates look like "Mar 2024" / "October 2022" / "2024-03" / "03/2024".
  // Returns { month: 1-12|null, year: "YYYY" } or null for Present/unparseable.
  function parseExperienceDate(raw) {
    const s = String(raw || "").trim();
    if (!s || /^(present|current|now)$/i.test(s)) return null;
    const months = {
      jan: 1,
      january: 1,
      feb: 2,
      february: 2,
      mar: 3,
      march: 3,
      apr: 4,
      april: 4,
      may: 5,
      jun: 6,
      june: 6,
      jul: 7,
      july: 7,
      aug: 8,
      august: 8,
      sep: 9,
      sept: 9,
      september: 9,
      oct: 10,
      october: 10,
      nov: 11,
      november: 11,
      dec: 12,
      december: 12,
    };
    let m = s.match(
      /^(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s*[,\-]?\s*(\d{4})$/i
    );
    if (m) {
      const key = m[1].toLowerCase().replace(/\.$/, "");
      const month = months[key] || months[key.slice(0, 3)];
      return month ? { month, year: m[2] } : null;
    }
    m = s.match(/^(\d{1,2})\s*[\/\-]\s*(\d{4})$/);
    if (m) return { month: Math.min(12, Math.max(1, parseInt(m[1], 10))), year: m[2] };
    m = s.match(/^(\d{4})\s*[\/\-]\s*(\d{1,2})$/);
    if (m) return { month: Math.min(12, Math.max(1, parseInt(m[2], 10))), year: m[1] };
    m = s.match(/^(\d{4})$/);
    if (m) return { month: null, year: m[1] };
    return null;
  }

  function workExperienceIndexFromLabel(label) {
    const m = String(label || "").match(/work\s*experience\s*(\d+)/i);
    return m ? parseInt(m[1], 10) - 1 : null;
  }

  // Profile may store "Mar 2024" / "Present" on start_date/end_date, or a combined
  // "Mar 2024 – Present" on `dates` (resume JSON). Normalize to { start, end, isPresent }.
  function resolveExperienceDateRange(entry) {
    if (!entry || typeof entry !== "object") return { start: null, end: null, isPresent: false };
    let start = entry.start_date != null ? String(entry.start_date).trim() : "";
    let end = entry.end_date != null ? String(entry.end_date).trim() : "";
    if ((!start || !end) && entry.dates) {
      const parts = String(entry.dates)
        .split(/\s*[–—]\s*|\s+-\s+|\s+to\s+/i)
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length >= 2) {
        start = start || parts[0];
        end = end || parts[1];
      } else if (parts.length === 1) {
        start = start || parts[0];
      }
    }
    const isPresent = !end || /^(present|current|now)$/i.test(end);
    return { start: start || null, end: end || null, isPresent };
  }

  function toMonthInputValue(raw) {
    const parsed = parseExperienceDate(raw);
    if (!parsed || !parsed.year) return null;
    const month = parsed.month != null ? parsed.month : 1;
    return `${parsed.year}-${String(month).padStart(2, "0")}`;
  }

  // Dropbox jobs (and similar CMS apply forms): repeating Employment cards under
  // #work-experience-container with #add-work-experience. Confirmed live
  // www-dropbox-jobs-20261201T174037Z — only slot 1 existed; Job Title went to GPT,
  // company Tom Select was invisible to detect, dates untouched, and "I currently work
  // here" was wrongly Yes from a learned QA for every job. Fill ALL profile.experience
  // rows (click Add until enough cards), then skip them in the generic loop via touched.
  async function fillDropboxStyleWorkExperienceFromProfile(filledOut, touched) {
    const exp = profile.experience || [];
    if (!exp.length) return;
    const container = document.getElementById("work-experience-container");
    const addBtn = document.getElementById("add-work-experience");
    // Cards are not always 1..N — Dropbox reuses counters after Add/remove
    // (www-dropbox-jobs-20261201T185623Z had work_title_6..11 only).
    function listCardIndices() {
      const idxs = new Set();
      const root = container || document;
      for (const el of root.querySelectorAll(
        '[id^="work-experience-"], input[id^="work_title_"], select[id^="work_company_"], input[id^="work_company_"]'
      )) {
        const m = String(el.id || "").match(/^(?:work-experience|work_title|work_company)_(\d+)$/i);
        if (m) idxs.add(Number(m[1]));
      }
      return [...idxs].filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    }
    if (!container && !addBtn && !listCardIndices().length) return;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    function countCards() {
      return listCardIndices().length;
    }

    function cardCompanyDisplay(index1) {
      const select = document.getElementById(`work_company_${index1}`);
      const fromSelect = String((select && select.value) || "").trim();
      if (fromSelect) return fromSelect;
      const control = document.getElementById(`work_company_${index1}-ts-control`);
      const wrap = control && control.closest && control.closest(".ts-wrapper");
      const item = wrap && wrap.querySelector(".item");
      return String((item && (item.textContent || "")) || "").replace(/\s+/g, " ").trim();
    }

    function cardTitleValue(index1) {
      const title = document.getElementById(`work_title_${index1}`);
      return String((title && title.value) || "").trim();
    }

    function cardHasHistory(index1) {
      // Company chip OR non-empty title — empty Tom Select must NOT count (see companyCommitted).
      return Boolean(cardCompanyDisplay(index1) || cardTitleValue(index1));
    }

    function companyCommitted(index1, company) {
      const want = String(company || "")
        .trim()
        .toLowerCase();
      if (!want) return false;
      const got = cardCompanyDisplay(index1).toLowerCase();
      // Critical: "".includes is true for every string — empty display must never match.
      // www-dropbox-jobs-20261201T185623Z reported companies "filled" while titles/UI stayed blank.
      if (!got) return false;
      return got === want || got.includes(want) || want.includes(got);
    }

    // www-dropbox-jobs-20261201T182123Z / 201856Z: select.tomselect is MAIN-world only.
    // Prefer postMessage → MAIN bridge (installed by injectPageScripts); no inline <script>.
    function setTomSelectViaPageWorld(selectId, company) {
      return new Promise((resolve) => {
        const token = `__af_ts_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const onMsg = (ev) => {
          if (!ev || !ev.data || ev.data.type !== token) return;
          window.removeEventListener("message", onMsg);
          resolve(Boolean(ev.data.ok));
        };
        window.addEventListener("message", onMsg);
        try {
          window.postMessage(
            { source: "__af_tomselect", token, selectId, company: String(company || "").trim() },
            "*"
          );
        } catch {
          window.removeEventListener("message", onMsg);
          resolve(false);
          return;
        }
        setTimeout(() => {
          window.removeEventListener("message", onMsg);
          resolve(false);
        }, 800);
      });
    }

    function typeIntoTomSelectControl(control, text) {
      try {
        control.focus();
      } catch {
        /* ignore */
      }
      const proto = window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
      if (setter) setter.call(control, "");
      else control.value = "";
      control.dispatchEvent(new Event("input", { bubbles: true }));
      let ok = false;
      try {
        if (typeof document.execCommand === "function") {
          document.execCommand("selectAll", false, null);
          ok = document.execCommand("insertText", false, text);
        }
      } catch {
        ok = false;
      }
      if (!ok || String(control.value || "") !== text) {
        if (setter) setter.call(control, text);
        else control.value = text;
        try {
          control.dispatchEvent(
            new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text })
          );
        } catch {
          control.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      control.dispatchEvent(new Event("keyup", { bubbles: true }));
    }

    function clickTomSelectOption(el) {
      if (!el) return;
      for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
        try {
          el.dispatchEvent(
            new MouseEvent(type, { bubbles: true, cancelable: true, view: window, buttons: 1 })
          );
        } catch {
          try {
            el.click();
          } catch {
            /* ignore */
          }
        }
      }
    }

    async function fillCompanyField(index1, company) {
      if (!company) return false;
      const selectId = `work_company_${index1}`;
      const select = document.getElementById(selectId);
      const wrap =
        (select && select.closest && select.closest(".ts-wrapper")) ||
        document.querySelector(`.ts-wrapper:has(#${CSS.escape(selectId)})`);
      const control =
        document.getElementById(`${selectId}-ts-control`) ||
        (wrap && wrap.querySelector(".ts-control input, input[role='combobox']")) ||
        (select &&
          select.parentElement &&
          select.parentElement.querySelector(".ts-control input, input[role='combobox']"));
      if (select) touched.add(select);
      if (control) touched.add(control);

      if (companyCommitted(index1, company)) return true;

      // 1) MAIN-world Tom Select API via bridge (no CSP inline script).
      if (await setTomSelectViaPageWorld(selectId, company)) {
        if (companyCommitted(index1, company)) return true;
      }

      // 2) UI: open → type with insertText → click Create/option. Never Enter/blur while
      // empty — that closes the dropdown with no chip (www-dropbox-jobs-20261201T201856Z).
      if (control) {
        try {
          control.scrollIntoView({ block: "center", inline: "nearest" });
        } catch {
          /* ignore */
        }
        const openTarget = (wrap && wrap.querySelector(".ts-control")) || control;
        try {
          openTarget.click();
          control.focus();
        } catch {
          /* ignore */
        }
        await sleep(120);
        typeIntoTomSelectControl(control, company);
        await sleep(350);

        const dropdownRoot = () =>
          document.getElementById(`${selectId}-ts-dropdown`) ||
          (wrap && wrap.querySelector(".ts-dropdown-content, .ts-dropdown")) ||
          (control.closest &&
            control.closest(".ts-wrapper") &&
            control.closest(".ts-wrapper").querySelector(".ts-dropdown-content, .ts-dropdown"));

        // Ensure dropdown is visible; re-open if Enter-from-elsewhere closed it.
        for (let openTry = 0; openTry < 3; openTry++) {
          const dd = dropdownRoot();
          const open =
            control.getAttribute("aria-expanded") === "true" ||
            (dd && dd.offsetParent !== null) ||
            (dd && getComputedStyle(dd).display !== "none");
          if (open) break;
          try {
            openTarget.click();
            control.focus();
          } catch {
            /* ignore */
          }
          typeIntoTomSelectControl(control, company);
          await sleep(280);
        }

        let picked = false;
        for (let poll = 0; poll < 20 && !picked; poll++) {
          const dropdown = dropdownRoot();
          const opts = dropdown
            ? [
                ...dropdown.querySelectorAll(
                  ".create[data-selectable], .create, [data-selectable], .option, [role='option'], .ts-option"
                ),
              ]
            : [];
          const want = company.toLowerCase();
          const match =
            opts.find((o) => /create|^\s*add\b/i.test(o.className + " " + (o.textContent || "")) &&
              (o.textContent || "").toLowerCase().includes(want)) ||
            opts.find((o) => ((o.textContent || "").replace(/\s+/g, " ").trim().toLowerCase() === want)) ||
            opts.find((o) => /add\b/i.test(o.textContent || "") && (o.textContent || "").toLowerCase().includes(want)) ||
            opts.find((o) => ((o.textContent || "").toLowerCase().includes(want)));
          if (match) {
            clickTomSelectOption(match);
            picked = true;
            await sleep(220);
            break;
          }
          // ArrowDown to highlight Create, then Enter ONLY when an option exists.
          if (poll === 6 || poll === 12) {
            if (opts.length) {
              control.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "ArrowDown",
                  code: "ArrowDown",
                  keyCode: 40,
                  bubbles: true,
                  cancelable: true,
                })
              );
              await sleep(60);
              control.dispatchEvent(
                new KeyboardEvent("keydown", {
                  key: "Enter",
                  code: "Enter",
                  keyCode: 13,
                  bubbles: true,
                  cancelable: true,
                })
              );
              await sleep(180);
              if (companyCommitted(index1, company)) {
                picked = true;
                break;
              }
            }
          }
          await sleep(120);
        }

        if (!companyCommitted(index1, company)) {
          // Retry MAIN bridge after UI typing (dropdown may have registered create).
          await setTomSelectViaPageWorld(selectId, company);
          await sleep(120);
        }

        const ok = companyCommitted(index1, company);
        if (!ok) {
          console.warn(
            `[Auto Fill][work-exp] company Tom Select FAILED for slot ${index1} ("${company}") display="${cardCompanyDisplay(index1)}"`
          );
        }
        return ok;
      }

      if (select) {
        const ok = await fillSingle(select, company);
        return ok && companyCommitted(index1, company);
      }
      return false;
    }

    const indicesBefore = listCardIndices();
    let historyCount = 0;
    for (const i of indicesBefore) {
      if (cardHasHistory(i)) historyCount++;
    }
    // Already-imported LinkedIn/prior employment rows: do not click Add (would invent blank
    // duplicates). www-dropbox-jobs-20261201T182123Z + user request.
    const needed = Math.min(exp.length, 12);
    if (historyCount > 0) {
      console.info(
        `[Auto Fill][work-exp] skip Add — ${historyCount}/${indicesBefore.length} cards already have company/title history`
      );
    } else {
      for (let guard = 0; guard < 16 && countCards() < needed; guard++) {
        if (!addBtn || addBtn.disabled) break;
        try {
          addBtn.click();
        } catch {
          break;
        }
        await sleep(250);
      }
    }
    const indices = listCardIndices();
    console.info(
      `[Auto Fill][work-exp] dropbox-style cards=${indices.length} indices=[${indices.join(",")}] profileJobs=${exp.length} historyCards=${historyCount}`
    );

    // Map profile jobs onto real card indices (may be 6..11, not 1..5). When a card already
    // has company history but an empty Job Title / dates, still fill the blanks from profile
    // instead of leaving them for GPT or reporting already-set with nothing visible.
    let profileIdx = 0;
    for (const index1 of indices) {
      if (profileIdx >= exp.length) break;
      const already = cardHasHistory(index1);
      const titleEmpty = !cardTitleValue(index1);
      const companyEmpty = !cardCompanyDisplay(index1);

      // Fully populated imported row: leave alone.
      if (historyCount > 0 && already && !titleEmpty && !companyEmpty) {
        for (const id of [
          `work_title_${index1}`,
          `work_company_${index1}`,
          `work_company_${index1}-ts-control`,
          `work_current_${index1}`,
          `work_startdate_${index1}`,
          `work_enddate_${index1}`,
        ]) {
          const el = document.getElementById(id);
          if (el) touched.add(el);
        }
        const shown = cardCompanyDisplay(index1) || cardTitleValue(index1) || "(existing)";
        filledOut.push({
          label: `Work Experience ${index1} - Company`,
          value: shown,
          source: "already-set",
        });
        profileIdx++;
        continue;
      }

      const entry = exp[profileIdx++];
      if (!entry) continue;
      const prefix = `Work Experience ${index1}`;
      const { start, end, isPresent } = resolveExperienceDateRange(entry);

      const titleInput = document.getElementById(`work_title_${index1}`);
      if (titleInput && entry.title && titleEmpty) {
        const titleOk = await fillSingle(titleInput, entry.title);
        touched.add(titleInput);
        if (titleOk || String(titleInput.value || "").trim()) {
          filledOut.push({ label: `${prefix} - Job Title`, value: entry.title, source: "profile" });
        }
      } else if (titleInput) {
        touched.add(titleInput);
      }

      if (entry.company && companyEmpty) {
        const ok = await fillCompanyField(index1, entry.company);
        if (ok) {
          filledOut.push({ label: `${prefix} - Company`, value: entry.company, source: "profile" });
        } else {
          console.warn(
            `[Auto Fill][work-exp] company not committed for slot ${index1} ("${entry.company}")`
          );
        }
      } else if (!companyEmpty) {
        for (const id of [`work_company_${index1}`, `work_company_${index1}-ts-control`]) {
          const el = document.getElementById(id);
          if (el) touched.add(el);
        }
        filledOut.push({
          label: `${prefix} - Company`,
          value: cardCompanyDisplay(index1),
          source: already ? "already-set" : "profile",
        });
      }

      const currentCb = document.getElementById(`work_current_${index1}`);
      if (currentCb) {
        const on = Boolean(currentCb.checked);
        if (on !== isPresent) {
          await fillSingle(currentCb, isPresent);
          await sleep(100);
        }
        touched.add(currentCb);
        filledOut.push({
          label: `${prefix} - I currently work here`,
          value: isPresent ? "Yes" : "No",
          source: "profile",
        });
      }

      const startInput = document.getElementById(`work_startdate_${index1}`);
      const startVal = toMonthInputValue(start);
      if (startInput && startVal && !String(startInput.value || "").trim()) {
        await fillSingle(startInput, startVal);
        touched.add(startInput);
        filledOut.push({ label: `${prefix} - From Date`, value: startVal, source: "profile" });
      } else if (startInput) {
        touched.add(startInput);
      }

      const endInput = document.getElementById(`work_enddate_${index1}`);
      if (endInput) {
        touched.add(endInput);
        if (!isPresent && !String(endInput.value || "").trim()) {
          const endVal = toMonthInputValue(end);
          if (endVal) {
            await fillSingle(endInput, endVal);
            filledOut.push({ label: `${prefix} - To Date`, value: endVal, source: "profile" });
          }
        }
      }
    }
  }

  // Workday Work Experience panels: update company + From/To month/year from
  // profile.experience[N], and leave Role Description bullets alone. Confirmed live on
  // intapp.wd1.myworkdayjobs.com — QA-bank matching reused one learned "Roblox"/"Engineer"/
  // bullet blob for every slot, and date spinbuttons weren't even detected before.
  async function fillWorkdayExperienceFromProfile(filledOut, touched) {
    const exp = profile.experience || [];
    if (!exp.length) return;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    async function countWorkdayPanels() {
      let n = 0;
      for (let i = 1; i <= 20; i++) {
        if (document.getElementById(`Work-Experience-${i}-panel`)) n = i;
        else break;
      }
      return n;
    }

    async function ensureWorkdayPanels(needed) {
      for (let guard = 0; guard < 16 && (await countWorkdayPanels()) < needed; guard++) {
        const addBtn =
          document.querySelector(
            'button[data-automation-id="addAnotherWorkExperience"], button[data-automation-id*="Add_Work_Experience" i], button[aria-label*="Add Work Experience" i], button[aria-label*="Add Another" i][data-automation-id*="workExperience" i]'
          ) ||
          [...document.querySelectorAll("button")].find((b) => {
            const t = (b.textContent || "").replace(/\s+/g, " ").trim();
            return (
              /add\s+(another\s+)?(work\s+)?experience/i.test(t) ||
              (/^add\s+another$/i.test(t) &&
                b.closest(
                  '[id*="Work-Experience"], [data-automation-id*="workExperience"], [data-automation-id*="Work_Experience"]'
                ))
            );
          });
        if (!addBtn) break;
        try {
          addBtn.click();
        } catch {
          break;
        }
        await sleep(450);
      }
    }

    await ensureWorkdayPanels(Math.min(exp.length, 12));

    // Workday MM/YYYY spinbuttons ignore a plain .value write (React-controlled; help text
    // even says to use arrow keys). Confirmed live on intapp capture 20260803T170217Z: Auto
    // Fill reported dates filled but the widget kept the old month/year. Focus + replace via
    // InputEvent, then blur/Tab so the paired display div and form model commit.
    async function setWorkdaySpinbutton(input, rawValue) {
      if (!input) return false;
      const desired = String(rawValue);
      const now = (input.getAttribute("aria-valuenow") || input.value || "").replace(/^0+(?=\d)/, "");
      if (now === desired) return true;
      input.focus();
      await sleep(40);
      try {
        input.select();
      } catch {
        /* some spinbuttons reject select() */
      }
      const setter =
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value") &&
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      if (setter) setter.call(input, "");
      else input.value = "";
      input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      let built = "";
      for (const ch of desired) {
        built += ch;
        if (setter) setter.call(input, built);
        else input.value = built;
        input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
        input.dispatchEvent(new KeyboardEvent("keyup", { key: ch, bubbles: true, cancelable: true }));
      }
      input.setAttribute("aria-valuenow", desired);
      input.setAttribute("aria-valuetext", desired);
      const wrap =
        (input.closest &&
          (input.closest('[id*="dateSectionMonth"]') || input.closest('[id*="dateSectionYear"]'))) ||
        input.parentElement;
      const display =
        wrap &&
        wrap.querySelector(
          '[data-automation-id="dateSectionMonth-display"], [data-automation-id="dateSectionYear-display"]'
        );
      if (display) {
        const isMonth = (input.getAttribute("data-automation-id") || "").includes("Month");
        display.textContent = isMonth && desired.length === 1 ? `0${desired}` : desired;
      }
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      input.blur();
      await sleep(60);
      return true;
    }

    async function setDateField(fieldRoot, dateStr, labelPrefix) {
      const parsed = parseExperienceDate(dateStr);
      if (!fieldRoot || !parsed) return;
      const monthInput = fieldRoot.querySelector('[data-automation-id="dateSectionMonth-input"]');
      const yearInput = fieldRoot.querySelector('[data-automation-id="dateSectionYear-input"]');
      if (monthInput && parsed.month != null) {
        await setWorkdaySpinbutton(monthInput, parsed.month);
        touched.add(monthInput);
        filledOut.push({ label: `${labelPrefix} Month`, value: String(parsed.month), source: "profile" });
      }
      if (yearInput && parsed.year) {
        await setWorkdaySpinbutton(yearInput, parsed.year);
        touched.add(yearInput);
        filledOut.push({ label: `${labelPrefix} Year`, value: String(parsed.year), source: "profile" });
      }
    }

    function checkboxIsOn(el) {
      const aria = el.getAttribute("aria-checked");
      if (aria === "true") return true;
      if (aria === "false") return false;
      return Boolean(el.checked);
    }

    const needed = Math.min(exp.length, 12);
    for (let i = 0; i < needed; i++) {
      const heading = document.getElementById(`Work-Experience-${i + 1}-panel`);
      if (!heading) continue;
      const panel = heading.closest('[role="group"]') || heading.parentElement;
      if (!panel) continue;
      const entry = exp[i];
      const prefix = `Work Experience ${i + 1}`;
      const { start, end, isPresent } = resolveExperienceDateRange(entry);

      const titleInput = panel.querySelector(
        '[data-automation-id="formField-jobTitle"] input, input[id*="jobTitle"], input[name="jobTitle"]'
      );
      if (titleInput && entry.title) {
        await fillSingle(titleInput, entry.title);
        touched.add(titleInput);
        filledOut.push({ label: `${prefix} - Job Title`, value: entry.title, source: "profile" });
      }

      const companyInput = panel.querySelector(
        '[data-automation-id="formField-companyName"] input, input[id*="companyName"], input[name="companyName"]'
      );
      if (companyInput && entry.company) {
        await fillSingle(companyInput, entry.company);
        touched.add(companyInput);
        filledOut.push({ label: `${prefix} - Company`, value: entry.company, source: "profile" });
      }

      // Checkbox BEFORE dates: Workday shows/hides the To field from this. Only change when
      // the desired state differs — never click an already-correct Present checkbox.
      const currentCb = panel.querySelector(
        '[data-automation-id="formField-currentlyWorkHere"] input[type="checkbox"], input[id*="currentlyWorkHere"]'
      );
      if (currentCb) {
        if (checkboxIsOn(currentCb) !== isPresent) {
          await fillSingle(currentCb, isPresent);
          await sleep(150);
        }
        touched.add(currentCb);
        filledOut.push({
          label: `${prefix} - I currently work here`,
          value: isPresent ? "Yes" : "No",
          source: "profile",
        });
      }

      const startRoot = panel.querySelector('[data-automation-id="formField-startDate"]');
      await setDateField(startRoot, start, `${prefix} - From`);
      if (!isPresent) {
        const endRoot = panel.querySelector('[data-automation-id="formField-endDate"]');
        await setDateField(endRoot, end, `${prefix} - To`);
      }
    }
  }

  // BambooHR's "Fabric" design system swaps the State/Province field between a fab-Select
  // dropdown (button + hidden native <select>) and a plain MUI text <input> depending on the
  // Country field's current value - confirmed live, choosing "Poland" for Country removes the
  // "State" dropdown's button+hidden-select nodes outright and inserts a brand-new "Province"
  // text input in their place. Since singles is collected ONCE up front, filling Country earlier
  // in this same loop leaves the previously-collected State entry pointing at now-detached
  // nodes - fillSingle silently does nothing to them, and the real, live Province input never
  // gets touched at all. Neither ownLabel ("State" vs "Province") nor id (regenerated each
  // render) survive the swap, but the underlying form control's name attribute (e.g.
  // "state.value") does - used as the stable key to re-find the live replacement. closest()/
  // querySelector() both still work on an already-detached subtree, so this reads correctly
  // even off the stale element itself.
  function nearestNamedControlKey(element) {
    if (element.name) return element.name;
    const scope = element.closest(".MuiFormControl-root") || element.parentElement;
    const named = scope && scope.querySelector("[name]");
    return named ? named.name : null;
  }

  const onBambooHr = /(^|\.)bamboohr\.com$/i.test(location.hostname || "");

  function findBambooCountryToggle() {
    if (!onBambooHr) return null;
    const direct = document.querySelector('button.fab-SelectToggle[aria-label*="Country" i]');
    if (direct) return direct;
    const hidden = document.querySelector('select[name="countryId.value"], select[name="country.value"]');
    const scope = hidden && hidden.closest('[data-fabric-component="Select"]');
    return (scope && scope.querySelector("button.fab-SelectToggle")) || null;
  }

  function isBambooCountryField(element, host) {
    if (!onBambooHr || !element) return false;
    if (element.classList && element.classList.contains("fab-SelectToggle")) {
      const lab = `${element.getAttribute("aria-label") || ""} ${element.name || ""}`;
      if (/country/i.test(lab)) return true;
    }
    const named = nearestNamedControlKey(element);
    if (named && /^country(id)?\.value$/i.test(named)) return true;
    const own = normalizeLabel(resolveOwnLabel(element, host || element));
    return /^country\b(?!.*\b(phone|code|dial)\b)/i.test(own) && looksLikeComboboxPick(element);
  }

  function bambooFabricMenuOpen() {
    const openToggle = document.querySelector(".fab-SelectToggle[aria-expanded='true']");
    if (openToggle) return true;
    for (const m of document.querySelectorAll(".fab-MenuVessel, .fab-Menu, [class*='fab-Menu']")) {
      const r = m.getBoundingClientRect();
      if (r.width > 8 && r.height > 8) return true;
    }
    return false;
  }

  function bambooLowerFieldsBlocked() {
    const nodes = document.querySelectorAll(
      '#desiredPay, #linkedinUrl, #websiteUrl, input[placeholder="mm/dd/yyyy"], [name="state.value"]'
    );
    for (const el of nodes) {
      if (!el.isConnected) continue;
      if (el.disabled) return true;
      if (el.closest && el.closest("[aria-hidden='true']")) return true;
    }
    return false;
  }

  async function closeBambooFabricMenu() {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 10 && bambooFabricMenuOpen(); i++) {
      const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
      document.dispatchEvent(new KeyboardEvent("keydown", esc));
      document.dispatchEvent(new KeyboardEvent("keyup", esc));
      const openToggle = document.querySelector(".fab-SelectToggle[aria-expanded='true']");
      if (openToggle) simulateClick(openToggle);
      await sleep(120);
    }
  }

  // After Country changes, Fabric leaves its menu covering the rest of the form and remounts
  // State→Province plus every field below. Confirmed live: name/email filled, then Country
  // (United States → Poland) swapped State to Province and the Date Available / Desired Pay /
  // LinkedIn block looked frozen/empty. Wait until the menu is gone and those inputs are live.
  async function waitBambooHrAfterCountryChange() {
    if (!onBambooHr) return;
    await closeBambooFabricMenu();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (bambooFabricMenuOpen()) await closeBambooFabricMenu();
      const state = document.querySelector("[name='state.value']");
      if (state && state.isConnected && !state.disabled && !bambooFabricMenuOpen() && !bambooLowerFieldsBlocked()) {
        await new Promise((r) => setTimeout(r, 200));
        if (!bambooFabricMenuOpen() && !bambooLowerFieldsBlocked()) return;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    await closeBambooFabricMenu();
    console.info(
      `[Auto Fill][bamboo] settle timeout menuOpen=${bambooFabricMenuOpen()} blocked=${bambooLowerFieldsBlocked()}`
    );
  }

  function findBambooFabricHiddenSelect(toggle) {
    if (!toggle || !toggle.closest) return null;
    const scope =
      toggle.closest('[data-fabric-component="Select"]') ||
      toggle.closest(".fab-Select") ||
      toggle.closest(".MuiFormControl-root") ||
      toggle.parentElement;
    if (!scope) return null;
    return (
      scope.querySelector('select[name="countryId.value"], select[name="country.value"], select[name="state.value"]') ||
      scope.querySelector("select.chzn-ignore[aria-hidden='true']") ||
      scope.querySelector("select.chzn-ignore")
    );
  }

  const FAB_MENU_OPTION_SEL =
    '.fab-MenuOption[role="menuitem"], .fab-MenuOption, [role="menuitem"].fab-MenuOption';

  function fabMenuOptionText(opt) {
    if (!opt) return "";
    const row = opt.querySelector(".fab-MenuOption__row");
    return cleanedText(row || opt);
  }

  function findBambooFabricMenuRoot(toggle) {
    const isVisible = (node) => {
      const r = node.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    };
    const menuId = toggle && toggle.getAttribute && toggle.getAttribute("data-menu-id");
    if (menuId) {
      const byId = document.getElementById(menuId);
      if (byId) {
        const vessel = byId.closest(".fab-MenuVessel") || byId;
        if (isVisible(vessel)) return vessel;
      }
    }
    const controls = toggle && toggle.getAttribute("aria-controls");
    if (controls) {
      const c = document.getElementById(controls);
      if (c && isVisible(c)) return c.closest(".fab-MenuVessel") || c;
    }
    for (const v of document.querySelectorAll(".fab-MenuVessel")) {
      if (!isVisible(v)) continue;
      if (v.querySelector(`${FAB_MENU_OPTION_SEL}, input.fab-MenuSearch__input`)) return v;
    }
    return null;
  }

  function findFabMenuSearchInput(menuRoot) {
    if (!menuRoot) return null;
    return (
      menuRoot.querySelector("input.fab-MenuSearch__input") ||
      menuRoot.querySelector("input[type='search']") ||
      menuRoot.querySelector("input[type='text']")
    );
  }

  async function typeFabMenuFilter(filter, text) {
    const want = String(text || "").trim();
    if (!filter || !want) return;
    filter.focus();
    try {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    } catch {
      /* execCommand may be unavailable */
    }
    nativeSet(filter, want);
    filter.dispatchEvent(
      new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: want })
    );
    filter.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function collectFabMenuOptions(toggle) {
    const isVisible = (node) => {
      const r = node.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const roots = [];
    const scoped = findBambooFabricMenuRoot(toggle);
    if (scoped) roots.push(scoped);
    const menuId = toggle && toggle.getAttribute && toggle.getAttribute("data-menu-id");
    if (menuId) {
      const byId = document.getElementById(menuId);
      if (byId && isVisible(byId) && !roots.includes(byId)) roots.push(byId.closest(".fab-MenuVessel") || byId);
    }
    if (!roots.length) {
      for (const root of document.querySelectorAll(".fab-MenuVessel, .fab-Menu, [class*='fab-Menu']")) {
        if (isVisible(root)) roots.push(root);
      }
    }
    const opts = [];
    for (const root of roots) {
      opts.push(...root.querySelectorAll(FAB_MENU_OPTION_SEL));
      opts.push(
        ...root.querySelectorAll(
          '[role="option"], [data-fabric-component="ListItem"], .fab-ListItem, li[role="option"], [class*="fab-ListItem"]'
        )
      );
    }
    const seen = new Set();
    return opts.filter((o) => {
      if (!o || seen.has(o)) return false;
      seen.add(o);
      return isVisible(o) && fabMenuOptionText(o);
    });
  }

  function matchFabOptionText(options, desiredText) {
    const target = String(desiredText || "")
      .toLowerCase()
      .trim();
    if (!target || !options.length) return null;
    const label = (o) => fabMenuOptionText(o).toLowerCase();
    return (
      options.find((o) => label(o) === target) ||
      options.find((o) => label(o).startsWith(target + " ")) ||
      options.find((o) => label(o).includes(target)) ||
      null
    );
  }

  function bambooFabricCommitted(toggle, desiredText) {
    if (comboboxValueCommitted(toggle, desiredText)) return true;
    const want = String(desiredText || "").toLowerCase().trim();
    if (want) {
      const aria = String((toggle && toggle.getAttribute && toggle.getAttribute("aria-label")) || "").trim();
      const ariaTail = aria.replace(/^country\s*[\u2013\u2014-]\s*/i, "").trim().toLowerCase();
      if (
        ariaTail &&
        !/^[\u2013\u2014-]?\s*select\s*[\u2013\u2014-]?$/.test(ariaTail) &&
        (ariaTail === want || ariaTail.includes(want))
      ) {
        return true;
      }
      const shown = reactSelectDisplayValue(toggle).toLowerCase();
      if (shown && (shown === want || shown.includes(want))) return true;
    }
    const hidden = findBambooFabricHiddenSelect(toggle);
    if (!hidden || hidden.selectedIndex < 0) return false;
    const opt = hidden.options[hidden.selectedIndex];
    const t = cleanedText(opt);
    return Boolean(t && opt.value && (t.toLowerCase() === want || t.toLowerCase().includes(want)));
  }

  // BambooHR Fabric fab-Select — assertive-bamboohr-com-20261016T165718Z: countryId.value + fab-SelectToggle.
  async function fillBambooFabricSelect(toggle, desiredText) {
    const want = String(desiredText || "").trim();
    if (!want || !toggle) return false;
    console.info(`[Auto Fill][bamboo] fabric fill start -> "${want}" (tabId=${autofillTabId ?? "?"})`);
    if (bambooFabricCommitted(toggle, want)) return true;

    const aria = (toggle.getAttribute && toggle.getAttribute("aria-label")) || "";
    if (aria && toggle.setAttribute) {
      const lab = aria.replace(/\s*[\u2013\u2014-]\s*select\s*[\u2013\u2014-]?\s*$/i, "").trim();
      if (lab) toggle.setAttribute("data-af-label", lab);
    }

    const openMenu = async () => {
      if (toggle.getAttribute("aria-expanded") === "true" || bambooFabricMenuOpen()) return true;
      if (await trustedClick(toggle)) {
        await new Promise((r) => setTimeout(r, 320));
      }
      if (toggle.getAttribute("aria-expanded") === "true" || bambooFabricMenuOpen()) return true;
      simulateClick(toggle);
      await new Promise((r) => setTimeout(r, 280));
      if (toggle.getAttribute("aria-expanded") === "true" || bambooFabricMenuOpen()) return true;
      if (await trustedClick(toggle)) {
        await new Promise((r) => setTimeout(r, 320));
      }
      return toggle.getAttribute("aria-expanded") === "true" || bambooFabricMenuOpen();
    };

    if (!(await openMenu())) {
      if (bambooFabricCommitted(toggle, want)) {
        console.info(`[Auto Fill][bamboo] fabric menu closed but Country already "${want}"`);
        return true;
      }
      console.info(`[Auto Fill][bamboo] fabric menu failed to open for "${want}"`);
      return false;
    }

    const hidden = findBambooFabricHiddenSelect(toggle);
    for (let wait = 0; wait < 15 && hidden && hidden.options.length <= 1; wait++) {
      await new Promise((r) => setTimeout(r, 120));
    }

    const menuRoot = findBambooFabricMenuRoot(toggle);
    const filter = findFabMenuSearchInput(menuRoot);
    if (filter) {
      await typeFabMenuFilter(filter, want);
    }

    let match = null;
    const pickDeadline = Date.now() + 2400;
    while (Date.now() < pickDeadline && !match) {
      const options = collectFabMenuOptions(toggle);
      match = matchFabOptionText(options, want);
      if (!match) await new Promise((r) => setTimeout(r, 120));
    }
    if (!match && hidden && hidden.options.length > 1 && setSelectValue(hidden, want)) {
      hidden.dispatchEvent(new Event("input", { bubbles: true }));
      hidden.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
      if (bambooFabricCommitted(toggle, want)) {
        await closeBambooFabricMenu();
        return true;
      }
    }
    if (match) {
      const clickTarget = match.querySelector(".fab-MenuOption__row") || match;
      simulateClick(clickTarget);
      await new Promise((r) => setTimeout(r, 150));
      if (!bambooFabricCommitted(toggle, want) && (await trustedClick(clickTarget))) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    const ok = bambooFabricCommitted(toggle, want);
    console.info(
      `[Auto Fill][bamboo] fabric pick "${want}" -> ${ok ? "ok" : "FAILED"} (display="${reactSelectDisplayValue(toggle)}")`
    );
    if (ok) await closeBambooFabricMenu();
    return ok;
  }

  function relocateLiveSingle(element, host) {
    const fresh = () => collectFormFields().singles;
    const key = singleKeys.get(element) || nearestNamedControlKey(element);
    const hidden = element.closest && element.closest("[aria-hidden='true']");
    const stale = !element.isConnected || element.disabled || hidden;
    if (!stale && !(onBambooHr && key)) return { element, host };
    const list = fresh();
    if (key) {
      const byKey = list.find((s) => nearestNamedControlKey(s.element) === key);
      if (byKey) return byKey;
    }
    try {
      const oldLabel = normalizeLabel(resolveOwnLabel(element, host));
      if (oldLabel) {
        const byLabel = list.find((s) => normalizeLabel(resolveOwnLabel(s.element, s.host)) === oldLabel);
        if (byLabel) return byLabel;
      }
    } catch {
      /* detached node may not resolve a label */
    }
    if (!element.isConnected) return null;
    return { element, host };
  }

  function isYesNoOptionSet(optionLabels) {
    const opts = (optionLabels || []).map((o) => String(o).trim().toLowerCase()).filter(Boolean);
    if (!opts.length || opts.length > 4) return false;
    return opts.every((o) => /^(yes|no|true|false|prefer not to say|n\/a|not applicable)$/.test(o));
  }

  // Maps short QA phrases ("No disability") onto the real Greenhouse/OFCCP option labels.
  // Must live inside this injected function — page world cannot call side-panel helpers.
  function coerceDemographicSelectAnswer(answer, optionLabels) {
    if (!answer || !optionLabels || !optionLabels.length) return null;
    const low = String(answer).toLowerCase().trim();
    if (!low) return null;
    const opts = optionLabels.map((o) => String(o || "").trim()).filter(Boolean);
    if (!opts.length) return null;
    if (opts.some((o) => /disabilit/i.test(o))) {
      if (/wish to disclose|prefer not|decline to|do not wish/i.test(low)) {
        return opts.find((o) => /disclose|prefer not|decline/i.test(o)) || null;
      }
      const isNo =
        (/no disabilit|don'?t have a disabilit|do not have a disabilit|no,\s*i don'?t|without a disabilit/i.test(low) ||
          /^no$/i.test(low)) &&
        !/^yes\b/i.test(low);
      if (isNo) {
        return (
          opts.find((o) => /don'?t have a disabilit|do not have a disabilit|no,\s*i don'?t have/i.test(o)) ||
          opts.find((o) => /\bno\b/i.test(o) && /disabilit/i.test(o) && !/^yes\b/i.test(o)) ||
          null
        );
      }
      if (/^yes\b|have a disabilit|have a history\/record/i.test(low) && !/don'?t have|do not have/i.test(low)) {
        return opts.find((o) => /^yes\b/i.test(o) && /disabilit/i.test(o)) || null;
      }
    }
    if (opts.some((o) => /veteran/i.test(o)) && /not a veteran|am not a veteran|no.*veteran|not a protected veteran/i.test(low)) {
      return opts.find((o) => /not a veteran|am not a veteran|not a protected veteran/i.test(o)) || null;
    }
    return null;
  }

  function coerceComboboxAnswerForOptions(label, answer, optionLabels) {
    const desired = String(answer || "").trim();
    if (!desired || !optionLabels || !optionLabels.length) return desired;
    const demo = coerceDemographicSelectAnswer(desired, optionLabels);
    if (demo) return demo;
    const lang = coerceLanguageLevelForOptions(desired, optionLabels);
    if (lang) return lang;
    if (!isYesNoOptionSet(optionLabels)) return desired;
    const cat = detectCategory(label);
    const low = desired.toLowerCase();
    if (
      cat === "english_proficiency" ||
      cat === "polish_proficiency" ||
      /\b(proficiency|fluent|fluency|language skill)\b/i.test(label)
    ) {
      if (/\b(fluent|native|proficient|advanced|c1|c2|mastery|upper intermediate|b2|excellent)\b/i.test(low)) {
        return optionLabels.find((o) => /^yes$/i.test(String(o).trim())) || desired;
      }
      if (/\b(none|no proficiency|beginner|elementary|a1|basic)\b/i.test(low)) {
        return optionLabels.find((o) => /^no$/i.test(String(o).trim())) || desired;
      }
    }
    if (/^(yes|y|true)$/i.test(desired)) {
      return optionLabels.find((o) => /^yes$/i.test(String(o).trim())) || desired;
    }
    if (/^(no|n|false)$/i.test(desired)) {
      return optionLabels.find((o) => /^no$/i.test(String(o).trim())) || desired;
    }
    if (/linkedin/i.test(desired) && !/^https?:/i.test(desired)) {
      const linkedInOpt =
        optionLabels.find((o) => /linkedin\s*post/i.test(String(o))) ||
        optionLabels.find((o) => /linkedin/i.test(String(o)) && !/^https?:/i.test(String(o)));
      if (linkedInOpt) return linkedInOpt;
    }
    if (isYesNoOptionSet(optionLabels) && desired.length > 40) {
      const skillPick = inferSkillExperienceYesNo(label);
      if (skillPick) return optionLabels.find((o) => new RegExp(`^${skillPick}$`, "i").test(String(o).trim())) || skillPick;
    }
    return desired;
  }

  // Map "Native / Advanced", "Fluent", "C1", etc. onto CEFR-labelled option lists
  // (Pinpoint/Personio/Ashby). Confirmed live newfireglobal.pinpointhq.com 20260812T161501Z:
  // QA "Native / Advanced" matched none of Basic/Intermediate/Advanced/Fluent/Native — discovery
  // picks stayed empty and English waited for GPT.
  function coerceLanguageLevelForOptions(answer, optionLabels) {
    const desired = String(answer || "").trim();
    if (!desired || !optionLabels || !optionLabels.length) return null;
    const texts = optionLabels.map((o) => String(o || "").trim()).filter(Boolean);
    const hasCefr = texts.some((t) => /\bA[12]\b|\bB[12]\b|\bC[12]\b/i.test(t));
    if (!hasCefr && !texts.some((t) => /fluent|native|advanced|intermediate|basic/i.test(t))) {
      return null;
    }
    const low = desired.toLowerCase();
    const exact = texts.find((t) => t.toLowerCase() === low);
    if (exact) return exact;
    // "Native / Advanced" must map to Native, not Fluent (SR Redcare list).
    const pick =
      (/\bnative\b|\bc2\b|\bmastery\b/i.test(low) &&
        (texts.find((t) => /^native\b/i.test(t)) ||
          texts.find((t) => /\bC2\b/i.test(t)) ||
          texts.find((t) => /fluent\s*\/\s*native|\bnative\b/i.test(t)))) ||
      (/\bfluent\b/i.test(low) &&
        (texts.find((t) => /^fluent\b/i.test(t)) ||
          texts.find((t) => /\bC2\b/i.test(t)) ||
          texts.find((t) => /fluent/i.test(t)))) ||
      (/\b(advanced|c1|proficient|upper intermediate|b2)\b/i.test(low) &&
        (texts.find((t) => /\bC1\b/i.test(t)) ||
          texts.find((t) => /\bB2\b/i.test(t)) ||
          texts.find((t) => /advanced/i.test(t)))) ||
      (/\b(intermediate|b1)\b/i.test(low) &&
        !/upper/i.test(low) &&
        (texts.find((t) => /\bB1\b/i.test(t)) || texts.find((t) => /intermediate/i.test(t)))) ||
      (/\b(beginner|elementary|basic|a1|a2)\b/i.test(low) &&
        (texts.find((t) => /\bA[12]\b/i.test(t)) || texts.find((t) => /basic|beginner/i.test(t))));
    return pick || null;
  }

  function computeTotalYearsExperience() {
    const entries = profile && Array.isArray(profile.experience) ? profile.experience : [];
    if (!entries.length) return null;
    const now = new Date();
    let earliest = null;
    for (const entry of entries) {
      const parsed = parseExperienceDate(entry && entry.start_date);
      if (!parsed || !parsed.year) continue;
      const month = parsed.month || 1;
      const d = new Date(parseInt(parsed.year, 10), month - 1, 1);
      if (!earliest || d < earliest) earliest = d;
    }
    if (!earliest) return null;
    const months = (now.getFullYear() - earliest.getFullYear()) * 12 + (now.getMonth() - earliest.getMonth());
    return Math.max(0, Math.round(months / 12));
  }

  function pickExperienceYearsOption(totalYears, optionLabels) {
    if (totalYears == null || !optionLabels || !optionLabels.length) return null;
    const parseNum = (s) => {
      const n = parseFloat(String(s).replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    };
    const parsed = optionLabels
      .map((label) => {
        const text = String(label || "").trim();
        const plus = text.match(/(\d+(?:\.\d+)?)\s*\+/);
        if (plus) return { label: text, min: parseNum(plus[1]), max: Infinity };
        // "More than 8 years" / "Over 5 years"
        const moreThan = text.match(/(?:more\s+than|over|above)\s+(\d+(?:\.\d+)?)/i);
        if (moreThan) return { label: text, min: parseNum(moreThan[1]) + 0.01, max: Infinity };
        // "0 - 3 Years", "8–10", and Rippling "8 to 10 Years" / "5 to 7.11 Years"
        const range = text.match(/(\d+(?:\.\d+)?)\s*(?:[-–]|to)\s*(\d+(?:\.\d+)?)/i);
        if (range) return { label: text, min: parseNum(range[1]), max: parseNum(range[2]) };
        const single = text.match(/^(\d+(?:\.\d+)?)$/);
        if (single) {
          const n = parseNum(single[1]);
          return { label: text, min: n, max: n };
        }
        const embedded = text.match(/\b(\d+(?:\.\d+)?)\b/);
        if (embedded) {
          const n = parseNum(embedded[1]);
          return { label: text, min: n, max: n };
        }
        return null;
      })
      .filter((p) => p && p.min != null && p.max != null);
    if (!parsed.length) return null;
    const allPlainDigits = parsed.every((p) => p.min === p.max && p.max <= 30);
    if (allPlainDigits) {
      const fits = parsed.filter((p) => p.min <= totalYears).sort((a, b) => b.min - a.min);
      if (fits.length) return fits[0].label;
      return parsed.sort((a, b) => a.min - b.min)[0].label;
    }
    const containing = parsed.find((p) => totalYears >= p.min && totalYears <= p.max);
    if (containing) return containing.label;
    let best = parsed[0];
    let bestDist = Infinity;
    for (const p of parsed) {
      const dist = totalYears < p.min ? p.min - totalYears : totalYears > p.max ? totalYears - p.max : 0;
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
    return best.label;
  }

  // Yes/No live-in inference removed — those answers come from GPT/select-pick; the bug was
  // failing to commit the generated Yes/No into Greenhouse react-select, not missing a value.

  function profileLocationQuery() {
    const c = (profile && profile.contact) || {};
    const loc = String(c.location || "").trim();
    if (loc) return loc;
    return [c.city, c.country]
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .join(", ");
  }

  function hearAboutLinkedInOption(optionLabels) {
    const labels = (optionLabels || []).map((o) => String(o || "").trim()).filter(Boolean);
    const usable = (t) => t && !/^https?:\/\//i.test(t);
    return (
      labels.find((t) => usable(t) && /linkedin\s*post/i.test(t)) ||
      labels.find((t) => usable(t) && /linkedin\s*ad/i.test(t)) ||
      labels.find((t) => usable(t) && /linkedin\s*inmail/i.test(t)) ||
      labels.find((t) => usable(t) && /linkedin/i.test(t)) ||
      null
    );
  }

  // "Fluent" is a fair default for an English-level question, and for a language the profile or
  // the QA bank actually evidences, but for any other named language it invents a skill.
  // Confirmed live on Playrix, which asks for English AND Russian level: an applicant with no
  // Russian anywhere in their profile was answered "C2 — Proficiency".
  function labelLanguageIsEvidenced(label) {
    const named = String(label || "").match(
      /\b(english|polish|german|french|spanish|russian|ukrainian|italian|portuguese|dutch|swedish|norwegian|danish|finnish|czech|slovak|hungarian|romanian|bulgarian|greek|turkish|arabic|hebrew|hindi|chinese|mandarin|japanese|korean|vietnamese)\b/i
    );
    // "Language level" / "Fluency level" with no language named is the form asking about the
    // language it is written in.
    if (!named) return true;
    const lang = named[1].toLowerCase();
    if (lang === "english") return true;
    const haystack = [
      JSON.stringify(profile || {}),
      ...(qaBank || []).map((e) => `${e && e.question} ${e && e.answer}`),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(lang);
  }
  function comboboxRetryCandidates(label, optionLabels, qaAnswer) {
    const candidates = [];
    const add = (v) => {
      const s = String(v || "").trim();
      if (!s) return;
      if (!candidates.some((c) => c.toLowerCase() === s.toLowerCase())) candidates.push(s);
    };
    const cat = detectCategory(label);
    if (qaAnswer) {
      const qa = String(qaAnswer).trim();
      const qaExact = (optionLabels || []).some(
        (o) => String(o).trim().toLowerCase() === qa.toLowerCase()
      );
      // Bare QA "LinkedIn" is not a real Greenhouse option (LinkedIn Ad / Post / inmail).
      // Leading with it includes-matches every LinkedIn-* row, verify fails on multi-select
      // chips, and the flyout reopens for ~90s (lokainc 20260813T130714Z).
      if (!(cat === "hear_about" && /^linkedin$/i.test(qa) && !qaExact)) {
        add(qaAnswer);
        add(coerceComboboxAnswerForOptions(label, qaAnswer, optionLabels));
      }
    }
    if (cat === "years_experience") {
      const total = computeTotalYearsExperience();
      const bucket = pickExperienceYearsOption(total, optionLabels);
      // Only the best matching band — confirmed live Rippling: dumping every option where
      // parseInt(label) <= total tried 7 fill cycles (~7s each) and left the menu open.
      if (bucket === "5+" && optionLabels.includes("5")) {
        add("5");
        add("5+");
      } else if (bucket) {
        add(bucket);
      } else if (total != null && optionLabels.some((o) => /^(\d+)$/.test(String(o).trim()))) {
        // Plain digit option lists only (e.g. 1/2/3/4/5+) — keep the old "highest ≤ total" pick.
        const digitOpts = optionLabels
          .map((o) => String(o).trim())
          .filter((t) => /^\d+\+?$/.test(t))
          .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
        const fit = [...digitOpts].reverse().find((t) => parseInt(t, 10) <= total);
        add(fit || digitOpts[digitOpts.length - 1]);
      }
    }
    if (
      cat === "english_proficiency" ||
      cat === "polish_proficiency" ||
      (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label))
    ) {
      if (qaAnswer) {
        const mapped = coerceLanguageLevelForOptions(qaAnswer, optionLabels);
        if (mapped) add(mapped);
      }
      if (labelLanguageIsEvidenced(label)) {
        const fluent =
          coerceLanguageLevelForOptions("Fluent", optionLabels) ||
          optionLabels.find((o) => /^fluent$/i.test(String(o).trim())) ||
          optionLabels.find((o) => /fluent/i.test(String(o)));
        if (fluent) add(fluent);
      } else {
        // Named language with no profile/QA evidence: prefer an explicit "no knowledge"
        // option over leaving the required field blank or inventing fluency (Playrix
        // Russian level; English is always evidenced above).
        const none =
          optionLabels.find((o) => /no knowledge|none|not applicable|^n\/?a$/i.test(String(o))) ||
          coerceLanguageLevelForOptions("None", optionLabels);
        if (none) add(none);
      }
    }
    if (cat === "hear_about" && profile && profile.contact && profile.contact.linkedin) {
      const linkedInOpt = hearAboutLinkedInOption(optionLabels);
      if (linkedInOpt) add(linkedInOpt);
    }
    if (cat === "relocation" || /relocation\s*plans/i.test(String(label || ""))) {
      const country = String((profile && profile.contact && profile.contact.country) || "").trim();
      if (country) {
        const basedIn = optionLabels.find((o) => new RegExp(`\\bbased in ${country}\\b`, "i").test(String(o)));
        if (basedIn) add(basedIn);
      }
    }
    if (/what country are you currently based|country you(?:'re| are) currently based in|where.*(you|currently).*(located|based)/i.test(String(label || ""))) {
      const country = String((profile && profile.contact && profile.contact.country) || "").trim();
      if (country) {
        const exact = optionLabels.find((o) => String(o).trim().toLowerCase() === country.toLowerCase());
        add(exact || country);
      }
    }
    // Bare "Country" (Pinpoint Address) — same profile country, not dial-code.
    if (/^country\b/i.test(String(label || "").trim()) && profile && profile.contact && profile.contact.country) {
      const country = String(profile.contact.country).trim();
      const exact = (optionLabels || []).find((o) => String(o).trim().toLowerCase() === country.toLowerCase());
      add(exact || country);
    }
    if (/acknowledg|gdpr|privacy|consent/i.test(String(label || ""))) {
      const confirm =
        optionLabels.find((o) => /^(i\s+)?confirm$/i.test(String(o).trim())) ||
        optionLabels.find((o) => /confirm|agree|accept/i.test(String(o)) && !/do not|don't|decline|not confirm/i.test(String(o)));
      if (confirm) add(confirm);
    }
    if (cat === "reasonable_accommodation") {
      add(optionLabels.find((o) => /^no$/i.test(String(o).trim())) || "No");
    }
    if (cat === "hispanic_latino") {
      add(optionLabels.find((o) => /^no$/i.test(String(o).trim())) || "No");
    }
    if (
      cat === "worked_here_before" ||
      cat === "currently_employed_here" ||
      cat === "familiar_with_employer" ||
      cat === "related_to_employee" ||
      cat === "employee_referral" ||
      cat === "lived_abroad"
    ) {
      add(optionLabels.find((o) => /^no$/i.test(String(o).trim())) || "No");
    }
    if (cat === "b2b_contract") {
      add(optionLabels.find((o) => /^yes$/i.test(String(o).trim())) || "Yes");
    }
    if (cat === "disability_status" || cat === "veteran_status") {
      const mapped = coerceDemographicSelectAnswer(
        qaAnswer || (cat === "disability_status" ? "No disability" : "Not a veteran"),
        optionLabels
      );
      if (mapped) add(mapped);
    }
    if (
      (cat === "skill_experience" ||
        /\b(do you have|have you).{0,40}experience|\bexperience\s+(?:with|building|in|using|owning|including)\b/i.test(String(label || ""))) &&
      optionLabels.some((o) => /^(yes|no)$/i.test(String(o).trim()))
    ) {
      const skillPick = inferSkillExperienceYesNo(label);
      if (skillPick === "Yes") {
        add(optionLabels.find((o) => /^yes$/i.test(String(o).trim())) || "Yes");
      }
    }
    if (optionLabels.some((o) => /^(yes|no)$/i.test(String(o).trim()))) {
      const residePick = inferResideInPlaceYesNo(label);
      if (residePick) add(optionLabels.find((o) => new RegExp(`^${residePick}$`, "i").test(String(o).trim())) || residePick);
      const eligiblePick = inferEligibleToWorkYesNo(label);
      if (eligiblePick) add(optionLabels.find((o) => new RegExp(`^${eligiblePick}$`, "i").test(String(o).trim())) || eligiblePick);
    }
    // Workday Yes/No listbox buttons (ABB 20260813T185959Z): discovery found Yes|No but
    // retry picks stayed [] — authorized/age/contractor/contact never got a default.
    if (
      optionLabels.some((o) => /^yes$/i.test(String(o).trim())) &&
      optionLabels.some((o) => /^no$/i.test(String(o).trim()))
    ) {
      const lab = String(label || "");
      if (
        cat === "authorized_to_work" ||
        cat === "eligible_to_work" ||
        /legally entitled|entitled to work|18 years|permitted to work|years old or elder/i.test(lab)
      ) {
        add("Yes");
      }
      if (
        cat === "worked_here_before" ||
        cat === "currently_employed_here" ||
        /third[- ]party contractor|working for .{0,60} as a (third|contractor)/i.test(lab)
      ) {
        add("No");
      }
      // Do NOT default Yes for "future job opportunities" / talent communications —
      // those are almost always optional marketing opt-ins (Sumsub 20260729T165702Z).
    }
    // Workday conditional after entitled Yes (ABB 20260813T185959Z): "If yes, please choose
    // the option that best describes your right to work" — Permanent Resident / EU citizen / …
    if (/describes your right to work|best describes your (?:right|eligibility)|if yes.{0,60}right to work/i.test(String(label || ""))) {
      const prefs = [
        /\b(eu|eea|european)\b/i,
        /\bcitizen\b/i,
        /permanent\s*resident/i,
        /indefinite\s*leave|settled\s*status/i,
        /work\s*(permit|visa|authori[sz]ation)/i,
        /no\s*(visa\s*)?(required|needed)|unrestricted/i,
      ];
      for (const re of prefs) {
        const hit = (optionLabels || []).find(
          (o) => re.test(String(o)) && !/\b(not|no|without|do not|don't)\b/i.test(String(o))
        );
        if (hit) {
          add(hit);
          break;
        }
      }
    }
    return candidates;
  }

  // Yes/No "do you have experience with X?" — always Yes. Do not match individual
  // techs in code (Python/SQL/AWS/React Native lists). If QA has a saved answer, that
  // wins earlier; anything that isn't this pattern is left for GPT.
  function inferSkillExperienceYesNo(label) {
    const raw = String(label || "");
    if (
      /\b(do you have|have you)\b.{0,80}\bexperience\b/i.test(raw) ||
      /\b(hands-?on\s+)?experience\s+(?:working\s+)?(?:with|building|in|using|owning|including)\b/i.test(raw)
    ) {
      return "Yes";
    }
    return null;
  }

  // Flatten profile.skills (list or categorized object) + resume blurb for multi-select matching.
  function profileSkillTokens() {
    const out = [];
    const push = (s) => {
      const t = String(s || "")
        .replace(/\s+/g, " ")
        .trim();
      if (t && t.length < 80) out.push(t);
    };
    const skills = profile && profile.skills;
    if (Array.isArray(skills)) skills.forEach(push);
    else if (skills && typeof skills === "object") {
      for (const v of Object.values(skills)) {
        if (Array.isArray(v)) v.forEach(push);
        else push(v);
      }
    }
    const blob = JSON.stringify((profile && profile.experience) || []).toLowerCase();
    return { tokens: out, blob };
  }

  function optionMatchesProfileSkill(optionLabel, skillCtx) {
    const opt = String(optionLabel || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!opt || /^(other|other \(please specify\)|none of the above|n\/?a)$/i.test(opt)) return false;
    const optLow = opt.toLowerCase();
    const optCore = optLow
      .replace(/\s*\(.*?\)\s*/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const hasAws =
      skillCtx.tokens.some((sk) => /\baws\b|amazon web services/i.test(sk)) ||
      /\baws\b/.test(skillCtx.blob);
    // Profile lists bare "AWS" while Workable options are "Amazon S3" / "AWS Glue" / …
    if (hasAws && /^(amazon|aws)\b/i.test(optCore)) return true;
    for (const sk of skillCtx.tokens) {
      const skLow = sk.toLowerCase();
      if (optLow === skLow || optCore === skLow) return true;
      if (optLow.includes(skLow) || skLow.includes(optCore)) return true;
      // "Apache Spark / PySpark" ↔ "Apache Spark"; "Amazon S3" ↔ "S3"
      const parts = optCore.split(/\s*\/\s*|\s*,\s*/).map((p) => p.trim()).filter(Boolean);
      if (parts.some((p) => p === skLow || skLow.includes(p) || p.includes(skLow))) return true;
    }
    // Soft fallback: option keyword appears in experience bullets (S3, Redshift, Athena, dbt).
    const keys = optCore
      .split(/[^a-z0-9+#.]+/i)
      .map((p) => p.trim())
      .filter((p) => p.length >= 3 && !/^(and|the|for|with|aws|amazon|apache)$/i.test(p));
    if (keys.length && keys.every((k) => skillCtx.blob.includes(k.toLowerCase()))) return true;
    if (keys.some((k) => k.length >= 4 && skillCtx.blob.includes(k.toLowerCase()))) {
      return keys.some(
        (k) =>
          skillCtx.tokens.some((sk) => sk.toLowerCase().includes(k)) ||
          (k.length >= 5 && skillCtx.blob.includes(k))
      );
    }
    return false;
  }

  function pickCheckboxOptionsFromProfile(optionLabels) {
    const skillCtx = profileSkillTokens();
    if (!skillCtx.tokens.length && !skillCtx.blob) return [];
    return (optionLabels || []).filter((lab) => optionMatchesProfileSkill(lab, skillCtx));
  }

  // "Do you currently reside in Germany?" / "Are you currently based in Poland?"
  // from profile.contact.country/city — jobs-smartrecruiters-com-20260813T160201Z.
  function inferResideInPlaceYesNo(label) {
    const raw = String(label || "");
    const m =
      raw.match(/\b(?:do you|are you).{0,40}(?:currently\s+)?(?:reside|live|based)\s+in\s+(.+?)\s*\??$/i) ||
      raw.match(/\b(?:reside|live|based)\s+in\s+([A-Za-z][A-Za-z\s.-]+?)\s*\??$/i);
    if (!m) return null;
    const asked = m[1].replace(/\?+$/, "").trim().toLowerCase();
    if (!asked || asked.length > 48) return null;
    // "Are you based in Europe?" — do not answer No just because profile.country is Poland.
    // Defer to inferLocatedInEuropeYesNo (apply-workable-com-20261210T053550Z filled No).
    if (/^(the\s+)?(eu|e\.?u\.?|europe|european union)\b/i.test(asked)) return null;
    const c = (profile && profile.contact) || {};
    const facts = [c.country, c.city, c.location].map((s) => String(s || "").toLowerCase()).filter(Boolean);
    if (!facts.length) return null;
    const hit = facts.some((f) => asked.includes(f) || f.includes(asked));
    return hit ? "Yes" : "No";
  }

  function profileCountryLooksEu() {
    const country = String((profile && profile.contact && profile.contact.country) || "").toLowerCase();
    if (!country) return false;
    return /\b(poland|polska|romania|românia|germany|deutschland|france|spain|italy|italia|netherlands|belgium|sweden|portugal|austria|greece|ireland|denmark|finland|hungary|czech|slovakia|croatia|bulgaria|lithuania|latvia|estonia|slovenia|luxembourg|malta|cyprus)\b/i.test(
      country
    );
  }

  // assertive-bamboohr-com-20261018T040942Z: "Are you located in Europe?" is not an
  // eligible-to-work question — inferEligibleToWorkYesNo never ran.
  function inferLocatedInEuropeYesNo(label) {
    const raw = String(label || "");
    if (!/\b(located|based|residing|reside|live)\s+in\s+(the\s+)?europe\b|\bin\s+europe\b/i.test(raw)) {
      return null;
    }
    if (!profileCountryLooksEu()) return "No";
    return "Yes";
  }

  function inferEligibleToWorkYesNo(label) {
    const raw = String(label || "");
    const country = String((profile && profile.contact && profile.contact.country) || "").toLowerCase();
    if (!country) return null;
    const inEu = /\b(the\s+)?(eu|e\.u\.|europe|european union)\b/i.test(raw);
    if (inEu && profileCountryLooksEu()) return "Yes";
    if (!/eligible to work|authori[sz]ed to work|entitled to work/i.test(raw)) return null;
    // EU member residence → Yes for "eligible to work in the EU?" — not Poland-only
    // (Stefan Iacob / Bucharest, Romania on jobs-smartrecruiters-com-20260813T180741Z).
    if (inEu && profileCountryLooksEu()) return "Yes";
    const place = (raw.match(/\b(?:in|for)\s+(?:the\s+)?([A-Za-z][A-Za-z\s.-]{1,40}?)(?:\s*\(|\s*\?|$)/i) || [])[1];
    if (place) {
      const asked = place.trim().toLowerCase();
      if (country.includes(asked) || asked.includes(country)) return "Yes";
      // Different country named in the question (e.g. South Africa vs Poland profile) → No
      // (jobs-lever-co-20260813T202607Z Lyra).
      if (asked.length >= 4) return "No";
    }
    return null;
  }

  // ---- RUN ----
  const filled = [];
  const unmatched = [];
  let bambooCountrySettled = false;
  let nextIdx = 0;
  const stampIdx = (el, label) => {
    const idx = nextIdx++;
    el.setAttribute("data-af-idx", String(idx));
    if (label) el.setAttribute("data-af-label", label);
    return idx;
  };

  let { groups, singles, loneCheckboxes } = collectFormFields();
  // BambooHR careers is a Fabric SPA (#micro-container2). Auto Fill during hydrate sees 0
  // fields even though Save Sample a few seconds later finds First Name / Country / etc.
  // Confirmed live construo + globalalliant 20260818.
  if (
    /(^|\.)bamboohr\.com$/i.test(location.hostname || "") &&
    groups.length + singles.length + loneCheckboxes.length === 0
  ) {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      const again = collectFormFields();
      if (again.groups.length + again.singles.length + again.loneCheckboxes.length > 0) {
        groups = again.groups;
        singles = again.singles;
        loneCheckboxes = again.loneCheckboxes;
        console.info("[Auto Fill][detect] bamboo-wait recovered fields after Fabric hydrate");
        break;
      }
    }
  }
  console.info(
    `[Auto Fill][detect] groups=${groups.length} singles=${singles.length} loneCheckboxes=${loneCheckboxes.length}`
  );
  // Captured up front, while every single is still live and attached - nearestNamedControlKey
  // walks up via closest()/parentElement, which stops working the moment a field's own
  // ancestor's innerHTML gets reassigned out from under it (a removed node's parentElement goes
  // null, same as BambooHR's real Country->State/Province swap does). Computing this later, once
  // an element has already gone stale, would silently return null and defeat the relocation this
  // is for in the first place.
  let singleKeys = new Map(singles.map(({ element }) => [element, nearestNamedControlKey(element)]));

  // Work Experience repeating sections: company + title + dates from profile BEFORE the
  // generic QA/GPT path can overwrite every slot with one learned answer (or invent a lone
  // Job Title). Touched nodes are skipped below so QA/generation don't fight this pass.
  // Dropbox-style #add-work-experience cards AND Workday Work-Experience-N panels.
  const workExpTouched = new Set();
  if (!onlyPhoneCountry) {
    await fillDropboxStyleWorkExperienceFromProfile(filled, workExpTouched);
    await fillWorkdayExperienceFromProfile(filled, workExpTouched);
  }

  // Ashby persists every answer with its own ApiSetFormValue mutation (verified in Ashby's
  // own bundle: the Yes/No widget is controlled, and its parent fires the mutation from a
  // useEffect on the value, with all errors silently swallowed). Submit sends no values at
  // all — the server validates what those mutations stored. Clicking several Yes/No groups
  // in the same tick fires them concurrently, and Snowflake 20260814T081324Z came back with
  // all three Yes/No answers visibly selected (the active class is React state) but
  // "Missing entry for required field" for exactly those three. Pace the clicks so each
  // save round-trips before the next one starts.
  const onAshbyForm = /(^|\.)ashbyhq\.com$/i.test(location.hostname || "");
  const ASHBY_SAVE_MS = 650;
  let ashbyFilledMark = filled.length;
  const ashbySettle = async () => {
    if (!onAshbyForm || filled.length === ashbyFilledMark) return;
    ashbyFilledMark = filled.length;
    await new Promise((resolve) => setTimeout(resolve, ASHBY_SAVE_MS));
  };

  if (!onlyPhoneCountry) {
  for (const group of groups) {
    await ashbySettle();
    if (shouldSkipOptionalDemographic(group.label, group.options[0] && group.options[0].element, group.options[0] && group.options[0].element)) {
      // Voluntary self-ID that the form still enforces: Breezy's EEO radios are
      // ng-required="!eeoc.gender", so while unanswered they carry a real required attribute
      // and Submit shows "A response is required". Leaving them blank would block the
      // application, but inventing a race/gender/veteran status is not ours to do — pick the
      // explicit non-disclosure option (skyspecs-breezy-hr-20260814T111134Z, where Auto Fill
      // had instead ticked the first option of each: White / Male / protected veteran).
      const demoEl = group.options[0] && group.options[0].element;
      if (demoEl && typeof isRequiredField === "function" && isRequiredField(demoEl, demoEl)) {
        const demoOptions = group.options.map((o) => o.optionLabel).filter(Boolean);
        // The applicant's own saved answer comes first: they already told a previous form
        // their race / gender / veteran status, and declining here would silently replace it
        // (skyspecs-breezy-hr-20260814T131823Z answered "I don't wish to answer" four times
        // over a QA bank holding White / Male / Not a veteran / No disability).
        const demoQa = typeof matchQaBank === "function" ? matchQaBank(group.label) : null;
        const demoAnswer = demoQa && demoQa.answer;
        const demoPick =
          demoAnswer &&
          ((typeof coerceDemographicSelectAnswer === "function" &&
            coerceDemographicSelectAnswer(demoAnswer, demoOptions)) ||
            demoOptions.find((t) => String(t).toLowerCase().trim() === String(demoAnswer).toLowerCase().trim()) ||
            // "White" → "White (not Hispanic or Latino)", "Male" → "Male".
            demoOptions.find((t) => String(t).toLowerCase().trim().startsWith(String(demoAnswer).toLowerCase().trim())));
        if (demoPick && clickGroupOption(group.options, demoPick)) {
          filled.push({ label: group.label, value: demoPick, source: "learned" });
          continue;
        }
        // Nothing saved: pick the explicit non-disclosure option rather than invent one.
        const declineRe =
          /don'?t wish to answer|do not (wish|want) to answer|prefer not to (answer|say)|decline to (self-?identify|answer)|choose not to (self-?identify|answer)/i;
        const decline = demoOptions.find((t) => declineRe.test(String(t || "")));
        if (decline && clickGroupOption(group.options, decline)) {
          filled.push({ label: group.label, value: decline, source: "default" });
          continue;
        }
      }
      continue;
    }
    // Lever optional follow-ups after "employee of Lyra…?" (affiliation / "if other") —
    // leave blank when answering No to the parent (jobs-lever-co-20260813T202607Z).
    if (
      /if yes to the previous question|select your affiliation|if you selected .other|internal mobility policy/i.test(
        group.label || ""
      )
    ) {
      continue;
    }
    // Optional talent-pool / "keep data for 2 years" opt-ins — leave blank.
    if (isOptionalOptInConsent(group.label)) continue;
    // Privacy/terms consent: auto-agree only when the group is actually required.
    if (isConsentField(group.label)) {
      const groupEl = group.options[0] && group.options[0].element;
      if (groupEl && typeof isRequiredField === "function" && !isRequiredField(groupEl, groupEl)) {
        continue;
      }
      const consentPick =
        clickGroupOption(group.options, "I agree") ||
        clickGroupOption(group.options, "I Accept") ||
        clickGroupOption(group.options, "Agree") ||
        clickGroupOption(group.options, "Yes") ||
        clickGroupOption(group.options, "Accept");
      if (consentPick) {
        filled.push({ label: group.label, value: "yes", source: "consent" });
        continue;
      }
    }
    const qaMatch = matchQaBank(group.label);
    if (qaMatch) {
      // Drop "Select One" / "Choose an option" chrome before inspecting options.
      const optionLabelsPreview = group.options
        .map((o) => o.optionLabel)
        .filter((t) => t && !isGenericSelectPlaceholder(t));
      const isYesNoGroup = optionLabelsPreview.some((t) => /^(yes|no)$/i.test(String(t).trim()));
      const answerIsYesNo = /^(yes|no|true|false|y|n)$/i.test(String(qaMatch.answer || "").trim());
      // A saved Yes/No answer must not be reused against a multi-option skill checklist
      // (Zoho "What all Design Patterns…", "Did you worked on this technologies?") — confirmed
      // live: QA bank "No" matched Design Patterns and blocked GPT select-pick entirely.
      if (!(answerIsYesNo && !isYesNoGroup)) {
        if (group.kind === "checkbox-group" && /[,;]/.test(qaMatch.answer)) {
          let any = false;
          for (const part of qaMatch.answer.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
            if (clickGroupOption(group.options, part)) any = true;
          }
          if (any) {
      filled.push({ label: group.label, value: qaMatch.answer, source: "learned" });
      continue;
    }
        } else if (clickGroupOption(group.options, qaMatch.answer)) {
          filled.push({ label: group.label, value: qaMatch.answer, source: "learned" });
          continue;
        }
      }
    }
    // Drop "Select One" / "Choose an option" chrome — never real answers, and never GPT options.
    const optionLabels = group.options
      .map((o) => o.optionLabel)
      .filter((t) => t && !isGenericSelectPlaceholder(t));
    if (optionLabels.length === 1 && clickGroupOption(group.options, optionLabels[0])) {
      filled.push({ label: group.label, value: optionLabels[0], source: "only-option" });
      continue;
    }
    // Workable/Ashby "Select all that apply" skills/tools — tick options that match
    // profile.skills / experience (apply-workable-com-20261201T182203Z left SQL/Python/AWS empty).
    if (
      group.kind === "checkbox-group" &&
      optionLabels.length >= 3 &&
      (/select all that apply|which of the following|tools? and frameworks|languages?.{0,40}tools|aws services|technologies|have you (used|worked with)/i.test(
        group.label || ""
      ) ||
        optionLabels.filter((t) => optionMatchesProfileSkill(t, profileSkillTokens())).length >= 2)
    ) {
      const picks = pickCheckboxOptionsFromProfile(optionLabels);
      let any = false;
      for (const pick of picks) {
        if (clickGroupOption(group.options, pick)) any = true;
      }
      if (any) {
        filled.push({ label: group.label, value: picks.join(", "), source: "profile" });
        continue;
      }
    }
    if (
      detectCategory(group.label) === "reasonable_accommodation" &&
      optionLabels.some((t) => /^no$/i.test(String(t).trim()))
    ) {
      if (clickGroupOption(group.options, "No")) {
        filled.push({ label: group.label, value: "No", source: "default" });
        continue;
      }
    }
    if (detectCategory(group.label) === "years_experience") {
      const total = computeTotalYearsExperience();
      const bucket = pickExperienceYearsOption(total, optionLabels);
      if (bucket && clickGroupOption(group.options, bucket)) {
        filled.push({ label: group.label, value: bucket, source: "profile" });
        continue;
      }
    }
    if (detectCategory(group.label) === "disability_status") {
      const demo =
        coerceDemographicSelectAnswer("No disability", optionLabels) ||
        coerceDemographicSelectAnswer("I do not want to answer", optionLabels) ||
        optionLabels.find((t) => /do not want to answer|prefer not|decline/i.test(String(t))) ||
        optionLabels.find((t) => /do not have a disabilit|don'?t have a disabilit/i.test(String(t)));
      if (demo && clickGroupOption(group.options, demo)) {
        filled.push({ label: group.label, value: demo, source: "default" });
        continue;
      }
    }
    if (
      (detectCategory(group.label) === "employee_referral" ||
        detectCategory(group.label) === "related_to_employee" ||
        detectCategory(group.label) === "worked_here_before" ||
        detectCategory(group.label) === "currently_employed_here" ||
        detectCategory(group.label) === "familiar_with_employer" ||
        detectCategory(group.label) === "lived_abroad" ||
        /employee of .{0,60}affiliated|currently or previously\)\s*\?/i.test(group.label) ||
        /are you an employee of\b/i.test(group.label)) &&
      optionLabels.some((t) => /^no$/i.test(String(t).trim()))
    ) {
      if (clickGroupOption(group.options, "No")) {
        filled.push({ label: group.label, value: "No", source: "default" });
        continue;
      }
    }
    if (detectCategory(group.label) === "hear_about") {
      const linkedIn = optionLabels.find((t) => /linkedin/i.test(String(t)));
      if (linkedIn && clickGroupOption(group.options, linkedIn)) {
        filled.push({ label: group.label, value: linkedIn, source: "default" });
        continue;
      }
    }
    const isYesNoGroup = optionLabels.some((t) => /^(yes|no)$/i.test(String(t).trim()));
    if (isYesNoGroup) {
      const skillPick = inferSkillExperienceYesNo(group.label);
      if (skillPick && clickGroupOption(group.options, skillPick)) {
        filled.push({ label: group.label, value: skillPick, source: "profile" });
        continue;
      }
      const residePick = inferResideInPlaceYesNo(group.label);
      if (residePick && clickGroupOption(group.options, residePick)) {
        filled.push({ label: group.label, value: residePick, source: "profile" });
        continue;
      }
      const europePick = inferLocatedInEuropeYesNo(group.label);
      if (europePick && clickGroupOption(group.options, europePick)) {
        filled.push({ label: group.label, value: europePick, source: "profile" });
        continue;
      }
      const eligiblePick = inferEligibleToWorkYesNo(group.label);
      if (eligiblePick && clickGroupOption(group.options, eligiblePick)) {
        filled.push({ label: group.label, value: eligiblePick, source: "profile" });
        continue;
      }
      if (
        detectCategory(group.label) === "requires_sponsorship" &&
        optionLabels.some((t) => /^no$/i.test(String(t).trim()))
      ) {
        if (clickGroupOption(group.options, "No")) {
          filled.push({ label: group.label, value: "No", source: "default" });
          continue;
        }
      }
      // Language fluency Yes/No — don't leave for GPT (spl-radio gpt-fill Illegal invocation
      // on jobs-smartrecruiters-com-20260813T184723Z English/Dutch).
      if (/\bfluent\b/i.test(group.label) || /\bfluency\b/i.test(group.label)) {
        let langPick = null;
        if (/\benglish\b/i.test(group.label)) {
          langPick = "Yes";
        } else if (/\b(dutch|local language|german|french|spanish|italian|portuguese)\b/i.test(group.label)) {
          // Non-English local language: Yes only if profile text mentions it.
          const blob = JSON.stringify((profile && profile.contact) || {}) + JSON.stringify(profile || {});
          const lang = (group.label.match(/\b(dutch|german|french|spanish|italian|portuguese)\b/i) || [])[1];
          langPick = lang && new RegExp(lang, "i").test(blob) ? "Yes" : "No";
        }
        if (langPick && clickGroupOption(group.options, langPick)) {
          filled.push({ label: group.label, value: langPick, source: "default" });
          continue;
        }
      }
    }
    const groupEl = group.options[0] && group.options[0].element;
    const groupHost =
      (groupEl && groupEl.closest && groupEl.closest("spl-radio-group")) || groupEl;
    const srGroupReq =
      typeof isSmartRecruitersRequiredField === "function" && groupEl
        ? isSmartRecruitersRequiredField(groupEl, groupHost)
        : null;
    // Optional SR radios (reside in Germany) must not land in "need your input" — and must
    // not be filled at all when definition says required:false.
    if (srGroupReq === false) {
      console.info(`[Auto Fill] skip optional SmartRecruiters group "${group.label}"`);
      continue;
    }
    // Stamp the first option element so a later AI pick can click the matching sibling(s).
    if (optionLabels.length > 1 && group.options[0] && group.options[0].element) {
      const idx = stampIdx(group.options[0].element, group.label);
      const yesNoGroup = optionLabels.some((t) => /^(yes|no)$/i.test(String(t).trim()));
      // Small enumerated buckets (Breezy years / comfort, Ashby 1/2/3/4/5+) are pick-one
      // questions the form happens to render as checkboxes — GPT can choose among them.
      // A 20-item "select all that apply" skills list is not that and stays out of the batch.
      const smallEnum = optionLabels.length >= 2 && optionLabels.length <= 8;
      // Bare Yes/No (or a lone "No") = pick-one. "None of the above" on a skills checklist is
      // still multi — apply-workable-com-20261201T185238Z AWS services wrongly got multi=false
      // and GPT answered only "Amazon S3".
      const exclusiveNo =
        optionLabels.some((t) => /^(no)$/i.test(String(t).trim())) &&
        !/select all that apply|which of the following/i.test(group.label || "");
      const selectAllThatApply = /select all that apply|which of the following/i.test(group.label || "");
      unmatched.push({
        idx,
        label: group.label,
        type: group.kind,
        canGenerate: yesNoGroup || smallEnum || selectAllThatApply,
        gptBatchEligible: yesNoGroup || smallEnum || selectAllThatApply,
        options: optionLabels,
        // checkbox-group = select-all-that-apply unless it is a real Yes/No pick-one.
        multi: group.kind === "checkbox-group" && (selectAllThatApply || !exclusiveNo),
      });
      continue;
    }
    unmatched.push({ label: group.label, type: group.kind, canGenerate: false });
  }
  }
  // Let the last group's save land before the text fields start saving over the same form.
  await ashbySettle();

  // BambooHR: Country MUST commit before anything below it. The Fabric Select menu covers the
  // rest of the form, then Country (United States → Poland) remounts State as Province and
  // replaces Date Available / Desired Pay / LinkedIn. Filling those from the pre-swap node
  // list silently no-ops. Fill Country first, close the menu, re-collect, then continue.
  if (
    onBambooHr &&
    !onlyPhoneCountry &&
    profile &&
    profile.contact &&
    profile.contact.country
  ) {
    const preToggle = findBambooCountryToggle();
    if (
      preToggle &&
      bambooFabricCommitted(preToggle, profile.contact.country) &&
      !bambooCountryPrefilled
    ) {
      bambooCountryPrefilled = true;
      console.info("[Auto Fill][bamboo] Country already committed before first-pass fill");
    }
  }

  if (
    onBambooHr &&
    !onlyPhoneCountry &&
    !bambooCountryPrefilled &&
    profile &&
    profile.contact &&
    profile.contact.country
  ) {
    const toggle = findBambooCountryToggle();
    const countrySingle =
      (toggle && { element: toggle, host: toggle }) ||
      singles.find(({ element, host }) => isBambooCountryField(element, host));
    if (countrySingle) {
      const label =
        labelForElement(countrySingle.element, countrySingle.host) ||
        (countrySingle.element.getAttribute && countrySingle.element.getAttribute("aria-label")) ||
        "Country";
      const wantCountry = profile.contact.country;
      let ok = bambooFabricCommitted(countrySingle.element, wantCountry);
      if (ok) {
        console.info(`[Auto Fill][bamboo] Country already "${wantCountry}" — skip fabric open`);
      } else {
        console.info(`[Auto Fill][bamboo] fill Country first → ${JSON.stringify(wantCountry)}`);
        ok = await fillBambooFabricSelect(countrySingle.element, wantCountry);
      }
      bambooCountrySettled = ok;
      await waitBambooHrAfterCountryChange();
      if (ok) {
        filled.push({ label, value: wantCountry, source: "profile" });
        console.info(`[Auto Fill][filled] profile ${label}=${wantCountry}`);
      }
      const again = collectFormFields();
      singles = again.singles;
      groups = again.groups;
      loneCheckboxes = again.loneCheckboxes;
      singleKeys = new Map(singles.map(({ element }) => [element, nearestNamedControlKey(element)]));
      console.info(
        `[Auto Fill][bamboo] after Country settle singles=${singles.length} menuOpen=${bambooFabricMenuOpen()} blocked=${bambooLowerFieldsBlocked()}`
      );
      if (ok) await fillBambooAddressAfterCountry();
      else console.info("[Auto Fill][bamboo] skip address block — Country pick failed");
    }
  } else if (
    onBambooHr &&
    !onlyPhoneCountry &&
    bambooCountryPrefilled &&
    profile &&
    profile.contact &&
    profile.contact.country
  ) {
    const preToggle = findBambooCountryToggle();
    const preOk =
      preToggle && bambooFabricCommitted(preToggle, profile.contact.country);
    console.info(
      `[Auto Fill][bamboo] Country pre-filled via bambooCountryFillInPage — settle committed=${preOk}`
    );
    await waitBambooHrAfterCountryChange();
    bambooCountrySettled = preOk;
    if (preOk) {
      filled.push({ label: "Country", value: profile.contact.country, source: "profile" });
    }
    const again = collectFormFields();
    singles = again.singles;
    groups = again.groups;
    loneCheckboxes = again.loneCheckboxes;
    singleKeys = new Map(singles.map(({ element }) => [element, nearestNamedControlKey(element)]));
    if (preOk) await fillBambooAddressAfterCountry();
  }

  for (let { element, host } of singles) {
    if (onlyPhoneCountry && !isPhoneDialCodePicker(element)) continue;
    const live = relocateLiveSingle(element, host);
    if (!live) continue;
    ({ element, host } = live);
    if (workExpTouched.has(element)) continue;
    const label = labelForElement(element, host);
    if (element.setAttribute) element.setAttribute("data-af-label", label);
    // Structured matching needs the field's OWN label, not the group-prefixed display label
    // above - confirmed live, a Workday "Address" section wraps City/Neighborhood/Municipality/
    // etc. in role="group" aria-labelledby="Address-section", so labelForElement prepends
    // "Address - " to every field in it ("Address - City"), and the anchored `^address\b`
    // street-address pattern then wins over the more specific `^city\b` pattern purely because
    // of pattern order, filling City/Neighborhood/Municipality/... with the street address
    // instead of their own real values.
    const ownLabel = normalizeLabel(resolveOwnLabel(element, host));
    if (onBambooHr && isBambooCountryField(element, host)) {
      const wantC = profile && profile.contact && profile.contact.country;
      const liveToggle =
        element.classList && element.classList.contains("fab-SelectToggle")
          ? element
          : findBambooCountryToggle();
      if (
        bambooCountrySettled ||
        (wantC && liveToggle && bambooFabricCommitted(liveToggle, wantC)) ||
        filled.some((f) => /^country\b/i.test(f.label))
      ) {
        continue;
      }
    }
    // SmartRecruiters screening: when definition says required:false (GitHub, reside in
    // Germany, …), leave the field blank — do not profile/QA/GPT fill. Radios already skip
    // via srGroupReq === false; singles still filled optional GitHub from profile.
    if (typeof isSmartRecruitersRequiredField === "function") {
      const srOpt = isSmartRecruitersRequiredField(element, host);
      if (srOpt === false) {
        console.info(`[Auto Fill] skip optional SmartRecruiters field "${label}"`);
        continue;
      }
    }
    // Optional demographic / EEO comboboxes: never open/fill (even with QA).
    if (shouldSkipOptionalDemographic(ownLabel, element, host) || shouldSkipOptionalDemographic(label, element, host)) {
      if (looksLikeComboboxPick(element) || /equality_monitoring/i.test(element.id || "")) {
        comboboxTrace(element, "skip optional demographic", {});
      }
      continue;
    }
    // Optional "save data for 2 years" / talent-pool / newsletter selects & boxes — leave blank.
    if (isOptionalOptInConsent(ownLabel) || isOptionalOptInConsent(label)) {
      continue;
    }
    // Workday Apply-with-Resume + optional address locals: do not fill non-required fields
    // (Polish local lines, preferred-name checkbox, phone extension, apartment, …).
    // Confirmed leidos/palo/entrust/myhrabc/sonoco 20261201T191xxxZ — Auto Fill overwrote /
    // invented optional rows while required How-Did-You-Hear / Select One stayed blank.
    if (
      typeof isRequiredField === "function" &&
      !isRequiredField(element, host) &&
      !isPhoneDialCodePicker(element) &&
      !(typeof detectCategory === "function" && detectCategory(ownLabel) === "hear_about") &&
      !(typeof detectCategory === "function" && detectCategory(label) === "hear_about") &&
      !/^country\b/i.test(ownLabel) &&
      !isLocationTypeaheadInput(element)
    ) {
      console.info(`[Auto Fill] skip optional field "${label}"`);
      continue;
    }
    // Dropbox/Workday experience cards: resolve index from "Work Experience N" labels OR
    // from work_title_N / work-experience-N wrappers when the visible label is bare "Job Title".
    let weIdx = workExperienceIndexFromLabel(label);
    if (weIdx === null) {
      const id = `${element.id || ""} ${element.name || ""}`;
      const idM = id.match(/\bwork_(?:title|company|current|startdate|enddate)_(\d+)\b/i);
      if (idM) weIdx = parseInt(idM[1], 10) - 1;
    }
    if (weIdx === null) {
      const card =
        (element.closest && element.closest('[id^="work-experience-"], [data-index]')) || null;
      if (card) {
        const m = (card.id || "").match(/work-experience-(\d+)/i);
        const di = card.getAttribute && card.getAttribute("data-index");
        if (m) weIdx = parseInt(m[1], 10) - 1;
        else if (di && /^\d+$/.test(di)) weIdx = parseInt(di, 10) - 1;
      }
    }
    if (weIdx !== null) {
      // Explicit request: Auto Fill must NOT touch Work Experience Role Description / bullets
      // (leave whatever Workday or the applicant already put there). Location is left alone;
      // Job Title + Company + dates come from profile.experience[N] (see
      // fillWorkdayExperienceFromProfile / fillDropboxStyleWorkExperienceFromProfile above).
      if (/role\s*description|description|responsibilit|duties|achievements|bullet/i.test(ownLabel)) {
        continue;
      }
      if (/^location\b/i.test(ownLabel)) {
        continue;
      }
      // Job Title / Company / From-To month-year that somehow weren't caught by the panel walk —
      // still prefer indexed profile experience over a one-size-fits-all QA answer / GPT.
      const entry = (profile.experience || [])[weIdx];
      if (entry && /^(job\s*title|title)\b/i.test(ownLabel) && entry.title) {
        if (await fillSingle(element, entry.title)) {
          filled.push({ label, value: entry.title, source: "profile" });
          continue;
        }
      }
      if (entry && /^company\b/i.test(ownLabel) && entry.company) {
        if (await fillSingle(element, entry.company)) {
          filled.push({ label, value: entry.company, source: "profile" });
          continue;
        }
      }
      if (entry && (/\b(from|to)\b/i.test(ownLabel) || element.type === "month")) {
        const { start, end, isPresent } = resolveExperienceDateRange(entry);
        const isFrom = /\bfrom\b/i.test(ownLabel) || /start/i.test(element.id || element.name || "");
        if (!isFrom && isPresent) continue;
        const dateStr = isFrom ? start : end;
        if (element.type === "month") {
          const monthVal = toMonthInputValue(dateStr);
          if (monthVal && (await fillSingle(element, monthVal))) {
            filled.push({ label, value: monthVal, source: "profile" });
            continue;
          }
        } else {
          const parsed = parseExperienceDate(dateStr);
          if (parsed) {
            const value = /\bmonth\b/i.test(ownLabel) ? parsed.month : parsed.year;
            if (value != null && (await fillSingle(element, String(value)))) {
              filled.push({ label, value: String(value), source: "profile" });
              continue;
            }
          }
        }
      }
      if (entry && /currently work here|current(ly)?\s+(employed|work)/i.test(ownLabel)) {
        const { isPresent } = resolveExperienceDateRange(entry);
        if (await fillSingle(element, isPresent)) {
          filled.push({ label, value: isPresent ? "Yes" : "No", source: "profile" });
          continue;
        }
      }
    }
    if (
      !onlyPhoneCountry &&
      typeof resolveAvailabilityFillValue === "function" &&
      (isAvailabilityOrNoticeLabel(ownLabel) || isAvailabilityOrNoticeLabel(label))
    ) {
      const availVal = resolveAvailabilityFillValue(label, element, profile, availabilityPrefs);
      if (availVal && (await fillSingle(element, availVal))) {
        filled.push({ label, value: availVal, source: "profile" });
        console.info(`[Auto Fill][availability] ${label}=${availVal}`);
        continue;
      }
    }
    // Workable/etc. required Cover letter textarea: fill from the side-panel Cover letter box
    // when present. Previously canonicalKey cover_letter marked the field structured+empty so
    // it was detected but never filled and never GPT-batched (apply-workable-com-20261130T164815Z).
    const isCoverLetterField =
      /\bcover(ing)?\s*letter\b/i.test(label) ||
      /\bcover(ing)?\s*letter\b/i.test(ownLabel) ||
      (typeof detectCategory === "function" &&
        (detectCategory(label) === "cover_letter" || detectCategory(ownLabel) === "cover_letter")) ||
      (element.getAttribute && /cover[_-]?letter/i.test(element.getAttribute("name") || element.id || ""));
    if (!onlyPhoneCountry && isCoverLetterField && coverLetterText) {
      if (await fillSingle(element, coverLetterText)) {
        filled.push({
          label,
          value: coverLetterText.length > 120 ? `${coverLetterText.slice(0, 117)}...` : coverLetterText,
          source: "cover-letter",
        });
        continue;
      }
    }
    let structured = matchStructuredField(ownLabel, element);
    if (structured.value == null && label !== ownLabel) structured = matchStructuredField(label, element);
    let structuredValue = structured.value;
    // Ashby `_systemfield_location` with atypical wording still needs a profile place/country
    // (jobs-ashbyhq-com-20261210T053537Z: "working from" never matched STRUCTURED_PATTERNS).
    if (
      !structuredValue &&
      typeof isAshbyLocationField === "function" &&
      isAshbyLocationField(element) &&
      profile &&
      profile.contact
    ) {
      const lab = `${ownLabel} ${label}`;
      structuredValue = /country/i.test(lab)
        ? profile.contact.country || profileLocationQuery() || profile.contact.location || profile.contact.city
        : profileLocationQuery() || profile.contact.location || profile.contact.city || profile.contact.country;
      if (structuredValue) structured = { isStructuredCategory: true, value: structuredValue };
    }
    // SmartRecruiters / Greenhouse location autocomplete — prefer a full place query
    // ("Warsaw, Poland") over bare city so Places-style menus can match a real option.
    // Do NOT key off every Greenhouse `.select-shell` — confirmed live Oportun: bare required
    // "Country" (question_*) is also a select-shell, so Poland was overwritten with the city/
    // location string, then ArrowDown-thrashed a 249-country list looking for "Warsaw"/dial codes.
    const isLocationAutocompleteField =
      /location\s*\(city\)/i.test(ownLabel) ||
      /^(location|city)\b|\bcity\s*$/i.test(ownLabel) ||
      (element.id && /location/i.test(element.id)) ||
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
      (element.closest &&
        element.closest(
          "spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test=\"location-autocomplete\"]"
        ));
    if (
      structuredValue &&
      looksLikeComboboxPick(element) &&
      isLocationAutocompleteField &&
      !/^country\b/i.test(ownLabel) &&
      !/\bnationality\b/i.test(ownLabel)
    ) {
      const city = (profile.contact && profile.contact.city) || "";
      const full = profileLocationQuery();
      // Greenhouse Location (City) Places wants the city token, not "City, Country".
      if (element.id === "candidate-location" || /location\s*\(\s*city\s*\)/i.test(ownLabel)) {
        structuredValue = city || (full ? full.split(",")[0].trim() : full) || structuredValue;
      } else if (full) {
        structuredValue = full;
      }
    }
    // RecruitCRM apply: "Location" is a searchable country list (cmdk), not a city — confirmed
    // live: typing "Warsaw" matches nothing; Poland is the real option.
    if (
      /(^|\.)recruitcrm\.io$/i.test(location.hostname || "") &&
      /\/apply\//i.test(location.pathname || "") &&
      looksLikeComboboxPick(element) &&
      isLocationAutocompleteField &&
      profile &&
      profile.contact &&
      profile.contact.country
    ) {
      structuredValue = profile.contact.country;
    }
    // Bare residence Country must stay the profile country — never city/location/dial-code.
    if (
      (/^country\b/i.test(ownLabel) ||
        /what country are you currently based|country you(?:'re| are) currently based in/i.test(
          `${ownLabel} ${label}`
        )) &&
      !isPhoneDialCodePicker(element) &&
      profile &&
      profile.contact &&
      profile.contact.country
    ) {
      structuredValue = profile.contact.country;
    }
    // Skip the structured-value attempt entirely for OPTIONAL combobox/picklist-style widgets -
    // a free-text profile value (a job title, a headline, etc.) can only ever match one of a
    // FIXED set of real options by coincidence, and there's no reason to force a wrong guess
    // into a field that doesn't even need to be filled. Confirmed live on 3m-consultancy Zoho:
    // the optional "Current Job Title" picklist (real options: -None-/Fresher/Project-Lead/
    // Project-Manager) got the profile's own free-text headline ("Senior Software Engineer at
    // Endava") thrown at it, which obviously matched none of them, then burned through
    // fillReactSelectByClick's full retry chain - including a live debugger-attach trustedClick
    // cycle - before settling on "-None-" anyway. For an optional field, none of that needed to
    // happen at all; the later "skip optional combobox" guard below only protects the
    // discovery-and-stamp-for-AI path, not this earlier structured-value attempt.
    // Location typeaheads still need a Places pick even when Ashby (and others) omit native
    // `required` — skipping them left `_systemfield_location` empty (20260813T092428Z).
    // Relocation-plans selects are fixed option lists ("Based in Germany|…"), not a city —
    // apaleo 20260813T100213Z / 20260813T124048Z: profile/QA "Poland"/"Romania" was thrown at Places.
    // Residence Country must still fill from profile even when required-marker detection misses
    // (Pinpoint left Poland while contact.country was Romania — 20260813T181131Z).
    const isResidenceCountryField =
      !isPhoneDialCodePicker(element) &&
      (/^country\b/i.test(ownLabel) ||
        /country of residence|current country of residence/i.test(ownLabel) ||
        /what country are you currently based|country you(?:'re| are) currently based in/i.test(
          `${ownLabel} ${label}`
        ));
    if (structuredValue && /relocat|relocation\s*plans|based (in|outside) the/i.test(`${ownLabel} ${label}`)) {
      structuredValue = null;
    }
    // How-did-you-hear free text must never get a profile URL even if a leftover pattern matches.
    if (
      structuredValue &&
      /^https?:\/\//i.test(String(structuredValue)) &&
      (detectCategory(label) === "hear_about" ||
        detectCategory(ownLabel) === "hear_about" ||
        /\b(how|where) did you (?:first |initially |originally |ever )?hear\b|\bfound the job posting\b/i.test(`${ownLabel} ${label}`))
    ) {
      structuredValue = null;
    }
    if (
      structuredValue &&
      looksLikeComboboxPick(element) &&
      !isRequiredField(element, host) &&
      !isLocationAutocompleteField &&
      !isResidenceCountryField
    ) {
      structuredValue = null;
    }
    if (
      structuredValue &&
      isResidenceCountryField &&
      looksLikeComboboxPick(element)
    ) {
      if (
        onBambooHr &&
        (bambooCountrySettled ||
          (element.classList &&
            element.classList.contains("fab-SelectToggle") &&
            bambooFabricCommitted(element, structuredValue)))
      ) {
        if (!filled.some((f) => /^country\b/i.test(f.label))) {
          filled.push({ label, value: String(structuredValue), source: "profile" });
        }
        continue;
      }
      console.info(
        `[Auto Fill][country] writing profile country=${JSON.stringify(structuredValue)} (display before=${JSON.stringify(reactSelectDisplayValue(element))})`
      );
      if (
        onBambooHr &&
        element.classList &&
        element.classList.contains("fab-SelectToggle") &&
        (await fillBambooFabricSelect(element, structuredValue))
      ) {
        bambooCountrySettled = true;
        filled.push({ label, value: String(structuredValue), source: "profile" });
        continue;
      }
      if (await forceResidenceCountryValue(element, structuredValue)) {
        filled.push({ label, value: String(structuredValue), source: "profile" });
        continue;
      }
    }
    // UKG dial picker inherits legend "Phone" so STRUCTURED phone matched and stuffed the
    // E.164 / local number into the country-code combobox (apply-ukg-com-20261201T174339Z).
    // Clear that and let the dial-code path below pick "Poland (+48)" instead.
    if (isPhoneDialCodePicker(element)) {
      structuredValue = null;
    }
    if (structuredValue && (await fillSingle(element, structuredValue))) {
      filled.push({ label, value: String(structuredValue), source: "profile" });
      // Diagnostic only (temporary, not a fix): reported live that an intl-tel-input-wrapped
      // phone number field ends up WRONG after being correctly filled right here - something
      // else changes it afterward, exact mechanism not yet confirmed (candidate: Greenhouse's
      // own app syncing this field against the SEPARATE .phone-input__country react-select
      // filled elsewhere in this same loop). Polls and logs any value change with a timestamp so
      // a repro's console output pinpoints exactly when/what changes it, instead of guessing at
      // undocumented app internals blind - remove once the real mechanism is confirmed and fixed.
      if (element.closest && element.closest(".iti, [class*='PhoneInput']")) {
        let lastSeen = element.value;
        let watchTicks = 0;
        console.info(`[Auto Fill][phone-watch] filled "${lastSeen}" - watching for later changes`);
        // 8s (20 ticks) turned out far too short - a real multi-field form's remaining comboboxes
        // (each burning several seconds of their own fillReactSelectByClick fallback tiers) can
        // easily run past that before the field the user actually saw it change on is even
        // reached, so the watcher had already stopped before the real change happened. 2 minutes
        // comfortably covers a full Auto Fill run instead of guessing at a duration.
        const watchId = setInterval(() => {
          watchTicks++;
          if (element.value !== lastSeen) {
            console.warn(`[Auto Fill][phone-watch] value changed from "${lastSeen}" to "${element.value}" (~${watchTicks * 400}ms after fill)`);
            lastSeen = element.value;
          }
          if (watchTicks >= 300) clearInterval(watchId);
        }, 400);
      }
      continue;
    }
    if (isPhoneDialCodePicker(element) && profile.contact && (profile.contact.phone || profile.contact.country)) {
      // Phenom / other native <select> dial pickers: pick "Poland (+48)" from the option list
      // instead of running the Greenhouse combobox retry chain (which can't set a real <select>).
      if (element.tagName && element.tagName.toLowerCase() === "select") {
        const country = String(profile.contact.country || "").trim();
        const phoneDigits = String(profile.contact.phone || "").replace(/[^\d+]/g, "");
        const codeMatch = phoneDigits.match(/^\+(\d{1,4})/);
        const code = codeMatch ? `+${codeMatch[1]}` : "";
        const dialPicks = [];
        if (country && code) dialPicks.push(`${country} (${code})`);
        if (country) dialPicks.push(country);
        if (code) dialPicks.push(code);
        let dialDone = false;
        for (const pick of dialPicks) {
          if (pick && (await fillSingle(element, pick))) {
            filled.push({ label, value: pick, source: "profile" });
            dialDone = true;
            break;
          }
        }
        if (dialDone) continue;
        unmatched.push({
          idx: stampIdx(element, label),
          label,
          type: element.type || "select-one",
          canGenerate: false,
          skipQaMatch: true,
        });
        continue;
      }
      // Real calling codes are 1-3 digits with no way to tell the boundary from the digit
      // string alone (see setPhoneValue's own comment on the same ambiguity) - `/^(\+\d+)/` used
      // to match the ENTIRE leading digit run, not just the code, so this always tried to match
      // e.g. "+48694542078" (the whole phone number) against the picker's options first. That
      // can never match anything real, so it silently burned all 4 fillReactSelectByClick tiers
      // (~4-5s) on a guaranteed failure every single run before ever reaching the country-name
      // attempt below - confirmed live via the new tier logging, and reported as "why does this
      // need 3 retries, just find the option and close - what's difficult?". Since
      // profile.contact.country is unambiguous, there's no need to guess a calling code from the
      // phone digits at all - just use the country name directly as the only fill attempt.
      // Confirmed live via the SAME capture that this widget always DISPLAYS its committed value
      // as just "+48" (flag + calling code, never the country name) even when picked BY country
      // name - a real click on the matching option landed correctly (poll #0, first try) but
      // still read back as "not committed" because comboboxValueCommitted's plain text compare
      // checked the display against "Poland" and found no overlap with "+48" at all. Checking
      // for a bare "+<digits>" display as an ALTERNATE success signal (in addition to the normal
      // text compare, in case some other site's version of this widget does show the name)
      // fixes the verification without needing to know the exact expected code.
      // A bare shape check ("does this look like SOME +NN dial code") isn't enough on its own -
      // the wrong value Greenhouse's own app can reset this field TO is ALSO shaped like a real
      // dial code (confirmed live: "+374" for Armenia), so shape alone can't tell "correct" apart
      // from "wrong but still valid-looking". Since any GENUINELY correct calling code must be a
      // literal PREFIX of the profile's own full phone number, checking that directly sidesteps
      // the "which exact length is the real code" ambiguity noted above entirely - exact-value
      // verification, not just shape verification.
      const phoneDigitsForCheck = String(profile.contact.phone || "").replace(/[^\d+]/g, "");
      const isCorrectDialCode = (v) => {
        const raw = String(v || "").trim();
        if (!raw) return false;
        // UKG shows "🇵🇱 (+48) Poland" (apply-ukg-com-20261201T174339Z) — extract (+NN) / +NN.
        const embedded = raw.match(/\(\s*(\+\d{1,4})\s*\)/) || raw.match(/(^|[^\d])(\+\d{1,4})(?!\d)/);
        const code = embedded ? embedded[1] || embedded[2] : raw;
        if (!/^\+\d{1,4}$/.test(code)) {
          // Country-name-only display (Greenhouse sometimes) — accept when profile country matches.
          const country = String((profile.contact && profile.contact.country) || "").trim();
          return Boolean(country) && new RegExp(`\\b${country.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(raw);
        }
        // Full E.164 ("+4857…") or local digits that still start with the calling-code digits.
        if (phoneDigitsForCheck.startsWith(code)) return true;
        const bare = code.replace(/^\+/, "");
        const digitsOnly = phoneDigitsForCheck.replace(/^\+/, "");
        return Boolean(bare) && digitsOnly.startsWith(bare);
      };
      // Confirmed live via the country-picker watcher above: its display kept changing long
      // after this field's own fill was done and the loop had moved on to LATER, unrelated
      // fields - "+48" -> "+376" (Andorra) -> "+374" (Armenia), both early entries in an
      // alphabetically-sorted country list, at timings that lined up exactly with a LATER
      // combobox's own keyboard-navigation fallback (tier 3, repeated ArrowDown key presses)
      // dispatched for THAT OTHER field. This picker's own dropdown/"active" state was never
      // explicitly closed after a successful commit (discoverComboboxOptions already closes
      // down the SAME way elsewhere in this file, for the same reason) - it stays open/active in
      // whatever sense Greenhouse's remix react-select tracks that, and later, completely
      // unrelated ArrowDown presses meant for a different field's own retry logic get silently
      // absorbed by it instead, walking it one option at a time through the country list and
      // changing the committed value out from under a field that had already finished.
      const closeComboboxDown = async () => {
        try {
          const init = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
          element.dispatchEvent(new KeyboardEvent("keydown", init));
          element.dispatchEvent(new KeyboardEvent("keyup", init));
          element.blur();
        } catch {
          /* ignore */
        }
        await new Promise((resolve) => setTimeout(resolve, 120));
      };
      // Diagnostic only (temporary, not a fix): the earlier phone-watch instrumentation only
      // ever watched the NUMBER input's own `.value` - it never watched THIS element's own
      // displayed value at all, so a report of the *country/dial-code* picker itself changing
      // later (distinct from the number digits, which the number-field watcher already confirmed
      // stays put) had no logging covering it whatsoever. Polls reactSelectDisplayValue the same
      // way the number-field watcher polls .value, for the same 2-minute window.
      const watchCountryDisplay = () => {
        let lastSeen = reactSelectDisplayValue(element);
        let watchTicks = 0;
        console.info(`[Auto Fill][phone-watch] country picker showing "${lastSeen}" - watching for later changes`);
        const watchId = setInterval(() => {
          watchTicks++;
          const now = reactSelectDisplayValue(element);
          if (now !== lastSeen) {
            console.warn(`[Auto Fill][phone-watch] country picker changed from "${lastSeen}" to "${now}" (~${watchTicks * 400}ms after fill)`);
            lastSeen = now;
          }
          if (watchTicks >= 300) clearInterval(watchId);
        }, 400);
      };
      // Diagnostic only (temporary, not a fix): the previous version of this tried to catch
      // mutations by monkey-patching Node.prototype's own mutation methods - which came back
      // completely silent despite the value still changing, and for a fundamental reason, not
      // because nothing happened: chrome.scripting.executeScript runs this whole script in an
      // ISOLATED WORLD, a separate JS realm from the page's own scripts, with its OWN separate
      // copy of built-ins like Node.prototype. Patching "my" copy has zero effect on React's own
      // calls to insertBefore/removeChild/etc., which go through the PAGE's own, completely
      // different copy of the same-named method - the trap could never have fired regardless of
      // what was actually happening. MutationObserver is a real browser API that watches the
      // ACTUAL SHARED DOM tree directly, not a JS-realm-scoped function override, so it isn't
      // subject to the same isolation gap and will fire regardless of which world caused the
      // change. Trade-off: its callback fires asynchronously, so it can't capture the ORIGINAL
      // synchronous call stack the way a same-realm patch could have - but it WILL reliably
      // fire and report real mutation records (what changed, old value, added/removed nodes),
      // which the previous version never had a chance of doing at all.
      const traceCountryPickerMutations = () => {
        const shell = element.closest && element.closest(".select-shell, .select__container");
        if (!shell) return;
        const describe = (n) =>
          !n ? "null" : n.nodeType === 3 ? `text:"${n.data}"` : `<${n.tagName}${n.className ? ` class="${n.className}"` : ""}>`;
        const observer = new MutationObserver((mutations) => {
          for (const m of mutations) {
            console.warn("[Auto Fill][phone-watch] MUTATION observed inside country picker subtree:", {
              type: m.type,
              target: describe(m.target),
              addedNodes: [...m.addedNodes].map(describe),
              removedNodes: [...m.removedNodes].map(describe),
              attributeName: m.attributeName,
              oldValue: m.oldValue,
            });
          }
        });
        observer.observe(shell, {
          childList: true,
          subtree: true,
          characterData: true,
          characterDataOldValue: true,
          attributes: true,
          attributeOldValue: true,
        });
        setTimeout(() => observer.disconnect(), 90000);
      };
      const shown = reactSelectDisplayValue(element);
      if (isCorrectDialCode(shown)) {
        filled.push({ label, value: shown, source: "profile" });
        console.info(`[Auto Fill][phone-watch] country picker already showed "${shown}"`);
        await closeComboboxDown();
        if (window.__afWidgets && typeof window.__afWidgets.dismissOpenWorkdayMenus === "function") {
          window.__afWidgets.dismissOpenWorkdayMenus(element);
        }
        watchCountryDisplay();
        traceCountryPickerMutations();
        continue;
      }
      if (profile.contact.country) {
        if (fillGreenhouseViaReactFiber(element, profile.contact.country)) {
          const nowShown = reactSelectDisplayValue(element);
          if (
            isCorrectDialCode(nowShown) ||
            (!profile.contact.phone && comboboxValueCommitted(element, profile.contact.country))
          ) {
            filled.push({ label, value: nowShown || profile.contact.country, source: "profile" });
            await closeComboboxDown();
            if (window.__afWidgets && typeof window.__afWidgets.dismissOpenWorkdayMenus === "function") {
              window.__afWidgets.dismissOpenWorkdayMenus(element);
            }
            continue;
          }
        }
        // Pick by country name only — never "1 item selected, Poland (+48)".
        const dialDesired = String(profile.contact.country || "").trim();
        await fillReactSelectByClick(element, dialDesired);
        const nowShown = reactSelectDisplayValue(element);
        if (
          isCorrectDialCode(nowShown) ||
          (!profile.contact.phone && comboboxValueCommitted(element, dialDesired))
        ) {
          filled.push({ label, value: nowShown || dialDesired, source: "profile" });
          console.info(
            `[Auto Fill][phone-watch] country picker committed via country name "${dialDesired}" (now showing "${nowShown}")`
          );
          await closeComboboxDown();
          if (window.__afWidgets && typeof window.__afWidgets.dismissOpenWorkdayMenus === "function") {
            window.__afWidgets.dismissOpenWorkdayMenus(element);
          }
          watchCountryDisplay();
          traceCountryPickerMutations();
          continue;
        }
      }
      console.warn("[Auto Fill][phone-watch] country picker FAILED to commit any value");
      if (window.__afWidgets && typeof window.__afWidgets.dismissOpenWorkdayMenus === "function") {
        window.__afWidgets.dismissOpenWorkdayMenus(element);
      }
    }
    if (looksLikeComboboxPick(element) && isConsentField(label)) {
      // Optional retention/marketing selects — leave blank (same rule as lone checkboxes).
      if (isOptionalOptInConsent(label) || (typeof isRequiredField === "function" && !isRequiredField(element, host))) {
        continue;
      }
      // Already showing the real affirmative option — do not open/clear/retry synonyms.
      if (comboboxHasDisplayValue(element) && looksLikeAffirmativeConsentDisplay(reactSelectDisplayValue(element))) {
        filled.push({ label, value: reactSelectDisplayValue(element), source: "already-set" });
        continue;
      }
      let optionLabels = [];
      try {
        optionLabels = findRadixHiddenSelectOptions(element) || [];
      } catch {
        optionLabels = [];
      }
      if (!optionLabels.length) {
        try {
          optionLabels = discoverGreenhouseOptionsFromFiber(element) || [];
        } catch {
          optionLabels = [];
        }
      }
      // Fiber/radix often miss Greenhouse remix options until the menu opens once — without
      // this, picks fall back to Confirm/I Confirm/I agree and thrash (Suvoda Candidate Consent
      // options were "YES, I consent" / "NO, I do not consent").
      if (!optionLabels.length) {
        try {
          optionLabels = (await discoverComboboxOptions(element)) || [];
        } catch {
          optionLabels = [];
        }
      }
      const wanted = pickAffirmativeConsentOption(optionLabels);
      // One real option (Confirm / YES, I consent) — never open/close I agree / Yes / Agree
      // (lokainc 20260813T112331Z Privacy Policy; suvoda 20260904T175600Z Candidate Consent).
      const picks = wanted ? [wanted] : ["Confirm", "I Confirm", "I agree"];
      let consentDone = false;
      for (const pick of picks) {
        if (fillGreenhouseViaReactFiber(element, pick)) {
          filled.push({
            label,
            value: reactSelectDisplayValue(element) || pick,
            source: "consent",
          });
          consentDone = true;
          break;
        }
        const ok = await fillReactSelectByClick(element, pick);
        const cur = reactSelectDisplayValue(element);
        // Even when the synonym verify fails, Greenhouse may have committed the only
        // affirmative option — stop instead of clearing and retrying.
        if ((ok && ok !== "no-match") || looksLikeAffirmativeConsentDisplay(cur)) {
          filled.push({ label, value: cur || pick, source: "consent" });
          consentDone = true;
          break;
        }
        if (wanted) break;
      }
      if (consentDone) continue;
    }
    // Company-employment / relatives / lived-abroad screens: default No before QA/discovery.
    // Confirmed live Oportun: relatives + lived-in-US/Canada stayed unmatched when category
    // QA / discovery retries didn't fire — while "worked at … before?" already filled No.
    let qaMatch = matchQaBank(label, element);
    // Veteran discharge Month/Day/Year must not reuse a "Not a veteran" status answer —
    // confirmed live Oracle HCM 20260812T182256Z (those three date comboboxes each tried
    // "Not a veteran" for 10–90s with 0 options found).
    if (
      qaMatch &&
      /discharge\s+date|militaryDischargeDate/i.test(label) &&
      /veteran|not applicable|^n\/?a$/i.test(String(qaMatch.answer || "")) &&
      !/\d{4}|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(String(qaMatch.answer || ""))
    ) {
      qaMatch = null;
    }
    // UKG "Select date" is role=combobox + aria-haspopup=dialog — skip the listbox path
    // (apply-ukg-com-20261201T174339Z scraped 38 calendar chrome "options").
    if (
      looksLikeComboboxPick(element) &&
      !isPhoneDialCodePicker(element) &&
      !(typeof isCalendarDatePicker === "function" && isCalendarDatePicker(element))
    ) {
      const screenCat = detectCategory(label);
      // Greenhouse "Do you have experience with X?" Yes/No — pick Yes (no per-tech matching).
      if (
        (screenCat === "skill_experience" ||
          /\b(hands-?on\s+)?experience\s+(with|building|in|using|owning|including)\b|\b\d+\+?\s*years?\b.*\bexperience\b/i.test(
            label
          )) &&
        !comboboxHasDisplayValue(element)
      ) {
        const skillPick = inferSkillExperienceYesNo(label);
        if (skillPick && (await fillReactSelectByClick(element, skillPick))) {
          filled.push({ label, value: skillPick, source: "profile" });
          continue;
        }
      }
      if (
        screenCat === "worked_here_before" ||
        screenCat === "currently_employed_here" ||
        screenCat === "familiar_with_employer" ||
        screenCat === "related_to_employee" ||
        screenCat === "employee_referral" ||
        screenCat === "lived_abroad"
      ) {
        if (comboboxHasDisplayValue(element)) {
          const cur = reactSelectDisplayValue(element);
          filled.push({ label, value: cur, source: "already-set" });
          continue;
        }
        if (await fillReactSelectByClick(element, "No")) {
          filled.push({ label, value: "No", source: "learned" });
          continue;
        }
      }
      // "Where did you hear about X?" — pick a real LinkedIn-* option from fiber if present.
      // Never throw the literal "LinkedIn" at a multi-select whose options are "LinkedIn Ad" /
      // "LinkedIn Post" / "linkedin inmail": includes-match clicks a chip, verify missed it,
      // then the generic path reopened the flyout ~45 times (lokainc 20260813T130714Z).
      if (screenCat === "hear_about") {
        if (comboboxHasDisplayValue(element)) {
          const cur = reactSelectDisplayValue(element);
          filled.push({ label, value: cur, source: "already-set" });
          continue;
        }
        const fiberOpts = discoverGreenhouseOptionsFromFiber(element);
        const hearPick = hearAboutLinkedInOption(fiberOpts);
        if (hearPick) {
          if (fillGreenhouseViaReactFiber(element, hearPick) || (await fillReactSelectByClick(element, hearPick))) {
            filled.push({
              label,
              value: reactSelectDisplayValue(element) || hearPick,
              source: "learned",
            });
            continue;
          }
          const cur = reactSelectDisplayValue(element);
          if (/linkedin/i.test(cur) && !/^https?:/i.test(cur)) {
            filled.push({ label, value: cur, source: "learned" });
            continue;
          }
        }
      }
      // GDPR / acknowledgement dropdowns — prefer Confirm/Agree before a stale QA phrase
      // like "Acknowledge/Confirm" that isn't a real option (apaleo 20260813T100213Z).
      // Only when required — optional privacy/marketing selects stay blank.
      if (
        /acknowledg|gdpr|privacy|consent/i.test(label) &&
        !isConsentField(label) &&
        !isOptionalOptInConsent(label) &&
        !(typeof isRequiredField === "function" && !isRequiredField(element, host)) &&
        !comboboxHasDisplayValue(element)
      ) {
        const ackPicks = ["Confirm", "I Confirm", "I agree", "Agree"];
        let ackDone = false;
        for (const pick of ackPicks) {
          if (await fillReactSelectByClick(element, pick)) {
            filled.push({ label, value: pick, source: "consent" });
            ackDone = true;
            break;
          }
        }
        if (ackDone) continue;
      }
      if (screenCat === "hispanic_latino") {
        if (comboboxHasDisplayValue(element)) {
          const cur = reactSelectDisplayValue(element);
          filled.push({ label, value: cur, source: "already-set" });
          continue;
        }
        const hispanicPicks = [];
        if (qaMatch && qaMatch.answer && isPlausibleQaComboboxAnswer(label, qaMatch.answer)) {
          hispanicPicks.push(qaMatch.answer);
        }
        hispanicPicks.push("No");
        let hispanicDone = false;
        for (const pick of [...new Set(hispanicPicks.map(String).filter(Boolean))]) {
          if (await fillReactSelectByClick(element, pick)) {
            filled.push({ label, value: pick, source: "learned" });
            hispanicDone = true;
            break;
          }
        }
        if (hispanicDone) continue;
      }
    }
    let qaComboboxFailed = false;
    const qaAnswerUsable = qaMatch && isPlausibleQaComboboxAnswer(label, qaMatch.answer);
    // Salary band dropdowns (e.g. Greenhouse "€15,000 - €20,000" yearly ranges) can't commit a
    // QA answer phrased as monthly ("5,000-6,000 EUR/month") - confirmed live on Appinio: six
    // full open/close tier cycles on a value that never appears in the list, visibly selecting
    // then clearing the field each time. Skip blind QA combobox retries; go straight to discovery
    // + select-pick against real option labels instead.
    const salaryBandCombobox =
      detectCategory(label) === "salary_expectations" && looksLikeComboboxPick(element);
    // Bare QA numbers like "10" aren't Rippling/"8 to 10 Years" option labels — confirmed live:
    // first-pass QA fill with "10" then discovery retried every band for ~7s each. Defer to
    // discovery so pickExperienceYearsOption can map onto the real option text.
    const yearsExpCombobox =
      detectCategory(label) === "years_experience" && looksLikeComboboxPick(element);
    const relocationPlansCombobox =
      (detectCategory(label) === "relocation" || /relocation\s*plans/i.test(label)) &&
      looksLikeComboboxPick(element);
    const hearAboutBareLinkedIn =
      detectCategory(label) === "hear_about" &&
      looksLikeComboboxPick(element) &&
      qaAnswerUsable &&
      /^linkedin$/i.test(String(qaMatch && qaMatch.answer ? qaMatch.answer : "").trim());
    if (
      qaAnswerUsable &&
      looksLikeComboboxPick(element) &&
      !salaryBandCombobox &&
      !yearsExpCombobox &&
      !relocationPlansCombobox &&
      !hearAboutBareLinkedIn &&
      !/^(yes|no)$/i.test(String(resolveOwnLabel(element, host) || ""))
    ) {
      if (comboboxHasDisplayValue(element)) {
        const cur = reactSelectDisplayValue(element);
        comboboxTrace(element, `skip QA combobox - already has display`, { current: cur, qaAnswer: qaMatch.answer });
        filled.push({ label, value: cur, source: "already-set" });
        continue;
      }
      const qaPicks = [];
      // Language level: QA often stores "Native / Advanced" while SR offers Native/Fluent/…
      // Blind fill reported success without committing (jobs-smartrecruiters-com-20260813T180741Z).
      // Discover real options first, coerce, then try those labels.
      const langProf =
        detectCategory(label) === "english_proficiency" ||
        detectCategory(label) === "polish_proficiency" ||
        (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label));
      if (langProf) {
        let langOpts = findRadixHiddenSelectOptions(element);
        if (!langOpts.length) langOpts = await discoverComboboxOptions(element);
        const mapped =
          (langOpts.length && coerceLanguageLevelForOptions(qaMatch.answer, langOpts)) ||
          (langOpts.length && coerceComboboxAnswerForOptions(label, qaMatch.answer, langOpts)) ||
          null;
        if (mapped) qaPicks.push(mapped);
        if (langOpts.length && labelLanguageIsEvidenced(label)) {
          const fluent =
            coerceLanguageLevelForOptions("Fluent", langOpts) ||
            langOpts.find((o) => /^fluent$/i.test(String(o).trim()));
          if (fluent) qaPicks.push(fluent);
        }
      }
      qaPicks.push(qaMatch.answer);
      if (
        (detectCategory(label) === "english_proficiency" || detectCategory(label) === "polish_proficiency") &&
        /\bdo you have\b/i.test(label)
      ) {
        qaPicks.unshift(coerceComboboxAnswerForOptions(label, qaMatch.answer, ["Yes", "No"]));
      }
      let qaComboboxDone = false;
      for (const qaPick of [...new Set(qaPicks.map(String).filter(Boolean))]) {
        if (fillGreenhouseViaReactFiber(element, qaPick)) {
          const cur = reactSelectDisplayValue(element);
          if (cur && !isGenericSelectPlaceholder(cur)) {
            filled.push({ label, value: cur || qaPick, source: "learned" });
            qaComboboxDone = true;
            break;
          }
        }
        const clicked = await fillReactSelectByClick(element, qaPick);
        if (clicked && clicked !== "no-match") {
          const cur = reactSelectDisplayValue(element);
          // SmartRecruiters can return true from click tiers without a committed value.
          if (cur && !isGenericSelectPlaceholder(cur)) {
            filled.push({ label, value: cur, source: "learned" });
            qaComboboxDone = true;
            break;
          }
        }
      }
      if (qaComboboxDone) continue;
      qaComboboxFailed = true;
    }
    if (salaryBandCombobox && qaAnswerUsable) {
      qaComboboxFailed = true;
      comboboxTrace(
        element,
        `salary band combobox - deferring QA "${qaMatch.answer}" to discovery/select-pick`,
        {}
      );
    }
    if (yearsExpCombobox && qaAnswerUsable) {
      qaComboboxFailed = true;
      comboboxTrace(
        element,
        `years-experience combobox - deferring QA "${qaMatch.answer}" to discovery bucket pick`,
        {}
      );
    }
    if (relocationPlansCombobox && qaAnswerUsable) {
      qaComboboxFailed = true;
      comboboxTrace(
        element,
        `relocation-plans combobox - deferring QA "${qaMatch.answer}" to option mapping`,
        {}
      );
    }
    if (hearAboutBareLinkedIn) {
      qaComboboxFailed = true;
      comboboxTrace(
        element,
        `hear-about combobox - deferring QA "${qaMatch.answer}" to real LinkedIn-* option`,
        {}
      );
    }
    if (qaAnswerUsable && !qaComboboxFailed) {
      const coerced = coerceAnswerForField(label, element, qaMatch.answer);
      if (coerced == null) {
        console.info(
          `[Auto Fill][coerce] "${label}" refused QA "${qaMatch.answer}" for ${isNumericInputField(element) ? "numeric" : "text"} field`
        );
      } else {
        if (coerced !== String(qaMatch.answer).trim()) {
          console.info(`[Auto Fill][coerce] "${label}" "${qaMatch.answer}" -> "${coerced}"`);
        }
        if (await fillSingle(element, coerced)) {
          filled.push({ label, value: coerced, source: "learned" });
          continue;
        }
      }
    }
    const tag = element.tagName.toLowerCase();

    // Privacy/terms consent on a native <select> (All Jobs Pro: multi_consent) — auto-pick
    // "I agree" / "Yes" when present AND required. Optional retention/marketing selects
    // (e.g. "save data for 2 years") stay blank.
    if (tag === "select" && (isConsentField(label) || isOptionalOptInConsent(label))) {
      if (isOptionalOptInConsent(label) || (typeof isRequiredField === "function" && !isRequiredField(element, host))) {
        continue;
      }
      const consentLabels = [...element.options]
        .map((o) => cleanedText(o).trim())
        .filter(Boolean);
      const consentPick =
        consentLabels.find((t) => /^i agree$/i.test(t)) ||
        consentLabels.find((t) => /^agree$/i.test(t)) ||
        consentLabels.find((t) => /^yes$/i.test(t)) ||
        consentLabels.find((t) => /^accept$/i.test(t));
      if (consentPick && (await fillSingle(element, consentPick))) {
        filled.push({ label, value: consentPick, source: "consent" });
        continue;
      }
    }

    // Native <select> defaults that must not wait for GPT: Phone Device Type → Mobile,
    // How did you hear → LinkedIn/Social Media. Phenom Adobe 20260813T100512Z left both
    // required device-type and (when visible) source selects on "Please Select".
    if (tag === "select") {
      const nativeOpts = [...element.options]
        .map((o) => cleanedText(o).trim())
        .filter((t) => t && !/^\?/.test(t) && !isGenericSelectPlaceholder(t));
      if (/phone\s*device\s*type|\bdevice type\b/i.test(ownLabel) || /phone\s*device\s*type/i.test(label)) {
        const mobile =
          nativeOpts.find((t) => /^mobile$/i.test(t)) ||
          nativeOpts.find((t) => /\bmobile\b|\bcell\b/i.test(t));
        if (mobile && (await fillSingle(element, mobile))) {
          filled.push({ label, value: mobile, source: "default" });
          continue;
        }
      }
      if (detectCategory(ownLabel) === "hear_about" || detectCategory(label) === "hear_about") {
        const hear =
          nativeOpts.find((t) => /linkedin/i.test(t)) ||
          nativeOpts.find((t) => /social media/i.test(t));
        if (hear && (await fillSingle(element, hear))) {
          filled.push({ label, value: hear, source: "default" });
          continue;
        }
      }
    }
    // Workday Phone Device Type is a listbox <button>, not <select>. When still on
    // "Select One" (entrust 20261201T191125Z), pick Mobile before discovery/GPT.
    if (
      looksLikeComboboxPick(element) &&
      !comboboxHasDisplayValue(element) &&
      (/phone\s*device\s*type|\bdevice type\b/i.test(ownLabel) || /phone\s*device\s*type/i.test(label))
    ) {
      if ((await fillReactSelectByClick(element, "Mobile")) === true) {
        filled.push({
          label,
          value: reactSelectDisplayValue(element) || "Mobile",
          source: "default",
        });
        continue;
      }
    }
    // Workday Voivodeship / Province (address--countryRegion): same Select One listbox shape
    // as Phone Device Type. myhrabc 20261201T191135Z marked it already-set and never opened it.
    if (
      looksLikeComboboxPick(element) &&
      !comboboxHasDisplayValue(element) &&
      (isProvinceRegionLabel(ownLabel) ||
        /voivodeship|countryRegion/i.test(`${ownLabel} ${element.id || ""} ${element.name || ""}`))
    ) {
      const provincePicks = resolveProvinceFillCandidates(profile);
      let provinceDone = false;
      for (const pick of provincePicks) {
        if ((await fillReactSelectByClick(element, pick)) === true) {
          filled.push({
            label,
            value: reactSelectDisplayValue(element) || pick,
            source: "profile",
          });
          provinceDone = true;
          break;
        }
      }
      if (!provinceDone && provincePicks.length) {
        const optionLabels = await discoverComboboxOptions(element);
        const match =
          optionLabels.find((o) =>
            provincePicks.some(
              (p) => String(o).toLowerCase() === String(p).toLowerCase()
            )
          ) ||
          optionLabels.find((o) =>
            provincePicks.some(
              (p) =>
                String(o).toLowerCase().includes(String(p).toLowerCase()) ||
                String(p).toLowerCase().includes(String(o).toLowerCase())
            )
          );
        if (match && (await fillReactSelectByClick(element, match)) === true) {
          filled.push({ label, value: reactSelectDisplayValue(element) || match, source: "profile" });
          provinceDone = true;
        }
      }
      if (provinceDone) continue;
    }

    // Required native <select>: one real option → pick it; several → stamp for AI option-pick.
    if (tag === "select" && isRequiredField(element, host)) {
      const optionLabels = [...element.options]
        .map((o) => cleanedText(o).trim())
        .filter((t) => t && !/^\?/.test(t) && !isGenericSelectPlaceholder(t));
      if (optionLabels.length === 1 && (await fillSingle(element, optionLabels[0]))) {
        filled.push({ label, value: optionLabels[0], source: "only-option" });
        continue;
      }
      if (optionLabels.length > 1) {
        const idx = stampIdx(element, label);
        unmatched.push({
          idx,
          label,
          type: element.type || tag,
          canGenerate: false,
          options: optionLabels,
          maxLength: typeof fieldMaxLength === "function" ? fieldMaxLength(element) : null,
        });
        continue;
      }
    }

    // Same idea, extended to custom (non-native) comboboxes - explicitly requested, since a
    // react-select-style `[role="combobox"]`/`button[aria-haspopup]` etc. widget has no
    // `.options` list to read the way a real <select> does. discoverComboboxOptions opens it,
    // reads whatever renders, and closes it back down before this continues (a genuine pick -
    // either the single-option auto-fill below, or the AI-picked answer from a later batch via
    // fillGeneratedAnswersInPage's existing `looksLikeComboboxPick` branch - happens through
    // fillReactSelectByClick's own independent open/close cycle, not this discovery pass).
    // Also run when a QA-bank combobox fill failed — confirmed live on Greenhouse EEO dropdowns
    // (Gender, Hispanic/Latino): QA had the right answer but react-select never committed, and
    // skipping discovery left select-pick/GPT without real option labels.
    if (
      looksLikeComboboxPick(element) &&
      !isPhoneDialCodePicker(element) &&
      (!qaMatch || !qaAnswerUsable || qaComboboxFailed) &&
      (isRequiredField(element, host) || qaComboboxFailed)
    ) {
      // Optional Zoho/Lyte picklists (Salutation, Current Job Title) with no usable QA answer:
      // do NOT open/discover. Confirmed live on 3m-consultancy Zoho: optional Salutation +
      // Current Job Title burned open/close + debugger trustedClick cycles, then landed in
      // "need your input" for fields the applicant can leave as -None-.
      if (!isRequiredField(element, host) && !qaAnswerUsable) {
        comboboxTrace(element, "skip optional combobox - not required, no usable QA", {});
        continue;
      }
      if (comboboxHasDisplayValue(element)) {
        const cur = reactSelectDisplayValue(element);
        const desiredForDisplay =
          (structuredValue && String(structuredValue).trim()) ||
          (qaAnswerUsable && qaMatch && String(qaMatch.answer || "").trim()) ||
          (isResidenceCountryField &&
            profile &&
            profile.contact &&
            String(profile.contact.country || "").trim()) ||
          "";
        // Wrong pre-filled value (Poland vs Romania) must not count as already-set —
        // careers-pod-point-com-20260813T184058Z.
        if (
          desiredForDisplay &&
          !comboboxValueCommitted(element, desiredForDisplay) &&
          !(typeof answerCouldMatchOptions === "function" && answerCouldMatchOptions(desiredForDisplay, [cur]))
        ) {
          comboboxTrace(element, `discovery - display "${cur}" != desired "${desiredForDisplay}", retrying`, {});
          if (clearReactSelectSelection(element)) {
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
        } else {
          comboboxTrace(element, `skip discovery - already has display`, { current: cur });
          filled.push({ label, value: cur, source: "already-set" });
          continue;
        }
      }
      let optionLabels = findRadixHiddenSelectOptions(element);
      if (!optionLabels.length && isResidenceCountryField) {
        const nativeCountry = findPinpointCountryNativeSelect(element);
        if (nativeCountry) {
          optionLabels = [...nativeCountry.options]
            .map((o) => cleanedText(o).trim())
            .filter((t) => t && !isGenericSelectPlaceholder(t));
        }
      }
      if (
        !optionLabels.length &&
        typeof smartRecruitersOptionsForLabel === "function"
      ) {
        optionLabels = smartRecruitersOptionsForLabel(label) || smartRecruitersOptionsForLabel(ownLabel) || [];
      }
      // Workday "How Did You Hear": type LinkedIn → Enter → click first match.
      // Retry only if still empty, max 2 attempts total (not ~7 via async+React+GPT).
      // paloaltonetworks 20261201T202409Z.
      if (detectCategory(label) === "hear_about" || detectCategory(ownLabel) === "hear_about") {
        if (element.setAttribute) element.setAttribute("data-af-hear-about-tried", "1");
        let hearOk = false;
        if (
          window.__afWidgets &&
          typeof window.__afWidgets.fillAsyncTypeahead === "function"
        ) {
          hearOk =
            (await window.__afWidgets.fillAsyncTypeahead(element, "LinkedIn", {
              force: true,
              pressEnter: true,
            })) === true;
        }
        if (
          window.__afWidgets &&
          typeof window.__afWidgets.dismissOpenWorkdayMenus === "function"
        ) {
          window.__afWidgets.dismissOpenWorkdayMenus(element);
        }
        if (hearOk) {
          filled.push({
            label,
            value: reactSelectDisplayValue(element) || "LinkedIn",
            source: "default",
          });
          continue;
        }
        // Still empty after capped retries — don't hand to GPT (that was attempt 3+).
        unmatched.push({
          idx: stampIdx(element, label),
          label,
          type: element.type || tag,
          canGenerate: false,
          skipQaMatch: true,
          options: [],
        });
        continue;
      }
      if (!optionLabels.length) {
        optionLabels = await discoverComboboxOptions(element);
      }
      // SmartRecruiters select: definition has LinkedIn/… even when DOM discovery returns [].
      if (
        !optionLabels.length &&
        typeof smartRecruitersOptionsForLabel === "function"
      ) {
        optionLabels = smartRecruitersOptionsForLabel(label) || [];
      }
      console.info(`[Auto Fill][combobox-discovery] "${label}" -> ${optionLabels.length} option(s) found`);
      if (optionLabels.length === 1 && (await fillSingle(element, optionLabels[0]))) {
        filled.push({ label, value: optionLabels[0], source: "only-option" });
        continue;
      }
      if (optionLabels.length > 1) {
        const retryPicks = comboboxRetryCandidates(
          label,
          optionLabels,
          qaComboboxFailed && qaMatch ? qaMatch.answer : null
        ).filter((pick) => answerCouldMatchOptions(pick, optionLabels));
        if (
          qaComboboxFailed &&
          qaMatch &&
          qaMatch.answer &&
          !answerCouldMatchOptions(qaMatch.answer, optionLabels)
        ) {
          console.info(
            `[Auto Fill][combobox] "${label}" QA answer "${qaMatch.answer}" matches none of ${optionLabels.length} option(s) - skipping blind retries`
          );
        }
        comboboxTrace(element, `discovery retry picks`, { picks: retryPicks, optionCount: optionLabels.length });
        let comboboxDone = false;
        for (const pick of retryPicks) {
          if (fillGreenhouseViaReactFiber(element, pick)) {
            filled.push({ label, value: pick, source: qaMatch && qaComboboxFailed ? "learned" : "profile" });
            comboboxDone = true;
            break;
          }
          if (await fillReactSelectByClick(element, pick)) {
            filled.push({ label, value: pick, source: qaMatch && qaComboboxFailed ? "learned" : "profile" });
            comboboxDone = true;
            break;
          }
          const cur = reactSelectDisplayValue(element);
          if (
            detectCategory(label) === "hear_about" &&
            /linkedin/i.test(cur) &&
            !/^https?:/i.test(cur)
          ) {
            filled.push({ label, value: cur, source: "learned" });
            comboboxDone = true;
            break;
          }
        }
        if (comboboxDone) continue;
        // Optional picker we couldn't commit — the applicant can leave it blank, so asking
        // them for it (and letting the AI option-pick loose on a 100-entry school list) is
        // worse than saying nothing. singlestore GH 20260814T080943Z: optional School
        // (aria-required="false") was reported because a QA answer matched none of the
        // rendered options.
        if (!isRequiredField(element, host)) {
          comboboxTrace(element, `skip optional combobox - no committed pick`, {
            optionCount: optionLabels.length,
          });
          continue;
        }
        const idx = stampIdx(element, label);
        unmatched.push({
          idx,
          label,
          type: element.type || tag,
          canGenerate: false,
          options: optionLabels,
          maxLength: typeof fieldMaxLength === "function" ? fieldMaxLength(element) : null,
        });
        continue;
      }
    }

    // Privacy/terms already handled in the one-shot consent block above. A second
    // I agree/Yes/Agree/Accept loop was the open/close thrash on lokainc 20260813T112331Z.

    // Free-text "How did you hear…?" — answer with the source name, never the profile URL
    // (apaleo 20260813T100213Z: /linkedin/ structured match dumped the URL into this textarea).
    if (
      detectCategory(label) === "hear_about" &&
      (tag === "textarea" || (tag === "input" && /^(text|search)?$/i.test(element.type || "")))
    ) {
      const hearText =
        (qaMatch && qaMatch.answer && !/^https?:\/\//i.test(String(qaMatch.answer)) && qaMatch.answer) ||
        "LinkedIn";
      if (await fillSingle(element, hearText)) {
        filled.push({ label, value: hearText, source: "default" });
        continue;
      }
    }

    // English/Polish conversation/level free-text: never leave a UI locale in the box.
    // If QA was a locale (rejected above) or missing, use Fluent from other bank entries
    // or a stable default (apply.workable.com 20260813T101015Z).
    if (
      (detectCategory(label) === "english_proficiency" ||
        detectCategory(ownLabel) === "english_proficiency" ||
        detectCategory(label) === "polish_proficiency" ||
        detectCategory(ownLabel) === "polish_proficiency") &&
      (tag === "textarea" || (tag === "input" && /^(text|search)?$/i.test(element.type || "")))
    ) {
      const levelAnswer =
        (qaMatch &&
          qaMatch.answer &&
          !(typeof isUiLocaleAnswer === "function" && isUiLocaleAnswer(qaMatch.answer)) &&
          qaMatch.answer) ||
        "Fluent";
      if (levelAnswer && (await fillSingle(element, levelAnswer))) {
        filled.push({
          label,
          value: levelAnswer,
          source: qaMatch && qaMatch.answer === levelAnswer ? "learned" : "default",
        });
        continue;
      }
    }

    // "range" included alongside the plain text-like types - confirmed live, a Teamtailor
    // rangeslider.js widget's real (visually near-invisible) `<input type="range">` backs an
    // ordinary free-text-answerable numeric question ("How many years of experience do you have
    // with full-stack development?"), not a discrete, un-generatable option picker like a
    // select/combobox - excluding it here left a genuinely required, generatable question stuck
    // asking for manual input even after isVisible() started detecting it correctly.
    // `number` included — Pinpoint HQ salary uses <input type="number"> ("monthly expected
    // compensation … USD"). Without it, gptBatchEligible/canGenerate stayed false and the field
    // sat in "need your input" (newfireglobal.pinpointhq.com 20260812T161501Z).
    const isFreeText =
      tag === "textarea" ||
      (tag === "input" && /^(text|email|tel|url|search|number|range)?$/i.test(element.type || ""));
    const isCoverLetter =
      /\bcover(ing)?\s*letter\b/i.test(label) ||
      /\bcover(ing)?\s*letter\b/i.test(ownLabel) ||
      (typeof detectCategory === "function" &&
        (detectCategory(label) === "cover_letter" || detectCategory(ownLabel) === "cover_letter"));
    // Work-experience repeating cards are profile-driven (title/company/dates). Never GPT
    // invent a lone "Job Title" when the dedicated filler missed — www-dropbox-jobs-20261201T174037Z.
    const isWorkExperienceCardField =
      /\bwork_(?:title|company|current|startdate|enddate)_\d+\b/i.test(
        `${element.id || ""} ${element.name || ""}`
      ) ||
      Boolean(element.closest && element.closest('[id^="work-experience-"], #work-experience-container')) ||
      Boolean(element.closest && element.closest('[id^="Work-Experience-"]'));
    // Do NOT force cover letter required — Workable marks many as (Optional) /
    // aria-required=false (apply-workable-com-20261201T173229Z). Only GPT-generate when
    // the form actually requires it; optional letters stay blank unless the side-panel
    // Cover letter box already has text (filled above via coverLetterText).
    const fieldRequired = isRequiredField(element, host);
    const screenCat = detectCategory(label) || detectCategory(ownLabel);
    // Optional "reasonable adjustments" still has a safe default (No) — leaving it blank on
    // Pinpoint (careers.pod-point.com 20260813T152008Z) looked like Auto Fill skipped the
    // whole Questions section.
    if (screenCat === "reasonable_accommodation" && !qaAnswerUsable) {
      if (await fillSingle(element, "No")) {
        filled.push({ label, value: "No", source: "learned" });
        continue;
      }
    }
    // Optional free-text with no profile/QA answer (Facebook, Skill Set, etc.) — leave alone.
    // Confirmed live: listing them under "need your input" made Auto Fill feel worse than
    // filling manually, and GPT was asked to invent CAPTCHA/Facebook answers.
    // A structured category with no profile value behind it (optional "Website URL" on a
    // profile with no website) is just as unanswerable — reporting it made Auto Fill look
    // stuck on a field the applicant can leave blank (jobs-ashbyhq-com-20260814T075709Z).
    // Work-experience card fields belong to the profile-driven filler — don't GPT them and
    // don't list them as "need your input" after that pass already ran (or missed).
    if (isWorkExperienceCardField) {
      continue;
    }
    if (isFreeText && !fieldRequired && !qaAnswerUsable && (!structured.isStructuredCategory || !structuredValue)) {
      continue;
    }
    // Same for an optional picker whose QA answer was tried and didn't commit: the attempt
    // was worth making, reporting the failure is not (singlestore GH 20260814T080943Z).
    if (looksLikeComboboxPick(element) && !fieldRequired && !isLocationAutocompleteField) {
      continue;
    }
    const gptBatchEligible =
      isFreeText &&
      !isConsentField(label) &&
      (!structured.isStructuredCategory || isCoverLetter) &&
      !looksLikeComboboxPick(element) &&
      fieldRequired;
    // Salary/notice are consequential (don't invent via accidental QA reuse) but MUST be
    // GPT-answered per form so currency/period/days match the field — exception to the block.
    // Cover letter is free-text prose; eligible for GPT when the side-panel letter is empty.
    const canGenerate =
      (gptBatchEligible && (!isConsequential(label) || isFormSpecificCompField(label))) ||
      (isCoverLetter && fieldRequired && isFreeText && !coverLetterText);
    // Stamped for every unmatched field (including selects above) — the side panel tries an
    // AI-based QA-bank match first, then free-text generation / select option-picking.
    const idx = stampIdx(element, label);
    // Greenhouse's phone dial-code picker (bare "Country" label, see isPhoneDialCodePicker)
    // falls through to here when its own dedicated profile-driven fill attempts above all fail
    // to commit — it must never be handed a QA-bank-"learned" or AI-picked value instead, since
    // its only correct value is derived from profile.contact.phone/country directly. Without
    // this flag, a QA-bank entry that once got wrongly saved for this exact bare "Country" label
    // (from before this exclusion existed) gets silently reapplied on every future run via the
    // gpt-auto local QA-match pass below, regardless of any fix to how it originally got saved -
    // confirmed live: a genuinely non-generatable, option-less unmatched entry still ended up
    // filled with an unrelated, wrong country each run.
    unmatched.push({
      idx,
      label,
      type: element.type || tag,
      canGenerate,
      gptBatchEligible,
      maxLength: typeof fieldMaxLength === "function" ? fieldMaxLength(element) : null,
      skipQaMatch: isPhoneDialCodePicker(element) || isFormSpecificCompField(label),
    });
  }

  // SAP SuccessFactors: State/Province stays disabled until Country/Region commits — re-scan
  // after the main singles pass so the cascading picklist is live before we give up on it.
  for (const { element, host } of collectFormFields().singles) {
    if (!element.isConnected || !isSuccessFactorsPicklist(element) || element.disabled) continue;
    const label = labelForElement(element, host);
    const ownLabel = normalizeLabel(resolveOwnLabel(element, host));
    if (
      !isProvinceRegionLabel(ownLabel) &&
      !/^(state|province)\b/i.test(ownLabel) &&
      !/^state\/province$/i.test(label) &&
      !/voivodeship/i.test(ownLabel)
    ) {
      continue;
    }
    if (filled.some((f) => f.label === label)) continue;
    const structured = matchStructuredField(ownLabel, element);
    if (!structured.value) continue;
    if (await fillSingle(element, structured.value)) {
      filled.push({ label, value: String(structured.value), source: "profile" });
    }
  }

  // BambooHR: Country remounts every field below it. A first-pass skip (stale node, menu still
  // covering, aria-hidden) leaves LinkedIn / Date Available / Province empty even though they
  // are ordinary profile/QA fields. Re-collect after settle and fill anything still blank.
  if (onBambooHr && !onlyPhoneCountry) {
    await waitBambooHrAfterCountryChange();
    const filledLabels = new Set(filled.map((f) => normalizeLabel(f.label)));
    for (const { element, host } of collectFormFields().singles) {
      if (!element.isConnected || element.disabled) continue;
      const label = labelForElement(element, host);
      const ownLabel = normalizeLabel(resolveOwnLabel(element, host));
      if (filledLabels.has(normalizeLabel(label)) || filledLabels.has(ownLabel)) continue;
      const shown = String(
        element.value || (typeof reactSelectDisplayValue === "function" ? reactSelectDisplayValue(element) : "") || ""
      ).trim();
      if (shown && !/^(–|-|—)?\s*select\s*(–|-|—)?$/i.test(shown)) continue;
      if (typeof resolveAvailabilityFillValue === "function" && isAvailabilityOrNoticeLabel(ownLabel)) {
        const availVal = resolveAvailabilityFillValue(label, element, profile, availabilityPrefs);
        if (availVal && (await fillSingle(element, availVal))) {
          filled.push({ label, value: availVal, source: "profile" });
          filledLabels.add(normalizeLabel(label));
          console.info(`[Auto Fill][bamboo] second-pass availability ${label}=${availVal}`);
          continue;
        }
      }
      const structured = matchStructuredField(ownLabel, element);
      if (structured.value && (await fillSingle(element, structured.value))) {
        filled.push({ label, value: String(structured.value), source: "profile" });
        filledLabels.add(normalizeLabel(label));
        console.info(`[Auto Fill][bamboo] second-pass profile ${label}=${structured.value}`);
        continue;
      }
      const qaMatch = matchQaBank(label, element);
      if (qaMatch && qaMatch.answer && (await fillSingle(element, qaMatch.answer))) {
        filled.push({ label, value: qaMatch.answer, source: "learned" });
        filledLabels.add(normalizeLabel(label));
        console.info(`[Auto Fill][bamboo] second-pass learned ${label}=${qaMatch.answer}`);
      }
    }
  }

  // Residence Country final pass: Chrome autofill / Pinpoint often write Poland while name/
  // phone/address fields are filled earlier in the same run — then a mid-loop Romania attempt
  // loses. Force profile.contact.country again after the main singles pass.
  // careers-pod-point-com-20260813T184058Z (user: not pre-filled; Autofill left Poland).
  if (!onlyPhoneCountry && profile && profile.contact && profile.contact.country) {
    const wantCountry = String(profile.contact.country).trim();
    for (const { element, host } of collectFormFields().singles) {
      if (!element.isConnected || isPhoneDialCodePicker(element)) continue;
      const ownLabel = normalizeLabel(resolveOwnLabel(element, host));
      const label = labelForElement(element, host);
      if (
        !/^country\b/i.test(ownLabel) &&
        !/country of residence|current country of residence/i.test(ownLabel)
      ) {
        continue;
      }
      if (
        onBambooHr &&
        element.classList &&
        element.classList.contains("fab-SelectToggle") &&
        (bambooCountrySettled || bambooFabricCommitted(element, wantCountry))
      ) {
        continue;
      }
      if (comboboxValueCommitted(element, wantCountry) || isReactSelectAlreadySet(element, wantCountry)) {
        continue;
      }
      if (onBambooHr && element.classList && element.classList.contains("fab-SelectToggle")) {
        if (bambooFabricCommitted(element, wantCountry)) continue;
      }
      const prev = reactSelectDisplayValue(element);
      if (await forceResidenceCountryValue(element, wantCountry)) {
        const idx = filled.findIndex((f) => f.label === label || /^country\b/i.test(f.label));
        const entry = { label, value: wantCountry, source: "profile" };
        if (idx >= 0) filled[idx] = entry;
        else filled.push(entry);
        console.info(
          `[Auto Fill][country] final-pass fixed "${prev}" -> "${wantCountry}"`
        );
      } else {
        console.warn(
          `[Auto Fill][country] final-pass still wrong (want "${wantCountry}", display="${reactSelectDisplayValue(element)}")`
        );
      }
    }
  }

  // Workday questionnaire: answering "legally entitled…?" with Yes reveals a follow-up
  // "If yes… right to work" listbox that was absent from the first collectFormFields pass
  // (abb-wd3…20260813T185959Z). Re-scan briefly and fill new / still-empty Yes/No + RTW picks.
  if (
    !onlyPhoneCountry &&
    /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "")
  ) {
    await new Promise((resolve) => setTimeout(resolve, 450));
    for (const { element, host } of collectFormFields().singles) {
      if (!element.isConnected || !looksLikeComboboxPick(element)) continue;
      const label = labelForElement(element, host);
      if (filled.some((f) => f.label === label)) continue;
      if (comboboxHasDisplayValue(element)) {
        const cur = reactSelectDisplayValue(element);
        if (cur && !isGenericSelectPlaceholder(cur)) {
          filled.push({ label, value: cur, source: "already-set" });
          continue;
        }
      }
      let opts = [];
      try {
        opts = await discoverComboboxOptions(element);
      } catch {
        opts = [];
      }
      const picks = comboboxRetryCandidates(label, opts, null);
      let done = false;
      for (const pick of picks) {
        if (await fillReactSelectByClick(element, pick)) {
          filled.push({
            label,
            value: reactSelectDisplayValue(element) || pick,
            source: "profile",
          });
          done = true;
          break;
        }
      }
      if (done) continue;
      // Entitled / age confirmation still empty — force Yes even if discovery was thin.
      if (
        /legally entitled|entitled to work|18 years|permitted to work|years old or elder/i.test(label) &&
        (await fillReactSelectByClick(element, "Yes"))
      ) {
        filled.push({ label, value: "Yes", source: "profile" });
      }
    }
  }

  // Ungrouped single checkboxes (no shared `name`, so not caught above) — e.g. a lone
  // "Subscribe to updates" checkbox. Privacy/terms consents are auto-checked; others match
  // yes/no against the QA bank only.
  if (!onlyPhoneCountry) {
  for (const { element } of loneCheckboxes) {
    // tabindex="-1" marks a checkbox as non-focusable — in practice this means it's a
    // decorative native-form/ARIA proxy sitting alongside a custom-rendered control (e.g.
    // Ashby's button-driven Yes/No pairs, see collectButtonGroups) rather than something a
    // real user tabs to and toggles directly. Filling it here would be a false positive:
    // `.checked` flips and gets reported as filled, but the actual app (which reacts to the
    // real button's click handler, not this checkbox's native change event) never sees it —
    // confirmed live, this exact pattern silently left "Are you currently based in Poland?"
    // unanswered on the real page while Auto Fill's own report claimed success.
    const hibobControl =
      element.closest && element.closest("b-checkbox, b-radio-button, careers-ui-yes-no-question-control");
    if (element.getAttribute("tabindex") === "-1" && !hibobControl) continue;
    if (workExpTouched.has(element)) continue;
    const label = labelForElement(element, element);
    if (shouldSkipOptionalDemographic(label, element, element)) continue;
    // Bare option labels ("Yes"/"No"/"He/him"/languages) are not questions — never QA-match
    // or report them as needing input (jobs-lever-co-20260813T202607Z).
    if (
      /^(yes|no)$/i.test(String(label || "").trim()) ||
      (element.closest &&
        element.closest("ul.options-list, .options-list, .application-answer") &&
        !isConsentField(label))
    ) {
      continue;
    }
    // Optional "store my data for 2 years" / talent-pool / newsletter — leave blank, do not
    // QA-match or report as needing input (careers-sumsub-com-20260729T165702Z). A plain
    // privacy/terms acknowledgement is NOT optional: some forms never mark it required and
    // instead keep Submit disabled until it is ticked (Playrix), so skip only real opt-ins
    // here and let shouldAutoCheckLoneCheckbox decide.
    if (isOptionalOptInConsent(label)) continue;
    // Workday "I have a preferred name" is an optional reveal checkbox — never QA-fill it
    // with the first name (leidos 20261201T201449Z).
    if (
      /\bi have a preferred name\b/i.test(label) ||
      (typeof isRequiredField === "function" && !isRequiredField(element, element) && /preferred\s+name/i.test(label))
    ) {
      console.info(`[Auto Fill] skip optional checkbox "${label}"`);
      continue;
    }
    if (
      isConsentField(label) &&
      typeof isRequiredField === "function" &&
      !isRequiredField(element, element) &&
      !/\bprivacy (notice|policy|statement)\b|\bterms (and conditions|of (use|service))\b|\bdata (will be|is|are) process/i.test(
        String(label || "")
      )
    ) {
      continue;
    }
    if (shouldAutoCheckLoneCheckbox(element, label)) {
      // SmartRecruiters privacy consent: defer to checkSmartRecruitersConsentBox — a lone
      // nativeSetChecked / host click false-positives while Angular keeps value="false"
      // (jobs-smartrecruiters-com-20261130T162618Z).
      const srConsent =
        (element.closest &&
          element.closest('[data-test="consent-box"], oc-checkbox[data-test="consent-box"], spl-checkbox#noPolicy')) ||
        (element.id === "noPolicy");
      if (srConsent) continue;
      // Phenom (and similar) bind via a wrapping <label> + custom `ischecked` attribute, not
      // a plain `.checked` write. Click the label first (same as grouped options); then
      // nativeSetChecked is a no-op if the box is already on.
      const splHost =
        (element.closest && element.closest("spl-checkbox")) ||
        (element.tagName === "SPL-CHECKBOX" ? element : null);
      if (splHost) {
        simulateClick(splHost);
        try {
          splHost.click();
        } catch {
          /* ignore */
        }
        const inner =
          (splHost.shadowRoot && splHost.shadowRoot.querySelector("input[type='checkbox']")) ||
          splHost.querySelector("input[type='checkbox']");
        if (inner && typeof nativeSetChecked === "function") nativeSetChecked(inner, true);
      } else {
        // Prefer fillSingle — UKG checkbox-module needs selector/checkmark clicks
        // (apply-ukg-com-20261201T174339Z reported consent filled while DOM stayed unchecked).
        const ukgSel =
          element.closest &&
          element.closest(
            ".checkbox-module_selector__iBN7W, [class*='checkbox-module_selector']"
          );
        if (ukgSel) {
          await fillSingle(element, true);
        } else {
          const wrap = element.closest && element.closest("label");
          if (wrap) wrap.click();
          else if (element.id) {
            try {
              const forLab = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
              if (forLab) forLab.click();
            } catch {
              /* ignore */
            }
          }
          await fillSingle(element, true);
        }
      }
      if (element.getAttribute("ischecked") != null) {
        element.setAttribute("ischecked", "true");
      }
      if (
        element.checked ||
        element.getAttribute("ischecked") === "true" ||
        element.getAttribute("aria-checked") === "true"
      ) {
        filled.push({
          label: label && label !== "(no label)" ? label : "privacy / consent",
          value: "yes",
          source: "consent",
        });
      } else {
        unmatched.push({ label, type: element.type, canGenerate: false });
      }
      continue;
    }
    const qaMatch = matchQaBank(label);
    if (qaMatch) {
      await fillSingle(element, /^(yes|true|y)$/i.test(qaMatch.answer.trim()));
      filled.push({ label, value: qaMatch.answer, source: "learned" });
    } else {
      unmatched.push({ label, type: element.type, canGenerate: false });
    }
  }
  }

  // SmartRecruiters privacy notice: required <spl-checkbox data-test="consent-box"> may be
  // missed by loneCheckbox label resolution — force-check after the main pass
  // (jobs-smartrecruiters-com-20260813T184723Z IFS).
  if (!onlyPhoneCountry) {
    const srConsentOk = await checkSmartRecruitersConsentBox();
    if (srConsentOk) {
      if (!filled.some((f) => /privacy|consent/i.test(f.label || ""))) {
        filled.push({
          label: "You declare that you have read and agree to the privacy notice",
          value: "yes",
          source: "consent",
        });
      }
    } else if (
      document.querySelector('[data-test="consent-box"], oc-checkbox[data-test="consent-box"], spl-checkbox#noPolicy')
    ) {
      unmatched.push({
        label: "You declare that you have read and agree to the privacy notice",
        type: "checkbox",
        canGenerate: false,
      });
    }
  }

  // Ashby saves each text answer with a 500ms-debounced GraphQL mutation (flushed on blur).
  // nativeSet already focus/blurs, but the mutation still needs a beat to finish before Submit
  // reads server-side values — confirmed live: immediate Submit after Auto Fill still showed
  // "Missing entry" for Name/Email/salary even when the DOM looked filled.
  // ScorePlay 20260814T053828Z: a bare second focus/blur on GPT textareas flushed EMPTY
  // GraphQL state (React never saw insertFromPaste), then Submit listed those fields as
  // missing. Re-run nativeSet (insertText) so the debounce saves the visible value.
  if (onAshbyForm) {
    await new Promise((resolve) => setTimeout(resolve, 550));
    // Ashby's Yes/No widget is controlled by React state, so an active option proves the
    // click landed in the browser — it does NOT prove the save reached the server. Recover
    // only groups that lost their state entirely: Ashby's handler TOGGLES (clicking the
    // selected option clears it), so re-clicking an active option would unanswer it.
    for (const g of collectFormFields().groups) {
      if (g.kind !== "button-group") continue;
      const recorded = filled.find((f) => f.label === g.label);
      if (!recorded || !recorded.value) continue;
      const opts = (g.options || []).filter((o) => o.element && o.element.isConnected);
      if (!opts.length) continue;
      const anyActive = opts.some((o) => {
        const el = o.element;
        const cls = String((el.getAttribute && el.getAttribute("class")) || "");
        if (/(^|[\s_-])(active|selected|checked)/i.test(cls)) return true;
        return ["aria-pressed", "aria-checked", "aria-selected"].some(
          (a) => el.getAttribute && el.getAttribute(a) === "true"
        );
      });
      // Ashby backs the pair with a hidden checkbox — a checked one is a Yes still in place.
      const container = opts[0].element.parentElement;
      const proxy = container && container.querySelector('input[type="checkbox"][tabindex="-1"]');
      if (anyActive || (proxy && proxy.checked)) continue;
      if (clickGroupOption(opts, String(recorded.value))) {
        console.info(`[Auto Fill][ashby] re-applied "${g.label}" -> ${recorded.value}`);
        await new Promise((resolve) => setTimeout(resolve, ASHBY_SAVE_MS));
      }
    }
    for (const el of document.querySelectorAll("input, textarea")) {
      if (!el || !el.isConnected) continue;
      const t = (el.type || "").toLowerCase();
      if (t && t !== "text" && t !== "email" && t !== "tel" && t !== "search" && t !== "url" && el.tagName !== "TEXTAREA") {
        continue;
      }
      const v = String(el.value || "").trim();
      if (!v) continue;
      if (el.closest && el.closest("lyte-autocomplete")) continue;
      nativeSet(el, v);
      // Each blur flushes its own save of the whole form render — at 80ms several were in
      // flight at once, the same burst that lost the Yes/No answers (Snowflake
      // 20260814T081324Z), so give each one room to land.
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }

  // Leave no Workday listboxes Expanded after the run (leidos 20261201T201449Z).
  if (
    window.__afWidgets &&
    typeof window.__afWidgets.dismissOpenWorkdayMenus === "function" &&
    /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "")
  ) {
    window.__afWidgets.dismissOpenWorkdayMenus(null);
  }

  console.info(`[Auto Fill][summary] filled=${filled.length} unmatched=${unmatched.length}`);
  for (const f of filled) {
    const preview = String(f.value == null ? "" : f.value).replace(/\s+/g, " ").trim().slice(0, 80);
    console.info(`[Auto Fill][filled] ${f.source || "?"}: "${f.label || "(no label)"}" -> ${preview}`);
  }
  for (const u of unmatched) {
    const opts =
      Array.isArray(u.options) && u.options.length
        ? ` options=${u.options.length}${u.options.length <= 4 ? ` [${u.options.join(" | ")}]` : ""}`
        : "";
    console.info(
      `[Auto Fill][unmatched] "${u.label || "(no label)"}" type=${u.type || "?"} canGenerate=${Boolean(u.canGenerate)} gptBatch=${Boolean(u.gptBatchEligible)}${opts}`
    );
  }

  return { filled, unmatched };
}
async function fillGeneratedAnswersInPage(answers) {
  function nativeSet(element, value) {
    // Shared detector commit so GPT answers use the same React-safe write as profile fill.
    if (typeof commitControlValue === "function" && typeof classifyControlType === "function") {
      const ct = classifyControlType(element);
      if (ct === "input" || ct === "textarea" || ct === "quill") {
        commitControlValue(element, value);
        return;
      }
    }
    const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    const str = value == null ? "" : String(value);
    // Kept in sync with runAutofillInPage.nativeSet — Ashby (and similar) only persist on blur.
    // Zoho lyte-autocomplete: skip focus (opens suggestion list on focus).
    const zohoAutocomplete = element.closest && element.closest("lyte-autocomplete");
    if (!zohoAutocomplete) {
      try {
        element.focus();
      } catch {
        /* not focusable */
      }
    }
    // Kept in sync with runAutofillInPage — Workday + Ashby insertText commit
    // (jobs-ashbyhq-com-20260814T053828Z: GPT textareas looked filled, Submit said missing).
    const onWorkday = /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "");
    const onAshby = /(^|\.)ashbyhq\.com$/i.test(location.hostname || "");
    const needsInsertTextCommit =
      (onWorkday || onAshby) &&
      (element.tagName === "TEXTAREA" ||
        (element.tagName === "INPUT" &&
          /^(text|email|tel|search|url|password|)$/i.test(String(element.type || "text"))));
    if (needsInsertTextCommit) {
      const tracker = element._valueTracker;
      if (tracker) {
        try {
          tracker.setValue(element.value);
        } catch {
          /* ignore */
        }
      }
      if (setter) setter.call(element, "");
      else element.value = "";
      if (typeof InputEvent === "function") {
        element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
      }
      let committed = false;
      try {
        if (typeof document.execCommand === "function") {
          document.execCommand("selectAll", false, null);
          committed = document.execCommand("insertText", false, str);
        }
      } catch {
        committed = false;
      }
      if (!committed || String(element.value || "") !== str) {
        if (tracker) {
          try {
            tracker.setValue(element.value);
          } catch {
            /* ignore */
          }
        }
        if (setter) setter.call(element, str);
        else element.value = str;
        if (typeof InputEvent === "function") {
          try {
            element.dispatchEvent(
              new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
            );
          } catch {
            /* ignore */
          }
          element.dispatchEvent(
            new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
          );
        } else {
          element.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
      element.dispatchEvent(new Event("change", { bubbles: true }));
      try {
        element.blur();
      } catch {
        /* ignore */
      }
      return;
    }
    const prev = element.value;
    const tracker = element._valueTracker;
    if (tracker) {
      try {
        tracker.setValue(prev);
      } catch {
        /* ignore */
      }
    }
    if (setter) setter.call(element, str);
    else element.value = str;
    if (typeof InputEvent === "function") {
      element.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertFromPaste", data: str })
      );
    } else {
    element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    element.dispatchEvent(new Event("change", { bubbles: true }));
    // Some widgets sync their own internal model off keyboard events specifically, not input/
    // change - confirmed live, a Zoho Recruit phone field's own component binds its handlers via
    // keypress="..."/keyup="..."/paste="..." attributes and nothing else, so the value set above
    // (even via the native setter, with input/change already dispatched) was invisible to it and
    // got silently reverted to empty on its next re-render - Auto Fill reported the field filled
    // while the real page showed it blank. A generic keyup (bubbles, harmless to anything that
    // doesn't specifically listen for it) covers this without needing to know the exact
    // framework or which key it expects.
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
    if (zohoAutocomplete) {
      const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", esc));
      element.dispatchEvent(new KeyboardEvent("keyup", esc));
    }
    try {
      element.blur();
    } catch {
      /* ignore */
    }
  }

  // Keep focus for Places location search — blur cancels Greenhouse Location (City) results.
  function setComboboxFilterText(element, value, { keepFocus = false } = {}) {
    const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    const str = value == null ? "" : String(value);
    try {
      element.focus();
    } catch {
      /* ignore */
    }
    if (setter) setter.call(element, str);
    else element.value = str;
    if (typeof InputEvent === "function") {
      element.dispatchEvent(
        new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: str })
      );
    } else {
      element.dispatchEvent(new Event("input", { bubbles: true }));
    }
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
    if (!keepFocus) {
      try {
        element.blur();
      } catch {
        /* ignore */
      }
    }
  }

  // Same reasoning as nativeSet above, just for `checked` - React (and similar) tracks a
  // controlled checkbox/radio's checked state through its own overridden property setter too, a
  // plain `element.checked = x` write goes through that same override and gets silently ignored
  // on the next dispatched event. Confirmed live: a required consent checkbox visually ticked
  // correctly but the site's own validation never cleared - the same "looks filled, framework
  // never noticed" symptom nativeSet already exists to prevent for text fields.
  function nativeSetChecked(element, checked) {
    // Kept in sync with runAutofillInPage — skip when already in the desired state so a
    // synthetic click doesn't toggle a correct checkbox off (Workday "I currently work here").
    const want = Boolean(checked);
    const isOn =
      Boolean(element.checked) ||
      element.getAttribute("ischecked") === "true" ||
      element.getAttribute("aria-checked") === "true";
    if (isOn === want) {
      if (want && element.getAttribute("ischecked") != null) element.setAttribute("ischecked", "true");
      return;
    }
    const wrap = element.closest && element.closest("label");
    if (wrap && want) {
      wrap.click();
      if (element.getAttribute("ischecked") != null) element.setAttribute("ischecked", "true");
      if (element.checked || element.getAttribute("ischecked") === "true") return;
    }
    // HiBob (and similar): visible control is <label for="id" tabindex="0">, input is not wrapped.
    if (want && element.id) {
      let forLab = null;
      try {
        forLab = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      } catch {
        forLab = null;
      }
      if (forLab) {
        forLab.click();
        if (element.checked || element.getAttribute("aria-checked") === "true") return;
      }
    }
    const tracker = element._valueTracker;
    if (tracker) {
      try {
        tracker.setValue(String(Boolean(element.checked)));
      } catch {
        /* ignore */
      }
    }
    const setter =
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked") &&
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "checked").set;
    if (setter) setter.call(element, want);
    else element.checked = want;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    for (const type of ["mousedown", "mouseup", "click"]) {
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    }
    if (element.getAttribute("ischecked") != null) {
      element.setAttribute("ischecked", want ? "true" : "false");
    }
  }

  function setSelectValue(select, value) {
    let desired = String(value).trim();
    const options = [...select.options];
    const optionTexts = options.map((o) => (o.textContent || "").trim()).filter((t) => t && !/please select/i.test(t));
    if (
      optionTexts.some((t) => /\bA1\b/i.test(t) || /\bC1\b/i.test(t)) &&
      /fluent|native|proficient|advanced|c1|c2|mastery/i.test(desired.toLowerCase())
    ) {
      const cefr =
        optionTexts.find((t) => /\bC2\b/i.test(t) && /mastery|proficient/i.test(t)) ||
        optionTexts.find((t) => /\bC1\b/i.test(t)) ||
        optionTexts.find((t) => /advanced/i.test(t)) ||
        optionTexts.find((t) => /upper intermediate/i.test(t));
      if (cefr) desired = cefr;
    } else if (
      optionTexts.some((t) => /\bB1\b/i.test(t)) &&
      /\bintermediate\b/i.test(desired.toLowerCase()) &&
      !/upper/i.test(desired.toLowerCase())
    ) {
      const b = optionTexts.find((t) => /\bB1\b/i.test(t) || /intermediate/i.test(t));
      if (b) desired = b;
    } else if (
      optionTexts.some((t) => /\bA1\b/i.test(t)) &&
      /\b(beginner|elementary|basic)\b/i.test(desired.toLowerCase())
    ) {
      const a = optionTexts.find((t) => /\bA1\b/i.test(t) || /beginner/i.test(t));
      if (a) desired = a;
    }
    const target = desired.toLowerCase();
    let matches = options.filter((o) => (o.textContent || "").trim().toLowerCase() === target);
    if (!matches.length) {
      matches = options.filter(
        (o) =>
          (o.textContent || "").trim().toLowerCase().includes(target) ||
          target.includes((o.textContent || "").trim().toLowerCase())
      );
    }
    if (!matches.length) return false;
    if (select.multiple) options.forEach((o) => { o.selected = matches.includes(o); });
    else select.value = matches[0].value;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function looksLikeComboboxPick(element) {
    if (
      element.classList.contains("iti__selected-flag") ||
      element.classList.contains("iti__selected-country") ||
      (element.closest && element.closest(".iti__flag-container"))
    ) {
      return false;
    }
    // Zoho lyte-autocomplete Zip/City/State — plain text fill, not combobox pick (see field-detector).
    if (element.closest && element.closest("lyte-autocomplete")) {
      return false;
    }
    return (
      element.getAttribute("role") === "combobox" ||
      element.getAttribute("aria-autocomplete") === "list" ||
      element.hasAttribute("aria-expanded") ||
      // Workday's own multiselect/autocomplete widget (confirmed live: "How Did You Hear About
      // Us?", "Country Phone Code") — the visible input carries none of the three checks above,
      // just `data-uxi-widget-type="selectinput"` inside a `data-automation-id=
      // "multiSelectContainer"` wrapper. Typing straight into it with nativeSet fills the search
      // box's own text but never registers a real pick in Workday's internal state, so the
      // click-and-select-from-the-rendered-list path is needed here too, same as any other
      // custom combobox.
      Boolean(element.closest('[data-automation-id="multiSelectContainer"], [data-uxi-widget-type="multiselect"]')) ||
      // SmartRecruiters City autocomplete — kept in sync with field-detector.js.
      Boolean(
        element.closest(
          'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
        )
      ) ||
    // Workday's plain "Select One" single-pick dropdown - a `<button aria-haspopup="listbox">`
    // with no role="combobox" of its own. Needs the same click-and-select-from-the-rendered-
    // listbox handling as any other custom combobox, not a native-set (which wouldn't even
    // apply to a <button> in the first place).
    (element.tagName === "BUTTON" && element.getAttribute("aria-haspopup") === "listbox") ||
    // BambooHR Fabric Select (Country): `<button class="fab-SelectToggle" aria-haspopup="true">`.
    // Confirmed live globalalliant-bamboohr-com-20260818T142654Z — also has aria-expanded, but
    // keep the class/haspopup check so a toggle without that attribute still opens as a pick.
    (element.tagName === "BUTTON" &&
      (element.getAttribute("aria-haspopup") === "true" ||
        element.classList.contains("fab-SelectToggle"))) ||
      // Comeet Bootstrap dropdown toggle — kept in sync with field-detector.js.
      (element.tagName === "A" &&
        (element.getAttribute("aria-haspopup") === "true" ||
          element.getAttribute("aria-haspopup") === "listbox" ||
          element.hasAttribute("dropdown-toggle") ||
          element.classList.contains("dropdown-toggle")))
    );
  }

  // See the other copy of this function (in runAutofillInPage, above) for why PointerEvent is
  // now also fired alongside the mouse event sequence.
  function simulateClick(el) {
    const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
    // PointerEvent's own `isPrimary` defaults to false unless explicitly set - a real mouse
    // click always produces isPrimary:true, and a component library built pointer-event-first
    // (confirmed live: BambooHR's "Fabric" design-system Select button - a manual click opens
    // it normally, but this same dispatch sequence silently did nothing) can reasonably gate
    // its own open/activate logic on exactly that check, silently ignoring a pointerdown that
    // reports isPrimary:false as a secondary/synthetic touch point rather than a real click.
    // pointerId/pointerType filled in the same way a genuine mouse-originated pointer event
    // would have them, not left at PointerEventInit's own defaults (pointerId 0, pointerType "").
    const pointerOpts = { ...opts, pointerId: 1, pointerType: "mouse", isPrimary: true };
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerdown", pointerOpts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (typeof PointerEvent === "function") el.dispatchEvent(new PointerEvent("pointerup", pointerOpts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  }

  // Kept in sync with runAutofillInPage trustedClick — synthetic only (no chrome.debugger).
  function trustedClick(el) {
    return new Promise((resolve) => {
      if (!el || typeof el.getBoundingClientRect !== "function") {
        resolve(false);
        return;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        resolve(false);
        return;
      }
      try {
        simulateClick(el);
        resolve(true);
      } catch {
        resolve(false);
      }
    });
  }

  // Kept in sync with runAutofillInPage — must pierce open shadow roots for SmartRecruiters
  // `<spl-autocomplete>` suggestion rows (see matching comment there).
  function querySelectorAllDeep(selector, root) {
    const out = [];
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      out.push(...node.querySelectorAll(selector));
      for (const el of node.querySelectorAll("*")) {
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root || document);
    return out;
  }

  function collectVisibleDeep(root) {
    const visible = new Set();
    const visit = (node) => {
      if (!node || !node.querySelectorAll) return;
      for (const el of node.querySelectorAll("*")) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) visible.add(el);
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(root || document);
    return visible;
  }

  function isDisabledComboboxOption(el) {
    if (!el) return true;
    if (el.disabled || el.getAttribute("aria-disabled") === "true" || el.hasAttribute("disabled")) return true;
    if (el.classList && (el.classList.contains("c-spl-dropdown-item--disabled") || el.classList.contains("c-spl-load-more"))) {
      return true;
    }
    const id = `${el.getAttribute("value") || ""} ${el.getAttribute("data-sr-id") || ""} ${el.id || ""}`;
    if (/#spl-no-match|no-match-option|no_match/i.test(id)) return true;
    const text = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (/^no matches?( found)?$/i.test(text)) return true;
    return false;
  }

  function resolveOptionClickTarget(el) {
    if (!el) return el;
    const optionish =
      (el.closest &&
        el.closest(
          '[role="option"], [role="treeitem"], [role="menuitem"], [class*="__option"], .c-spl-dropdown-item, spl-dropdown-item, a.notBranded, .dropdown-menu li > a, li[id*="react-select"]'
        )) ||
      el;
    if (optionish.matches && optionish.matches(".c-spl-dropdown-item, spl-dropdown-item, [role='option']")) {
      return optionish;
    }
    if (optionish.shadowRoot) {
      const inner = optionish.shadowRoot.querySelector(".c-spl-dropdown-item, spl-dropdown-item, [role='option']");
      if (inner) return inner;
    }
    const host = optionish.closest && optionish.closest("spl-select-option, spl-dropdown-item");
    if (host && host.shadowRoot) {
      const inner = host.shadowRoot.querySelector(".c-spl-dropdown-item, [role='option']");
      if (inner) return inner;
    }
    return optionish;
  }

  // Kept in sync with runAutofillInPage.commitComboboxOption.
  async function commitComboboxOption(match, controlEl) {
    const clickEl = resolveOptionClickTarget(match);
    if (!clickEl) return false;
    const desiredText = (match.textContent || "").trim();
    const comboEl = () =>
      (controlEl && controlEl.closest && controlEl.closest('[role="combobox"]')) ||
      controlEl ||
      null;
    const want = desiredText.replace(/\s+/g, " ").trim().toLowerCase();
    const combo = comboEl();
    const menuOpen = Boolean(combo && combo.getAttribute && combo.getAttribute("aria-expanded") === "true");
    // Ashby marks the highlighted row aria-selected=true while the menu is still open —
    // that is NOT a commit (20261210T064132Z: returned early, never clicked Masovian).
    if (
      clickEl.getAttribute &&
      clickEl.getAttribute("aria-selected") === "true" &&
      !menuOpen
    ) {
      return true;
    }
    const already = (reactSelectDisplayValue(combo) || "")
      .toLowerCase()
      .split(/,\s*/)
      .filter(Boolean);
    // UKG Ultimate (apply-ukg-com-20261201T182254Z): typed "Poland" looked committed while
    // the Country option stayed aria-selected=false — must still click.
    if (want && already.some((p) => p === want) && !menuOpen) return true;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const readLive = () =>
      String(
        (typeof reactSelectDisplayValue === "function" ? reactSelectDisplayValue(comboEl()) : "") ||
          (comboEl() && comboEl().value) ||
          ""
      )
        .replace(/\s+/g, " ")
        .trim();
    // Place-shaped value (comma) means Ashby/Places already committed — stop immediately.
    // Further parent clicks / ArrowDown+focus reopen the menu (20261210T065703Z).
    const placeCommitted = () => {
      if (comboboxValueCommitted(comboEl(), desiredText)) return true;
      const live = readLive();
      return Boolean(live && /,/.test(live) && live.length > 5);
    };
    const optionStillMounted = () =>
      Boolean(clickEl.isConnected && document.body && document.body.contains(clickEl));
    const mouseOpts = { bubbles: true, cancelable: true, view: window, button: 0 };
    // Click the option row first; only then one wrapper. Do NOT walk many parents — after a
    // successful Ashby pick the portal is gone and later clicks land on the input and reopen it.
    const clickTargets = [];
    const pushTarget = (node) => {
      if (node && node instanceof HTMLElement && !clickTargets.includes(node)) clickTargets.push(node);
    };
    pushTarget(clickEl);
    if (clickEl.parentElement) pushTarget(clickEl.parentElement);
    if (match && match !== clickEl) pushTarget(match);
    for (const target of clickTargets) {
      if (placeCommitted() && !optionStillMounted()) return true;
      if (placeCommitted() && comboEl() && comboEl().getAttribute("aria-expanded") !== "true") {
        return true;
      }
      try {
        if (target.scrollIntoView) target.scrollIntoView({ block: "nearest", behavior: "auto" });
      } catch {
        /* ignore */
      }
      await sleep(40);
      try {
        target.dispatchEvent(new MouseEvent("mouseenter", mouseOpts));
        target.dispatchEvent(new MouseEvent("mouseover", mouseOpts));
        target.dispatchEvent(new MouseEvent("mousedown", mouseOpts));
        target.dispatchEvent(new MouseEvent("mouseup", mouseOpts));
        target.click();
      } catch {
        /* ignore */
      }
      await sleep(180);
      if (placeCommitted()) return true;
      if (!optionStillMounted()) {
        await sleep(120);
        if (placeCommitted()) return true;
      }
    }
    if (placeCommitted()) return true;
    if (await trustedClick(clickEl)) {
      await sleep(120);
    }
    if (placeCommitted()) return true;
    // ArrowDown+Enter only when still open and not yet place-committed — focusing the input
    // after a good pick reopens Ashby's listbox (20261210T065703Z).
    if (comboEl() && comboEl().getAttribute("aria-expanded") === "true" && !placeCommitted()) {
      const enterTarget = comboEl() || clickEl;
      try {
        if (enterTarget && enterTarget.focus) enterTarget.focus();
        enterTarget.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            code: "ArrowDown",
            keyCode: 40,
            which: 40,
            bubbles: true,
            cancelable: true,
            composed: true,
          })
        );
        await sleep(100);
        for (const type of ["keydown", "keypress", "keyup"]) {
          enterTarget.dispatchEvent(
            new KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
        }
        await sleep(180);
      } catch {
        /* ignore */
      }
    }
    return placeCommitted();
  }

  // SAP SuccessFactors RCM paginated picklists (`rcmpaginatedselectinput` inside
  // `.sfCascadingPicklist`) — confirmed live on career4.successfactors.com: every screening
  // question is a type-to-filter combobox backed by a hidden `tor__f*` input, not a native
  // <select>. Generic fillReactSelectByClick missed options (no react-select menu) and clicking
  // `fd-input-group--control` was the wrong open target.
  function isSuccessFactorsPicklist(element) {
    return Boolean(
      element &&
        element.classList &&
        (element.classList.contains("rcmpaginatedselectinput") ||
          (element.closest && element.closest(".sfCascadingPicklist, .paginatedPicklistContainer")))
    );
  }

  // Oracle HCM Candidate Experience (fa-*.oraclecloud.com / hcmUI/CandidateExperience):
  // React `cx-select` behind Knockout — visible `<input class="cx-select-input" role="combobox"
  // aria-haspopup="grid">` plus a sibling `#${id}-toggle-button`. Listbox mounts only after
  // open (`#${id}-listbox`). Confirmed live 20260812T182256Z: discovery always found 0 options
  // because the menu never opened via a plain input click and display reads used textContent.
  function isOracleCxSelect(element) {
    return Boolean(
      element &&
        ((element.classList && element.classList.contains("cx-select-input")) ||
          (element.closest && element.closest(".cx-select-container")))
    );
  }

  function oracleCxSelectOpenTarget(element) {
    if (!element) return element;
    if (element.id) {
      const byId = document.getElementById(`${element.id}-toggle-button`);
      if (byId) return byId;
    }
    const container = element.closest && element.closest(".cx-select-container");
    const btn =
      container &&
      container.querySelector(
        'button.icon-dropdown-arrow, button[id$="-toggle-button"], button[aria-label*="drop-down" i], button[title*="drop-down" i]'
      );
    return btn || element;
  }

  function findOracleCxSelectOptions(element, before) {
    const isVisibleLocal = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const usable = (el) => {
      if (!el || el === element) return false;
      if (el.tagName === "INPUT" || el.tagName === "BUTTON") return false;
      if (!isVisibleLocal(el)) return false;
      if (isDisabledComboboxOption(el)) return false;
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 120) return false;
      if (isGenericSelectPlaceholder(t)) return false;
      return true;
    };
    const collect = (root) => {
      if (!root) return [];
      return [...root.querySelectorAll('[role="option"], [role="gridcell"], [role="row"], li, div, span, a')].filter(
        (el) => usable(el) && (!before || !before.has(el) || isVisibleLocal(el))
      );
    };
    const listId =
      (element.getAttribute && element.getAttribute("aria-controls")) ||
      (element.id ? `${element.id}-listbox` : "");
    if (listId) {
      const list = document.getElementById(listId);
      const scoped = collect(list);
      if (scoped.length) {
        return scoped.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
      }
    }
    // Portaled popups (listbox id may not match until React mounts).
    for (const list of document.querySelectorAll('[role="listbox"], [role="grid"], [id$="-listbox"]')) {
      if (listId && list.id && list.id !== listId) continue;
      const scoped = collect(list);
      if (scoped.length) {
        return scoped.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
      }
    }
    return [];
  }

  function successFactorsPicklistOpenTarget(element) {
    const container =
      (element.closest && element.closest(".paginatedPicklistContainer, .sfCascadingPicklist")) || element;
    const button = container.querySelector && container.querySelector(".rcmpaginatedselectbutton");
    return button || element;
  }

  function successFactorsHiddenInput(element) {
    const host = element.closest && element.closest("[id^='picklist_']");
    return host && host.querySelector('input[type="hidden"][id^="tor__"]');
  }

  function successFactorsPicklistAlreadySet(element, desiredText) {
    const title = (element.getAttribute && element.getAttribute("title")) || "";
    const placeholder = (element.getAttribute && element.getAttribute("placeholder")) || "";
    if (!title || /^no\s+selection$/i.test(title.trim()) || title === placeholder) return false;
    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    const current = norm(title);
    if (!target || !current) return false;
    if (current === target || current.startsWith(target + ":") || current.includes(target)) {
      const hidden = successFactorsHiddenInput(element);
      return !hidden || Boolean(String(hidden.value || "").trim());
    }
    return false;
  }

  function findSuccessFactorsPicklistOptions(element, before) {
    const isVisibleLocal = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const usableText = (text) => {
      const t = (text || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 120) return false;
      if (/^no\s+selection$/i.test(t)) return false;
      if (/one or more results available/i.test(t)) return false;
      if (/press up or down arrow/i.test(t)) return false;
      return !isGenericSelectPlaceholder(t);
    };
    const usable = (el) => {
      if (!el || el === element) return false;
      if (el.tagName === "INPUT" || el.tagName === "BUTTON") return false;
      if (el.classList && el.classList.contains("rcmpaginatedselectinput")) return false;
      if (!isVisibleLocal(el)) return false;
      if (isDisabledComboboxOption(el)) return false;
      return usableText(el.textContent);
    };

    const owns = element.getAttribute && element.getAttribute("aria-owns");
    if (owns) {
      const list = document.getElementById(owns);
      if (list) {
        const opts = [...list.querySelectorAll('[role="option"], tr, li, div, span, a')].filter(
          (el) => usable(el) && (!before || !before.has(el))
        );
        if (opts.length) {
          return opts.sort((a, b) => (a.textContent || "").length - (b.textContent || "").length);
        }
      }
    }

    const listOpts = [...document.querySelectorAll('[id$="_listSelect"] tr, [id$="_listSelect"] li, [id$="_listSelect"] [role="option"]')].filter(
      (el) => usable(el) && (!before || !before.has(el))
    );
    if (listOpts.length) return listOpts;

    return [];
  }

  // Kept in sync with runAutofillInPage — Greenhouse react-select aria-controls scoping.
  function reactSelectMenuForElement(element) {
    const controlsId = element && element.getAttribute && element.getAttribute("aria-controls");
    if (!controlsId) return null;
    const listbox = document.getElementById(controlsId);
    if (!listbox) return null;
    return listbox.closest('[class*="__menu"]') || listbox;
  }

  function menuBelongsToElement(menu, element) {
    if (!element || !menu) return true;
    const own = reactSelectMenuForElement(element);
    if (!own) return true;
    return menu === own || own.contains(menu) || menu.contains(own);
  }

  function isPhoneCountryListbox(listbox) {
    if (!listbox) return false;
    if (listbox.id && /^iti-/i.test(listbox.id)) return true;
    if (listbox.classList && listbox.classList.contains("iti__country-list")) return true;
    return Boolean(listbox.closest && listbox.closest(".iti, .iti--container"));
  }

  // Kept in sync with runAutofillInPage — Workday selectedItem chip display.
  function workdayMultiSelectDisplay(element) {
    if (!element || !element.closest) return "";
    const root =
      element.closest('[data-automation-id="multiSelectContainer"]') ||
      element.closest('[data-uxi-widget-type="multiselect"]') ||
      element.closest('[data-automation-id="multiselectInputContainer"]');
    if (!root) return "";
    const chips = [...root.querySelectorAll('[data-automation-id="selectedItem"]')]
      .map((n) => {
        const aria = String(n.getAttribute("aria-label") || "")
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        const text = cleanedText(n)
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        return aria || text;
      })
      .filter((t) => t && !isGenericSelectPlaceholder(t) && !/^\d+\s+items?\s+selected$/i.test(t));
    if (chips.length) return chips.join(", ");
    const labelEl = root.querySelector('[data-automation-id="promptSelectionLabel"]');
    const label = labelEl && cleanedText(labelEl);
    if (label && !isGenericSelectPlaceholder(label)) return label;
    return "";
  }

  function reactSelectDisplayValue(element) {
    const wdChip = workdayMultiSelectDisplay(element);
    if (wdChip) return wdChip;
    if (isSuccessFactorsPicklist(element)) {
      const title = (element.getAttribute && element.getAttribute("title")) || "";
      const placeholder = (element.getAttribute && element.getAttribute("placeholder")) || "";
      if (title && title !== placeholder && !/^no\s+selection$/i.test(title.trim())) {
        return title.trim();
      }
      return "";
    }
    // Kept in sync with runAutofillInPage — Workday listbox <button> display (ABB 20260813T185959Z).
    if (
      element &&
      element.tagName === "BUTTON" &&
      (element.getAttribute("aria-haspopup") === "listbox" || element.getAttribute("aria-haspopup") === "true")
    ) {
      const raw = String(element.textContent || "")
        .replace(/\s+/g, " ")
        .trim();
      if (raw && !isGenericSelectPlaceholder(raw) && !/^select one$/i.test(raw)) {
        return raw.replace(/[;,\s]+$/g, "").trim() || raw;
      }
      const aria = ((element.getAttribute("aria-label") || "") + "")
        .replace(/\s*required\s*$/i, "")
        .replace(/\s+/g, " ")
        .trim();
      if (aria && !isGenericSelectPlaceholder(aria) && !/^select one$/i.test(aria)) {
        return aria.replace(/[;,\s]+$/g, "").trim() || aria;
      }
    }
    // Committed react-select value is the chip / single-value, never the filter <input>.
    // Reading `.value` first treated typed "LinkedIn Post" as committed, then the next
    // attempt typed "LinkedIn Ad" / "LinkedIn Jobs" and each click toggled a multi-select
    // chip off/on (lokainc hear-about).
    const control = element && element.closest && element.closest('[class*="__control"]');
    if (control) {
      const single = control.querySelector('[class*="__single-value"]');
      if (single && cleanedText(single)) return cleanedText(single);
      const multi = [...control.querySelectorAll('[class*="__multi-value__label"]')]
        .map((el) => cleanedText(el))
        .filter(Boolean);
      if (multi.length) return multi.join(", ");
    }
    // Oracle cx-select (and other ARIA combobox <input>s): the committed answer lives in
    // `.value`, not textContent — cleanedText() always returned "" so every fill looked
    // uncommitted (fa-euwp…oraclecloud.com 20260812T182256Z).
    const reactSelectFilter =
      element &&
      element.closest &&
      element.closest(".select-shell, [class*='__control']");
    // UKG Ultimate select-module: while aria-expanded=true, `.value` is filter text only
    // (apply-ukg-com-20261201T182254Z Country "Poland" still showing an unselected option).
    const ukgSelectFilterOpen =
      element &&
      element.getAttribute &&
      element.getAttribute("role") === "combobox" &&
      element.getAttribute("aria-expanded") === "true" &&
      element.closest &&
      element.closest('[class*="select-module_select"], [data-test-id*="country" i], [id*="q_country"]');
    const isWorkdaySearchBox =
      element &&
      element.getAttribute &&
      (element.getAttribute("data-automation-id") === "searchBox" ||
        element.getAttribute("data-uxi-widget-type") === "selectinput" ||
        Boolean(element.closest && element.closest('[data-automation-id="multiSelectContainer"]')));
    // Workable QA illustrated-input: `.value` is type-to-filter text only until React commits
    // the hidden mirror (apply-workable-com-20261204T173741Z: "B2B contract" shown, still required).
    const isWorkableQaFilter =
      typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element);
    if (isWorkableQaFilter) {
      if (typeof workableQaSelectCommitted === "function" && workableQaSelectCommitted(element)) {
        const v = String(element.value || "").trim();
        if (v && !isGenericSelectPlaceholder(v)) return v;
      }
      return "";
    }
    if (
      !reactSelectFilter &&
      !ukgSelectFilterOpen &&
      !isWorkdaySearchBox &&
      element &&
      (element.tagName === "INPUT" || element.tagName === "TEXTAREA") &&
      String(element.value || "").trim()
    ) {
      const v = String(element.value).trim();
      const ph = (element.getAttribute("placeholder") || "").trim();
      const hint =
        (element.closest &&
          element.closest(".cx-select-container") &&
          element.closest(".cx-select-container").querySelector(".input-field__label") &&
          element.closest(".cx-select-container").querySelector(".input-field__label").textContent) ||
        "";
      if (v && v !== ph && !isGenericSelectPlaceholder(v) && !/country\s*code/i.test(v)) {
        // Ashby/Places typeahead: `.value` is filter text while the menu is open — including
        // "Warsaw, Poland" (comma present). Treating that as display made SUCCESS fire without
        // a real option commit (jobs-ashbyhq-com-20261210T053526Z: expanded stayed true, final
        // value=""). Only trust `.value` after the list closes.
        const locationTypeahead =
          typeof isLocationTypeaheadInput === "function" && isLocationTypeaheadInput(element);
        if (locationTypeahead && element.getAttribute && element.getAttribute("aria-expanded") === "true") {
          return "";
        }
        if (locationTypeahead && !/,/.test(v)) {
          return "";
        }
        if (!hint || v.toLowerCase() !== String(hint).trim().toLowerCase()) {
          return v;
        }
      }
    }
    // Rippling ATS (ats.rippling.com): the combobox div itself holds the selected label
    // (e.g. id=field-59 text "8 to 10 Years") — no react-select __single-value. Without this,
    // comboboxValueCommitted always saw "" and discovery retry tried every years-band for ~7s
    // each while the menu stayed open (confirmed live).
    if (element && element.getAttribute && element.getAttribute("role") === "combobox") {
      const own = cleanedText(element);
      if (
        own &&
        !isGenericSelectPlaceholder(own) &&
        !/^(select|choose)(\s+\.{0,3})?$/i.test(own.trim())
      ) {
        const ariaLabel = ((element.getAttribute("aria-label") || "") + "").trim();
        if (!ariaLabel || own.toLowerCase() !== ariaLabel.toLowerCase()) return own;
      }
    }
    return "";
  }

  function isReactSelectAlreadySet(element, desiredText) {
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      return true;
    }
    const current = reactSelectDisplayValue(element);
    if (!current || isGenericSelectPlaceholder(current)) return false;
    // Without profile phone digits here, never treat a bare "+NN" as "already correct" —
    // confirmed live Bloomreach: Greenhouse defaulted to +1 and this short-circuit would have
    // left the wrong dial code in place on any re-fill attempt.
    if (isPhoneDialCodePicker(element) && /^\+\d{1,4}$/.test(current.trim())) {
      const target = (desiredText || "").toLowerCase().trim();
      const cur = current.toLowerCase().trim();
      if (target && (cur === target || cur.includes(target) || target.includes(cur))) return true;
      if (/^\+\d{1,4}$/.test(String(desiredText || "").trim()) && cur === String(desiredText).trim()) return true;
      return false;
    }
    const target = (desiredText || "").toLowerCase().trim();
    const cur = current.toLowerCase();
    if (!target) return false;
    if (cur === target || cur.startsWith(target + ",") || cur.startsWith(target + " ")) return true;
    if (
      /linkedin/i.test(target) &&
      !/^https?:/i.test(target) &&
      /linkedin/i.test(cur) &&
      !/^https?:/i.test(cur)
    ) {
      return true;
    }
    if (cur.includes(target) || target.includes(cur)) return true;
    // Location autocomplete: "Warsaw, Poland" → display "Warsaw, Mazovia, Poland"
    const cityOnly = target.split(",")[0].trim();
    if (
      cityOnly &&
      cityOnly.length >= 2 &&
      (cur === cityOnly || cur.startsWith(cityOnly + ",") || cur.startsWith(cityOnly + " "))
    ) {
      return true;
    }
    return false;
  }

  function greenhouseReactFiberKey(el) {
    return Object.keys(el || {}).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
  }

  function flattenGreenhouseSelectOptions(opts) {
    const out = [];
    for (const o of opts || []) {
      if (!o) continue;
      if (Array.isArray(o.options)) out.push(...flattenGreenhouseSelectOptions(o.options));
      else out.push(o);
    }
    return out;
  }

  function greenhouseSelectStateFromProps(p) {
    const sp = p && p.selectProps;
    const onChange = (sp && typeof sp.onChange === "function" && sp.onChange) || p.onChange;
    if (typeof onChange !== "function") return null;
    const rawOpts = (sp && sp.options) || p.options;
    const hasSelectShape =
      Array.isArray(rawOpts) ||
      p.classNamePrefix === "select" ||
      (sp && (sp.classNamePrefix === "select" || typeof sp.onChange === "function"));
    if (!hasSelectShape) return null;
    return {
      onChange,
      options: flattenGreenhouseSelectOptions(rawOpts || []),
      isMulti: Boolean((sp && sp.isMulti) || p.isMulti),
      value: sp && "value" in sp ? sp.value : p.value,
    };
  }

  function findGreenhouseReactSelect(element) {
    const roots = [element];
    const shell = element.closest && element.closest(".select-shell");
    const control = element.closest && element.closest('[class*="__control"]');
    if (shell) roots.push(shell);
    if (control) roots.push(control);
    for (const root of roots) {
      const key = greenhouseReactFiberKey(root);
      if (!key) continue;
      let fiber = root[key];
      while (fiber) {
        const p = fiber.memoizedProps || fiber.pendingProps || {};
        const state = greenhouseSelectStateFromProps(p);
        if (state) return state;
        fiber = fiber.return;
      }
    }
    return null;
  }

  function pickGreenhouseReactOption(rs, desiredText) {
    const want = String(desiredText || "").trim();
    const wantLow = want.toLowerCase();
    const opts = flattenGreenhouseSelectOptions(rs.options || []);
    return (
      opts.find((o) => String(o.label || "").trim().toLowerCase() === wantLow) ||
      opts.find((o) => String(o.value ?? "").toString().toLowerCase() === wantLow) ||
      opts.find((o) => {
        const lab = String(o.label || "").trim().toLowerCase();
        return lab && (lab.includes(wantLow) || wantLow.includes(lab));
      }) ||
      null
    );
  }

  function fillGreenhouseViaReactFiber(element, desiredText) {
    if (!element.closest || !element.closest(".select-shell")) return false;
    const rs = findGreenhouseReactSelect(element);
    if (!rs) return false;
    const picked = pickGreenhouseReactOption(rs, desiredText);
    if (!picked) return false;
    try {
      // react-select isMulti onChange expects an array. Passing a single option object is a
      // no-op — display stays empty, verify fails, menu reopens (lokainc hear-about `[]`).
      if (rs.isMulti) {
        const cur = Array.isArray(rs.value) ? rs.value.filter(Boolean) : rs.value ? [rs.value] : [];
        const same = (a, b) =>
          a &&
          b &&
          (a === b ||
            String(a.value ?? "") === String(b.value ?? "") ||
            String(a.label || "").toLowerCase() === String(b.label || "").toLowerCase());
        const next = cur.some((v) => same(v, picked)) ? cur : cur.concat([picked]);
        rs.onChange(next, { action: "select-option", option: picked });
      } else {
        rs.onChange(picked, { action: "select-option", option: picked });
      }
      return comboboxValueCommitted(element, desiredText);
    } catch {
      return false;
    }
  }

  function discoverGreenhouseOptionsFromFiber(element) {
    const rs = findGreenhouseReactSelect(element);
    if (!rs || !rs.options || !rs.options.length) return [];
    const seen = new Set();
    const out = [];
    for (const o of flattenGreenhouseSelectOptions(rs.options)) {
      const t = String(o.label || o.value || "").trim();
      if (!t || isGenericSelectPlaceholder(t) || seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    return out;
  }

  // Places picks expand the profile city ("Warsaw, Poland" → "Warsaw, Masovian Voivodeship,
  // Poland"). Neither string includes the other, so a naive includes() treated a good pick as
  // uncommitted and clearReactSelectSelection wiped it before refill (20261210T060542Z).
  function locationPlacesDisplayMatches(display, desiredText) {
    const cur = String(display || "").toLowerCase().trim();
    const want = String(desiredText || "").toLowerCase().trim();
    if (!cur || !want) return false;
    if (cur === want || cur.includes(want) || want.includes(cur)) return true;
    if (cur.startsWith(want + ",") || cur.startsWith(want + " ")) return true;
    if (want.startsWith(cur + ",") || want.startsWith(cur + " ")) return true;
    const cityWant = want.split(",")[0].trim();
    const cityCur = cur.split(",")[0].trim();
    if (
      cityWant &&
      cityCur &&
      cityWant === cityCur &&
      (/,/.test(cur) || cur.length >= cityWant.length)
    ) {
      return true;
    }
    return false;
  }

  function comboboxValueCommitted(element, desiredText) {
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      return true;
    }
    if (isReactSelectAlreadySet(element, desiredText)) return true;
    // Workable: typed filter text ≠ selected. Require hidden QA_* mirror + no data-error
    // (apply-workable-com-20261204T173741Z).
    if (typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element)) {
      if (typeof workableQaSelectCommitted === "function" && !workableQaSelectCommitted(element)) {
        return false;
      }
    }
    // UKG Ultimate Country/etc.: open menu + typed filter is not a commit
    // (apply-ukg-com-20261201T182254Z).
    if (
      element &&
      element.getAttribute &&
      element.getAttribute("role") === "combobox" &&
      element.getAttribute("aria-expanded") === "true" &&
      element.closest &&
      element.closest('[class*="select-module_select"], [data-test-id*="country" i], [id*="q_country"]')
    ) {
      return false;
    }
    // Ashby/Places typeahead: open + typed filter is not a commit
    // (jobs-ashbyhq-com-20261210T053526Z SUCCESS while expanded=true → empty value).
    if (
      element &&
      element.getAttribute &&
      element.getAttribute("aria-expanded") === "true" &&
      typeof isLocationTypeaheadInput === "function" &&
      isLocationTypeaheadInput(element)
    ) {
      return false;
    }
    const display = reactSelectDisplayValue(element);
    if (!display || isGenericSelectPlaceholder(display)) return false;
    if (!desiredText) return true;
    const target = (desiredText || "").toLowerCase().trim();
    const cur = display.toLowerCase();
    if (cur === target || cur.startsWith(target + ",") || cur.startsWith(target + " ")) return true;
    if (
      typeof isLocationTypeaheadInput === "function" &&
      isLocationTypeaheadInput(element) &&
      locationPlacesDisplayMatches(display, desiredText)
    ) {
      return true;
    }
    const isDialPicker =
      (element.closest && element.closest(".phone-input__country")) ||
      (typeof isPhoneDialCodePicker === "function" && isPhoneDialCodePicker(element));
    if (isDialPicker) {
      const digits = String(
        (typeof profile !== "undefined" && profile && profile.contact && profile.contact.phone) || ""
      ).replace(/[^\d+]/g, "");
      const code = display.trim();
      if (/^\+\d{1,4}$/.test(code)) {
        // Any +NN used to count as committed (lokainc 20260813T112331Z: +1 skipped Poland re-fill).
        if (digits.startsWith(code)) return true;
        const bare = code.replace(/^\+/, "");
        const digitsOnly = digits.replace(/^\+/, "");
        if (bare && digitsOnly.startsWith(bare)) return true;
        return false;
      }
      const bareCountry = cur.replace(/\s*\+\d{1,4}\s*$/, "").trim();
      if (bareCountry && (bareCountry === target || bareCountry.startsWith(target) || target.includes(bareCountry))) {
        return true;
      }
    }
    if (
      /linkedin/i.test(target) &&
      !/^https?:/i.test(target) &&
      /linkedin/i.test(cur) &&
      !/^https?:/i.test(cur)
    ) {
      return true;
    }
    return cur.includes(target) || target.includes(cur);
  }

  // Required by tryGreenhouseRemixSelect — missing here caused every GPT combobox fill to throw
  // ReferenceError: comboboxFieldLabel is not defined (confirmed live Oportun Greenhouse).
  function comboboxFieldLabel(element) {
    if (!element) return "";
    const af = element.getAttribute && element.getAttribute("data-af-label");
    if (af) return af;
    const labelledBy = element.getAttribute && element.getAttribute("aria-labelledby");
    if (labelledBy && typeof document !== "undefined") {
      const id = String(labelledBy).split(/\s+/).find(Boolean);
      const node = id && document.getElementById(id);
      const text = node && (node.textContent || "").replace(/\s*\*\s*$/, "").trim();
      if (text) return text;
    }
    return (element.id || "") + "";
  }

  function comboboxHasDisplayValue(element) {
    const display = reactSelectDisplayValue(element);
    return Boolean(display && !isGenericSelectPlaceholder(display));
  }

  function answerCouldMatchOptions(answer, optionLabels) {
    const a = String(answer || "").toLowerCase().trim();
    if (!a) return false;
    if (!optionLabels || !optionLabels.length) return true;
    return optionLabels.some((o) => {
      const t = String(o).toLowerCase().trim();
      return (
        t === a ||
        t.startsWith(a + ",") ||
        t.startsWith(a + " ") ||
        t.startsWith(a) ||
        a.startsWith(t) ||
        t.includes(a) ||
        a.includes(t)
      );
    });
  }

  function comboboxTrace(element, event, detail) {
    const label = comboboxFieldLabel(element) || "(no label)";
    const id = (element && element.id) || "?";
    const display = reactSelectDisplayValue(element);
    console.info(`[Auto Fill][combobox] "${label}" id=${id} ${event}`, { display, ...(detail || {}) });
  }

  function watchComboboxDisplay(element, reason) {
    const label = comboboxFieldLabel(element) || "(no label)";
    let lastSeen = reactSelectDisplayValue(element);
    let watchTicks = 0;
    comboboxTrace(element, `watch start (${reason})`, { displayBefore: lastSeen });
    const watchId = setInterval(() => {
      watchTicks++;
      const now = reactSelectDisplayValue(element);
      if (now !== lastSeen) {
        console.warn(
          `[Auto Fill][combobox] "${label}" display changed during watch (${reason}): "${lastSeen}" -> "${now}" (~${watchTicks * 400}ms)`
        );
        lastSeen = now;
      }
      if (watchTicks >= 300) clearInterval(watchId);
    }, 400);
  }

  function comboboxOpenTarget(element) {
    if (isSuccessFactorsPicklist(element)) return successFactorsPicklistOpenTarget(element);
    if (isOracleCxSelect(element)) return oracleCxSelectOpenTarget(element);
    const control = element.closest && element.closest('[class*="__control"]');
    if (control && element.closest(".select-shell, .select__container")) {
      const toggle = control.querySelector(
        'button[aria-label*="Toggle" i], button[aria-label*="flyout" i], .select__indicators button'
      );
      if (toggle) return toggle;
    }
    return control || element;
  }

  function findComboboxOptions(prefix, before, element = null) {
    const isVisible = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const isFreshAndVisible = (el) => !before.has(el) && isVisible(el) && !isDisabledComboboxOption(el);

    if (element && isSuccessFactorsPicklist(element)) {
      const sfOpts = findSuccessFactorsPicklistOptions(element, before);
      if (sfOpts.length) return sfOpts;
    }
    if (element && isOracleCxSelect(element)) {
      const cxOpts = findOracleCxSelectOptions(element, before);
      if (cxOpts.length) return cxOpts;
    }

    const collectSrOptions = (root, requireFresh) => {
      const vis = isVisible;
      const raw = querySelectorAllDeep(
        "spl-select-option, spl-dropdown-item, .c-spl-dropdown-item, .c-spl-autocomplete-default-option",
        root
      ).filter((el) => (!requireFresh || !before.has(el)) && !isDisabledComboboxOption(el));
      const hosts = [];
      const seen = new Set();
      for (const o of raw) {
        const clickable = resolveOptionClickTarget(o);
        if (seen.has(clickable) || isDisabledComboboxOption(clickable)) continue;
        if (!vis(clickable) && !vis(o)) continue;
        seen.add(clickable);
        hosts.push(clickable);
      }
      return hosts;
    };

    const ownMenu = element && reactSelectMenuForElement(element);
    if (ownMenu) {
      const scoped = [...ownMenu.querySelectorAll('[class*="__option"], [role="option"]')].filter(isFreshAndVisible);
      if (scoped.length) return scoped;
      const srInMenu = collectSrOptions(ownMenu, false);
      if (srInMenu.length) return srInMenu;
      const isSrCombo =
        (element.closest && element.closest("spl-autocomplete")) ||
        (typeof closestCrossingShadow === "function" && closestCrossingShadow(element, "spl-autocomplete"));
      if (element.getAttribute("aria-expanded") === "true" && !isSrCombo) return [];
    }

    const srRaw = collectSrOptions(null, true);
    if (srRaw.length) return srRaw;

    // Kept in sync with runAutofillInPage's own findComboboxOptions — this copy previously
    // lacked the same-page-multiple-comboboxes freshness check entirely (unscoped
    // document.querySelector, no `before` filtering on tiers 1-2), a real gap since this is
    // the function that actually fills AI-matched/generated answers, not dead code.
    if (prefix) {
      for (const menu of querySelectorAllDeep(`[class*="${prefix}__menu"]`)) {
        if (!menuBelongsToElement(menu, element)) continue;
        const opts = [...menu.querySelectorAll(`[class*="${prefix}__option"]`)].filter(isFreshAndVisible);
        if (opts.length) return opts;
      }
    }
    for (const listbox of querySelectorAllDeep('[role="listbox"], [role="grid"], [cmdk-list], [role="tree"], [role="menu"]')) {
      if (isPhoneCountryListbox(listbox)) continue;
      const opts = [...listbox.querySelectorAll('[role="option"], [role="gridcell"], [role="row"], [cmdk-item], [role="treeitem"], [role="menuitem"]')].filter(isFreshAndVisible);
      if (opts.length) return opts;
    }
    // Comeet / Bootstrap `dropdown-menu`: options are `<li><a><div class="option-title">…`.
    // No ARIA listbox roles. Prefer the clickable `<a>` (ng-click sets the answer).
    const bootstrapItems = [];
    for (const menu of document.querySelectorAll(".dropdown-menu, [uib-dropdown-menu], ul.dropdown-menu")) {
      for (const a of menu.querySelectorAll("li a, a.notBranded")) {
        if (!isFreshAndVisible(a) || isDisabledComboboxOption(a)) continue;
        const text = (a.textContent || "").trim();
        if (!text || text.length > 80) continue;
        bootstrapItems.push(a);
      }
    }
    if (bootstrapItems.length) return bootstrapItems;
    const anyOptionRole = querySelectorAllDeep('[role="option"], [role="treeitem"], [role="menuitem"]').filter(isFreshAndVisible);
    if (anyOptionRole.length) return anyOptionRole;
    // Kept in sync with runAutofillInPage — Workday promptOption rows (ABB 20260813T185959Z).
    const promptOpts = querySelectorAllDeep('[data-automation-id="promptOption"]').filter(isFreshAndVisible);
    if (promptOpts.length) return promptOpts;
    return querySelectorAllDeep("li, div, span, button").filter((el) => {
      if (before.has(el)) return false;
      if (el.closest && el.closest(".iti, .iti--container")) return false;
      if (el.children.length > 2) return false;
      const text = (el.textContent || "").trim();
      if (!text || text.length > 80) return false;
      return isVisible(el) && !isDisabledComboboxOption(el);
    });
  }

  function findFreshFilterInput(before, excludeEl) {
    const candidates = [...document.querySelectorAll('input[type="search"], input[type="text"], input:not([type])')];
    return (
      candidates.find((el) => {
        if (el === excludeEl || before.has(el)) return false;
        // A react-select build can render its own hidden native-validation proxy input right
        // alongside the real one - confirmed live on Greenhouse's "remix" flavor:
        // `<input required="" tabindex="-1" aria-hidden="true" class="...requiredInput"
        // value="">`, no `type` attribute at all, so it matches this same candidate selector.
        // Without excluding it, this proxy can get mistaken for the field's own fresh filter
        // box - the desired text gets typed into an invisible, non-functional decoy instead of
        // the field the user actually sees, leaving the REAL input (and the option search that
        // depends on it) never actually triggered, silently, with no error and no visible typed
        // text anywhere on the page. `rect.width <= 1 || rect.height <= 1` (not just `> 0`)
        // catches the same near-zero-but-technically-nonzero decoy sizing already handled
        // elsewhere (field-detector.js's isVisible has the identical guard, for the same reason).
        if (el.getAttribute("aria-hidden") === "true" || (el.closest && el.closest('[aria-hidden="true"]'))) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
      }) || null
    );
  }


  async function dismissOpenGreenhouseComboboxes(exceptEl) {
    for (const combo of document.querySelectorAll('[role="combobox"]')) {
      if (exceptEl && combo === exceptEl) continue;
      if (!combo.closest(".select-shell") && !combo.closest(".phone-input__country")) continue;
      if (
        exceptEl &&
        exceptEl.closest &&
        combo.closest(".select-shell") &&
        exceptEl.closest(".select-shell") === combo.closest(".select-shell")
      ) {
        continue;
      }
      const control = combo.closest('[class*="__control"]');
      const expanded =
        combo.getAttribute("aria-expanded") === "true" ||
        (control && control.getAttribute("aria-expanded") === "true");
      if (!expanded) continue;
      const init = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      combo.dispatchEvent(new KeyboardEvent("keydown", init));
      combo.dispatchEvent(new KeyboardEvent("keyup", init));
      combo.blur();
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
  }

  // Greenhouse Location (City) / Google Places react-select:
  // click → type query (keep focus) → wait until search finishes → pick top result → close.
  // nativeSet blurs after typing which cancels Places (confirmed live: open/close with no
  // visible "Warsaw" typing and empty waits).
  async function fillGreenhouseLocationPlaces(element, desiredText, controlEl) {
    const desiredRaw = String(desiredText || "").trim();
    let query = desiredRaw;
    // Greenhouse Places: "Warsaw, Poland" returns 0 predictions for ~35s; bare city maps to
    // "Warsaw, Mazowieckie, Poland" immediately (lokainc 20260813T112331Z).
    if (
      (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
      /location\s*\(\s*city\s*\)/i.test((element.getAttribute && element.getAttribute("aria-label")) || "") ||
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element))
    ) {
      const city = query.split(",")[0].trim();
      if (city) query = city;
    }
    const log = (step, extra) => {
      console.info(`[Auto Fill][location] ${step}`, {
        query,
        id: element.id || "?",
        expanded: element.getAttribute("aria-expanded"),
        display: reactSelectDisplayValue(element),
        inputValue: element.value || "",
        ...(extra || {}),
      });
    };
    if (!query) {
      log("abort - empty query");
      return false;
    }
    const readLive = () =>
      String(reactSelectDisplayValue(element) || element.value || "")
        .replace(/\s+/g, " ")
        .trim();
    // Match profile "Warsaw, Poland" OR city "Warsaw" against Places "Warsaw, Masovian…".
    // Also honor data-af-places-committed so GPT/second passes never reopen (20261210T062547Z).
    if (
      element.getAttribute("data-af-places-committed") === "1" ||
      comboboxValueCommitted(element, desiredRaw) ||
      comboboxValueCommitted(element, query) ||
      locationPlacesDisplayMatches(readLive(), desiredRaw) ||
      locationPlacesDisplayMatches(readLive(), query)
    ) {
      log("already committed");
      try {
        element.setAttribute("data-af-places-committed", "1");
      } catch {
        /* ignore */
      }
      // Close a leftover open listbox without clearing the committed place.
      if (element.getAttribute("aria-expanded") === "true") {
        const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", esc));
        element.dispatchEvent(new KeyboardEvent("keyup", esc));
        try {
          element.blur();
        } catch {
          /* ignore */
        }
      }
      return true;
    }

    const isUnusable = (text) => {
      const t = (text || "").trim();
      if (!t) return true;
      return /^(loading(\.{0,3}|…)?|searching(\.{0,3}|…)?|no options?( found)?|no matches?( found)?|type to search|start typing)/i.test(t);
    };
    const isVisibleLocal = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const collectOpts = (root) => {
      if (!root) return [];
      return [...root.querySelectorAll('.select__option, [class*="__option"], [role="option"], [id*="-option-"]')].filter(
        (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node) && !isUnusable(node.textContent)
      );
    };
    const readOptions = () => {
      const shell = element.closest && element.closest(".select-shell");
      if (shell) {
        const inShell = collectOpts(shell);
        if (inShell.length) return inShell;
      }
      const controlsId = element.getAttribute && element.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) {
          const scoped = collectOpts(listbox.closest('[class*="__menu"]') || listbox);
          if (scoped.length) return scoped;
        }
      }
      if (element.getAttribute("aria-expanded") === "true") {
        const comboId = element.id || "";
        if (comboId) {
          try {
            const idOpts = [...document.querySelectorAll(`[id^="react-select-${CSS.escape(comboId)}-option-"]`)].filter(
              (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node) && !isUnusable(node.textContent)
            );
            if (idOpts.length) return idOpts;
          } catch {
            /* ignore */
          }
        }
        const portaled = [];
        for (const menu of document.querySelectorAll(
          '[class*="__menu"], [class*="-menu"], [class*="menu-list"], .select__menu, [role="listbox"]'
        )) {
          const rect = menu.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          portaled.push(...collectOpts(menu));
        }
        if (portaled.length) return portaled;
      }
      return [];
    };
    const menuLoading = () => {
      // Scope to THIS widget. A document-wide query matches leftover spinners on Country /
      // other react-selects and then we never read Places options (lokainc 20260813T133621Z).
      const roots = [];
      const shell = element.closest && element.closest(".select-shell");
      if (shell) roots.push(shell);
      const control =
        (element.closest && element.closest('[class*="__control"]')) || element.parentElement;
      if (control) roots.push(control);
      const controlsId = element.getAttribute && element.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) roots.push(listbox.closest('[class*="__menu"]') || listbox);
      }
      const sel =
        '[class*="__loadingIndicator"], [class*="__loading-indicator"], [class*="loading-indicator"]';
      for (const root of roots) {
        if (!root || !root.querySelector) continue;
        const spin = root.querySelector(sel);
        if (!spin) continue;
        const rect = spin.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return true;
      }
      return false;
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const ashbyLoc = typeof isAshbyLocationField === "function" && isAshbyLocationField(element);
    // Ashby: try city then country tokens until one Places pick commits (competing autofillers
    // on ashbyhq do the same — Warsaw alone can yield only a highlight).
    const locationSearchTerms = (() => {
      if (!ashbyLoc) return [query];
      const seen = new Set();
      const out = [];
      const add = (term) => {
        const t = String(term || "").trim();
        if (!t || t.length <= 2 || /^\d+$/i.test(t)) return;
        const key = t.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        out.push(t);
      };
      add(query);
      for (const part of desiredRaw.split(/[\s,/|_]+/)) add(part);
      return out.slice(0, 4);
    })();

    // Ashby autocomplete opens on typing, not on click — click/open/click again reopens an
    // empty menu after a good pick (20261210T062547Z: SUCCESS then value="" expanded=true).
    if (ashbyLoc) {
      log("1 ashby focus (no open-click)", { searchTerms: locationSearchTerms });
      try {
        element.focus();
      } catch {
        /* ignore */
      }
      await sleep(80);
    } else {
      log("1 open");
      const toggle = controlEl || comboboxOpenTarget(element) || element;
      try {
        element.focus();
      } catch {
        /* ignore */
      }
      simulateClick(toggle);
      await sleep(220);
      if (element.getAttribute("aria-expanded") !== "true") {
        log("1b not expanded - click again");
        simulateClick(toggle);
        await sleep(280);
      }
      log("1c after open");
    }

    const readDisp = () =>
      String(reactSelectDisplayValue(element) || element.value || "")
        .replace(/\s+/g, " ")
        .trim();
    // Real Places commit looks like "Warsaw, Masovian…" — bare typed "Warsaw" is NOT a commit
    // (20261210T064132Z false SUCCESS with inputValue=Warsaw while menu still open).
    const looksLikePlacePick = (text, term, pickText) => {
      const t = String(text || "").trim();
      if (!t) return false;
      const low = t.toLowerCase();
      const termLow = String(term || "").toLowerCase();
      const cityOnly = termLow.split(",")[0].trim();
      if (low === termLow || low === cityOnly) return false;
      if (pickText && locationPlacesDisplayMatches(t, pickText)) return true;
      if (cityOnly && low.includes(cityOnly) && /,/.test(t) && t.length > cityOnly.length + 2) {
        return true;
      }
      return false;
    };
    const pressEnterOnInput = async () => {
      try {
        // If a place is already committed, do not focus/ArrowDown — that reopens Ashby's
        // listbox on the filled value (20261210T065703Z).
        const liveNow = String(element.value || reactSelectDisplayValue(element) || "").trim();
        if (ashbyLoc && /,/.test(liveNow) && liveNow.length > 5) {
          const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
          element.dispatchEvent(new KeyboardEvent("keydown", esc));
          element.dispatchEvent(new KeyboardEvent("keyup", esc));
          element.blur();
          return;
        }
        element.focus();
        if (ashbyLoc) {
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "ArrowDown",
              code: "ArrowDown",
              keyCode: 40,
              which: 40,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
          await sleep(150);
        }
        for (const type of ["keydown", "keypress", "keyup"]) {
          element.dispatchEvent(
            new KeyboardEvent(type, {
              key: "Enter",
              code: "Enter",
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
              composed: true,
            })
          );
        }
      } catch {
        /* ignore */
      }
      await sleep(220);
    };

    let ok = false;
    let lastDisplay = "";
    let lastInputVal = "";
    let lastStillOpen = false;

    for (const term of locationSearchTerms) {
      query = term;
      log(`2 type "${term}" (keep focus, no blur)`);
      setComboboxFilterText(element, "", { keepFocus: true });
      await sleep(ashbyLoc ? 40 : 80);
      setComboboxFilterText(element, term, { keepFocus: true });
      log("3 waiting for search results");

      let options = [];
      let stable = 0;
      let lastSig = "";
      // Always read options even while the spinner is up — Bucharest often appears around
      // poll#8 while `__loadingIndicator` is still visible (lokainc 20260813T130714Z success
      // vs 20260813T133621Z: 12-poll cap aborted at poll#10 still-loading). Empty
      // (non-loading) waits still abort quickly so misrouted selects don't burn 8s.
      let emptyPolls = 0;
      const pollLimit = ashbyLoc ? 30 : 50;
      const pollMs = ashbyLoc ? 120 : 200;
      for (let poll = 0; poll < pollLimit; poll++) {
        await sleep(pollMs);
        const found = readOptions();
        const loading = !found.length && menuLoading();
        if (loading) {
          if (poll % 5 === 0) log(`3 poll#${poll} still loading`);
          stable = 0;
          lastSig = "";
          options = [];
          emptyPolls = 0;
          continue;
        }
        const sig = found.map((o) => (o.textContent || "").trim()).join("\0");
        if (!found.length) {
          emptyPolls += 1;
          if (poll % 5 === 0) log(`3 poll#${poll} 0 options`);
          stable = 0;
          lastSig = "";
          options = [];
          if (emptyPolls >= (ashbyLoc ? 8 : 6)) {
            log(`3 abort term - ${emptyPolls} empty polls`);
            break;
          }
          continue;
        }
        if (sig === lastSig) {
          stable += 1;
          options = found;
          if (stable >= 2) {
            log(`3 poll#${poll} stable ${found.length} option(s)`, {
              sample: found.slice(0, 5).map((o) => (o.textContent || "").replace(/\s+/g, " ").trim()),
            });
            break;
          }
        } else {
          lastSig = sig;
          stable = 1;
          options = found;
          log(`3 poll#${poll} saw ${found.length} option(s)`, {
            sample: found.slice(0, 3).map((o) => (o.textContent || "").replace(/\s+/g, " ").trim()),
          });
        }
      }

      if (!options.length) {
        log(`3 no options for term "${term}" — trying next`);
        continue;
      }

      const q = term.toLowerCase();
      const cityOnly = q.split(",")[0].trim();
      const match =
        options.find((o) => (o.textContent || "").trim().toLowerCase() === q) ||
        options.find((o) => {
          const t = (o.textContent || "").trim().toLowerCase();
          return t.startsWith(cityOnly + ",") || t.startsWith(cityOnly + " ");
        }) ||
        options.find((o) => (o.textContent || "").toLowerCase().includes(cityOnly)) ||
        options[0];
      const pickText = (match.textContent || "").replace(/\s+/g, " ").trim();
      log(`4 selecting "${pickText}"`);
      const optionRef = match;
      await commitComboboxOption(match, controlEl || element);
      await sleep(200);
      let afterPick = readDisp();
      // Ashby: option row is often only highlighted — ArrowDown+Enter on the input commits it.
      if (!looksLikePlacePick(afterPick, term, pickText) && element.getAttribute("aria-expanded") === "true") {
        log("4b ArrowDown+Enter to commit highlighted option");
        await pressEnterOnInput();
        afterPick = readDisp();
      }
      if (!looksLikePlacePick(afterPick, term, pickText) && element.getAttribute("aria-expanded") === "true") {
        if (optionRef.isConnected) simulateClick(optionRef);
        await sleep(100);
        await pressEnterOnInput();
        afterPick = readDisp();
      }
      // Option unmounted after a real Ashby Places pick even if display lags briefly.
      if (!looksLikePlacePick(afterPick, term, pickText) && !optionRef.isConnected) {
        await sleep(250);
        afterPick = readDisp();
      }
      if (looksLikePlacePick(afterPick, term, pickText)) {
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await sleep(ashbyLoc ? 550 : 180);
      }
      await sleep(120);
      lastStillOpen = element.getAttribute("aria-expanded") === "true";
      lastDisplay = reactSelectDisplayValue(element);
      lastInputVal = String(element.value || "").trim();
      ok =
        looksLikePlacePick(lastDisplay, term, pickText) ||
        looksLikePlacePick(lastInputVal, term, pickText) ||
        (!lastStillOpen &&
          (comboboxValueCommitted(element, pickText) ||
            (Boolean(lastInputVal) && /,/.test(lastInputVal) && lastInputVal.toLowerCase().includes(cityOnly))));
      log(
        ok
          ? `5 SUCCESS term="${term}" display="${lastDisplay || lastInputVal}"`
          : `5 FAILED term="${term}" display="${lastDisplay}" input="${lastInputVal}" expanded=${lastStillOpen}`
      );
      if (ok) break;
    }

    if (!ok && !locationSearchTerms.length) {
      log("FAILED - empty search terms");
    } else if (!ok) {
      log("FAILED - no Places commit after search terms", { searchTerms: locationSearchTerms });
    }
    if (ok) {
      try {
        element.setAttribute("data-af-places-committed", "1");
      } catch {
        /* ignore */
      }
      if (ashbyLoc) {
        // Ashby floating-ui reopens if the input keeps focus after a pick (20261210T065703Z:
        // SUCCESS expanded=false then dropdown open again with committed=1). Escape + blur +
        // move focus to the next field; never leave the location combobox focused.
        const esc = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true };
        for (let dismissTry = 0; dismissTry < 4; dismissTry += 1) {
          try {
            element.dispatchEvent(new KeyboardEvent("keydown", esc));
            element.dispatchEvent(new KeyboardEvent("keyup", esc));
            element.blur();
          } catch {
            /* ignore */
          }
          await sleep(80);
          if (element.getAttribute("aria-expanded") !== "true") break;
          try {
            const fieldEntry =
              element.closest &&
              element.closest(".ashby-application-form-field-entry, [data-field-path]");
            const nextEntry = fieldEntry && fieldEntry.nextElementSibling;
            const nextFocus =
              (nextEntry &&
                nextEntry.querySelector &&
                nextEntry.querySelector(
                  'button, input:not([type="hidden"]), textarea, [role="combobox"]'
                )) ||
              null;
            if (nextFocus && nextFocus.focus) nextFocus.focus();
            else if (document.body && document.body.tabIndex >= -1) {
              try {
                document.body.tabIndex = -1;
              } catch {
                /* ignore */
              }
              document.body.focus();
            }
            document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
            document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
          } catch {
            /* ignore */
          }
          await sleep(80);
        }
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await sleep(120);
        if (element.getAttribute("aria-expanded") === "true") {
          log("5b WARN menu still open after dismiss — forcing Escape");
          element.dispatchEvent(new KeyboardEvent("keydown", esc));
          element.dispatchEvent(new KeyboardEvent("keyup", esc));
          try {
            element.blur();
          } catch {
            /* ignore */
          }
        }
      } else {
        try {
          element.blur();
        } catch {
          /* ignore */
        }
        await dismissOpenGreenhouseComboboxes(element);
      }
    } else {
      const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", esc));
      element.dispatchEvent(new KeyboardEvent("keyup", esc));
      try {
        element.removeAttribute("data-af-places-committed");
      } catch {
        /* ignore */
      }
    }
    return Boolean(ok);
  }

  // RecruitCRM apply forms: Radix dialog + cmdk country search (aria-haspopup="dialog").
  // Confirmed live: closed display is "Not Selected"; typing a city name into the country
  // list never matches — profile.contact.country is the value that commits.
  async function tryFillRecruitCrmCmdkCombobox(element, desiredText) {
    if (!/(^|\.)recruitcrm\.io$/i.test(location.hostname || "") || !/\/apply\//i.test(location.pathname || "")) {
      return false;
    }
    const trigger =
      element && element.getAttribute && element.getAttribute("role") === "combobox"
        ? element
        : element.closest && element.closest('[role="combobox"]');
    if (!trigger || trigger.getAttribute("aria-haspopup") !== "dialog") return false;
    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    if (!target) return false;
    if (comboboxValueCommitted(trigger, desiredText)) return true;

    const openIfNeeded = async () => {
      if (trigger.getAttribute("aria-expanded") === "true") return true;
      simulateClick(trigger);
      trigger.focus();
      await new Promise((resolve) => setTimeout(resolve, 280));
      return trigger.getAttribute("aria-expanded") === "true";
    };
    const findSearchInput = () => {
      const dialogId = trigger.getAttribute("aria-controls");
      const dialog = dialogId && document.getElementById(dialogId);
      if (dialog) {
        const inp = dialog.querySelector('input[cmdk-input], [cmdk-input-wrapper] input');
        if (inp) return inp;
      }
      return document.querySelector('input[cmdk-input]');
    };
    const pickFromCmdk = async (query) => {
      const q = String(query || "").trim();
      if (!q) return false;
      const input = findSearchInput();
      if (!input) return false;
      nativeSet(input, q);
      input.focus();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const items = [...document.querySelectorAll('[cmdk-item][role="option"], [cmdk-item]')].filter((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const want = norm(q);
      const match =
        items.find((el) => norm(el.textContent) === want) ||
        items.find((el) => norm(el.textContent).startsWith(want)) ||
        items.find((el) => norm(el.textContent).includes(want) || want.includes(norm(el.textContent)));
      if (!match) return false;
      match.click();
      await new Promise((resolve) => setTimeout(resolve, 280));
      return comboboxValueCommitted(trigger, desiredText) || comboboxValueCommitted(trigger, match.textContent);
    };

    const candidates = [desiredText];
    const fieldLabel = comboboxFieldLabel(trigger) || "";
    if (/^location\b/i.test(fieldLabel)) {
      const country =
        (typeof profile !== "undefined" && profile && profile.contact && profile.contact.country
          ? String(profile.contact.country).trim()
          : "") ||
        (String(desiredText).includes(",") ? String(desiredText).split(",").pop().trim() : "");
      if (country && norm(country) !== target) candidates.push(country);
    }
    for (const pick of [...new Set(candidates.map(String).filter(Boolean))]) {
      if (!(await openIfNeeded())) continue;
      if (await pickFromCmdk(pick)) return true;
    }
    return false;
  }

  // Kept in sync with runAutofillInPage — filled Places/Ashby location must never be retried.
  function locationFieldAlreadyFilled(element, desiredText) {
    if (!element) return false;
    const isLoc =
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
      (typeof isLocationTypeaheadInput === "function" && isLocationTypeaheadInput(element));
    if (!isLoc) return false;
    const want = String(desiredText || "").trim();
    const city = want.split(",")[0].trim();
    // Ashby also stores the committed place on a sibling hidden input inside the field entry.
    let hiddenLive = "";
    try {
      const entry =
        (element.closest &&
          (element.closest("[data-field-path]") ||
            element.closest(".ashby-application-form-field-entry"))) ||
        null;
      const hidden = entry && entry.querySelector && entry.querySelector('input[type="hidden"]');
      hiddenLive = String((hidden && hidden.value) || "")
        .replace(/\s+/g, " ")
        .trim();
    } catch {
      /* ignore */
    }
    const live = String(
      (typeof reactSelectDisplayValue === "function" ? reactSelectDisplayValue(element) : "") ||
        element.value ||
        ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const candidate = /,/.test(live) && live.length >= 5 ? live : hiddenLive;
    if (!candidate || isGenericSelectPlaceholder(candidate)) return false;
    // Menu still open + bare city filter is NOT filled (20261210T064132Z).
    if (
      element.getAttribute &&
      element.getAttribute("aria-expanded") === "true" &&
      !/,/.test(live) &&
      !/,/.test(hiddenLive)
    ) {
      return false;
    }
    // Require a place-shaped value (comma) — bare "Warsaw" is typed filter, not a commit.
    if (!/,/.test(candidate) || candidate.length < 5) {
      if (element.getAttribute && element.getAttribute("data-af-places-committed") === "1") {
        try {
          element.removeAttribute("data-af-places-committed");
        } catch {
          /* ignore */
        }
      }
      return false;
    }
    if (want && typeof locationPlacesDisplayMatches === "function") {
      if (
        locationPlacesDisplayMatches(candidate, want) ||
        (city && locationPlacesDisplayMatches(candidate, city))
      ) {
        return true;
      }
    }
    if (element.getAttribute && element.getAttribute("data-af-places-committed") === "1") return true;
    return comboboxValueCommitted(element, want) || comboboxValueCommitted(element, city);
  }

  async function fillReactSelectByClick(element, desiredText) {
    // Strip Workday "1 item selected, …" chrome before dial/search.
    desiredText = String(desiredText || "")
      .replace(/^\d+\s+items?\s+selected,?\s*/i, "")
      .trim();
    if (locationFieldAlreadyFilled(element, desiredText)) {
      return true;
    }
    // Diagnostic only (temporary, not a fix): the previous fix (closing this widget down after
    // its own commit) did NOT stop the phone/country picker from being changed by a LATER field's
    // own retry - meaning either (a) some GLOBAL keyboard-routing mechanism is still delivering a
    // later field's own ArrowDown presses to this widget despite it being closed, or (b) the
    // LATER field's own fillReactSelectByClick call is somehow being handed THIS widget's element
    // directly (a stale/colliding data-af-idx stamp resolving to the wrong DOM node, same shape
    // as the earlier findElementByLabel bug) rather than its own intended element. Logging the
    // actual element identity (id + whether it's inside .phone-input__country) every call tells
    // these two apart directly instead of guessing again.
    if (
      (element && element.closest && element.closest(".phone-input__country")) ||
      (typeof isPhoneDialCodePicker === "function" && isPhoneDialCodePicker(element))
    ) {
      console.warn(
        `[Auto Fill][phone-watch] fillReactSelectByClick called on the COUNTRY PICKER itself with desiredText="${desiredText}" (element id="${element.id || ""}")`
      );
      const want = String(desiredText || "").trim();
      const looksLikeCountry =
        /^\+\d{1,4}$/.test(want) ||
        /^(yes|no)$/i.test(want) ||
        /poland|country|dial|calling/i.test(want);
      if (want && !looksLikeCountry && want.length > 4) {
        console.warn(
          `[Auto Fill][phone-watch] refusing non-country value "${desiredText}" on dial-code picker (id="${element.id || ""}")`
        );
        return false;
      }
    }
    if (await tryFillRecruitCrmCmdkCombobox(element, desiredText)) {
      return true;
    }
    if (isSuccessFactorsPicklist(element) && successFactorsPicklistAlreadySet(element, desiredText)) {
      return true;
    }
    if (isReactSelectAlreadySet(element, desiredText)) return true;
    const displayAtStart = reactSelectDisplayValue(element);
    if (comboboxHasDisplayValue(element) && comboboxValueCommitted(element, desiredText)) {
      return true;
    }
    {
      const earlyPlaces =
        (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
        (typeof isLocationTypeaheadInput === "function" &&
          isLocationTypeaheadInput(element) &&
          !(typeof isAshbyFixedAutocompleteField === "function" && isAshbyFixedAutocompleteField(element))) ||
        (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
        (element.closest &&
          element.closest(
            'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
          )) ||
        (/location\s*\(\s*city\s*\)/i.test(comboboxFieldLabel(element) || "") &&
          !/relocat|plans|based (in|outside)|willing to (move|relocate)/i.test(
            comboboxFieldLabel(element) || ""
          ));
      if (earlyPlaces) {
        if (
          element.getAttribute &&
          element.getAttribute("data-af-places-committed") === "1" &&
          ((typeof locationFieldAlreadyFilled === "function" &&
            locationFieldAlreadyFilled(element, desiredText)) ||
            /,/.test(String(displayAtStart || element.value || "")))
        ) {
          return true;
        }
        return await fillGreenhouseLocationPlaces(element, desiredText, comboboxOpenTarget(element));
      }
    }
    const hearAboutField =
      (typeof detectCategory === "function" && detectCategory(comboboxFieldLabel(element)) === "hear_about") ||
      /\bfirst find out about this (job|role|position)\b/i.test(comboboxFieldLabel(element) || "");
    if (hearAboutField && /linkedin/i.test(displayAtStart) && !/^https?:/i.test(displayAtStart)) {
      return true;
    }
    if (hearAboutField && element.getAttribute) {
      const attempts = Number(element.getAttribute("data-af-hear-about-attempts") || "0") || 0;
      if (attempts >= 2 && element.getAttribute("data-af-hear-about-tried") === "1") {
        return Boolean(displayAtStart && !isGenericSelectPlaceholder(displayAtStart));
      }
    }
    if (hearAboutField && element.setAttribute) element.setAttribute("data-af-hear-about-tried", "1");
    // Cap at 2 LinkedIn type attempts when still empty (paloalto 20261201T202409Z).
    if (window.__afWidgets && typeof window.__afWidgets.fillAsyncTypeahead === "function") {
      const asyncOk = await window.__afWidgets.fillAsyncTypeahead(element, desiredText, {
        force: hearAboutField,
      });
      if (asyncOk === true) return true;
      // false = failed attempt; null = not Search moniker → fall through to listbox pick.
      if (hearAboutField && asyncOk === false) return false;
    }
    if (element.closest && element.closest(".select-shell") && fillGreenhouseViaReactFiber(element, desiredText)) {
      await dismissOpenGreenhouseComboboxes(element);
      return true;
    }
    const sfPick = isSuccessFactorsPicklist(element);
    const controlEl = comboboxOpenTarget(element);
    const prefixMatch = !sfPick && controlEl && controlEl.className.match(/(\S+)__control\b/);
    const prefix = prefixMatch ? prefixMatch[1] : null;
    function findGreenhouseMenuOptions(el) {
      if (!el || !el.closest) return [];
      const isVisibleLocal = (node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const collect = (root) => {
        if (!root) return [];
        return [...root.querySelectorAll(
          '.select__option, [class*="__option"], [role="option"], [id*="-option-"]'
        )].filter((node) => isVisibleLocal(node) && !isDisabledComboboxOption(node));
      };
      const shell = el.closest(".select-shell");
      if (shell) {
        const inShell = collect(shell);
        if (inShell.length) return inShell;
      }
      const ownMenu = reactSelectMenuForElement(el);
      if (ownMenu) {
        const scoped = collect(ownMenu);
        if (scoped.length) return scoped;
      }
      const controlsId = el.getAttribute && el.getAttribute("aria-controls");
      if (controlsId) {
        const listbox = document.getElementById(controlsId);
        if (listbox) {
          const scoped = collect(listbox);
          if (scoped.length) return scoped;
        }
      }
      // Live Greenhouse remix react-select portals menus to document.body — offline HTML
      // fixtures inject menus inside .select-shell, so jsdom tests miss this gap.
      if (el.getAttribute && el.getAttribute("aria-expanded") === "true") {
        const comboId = el.id || "";
        if (comboId) {
          try {
            const idOpts = [...document.querySelectorAll(`[id^="react-select-${CSS.escape(comboId)}-option-"]`)].filter(
              (node) => isVisibleLocal(node) && !isDisabledComboboxOption(node)
            );
            if (idOpts.length) return idOpts;
          } catch {
            /* ignore */
          }
        }
        const portaled = [];
        for (const menu of document.querySelectorAll(
          '[class*="__menu"], [class*="-menu"], [class*="menu-list"], .select__menu, [role="listbox"]'
        )) {
          const rect = menu.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) continue;
          portaled.push(...collect(menu));
        }
        if (portaled.length) return portaled;
        const live = [...document.querySelectorAll(
          '.select__option, [class*="__option"], [role="option"], [id*="-option-"]'
        )].filter((node) => isVisibleLocal(node) && !isDisabledComboboxOption(node));
        if (live.length) return live;
      }
      return [];
    }
    function comboboxExpanded(el, control) {
      const combo = el && el.getAttribute && el.getAttribute("role") === "combobox" ? el : null;
      const fromCombo = combo && combo.getAttribute("aria-expanded") === "true";
      const fromControl = control && control.getAttribute && control.getAttribute("aria-expanded") === "true";
      return Boolean(fromCombo || fromControl);
    }
    async function tryGreenhouseRemixSelect(element, desiredText, control, isUnusableOptionText) {
      // Diagnostic-only step/attempt logging - explicitly requested, to see WHY this takes
      // several fallback tiers instead of committing on the first one. Tagged per call with the
      // desired text so parallel/sequential attempts (e.g. dial-code retry then country-name
      // retry) can be told apart in the console.
      const fieldLabel =
        (typeof comboboxFieldLabel === "function" && comboboxFieldLabel(element)) ||
        (element && element.getAttribute && element.getAttribute("data-af-label")) ||
        (element && element.id) ||
        "?";
      const tag = `[Auto Fill][combobox-retry field="${fieldLabel}" id=${element.id || "?"} -> "${desiredText}"]`;
      if (!element.closest || !element.closest(".select-shell")) return false;
      const displayBefore = reactSelectDisplayValue(element);
      if (comboboxValueCommitted(element, desiredText)) {
        console.info(`${tag} skip - already committed (display="${displayBefore}")`);
        return true;
      }
      if (typeof comboboxTrace === "function") {
        comboboxTrace(element, `tier start -> "${desiredText}"`, { displayBefore });
      }
      const fiberOk = fillGreenhouseViaReactFiber(element, desiredText);
      console.info(`${tag} tier 1 (React fiber direct) -> ${fiberOk ? "COMMITTED" : "no match/failed"}`);
      if (fiberOk) {
        await dismissOpenGreenhouseComboboxes(element);
        return true;
      }
      const norm = (s) => (s || "").toLowerCase().trim();
      const target = norm(desiredText);
      if (!target) return false;
      const greenhouseToggle = () => {
        const shell = element.closest(".select-shell");
        return (
          (shell &&
            shell.querySelector('button[aria-label*="Toggle" i], button[aria-label*="flyout" i]')) ||
          control ||
          element
        );
      };
      const dispatchKey = (key) => {
        const init = { key, code: key, bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", init));
        element.dispatchEvent(new KeyboardEvent("keyup", init));
      };
      const liveOptions = () =>
        findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
      const matchOption = (options) => {
        if (!options.length) return null;
        return (
          options.find((o) => norm(o.textContent) === target) ||
          options.find((o) => norm(o.textContent).startsWith(target + ",") || norm(o.textContent).startsWith(target + " ")) ||
          options.find((o) => norm(o.textContent).startsWith(target)) ||
          options.find((o) => {
            const t = norm(o.textContent);
            if (
              /linkedin/i.test(target) &&
              /linkedin/i.test(t) &&
              !/^linkedin$/i.test(target) &&
              t !== target
            ) {
              return false;
            }
            return t.includes(target) || target.includes(t);
          }) ||
          (/^(yes|no)$/i.test(target) && options.find((o) => norm(o.textContent) === target)) ||
          (/^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target) &&
            options.find(
              (o) => /agree|accept|consent|confirm/i.test(norm(o.textContent)) && !/do not|don't|decline|not agree|not confirm/i.test(norm(o.textContent))
            )) ||
          (/^linkedin$/i.test(target) &&
            !/^https?:/i.test(target) &&
            (options.find((o) => /linkedin\s*post/i.test(norm(o.textContent))) ||
              options.find((o) => /linkedin/i.test(norm(o.textContent)) && !/^https?:/i.test(norm(o.textContent))))) ||
          null
        );
      };
      const ensureOpen = async () => {
        if (comboboxExpanded(element, control)) return true;
        const toggle = greenhouseToggle();
        element.focus();
        // Prefer cheap synthetic open first — trustedClick (debugger) is slow and was the
        // main open/close thrash on apaleo GH 20260813T100213Z. One trusted retry is enough.
        simulateClick(toggle);
        await new Promise((resolve) => setTimeout(resolve, 180));
        if (comboboxExpanded(element, control)) return true;
        dispatchKey("ArrowDown");
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (comboboxExpanded(element, control)) return true;
        if (await trustedClick(toggle)) {
          await new Promise((resolve) => setTimeout(resolve, 220));
        }
        return comboboxExpanded(element, control);
      };
      const opened = await ensureOpen();
      console.info(`${tag} tier 2 open (click/keyboard toggle) -> ${opened ? "opened" : "FAILED to open"}`);
      if (!opened) return false;
      let pollMatchedAt = null;
      for (let poll = 0; poll < 3; poll++) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        const match = matchOption(liveOptions());
        if (!match) continue;
        pollMatchedAt = poll;
        if (await commitComboboxOption(match, control || element)) {
          // Greenhouse remix often lags the single-value label after a real option click —
          // confirmed live Bloomreach "Where did you hear…": LinkedIn was selected, verify
          // failed on the first 200ms read, then tier-4 cleanup wiped it with nativeSet("").
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (comboboxValueCommitted(element, desiredText)) {
            const displayAfterCommit = reactSelectDisplayValue(element);
            console.info(`${tag} tier 2 click-poll -> COMMITTED (found match on poll #${poll}, display="${displayAfterCommit}")`);
            await dismissOpenGreenhouseComboboxes(element);
            watchComboboxDisplay(element, `after tier-2 commit "${desiredText}"`);
            return true;
          }
          // Click landed a real option whose label is a fuzzy sibling of desiredText
          // ("LinkedIn" vs "LinkedIn / Social") — treat as committed rather than wiping.
          const displayAfterClick = reactSelectDisplayValue(element);
          if (
            displayAfterClick &&
            !isGenericSelectPlaceholder(displayAfterClick) &&
            answerCouldMatchOptions(desiredText, [displayAfterClick])
          ) {
            console.info(
              `${tag} tier 2 click-poll -> COMMITTED via display "${displayAfterClick}" (desired="${desiredText}")`
            );
            await dismissOpenGreenhouseComboboxes(element);
            watchComboboxDisplay(element, `after tier-2 fuzzy commit "${desiredText}"`);
            return true;
          }
        }
      }
      console.info(
        `${tag} tier 2 click-poll -> no committed match after 3 polls (~0.2s)${pollMatchedAt !== null ? ` (matched text on poll #${pollMatchedAt} but commit/verify failed)` : ""}`
      );
      // Don't ArrowDown when the desired string isn't any visible option (confirmed live:
      // "No disability" vs OFCCP long labels — keyboard-nav just walks Yes/No/Decline uselessly).
      {
        const visible = liveOptions();
        if (visible.length && !matchOption(visible)) {
          // Greenhouse School/Company lists render one page (~100) of thousands, so "not on
          // this page" says nothing about whether the option exists — only typing narrows it
          // (singlestore GH 20260814T080943Z: School "University of Helsinki" was declared a
          // no-match against page 1). Short lists (Yes/No, OFCCP wording) really have no
          // match, so they keep returning immediately instead of paying for a search.
          if (visible.length >= 25 && /[a-z]/i.test(desiredText) && element.tagName === "INPUT") {
            nativeSet(element, desiredText);
            let typedMatch = null;
            for (let poll = 0; poll < 10 && !typedMatch; poll++) {
              await new Promise((resolve) => setTimeout(resolve, 120));
              typedMatch = matchOption(liveOptions());
            }
            if (typedMatch && (await commitComboboxOption(typedMatch, control || element))) {
              await new Promise((resolve) => setTimeout(resolve, 350));
              const displayAfterSearch = reactSelectDisplayValue(element);
              if (
                comboboxValueCommitted(element, desiredText) ||
                (displayAfterSearch &&
                  !isGenericSelectPlaceholder(displayAfterSearch) &&
                  answerCouldMatchOptions(desiredText, [displayAfterSearch]))
              ) {
                console.info(`${tag} tier 2b type-to-search -> COMMITTED (display="${displayAfterSearch}")`);
                await dismissOpenGreenhouseComboboxes(element);
                watchComboboxDisplay(element, `after tier-2b commit "${desiredText}"`);
                return true;
              }
            }
            // Leave no typed query behind — a stuck filter looks like a half-filled field.
            nativeSet(element, "");
          }
          console.info(
            `${tag} tier 3 keyboard-nav skipped - "${desiredText}" matches none of ${visible.length} visible option(s)`
          );
          await dismissOpenGreenhouseComboboxes(element);
          // Sentinel: caller must NOT fall through to the generic open/type path (~7s).
          // Confirmed live Cloudbeds GH 20260813T085822Z (phone / "5+ years…" on Yes/No).
          return "no-match";
        }
      }
      await dismissOpenGreenhouseComboboxes(element);
      element.focus();
      await ensureOpen();
      const seen = new Set();
      let keyboardSteps = 0;
      for (let step = 0; step < 8; step++) {
        keyboardSteps = step + 1;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const activeId = element.getAttribute("aria-activedescendant");
        const activeNode = activeId && element.ownerDocument.getElementById(activeId);
        const text = activeNode ? norm(activeNode.textContent) : "";
        if (text) {
          if (seen.has(text) && step > seen.size + 2) break;
          seen.add(text);
          if (text === target || text.includes(target) || target.includes(text)) {
            dispatchKey("Enter");
            await new Promise((resolve) => setTimeout(resolve, 200));
            if (comboboxValueCommitted(element, desiredText)) {
              const displayAfterKb = reactSelectDisplayValue(element);
              console.info(`${tag} tier 3 keyboard-nav -> COMMITTED (matched "${text}" after ${keyboardSteps} step(s), display="${displayAfterKb}")`);
              await dismissOpenGreenhouseComboboxes(element);
              watchComboboxDisplay(element, `after tier-3 commit "${desiredText}"`);
              return true;
            }
          }
        }
        if (!comboboxExpanded(element, control)) break;
        // Diagnostic only (temporary, not a fix): dispatchKey fires KeyboardEvents directly ON
        // `element` via dispatchEvent(), but that's not the same thing as REAL browser focus -
        // if Greenhouse's own app routes keyboard nav based on document.activeElement (a common
        // pattern for widget libraries that add their own document-level listener rather than
        // relying purely on React's per-component event target routing) rather than the event's
        // dispatch target, these ArrowDown presses could land on WHATEVER actually holds real
        // focus regardless of which element we dispatched them on - a live candidate for how the
        // phone/country picker keeps changing during a completely different field's own retry,
        // given #94 already ruled out fillReactSelectByClick being called on the wrong element
        // directly. Logging only on mismatch to avoid noise when focus is exactly where expected.
        if (document.activeElement !== element) {
          const ae = document.activeElement;
          console.warn(
            `${tag} tier 3 step ${keyboardSteps}: document.activeElement is NOT this element before ArrowDown (actual: ${ae ? `${ae.tagName}#${ae.id || ""}.${ae.className || ""}` : "null"})`
          );
          // Confirmed live: ArrowDown meant for hear-about / other selects landed on the phone
          // dial-code picker and walked it toward Greenhouse's US default (+1). Refocus before
          // sending keys; if focus is stuck on the dial picker, abort keyboard nav entirely.
          if (ae && ae.closest && ae.closest(".phone-input__country") && !isPhoneDialCodePicker(element)) {
            console.warn(`${tag} tier 3 aborted - focus is on phone dial-code picker`);
            break;
          }
          try {
            element.focus();
          } catch {
            /* ignore */
          }
        }
        dispatchKey("ArrowDown");
      }
      console.info(
        `${tag} tier 3 keyboard-nav -> no committed match after ${keyboardSteps} step(s), saw: [${[...seen].join(", ")}]`
      );
      // Type-to-filter + pick (confirmed live GH remix: sponsorship Yes/No, experience levels).
      // Hear-about is a fixed option list. Typing "LinkedIn Post" then "LinkedIn Ad" then
      // "LinkedIn Jobs" into the filter (and clicking each) toggles multi-select chips.
      {
        const hearLabel = comboboxFieldLabel(element) || "";
        const hearChip = reactSelectDisplayValue(element);
        if (
          (typeof detectCategory === "function" && detectCategory(hearLabel) === "hear_about") ||
          /\bfirst find out about this (job|role|position)\b/i.test(hearLabel)
        ) {
          await dismissOpenGreenhouseComboboxes(element);
          if (/linkedin/i.test(hearChip) && !/^https?:/i.test(hearChip)) {
            console.info(`${tag} hear-about already has LinkedIn chip "${hearChip}" - stop`);
            return true;
          }
          console.info(`${tag} hear-about skip type-to-filter (would type sibling LinkedIn labels)`);
          return "no-match";
        }
      }
      element.focus();
      await ensureOpen();
      nativeSet(element, String(desiredText).trim());
      await new Promise((resolve) => setTimeout(resolve, 400));
      const typedMatch = matchOption(liveOptions());
      if (typedMatch && (await commitComboboxOption(typedMatch, control || element))) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        if (comboboxValueCommitted(element, desiredText)) {
          console.info(`${tag} tier 4 type-to-filter -> COMMITTED (typed "${desiredText}", matched "${typedMatch.textContent.trim()}")`);
          return true;
        }
      }
      // Close the open menu without wiping a value that already committed. Confirmed live
      // Bloomreach Greenhouse "Where did you hear about Bloomreach?": tier 2 clicked LinkedIn,
      // verify raced, then nativeSet("") here cleared the selection — GPT later re-selected
      // the same option (select → remove → select again). Only clear the typed filter text when
      // the display is still empty/placeholder; never blank a real single-value.
      // Also Escape-only (no ArrowDown leftovers) so a failed hear-about retry can't walk the
      // still-active phone dial-code picker toward the US default (+1).
      const displayBeforeCleanup = reactSelectDisplayValue(element);
      if (
        displayBeforeCleanup &&
        !isGenericSelectPlaceholder(displayBeforeCleanup) &&
        (comboboxValueCommitted(element, desiredText) ||
          answerCouldMatchOptions(desiredText, [displayBeforeCleanup]))
      ) {
        const escapeKeep = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
        element.dispatchEvent(new KeyboardEvent("keydown", escapeKeep));
        element.dispatchEvent(new KeyboardEvent("keyup", escapeKeep));
        element.blur();
        await dismissOpenGreenhouseComboboxes(element);
        console.info(
          `${tag} tier 4 keep existing display="${displayBeforeCleanup}" (desired="${desiredText}")`
        );
        return true;
      }
      const escapeInit = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
      element.dispatchEvent(new KeyboardEvent("keydown", escapeInit));
      element.dispatchEvent(new KeyboardEvent("keyup", escapeInit));
      // Only clear filter text when nothing real is selected — never nativeSet("") on a
      // phone dial-code picker (wiping it remounts Greenhouse's default +1).
      if (!isPhoneDialCodePicker(element) && !comboboxHasDisplayValue(element)) {
        nativeSet(element, "");
      }
      element.blur();
      await dismissOpenGreenhouseComboboxes(element);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const displayAfterFail = reactSelectDisplayValue(element);
      console.warn(`${tag} tier 4 FAILED - closed cleanly (display before="${displayBefore}", after="${displayAfterFail}")`);
      // Menu opened and options were visible (otherwise we already returned "no-match" at
      // the matchOption-null skip). Returning false used to fall through to generic
      // type/wait: ~45 clicks + trustedClick ≈ 90s of the same flyout reopening
      // (lokainc 20260813T130714Z hear-about "LinkedIn" vs multi-select "LinkedIn Ad").
      return "no-match";
    }
    // "Fresh" means "was not VISIBLE before this click", not "was not PRESENT in the DOM before
    // this click" - those aren't the same thing, and conflating them was confirmed live to break
    // a Homerun-style ATS "select all that apply" dropdown: its option buttons are already
    // sitting in the DOM at page load, just CSS-hidden (a plain `hidden` class hiding the whole
    // menu, no lazy mount-on-open at all), so a presence-based snapshot already contains them
    // before the click - every one then reads as "not fresh" and gets excluded by
    // findComboboxOptions, leaving zero options found even though the menu genuinely opened.
    // Snapshotting visibility instead of mere presence still correctly excludes anything that
    // really was already open/visible (the original problem this snapshot was built to solve -
    // an earlier field's stale, already-open menu), while no longer wrongly excluding options
    // that were present-but-invisible and only just became visible. Pierces open shadow roots
    // so SmartRecruiters suggestion rows aren't treated as "always fresh" noise either.
    const before = collectVisibleDeep(document);
    // Classify before open so each step can use a different budget (kept in sync with
    // runAutofillInPage): location long after-type; country medium; other short.
    const labelIds = (element.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    const labelFromIds = labelIds
      .map((id) => {
        const node = document.getElementById(id);
        return node ? (node.textContent || "").replace(/\s+/g, " ").trim() : "";
      })
      .filter(Boolean)
      .join(" ");
    const fieldHint = [
      labelFromIds,
      element.getAttribute("aria-label"),
      element.getAttribute("placeholder"),
      element.getAttribute("name"),
      element.id,
      element.getAttribute("data-af-label"),
      typeof ashbyFieldQuestionLabel === "function" ? ashbyFieldQuestionLabel(element) : "",
      controlEl && controlEl.getAttribute("aria-label"),
    ]
      .filter(Boolean)
      .join(" ");
    const isLocationAutocomplete = Boolean(
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
      (element.closest &&
        element.closest(
          'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
        )) ||
        // Word boundaries required: bare /city/ matched inside id `hispanic_ethnicity`
        // (ethniCITY) — see runAutofillInPage copy above (easyship 20260813T094934Z).
        // Ashby fixed-list autocomplete must not use Places pacing
        // (jobs-ashbyhq-com-20260921T175058Z).
        ((/\blocation\b|\bcity\b|where (are|do) you|place of residence|current (city|location)/i.test(
          fieldHint
        ) &&
          !(typeof isAshbyFixedAutocompleteField === "function" && isAshbyFixedAutocompleteField(element))))
    ) && !/relocat|relocation\s*plans|based (in|outside) the|willing to (move|relocate)/i.test(fieldHint);
    // Kept in sync with runAutofillInPage — Places only for true geocode widgets.
    const isGeocodePlacesField = Boolean(
      (typeof isAshbyLocationField === "function" && isAshbyLocationField(element)) ||
        (element.id && /^(candidate-location|_systemfield_location)$/i.test(element.id)) ||
        (element.closest &&
          element.closest(
            'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
          )) ||
        (/location\s*\(\s*city\s*\)/i.test(fieldHint) &&
          !/relocat|plans|based (in|outside)|willing to (move|relocate)/i.test(fieldHint))
    );
    const isCountryOrPhonePicker = Boolean(
      (element.closest && element.closest(".iti, crux-phone-component, [class*='phone-input'], [class*='PhoneInput']")) ||
        /^(country|nationality)\b|\b(dial|calling|phone)\s*code\b|\bcountry\s*code\b/i.test(fieldHint)
    );
    const isGreenhouseSelect = Boolean(element.closest && element.closest(".select-shell"));
    // Original working ~0.5s profile (kept in sync with runAutofillInPage).
    const hasAriaListbox = Boolean(element.getAttribute && element.getAttribute("aria-controls"));

    // Greenhouse Location (City) Places: dedicated path — click, type (no blur), wait, top result.
    // Ashby `_systemfield_location` is the same geocode typeahead (no .select-shell).
    if (isGeocodePlacesField) {
      return await fillGreenhouseLocationPlaces(element, desiredText, controlEl);
    }

    const pace = sfPick
      ? { open: 200, preType: 100, typeHead: 400, poll: 120, stable: 3, maxPolls: 50, trustedRetry: 25 }
      : isLocationAutocomplete
      ? {
          open: 150,
          preType: 100,
          // Greenhouse Places menus often need >1s after typing before options appear
          // (confirmed live Tatari Location City: 400ms type-head saw []).
          typeHead: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 1200 : 450,
          poll: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 180 : 120,
          stable: 2,
          maxPolls: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 70 : 50,
          trustedRetry: hasAriaListbox || isGreenhouseSelect || isLocationAutocomplete ? 35 : 25,
        }
      : isCountryOrPhonePicker
        ? { open: 150, preType: 80, typeHead: 280, poll: 100, stable: 2, maxPolls: 40, trustedRetry: 15 }
        : isGreenhouseSelect && !hasAriaListbox
          ? { open: 200, preType: 100, typeHead: 350, poll: 120, stable: 2, maxPolls: 55, trustedRetry: 30 }
        : hasAriaListbox
          ? { open: 120, preType: 80, typeHead: 300, poll: 100, stable: 2, maxPolls: 45, trustedRetry: 20 }
          : { open: 120, preType: 80, typeHead: 200, poll: 80, stable: 2, maxPolls: 40, trustedRetry: 15 };

    const isUnusableOptionText = (text) => {
      const t = (text || "").trim();
      if (!t) return true;
      // Workable validation copy was scraped as the only "option" (apply-workable-com-20261204T173741Z).
      if (/^this field is required\.?$/i.test(t) || /^please select(\s+an?\s+option)?\.?$/i.test(t)) {
        return true;
      }
      return /^(loading(\.{0,3}|…)?|searching(\.{0,3}|…)?|no options?( found)?|no matches?( found)?|type to search|start typing)/i.test(t);
    };

    const isGreenhouseSearchable =
      isLocationAutocomplete ||
      isCountryOrPhonePicker ||
      /current country|country of residence|current residence|\bresidence\b|\bstate\b|location\s*\(city\)/i.test(fieldHint);
    if (isGreenhouseSelect) {
      // Async Greenhouse Location (City) / Places: remix open+poll sees [] until text is typed
      // (confirmed live Tatari). Skip remix and fall through to type-and-wait below.
      if (!isLocationAutocomplete) {
        const remixResult = await tryGreenhouseRemixSelect(element, desiredText, controlEl, isUnusableOptionText);
        if (remixResult === true) return true;
        // Remix already proved desiredText matches no visible option — falling through only
        // re-opens the menu and burns ~7s (Cloudbeds GH skill Yes/No + wrong QA/phone).
        // Still fall through when remix merely failed to open (false) so GPT labels can retry.
        if (remixResult === "no-match") return false;
      }
    }

    simulateClick(controlEl || element);
    element.focus();
    await new Promise((resolve) => setTimeout(resolve, pace.open));
    // Ashby fixed autocomplete: chevron opens the list (see runAutofillInPage copy —
    // jobs-ashbyhq-com-20260921T175058Z).
    if (
      typeof isAshbyFixedAutocompleteField === "function" &&
      isAshbyFixedAutocompleteField(element) &&
      !findComboboxOptions(prefix, before, element).length
    ) {
      const chevron =
        (typeof ashbyComboboxChevronButton === "function" && ashbyComboboxChevronButton(element)) ||
        (typeof comboboxChevronButton === "function" && comboboxChevronButton(element));
      if (chevron) {
        simulateClick(chevron);
        await new Promise((resolve) => setTimeout(resolve, pace.poll * 2));
      }
    }
    if (
      isGreenhouseSelect &&
      !findComboboxOptions(prefix, before, element).length &&
      !findGreenhouseMenuOptions(element).length
    ) {
      if (!comboboxExpanded(element, controlEl)) {
        await trustedClick(controlEl || element);
      }
      await new Promise((resolve) => setTimeout(resolve, pace.poll * 3));
    }

    const norm = (s) => (s || "").toLowerCase().trim();
    const target = norm(desiredText);
    const textOf = (o) => norm((o.textContent || "").trim());
    const isGreenhouseStatic =
      isGreenhouseSelect && !isLocationAutocomplete && !isCountryOrPhonePicker && !hasAriaListbox;
    const readOpenOptions = () => {
      const fromFresh = findComboboxOptions(prefix, before, element).filter(
        (o) => !isUnusableOptionText(o.textContent)
      );
      if (fromFresh.length) return fromFresh;
      return findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
    };
    const matchOpenOption = (options) => {
      if (!options.length) return null;
      return (
        options.find((o) => textOf(o) === target) ||
        options.find((o) => textOf(o).startsWith(target + ",") || textOf(o).startsWith(target + " ")) ||
        options.find((o) => textOf(o).startsWith(target)) ||
        options.find((o) => {
          const t = textOf(o);
          if (
            /linkedin/i.test(target) &&
            /linkedin/i.test(t) &&
            !/^linkedin$/i.test(target) &&
            t !== target
          ) {
            return false;
          }
          return t.includes(target) || target.includes(t);
        }) ||
        (/^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target) &&
          options.find((o) => /agree|accept|consent|confirm/i.test(textOf(o)) && !/do not|don't|decline|not agree|not confirm/i.test(textOf(o)))) ||
        (/^linkedin$/i.test(target) &&
          !/^https?:/i.test(target) &&
          (options.find((o) => /linkedin\s*post/i.test(textOf(o))) ||
            options.find((o) => /linkedin/i.test(textOf(o)) && !/^https?:/i.test(textOf(o))))) ||
        null
      );
    };
    const tryDirectOptionPick = async (maxAttempts) => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, pace.poll));
        const match = matchOpenOption(readOpenOptions());
        if (!match) continue;
        if (await commitComboboxOption(match, controlEl || element)) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          return comboboxValueCommitted(element, desiredText);
        }
      }
      return false;
    };
    // Greenhouse option lists: click the GPT/profile label directly. Skip for location/Places
    // typeaheads — those have no options until text is typed (click → type → wait → top result).
    if (desiredText && isGreenhouseSelect && !isLocationAutocomplete) {
      if (await tryDirectOptionPick(pace.maxPolls)) return true;
      if (isGreenhouseStatic && !isGreenhouseSearchable) {
        element.blur();
        return false;
      }
    }

    // A "select all that apply" combobox (aria-multiselectable="true" - confirmed live on a
    // Homerun-style ATS dropdown-trigger widget backing a real, hidden checkbox group) needs
    // EVERY matching option clicked, not just the first. Its options are a fixed, already-
    // rendered list rather than a filtered autocomplete, so typing the whole joined answer into
    // a filter box (the single-select path below) would be meaningless - there usually isn't one
    // - so this skips straight to finding and clicking each match in turn instead. Options are
    // re-queried fresh on every iteration rather than reusing one snapshot, since some widgets
    // re-render an option after picking it (e.g. to add a checkmark), which would make a stale
    // element reference from an earlier query go silently inert on the next click.
    if (element.getAttribute("aria-multiselectable") === "true") {
      const targets = String(desiredText)
        .split(/[,;]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      if (!targets.length) {
        element.blur();
        return false;
      }
      let options = [];
      // Same widened budget as the single-select path below (10 -> 30 attempts) for
      // consistency - a fixed "select all that apply" list usually renders fast, but there's no
      // strong reason to give it a shorter window than everything else, and polling still stops
      // the moment options actually appear either way.
      for (let attempt = 0; attempt < 30 && !options.length; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        options = findComboboxOptions(null, before, element);
      }
      if (!options.length) {
        element.blur();
        return false;
      }
      let allMatched = true;
      for (const target of targets) {
        const current = findComboboxOptions(null, before, element);
        let match = current.find((o) => (o.textContent || "").toLowerCase().trim() === target);
        if (!match) {
          match = current.find(
            (o) => (o.textContent || "").toLowerCase().trim().includes(target) || target.includes((o.textContent || "").toLowerCase().trim())
          );
        }
        if (!match) {
          allMatched = false;
          continue;
        }
        await commitComboboxOption(match, controlEl || element);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      element.blur();
      return allMatched;
    }

    await new Promise((resolve) => setTimeout(resolve, pace.preType));
    const filterInput = findFreshFilterInput(before, element);
    // Type-to-search autocomplete where the clicked control itself is the search box (e.g.
    // Ashby's "Location" field) — nothing renders until you type. Kept in sync with
    // runAutofillInPage's own fillReactSelectByClick.
    const typedInto = filterInput || (element.tagName === "INPUT" || element.tagName === "TEXTAREA" ? element : null);
    if (typedInto) nativeSet(typedInto, desiredText);

    // Kept in sync with runAutofillInPage - a rejected match must not leave the typed search
    // text and an open "No options" menu behind (see the matching comment there). Also the
    // async location stabilize/pick logic below.
    const revertTypedFilter = () => {
      if (typedInto) nativeSet(typedInto, "");
      element.blur();
    };

    // Kept in sync with runAutofillInPage pace profiles.
    const typeHeadStartMs = typedInto ? pace.typeHead : Math.min(40, pace.typeHead);
    const pollMs = pace.poll;
    const stableNeeded = pace.stable;
    const readUsableOptions = () => {
      const fromFresh = findComboboxOptions(prefix, before, element).filter(
        (o) => !isUnusableOptionText(o.textContent)
      );
      if (fromFresh.length) return fromFresh;
      if (isGreenhouseSelect) {
        return findGreenhouseMenuOptions(element).filter((o) => !isUnusableOptionText(o.textContent));
      }
      return fromFresh;
    };
    const menuStillLoading = () => {
      const el = document.querySelector(
        '[class*="__loadingIndicator"], [class*="__loading-indicator"], [class*="loading-indicator"]'
      );
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const waitForStableOptions = async (maxAttempts) => {
      if (typeHeadStartMs) {
        await new Promise((resolve) => setTimeout(resolve, typeHeadStartMs));
      }
    let options = [];
      let lastSig = "";
      let stableReads = 0;
      let emptyPolls = 0;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        if (menuStillLoading()) {
          lastSig = "";
          stableReads = 0;
          options = [];
          emptyPolls = 0;
          continue;
        }
        const found = readUsableOptions();
        if (!found.length) {
          lastSig = "";
          stableReads = 0;
          options = [];
          // Places geocode can take longer; fixed lists / misrouted "location" wording must
          // not burn the full maxPolls when nothing ever appears (Ashby where-based ~96s/attempt
          // before this abort — jobs-ashbyhq-com-20260921T175058Z).
          emptyPolls += 1;
          if (!isGeocodePlacesField && emptyPolls >= 8) return [];
          continue;
        }
        emptyPolls = 0;
        const sig = found.map((o) => (o.textContent || "").trim()).join("\0");
        if (sig === lastSig) {
          stableReads += 1;
          options = found;
          if (stableReads >= stableNeeded) return options;
        } else {
          lastSig = sig;
          stableReads = 1;
          options = found;
        }
      }
      return options;
    };

    let options = await waitForStableOptions(pace.maxPolls);
    if (!options.length) {
      if (!comboboxExpanded(element, controlEl) && (await trustedClick(controlEl || element))) {
        if (typedInto) nativeSet(typedInto, desiredText);
        options = await waitForStableOptions(pace.trustedRetry);
      } else if (comboboxExpanded(element, controlEl)) {
        options = await waitForStableOptions(Math.min(20, pace.trustedRetry));
      }
    }
    if (!options.length) {
      revertTypedFilter();
      return false;
    }

    // Learn/AI fill path has no profile in scope — matching still prefers "City, …" form.
    let match = options.find((o) => textOf(o) === target);
    if (!match) {
      const starts = options.filter((o) => {
        const t = textOf(o);
        return t.startsWith(target + ",") || t.startsWith(target + " ");
      });
      if (starts.length) match = starts[0];
    }
    if (!match) {
      match =
        options.find((o) => {
          const t = textOf(o);
          if (
            /linkedin/i.test(target) &&
            /linkedin/i.test(t) &&
            !/^linkedin$/i.test(target) &&
            t !== target
          ) {
            return false;
          }
          return t.includes(target) || target.includes(t);
        }) || null;
    }
    if (!match && /^(yes|agree|accept|i agree|confirm|i confirm)$/i.test(target)) {
      match = options.find((o) => {
        const t = textOf(o);
        return /agree|accept|consent|confirm/i.test(t) && !/do not|don't|decline|not agree|not confirm/i.test(t);
      });
    }
    if (
      !match &&
      /^linkedin$/i.test(target) &&
      !/^https?:/i.test(target)
    ) {
      match =
        options.find((o) => /linkedin\s*post/i.test(textOf(o))) ||
        options.find((o) => /linkedin/i.test(textOf(o)) && !/^https?:/i.test(textOf(o))) ||
        null;
    }
    // Location / Places typeahead: after typing + search finishes, pick the top suggestion.
    if (!match && options.length && isLocationAutocomplete) {
      match = options[0];
      console.info(
        `[Auto Fill][location] top result for "${desiredText}" -> "${(match.textContent || "").replace(/\s+/g, " ").trim()}"`
      );
    }
    // Kept in sync with runAutofillInPage — SmartRecruiters location autocomplete: click first
    // suggestion when nothing matched more specifically.
    if (
      !match &&
      options.length &&
      element.closest &&
      element.closest(
        'spl-autocomplete, oc-location-autocomplete, oc-location-autocomplete-wrapper, [data-test="location-autocomplete"]'
      )
    ) {
      match = options[0];
    }
    if (!match) {
      revertTypedFilter();
      return false;
    }
    await commitComboboxOption(match, controlEl || element);
    // Workable React commits the hidden QA_* mirror asynchronously after the option click.
    if (typeof isWorkableQaSelect === "function" && isWorkableQaSelect(element)) {
      for (let wait = 0; wait < 8; wait++) {
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (comboboxValueCommitted(element, desiredText)) break;
      }
    }
    let committed = comboboxValueCommitted(element, desiredText);
    if (!committed && isLocationAutocomplete) {
      const typed = String(element.value || "").trim().toLowerCase();
      const city = String(desiredText || "").split(",")[0].trim().toLowerCase();
      if (city && typed.includes(city)) committed = true;
    }
    if (committed && isLocationAutocomplete) {
      console.info(
        `[Auto Fill][location] committed "${reactSelectDisplayValue(element) || element.value}" for query "${desiredText}"`
      );
    }
    // Leaving typed filter text in a Workable/illustrated combobox looks "selected" but
    // submit still says required (apply-workable-com-20261204T173741Z).
    if (!committed) {
      revertTypedFilter();
      return false;
    }
    return true;
  }

  if (window.__afWidgets && typeof window.__afWidgets.waitForWorkdayReady === "function") {
    await window.__afWidgets.waitForWorkdayReady(8000);
  }

  let count = 0;
  // Prefer stamped nodes from the first Auto Fill pass. If the apply drawer remounted
  // (Workable Evergreen dialog closes + reopens), those data-af-idx attributes are gone —
  // re-find by question label when field-detector globals are still on the page.
  // Greenhouse's phone widget has its own dial-code sub-picker labeled bare "Country" (see
  // matchStructuredField's same-named guard elsewhere) - a genuinely DIFFERENT "Country"
  // question (residence, nationality...) on the same form shares that exact label text.
  // Missing this guard here (this copy has no idea phone-dial-code pickers even exist) let a
  // GPT-generated residence-country answer whose ORIGINAL stamped element had gone stale (e.g.
  // after a React re-render elsewhere on the page) fall back to this label-text lookup, match
  // the bare "Country" label, and land on the phone widget instead - confirmed live: an already-
  // correctly-set dial code (e.g. Poland) got silently overwritten with a different, GPT-guessed
  // country well after the rest of the batch had already filled, non-deterministically per run
  // since the residence-country answer itself varies run to run.
  function isPhoneDialCodePicker(element) {
    if (!element) return false;
    if (element.closest && element.closest(".phone-input__country")) return true;
    // Oracle HCM Candidate Experience: dial-code cx-select sits in `.phone-row__prefix` with
    // id `country-codes-dropdownphoneNumber` but inherits the group label "Phone Number" —
    // confirmed live fa-euwp-saasfaprod1…oraclecloud.com 20260812T182256Z: Auto Fill tried the
    // full E.164 number as a combobox pick and discovery found 0 options for ~10s.
    if (element.id && /^country-codes-dropdown/i.test(element.id)) return true;
    // Phenom native Country Phone Code <select> — kept in sync with runAutofillInPage.
    if (element.id && /countryPhoneCode|country-phone-code|phone-country-code/i.test(element.id)) return true;
    const testId = (element.getAttribute && element.getAttribute("data-test-id")) || "";
    const wrapTestId =
      (element.closest &&
        element.closest("[data-test-id]") &&
        element.closest("[data-test-id]").getAttribute("data-test-id")) ||
      "";
    // UKG dial picker inherits legend "Phone" (apply-ukg-com-20261201T174339Z).
    if (/phone-country-code|country-code|countryPhoneCode/i.test(`${testId} ${wrapTestId}`)) return true;
    const autocomplete = (element.getAttribute && element.getAttribute("autocomplete")) || "";
    if (/^tel-country-code$/i.test(autocomplete)) return true;
    // Greenhouse remix: #country next to iti phone (lokainc 20260813T112331Z).
    if (
      element.id === "country" &&
      /greenhouse\.io$/i.test(location.hostname || "") &&
      document.querySelector(".iti__tel-input, .iti")
    ) {
      return true;
    }
    if (element.closest && element.closest(".phone-row__prefix, .cx-select-container")) {
      const hint =
        (element.getAttribute("aria-label") || "") +
        " " +
        ((element.closest(".cx-select-container") &&
          element.closest(".cx-select-container").querySelector(".input-field__label") &&
          element.closest(".cx-select-container").querySelector(".input-field__label").textContent) ||
          "");
      if (/country\s*code|dial\s*code|calling\s*code/i.test(hint)) return true;
    }
    const own =
      (typeof resolveOwnLabel === "function" &&
        typeof normalizeLabel === "function" &&
        normalizeLabel(resolveOwnLabel(element) || "")) ||
      "";
    const aria = (element.getAttribute && element.getAttribute("aria-label")) || "";
    const ph = element.placeholder || "";
    if (
      /country\s*(phone\s*)?code|phone\s*country\s*code|dial(ing)?\s*code|calling\s*code|select country code/i.test(
        `${own} ${aria} ${ph}`
      )
    ) {
      return true;
    }
    return false;
  }

  function findElementByLabel(label) {
    if (!label || typeof collectFormFields !== "function" || typeof labelForElement !== "function") return null;
    const norm = (t) =>
      (t || "")
        .toLowerCase()
        .replace(/\s+\d+\/\d+$/, "")
        .replace(/\s+/g, " ")
        .trim();
    const want = norm(label);
    if (!want) return null;
    const asksAboutPhoneCode = /\b(dial|calling|phone)\s*code\b|\bcountry\s*code\b/i.test(label);
    const rejectPhoneDialCode = (el) => el && !asksAboutPhoneCode && isPhoneDialCodePicker(el);
    const labelMatches = (text) => {
      const got = norm(text);
      if (!got) return false;
      if (got === want) return true;
      return got.replace(/\*+$/, "").trim() === want || want.replace(/\*+$/, "").trim() === got.replace(/\*+$/, "").trim();
    };
    const greenhouseComboboxIn = (scope) => {
      if (!scope || !scope.querySelector) return null;
      return (
        scope.querySelector('[role="combobox"]') ||
        scope.querySelector("input.select__input") ||
        scope.querySelector(".select__input")
      );
    };
    // Prefer a prior stamp's label attribute — survives DOM remounts better than re-detection.
    const stamped = [...document.querySelectorAll("[data-af-label]")].find((el) => norm(el.getAttribute("data-af-label")) === want);
    if (stamped && !rejectPhoneDialCode(stamped)) return stamped;
    // Greenhouse remix react-select: label[for] → id on wrapper, combobox is a nested input.
    try {
      for (const lab of document.querySelectorAll("label[for]")) {
        if (!labelMatches(lab.textContent)) continue;
        const forId = lab.getAttribute("for");
        if (!forId) continue;
        const byId = document.getElementById(forId);
        if (!byId || rejectPhoneDialCode(byId)) continue;
        if (looksLikeComboboxPick(byId)) return byId;
        const fromWrapper = greenhouseComboboxIn(byId.closest(".field-wrapper") || byId.parentElement);
        if (fromWrapper && !rejectPhoneDialCode(fromWrapper)) return fromWrapper;
        return byId;
      }
      for (const wrapper of document.querySelectorAll(".field-wrapper")) {
        const lab = wrapper.querySelector("label");
        if (!lab || !labelMatches(lab.textContent)) continue;
        const combo = greenhouseComboboxIn(wrapper);
        if (combo && !rejectPhoneDialCode(combo)) return combo;
      }
    } catch {
      /* ignore */
    }
    try {
      const { groups, singles, loneCheckboxes } = collectFormFields();
      for (const g of groups) {
        if (norm(g.label) === want && g.options && g.options[0]) return g.options[0].element;
      }
      for (const { element, host } of [...singles, ...loneCheckboxes]) {
        if (norm(labelForElement(element, host || element)) === want && !rejectPhoneDialCode(element)) return element;
      }
      // Last resort: prefix match when labels differ only by trailing counter noise.
      for (const g of groups) {
        const gl = norm(g.label);
        if ((gl.startsWith(want) || want.startsWith(gl)) && g.options && g.options[0]) return g.options[0].element;
      }
      for (const { element, host } of [...singles, ...loneCheckboxes]) {
        const got = norm(labelForElement(element, host || element));
        if (got && (got.startsWith(want) || want.startsWith(got)) && !rejectPhoneDialCode(element)) return element;
      }
    } catch {
      return null;
    }
    return null;
  }

  function resolveFillTarget(element) {
    if (!element) return null;
    if (looksLikeComboboxPick(element)) return element;
    const shell = element.closest && element.closest(".select-shell, .select__container");
    if (shell) {
      const combo =
        shell.querySelector('[role="combobox"]') ||
        shell.querySelector("input.select__input") ||
        shell.querySelector(".select__input");
      if (combo) return combo;
    }
    if (element.getAttribute && element.getAttribute("aria-hidden") === "true") {
      const wrapper = element.closest && element.closest(".field-wrapper");
      const combo = wrapper && wrapper.querySelector('[role="combobox"], input.select__input');
      if (combo) return combo;
    }
    return element;
  }

  function textInputCommitted(element, value) {
    const want = String(value == null ? "" : value).trim();
    if (!want) return false;
    if (element.isContentEditable) {
      return String(element.textContent || "").trim() === want;
    }
    return String(element.value || "").trim() === want;
  }

  for (let { idx, value, label } of answers) {
    let el = document.querySelector(`[data-af-idx="${idx}"]`);
    // SmartRecruiters stamps live on shadow-internal <input>s — light-DOM querySelector
    // misses them (screening notice/salary never got gpt-fill after generation).
    if (!el && typeof querySelectorAllDeep === "function") {
      el = querySelectorAllDeep(`[data-af-idx="${idx}"]`)[0] || null;
    }
    if (!el && label) {
      el = findElementByLabel(label);
      if (el) {
        el.setAttribute("data-af-idx", String(idx));
        el.setAttribute("data-af-label", label);
      }
    }
    if (!el) {
      console.warn(`[Auto Fill][gpt-fill] no element for idx=${idx} label="${label || ""}"`);
      continue;
    }
    if (
      typeof shouldSkipOptionalDemographic === "function" &&
      shouldSkipOptionalDemographic(label || el.getAttribute("data-af-label") || "", el, el)
    ) {
      console.info(`[Auto Fill][gpt-fill] skip optional demographic idx=${idx} "${label || ""}"`);
      continue;
    }
    if (typeof isSmartRecruitersRequiredField === "function") {
      const srOpt = isSmartRecruitersRequiredField(el, el);
      if (srOpt === false) {
        console.info(`[Auto Fill][gpt-fill] skip optional SmartRecruiters idx=${idx} "${label || ""}"`);
        continue;
      }
    }
    // Coerce GPT/QA text into what the control accepts (₹ salary number, notice days, etc.).
    if (typeof coerceAnswerForField === "function") {
      const coerced = coerceAnswerForField(label || el.getAttribute("data-af-label") || "", el, value);
      if (coerced == null) continue;
      if (String(coerced) !== String(value == null ? "" : value).trim()) {
        console.info(`[Auto Fill][coerce] "${label}" "${value}" -> "${coerced}"`);
      }
      value = coerced;
    }
    // Filled once = done — never reopen location on GPT second pass (20261210T062547Z).
    if (typeof locationFieldAlreadyFilled === "function" && locationFieldAlreadyFilled(el, value)) {
      console.info(
        `[Auto Fill][gpt-fill] skip location already filled "${reactSelectDisplayValue(el) || el.value || ""}"`
      );
      count++;
      continue;
    }
    const fieldLabel = label || (el.getAttribute && el.getAttribute("data-af-label")) || "";
    if (
      /^https?:\/\//i.test(String(value || "")) &&
      /\b(how|where) did you (?:first |initially |originally |ever )?hear\b|\bfound the job posting\b/i.test(fieldLabel)
    ) {
      console.info(`[Auto Fill][coerce] "${fieldLabel}" refused profile URL; using LinkedIn`);
      value = "LinkedIn";
    }
    // Confirmed live: an exception thrown anywhere in ONE field's fill logic below (a
    // Greenhouse combobox interaction, in particular - see fillReactSelectByClick's own
    // React-Fiber/trusted-click/keyboard-nav fallbacks) used to propagate uncaught out of this
    // whole loop, aborting it immediately and losing credit for every field already
    // successfully filled earlier in the SAME batch, not just the one that failed - since
    // `count` is only ever returned at the very end, after the loop fully completes. Reported
    // live as "GPT generated all answers, but nothing got filled" right after a select box
    // visibly opened and closed - exactly this shape. Catching per-item means one bad field
    // can no longer sacrifice the rest of the batch's results.
    try {
      el = resolveFillTarget(el) || el;
    const tag = el.tagName.toLowerCase();
    let ok = true;
    if (tag === "select") {
      ok = setSelectValue(el, value);
    } else if (
      el.tagName === "SPL-RADIO" ||
      el.type === "radio" ||
      (el.type === "checkbox" && el.name) ||
      (el.getAttribute && el.getAttribute("role") === "radio")
    ) {
      // Grouped radios/checkboxes: the stamped node is one option; pick the sibling(s) whose
      // label matches the AI/QA answer. Checkbox groups may be multi-select — answer can be
      // "GRPC, RabbitMQ" (Zoho screening). Confirmed live: previously only the first fuzzy
      // peer was checked, so "select all that apply" never got more than one tick.
      // SmartRecruiters <spl-radio> often has name="" — peers must come from spl-radio-group
      // (jobs-smartrecruiters-com-20260813T184723Z: English Yes nativeSet → Illegal invocation).
      const groupName = el.name || (el.getAttribute && el.getAttribute("name")) || "";
      const inputType = el.type === "checkbox" ? "checkbox" : "radio";
      let peers = [];
      if (el.tagName === "SPL-RADIO" || (el.getAttribute && el.getAttribute("role") === "radio" && el.tagName.includes("-"))) {
        const group =
          (typeof closestCrossingShadow === "function" && closestCrossingShadow(el, "spl-radio-group")) ||
          (el.closest && el.closest("spl-radio-group"));
        if (group) {
          peers =
            typeof querySelectorAllDeep === "function"
              ? querySelectorAllDeep("spl-radio", group)
              : [...group.querySelectorAll("spl-radio")];
        }
        if (!peers.length && groupName) {
          peers =
            typeof querySelectorAllDeep === "function"
              ? querySelectorAllDeep(`spl-radio[name="${CSS.escape(groupName)}"]`)
              : [...document.querySelectorAll(`spl-radio[name="${CSS.escape(groupName)}"]`)];
        }
        if (!peers.length) peers = [el];
      } else {
        peers = groupName
          ? [
              ...document.querySelectorAll(`input[type="${inputType}"][name="${CSS.escape(groupName)}"]`),
              ...(inputType === "radio"
                ? [...document.querySelectorAll(`spl-radio[name="${CSS.escape(groupName)}"]`)]
                : []),
            ]
          : [el];
      }
      // Ashby hear-about checkboxes use a unique `name` per option inside one <fieldset>
      // (jobs.ashbyhq.com 20260813T092428Z). Workable "Select all that apply" uses unique
      // names inside role="group" (apply-workable-com-20261201T185238Z: GPT returned
      // "SQL, Python, dbt, Airflow" but peers=[stamped SQL] so only SQL got ticked).
      if (peers.length < 2 && el.closest) {
        const scope =
          el.closest("fieldset") ||
          el.closest('[role="group"][aria-labelledby], [role="group"][data-ui^="QA_"], [role="group"]') ||
          el.closest('[role="radiogroup"]');
        if (scope) {
          const boxed = [...scope.querySelectorAll(`input[type="${inputType}"]`)];
          if (boxed.length > 1) peers = boxed;
        }
      }
      const labelOf = (p) => {
        if (p.tagName === "SPL-RADIO") {
          const lab = (p.getAttribute("label") || "").trim();
          if (lab) return lab;
        }
        // Workable: visible option text is #checkbox_label_{id} / #radio_label_{id}
        // (aria-labelledby on the control often points at the QUESTION label instead).
        if (p.id) {
          const byId =
            document.getElementById(`checkbox_label_${p.id}`) ||
            document.getElementById(`radio_label_${p.id}`);
          if (byId) {
            const t = (byId.textContent || "").replace(/\s+/g, " ").trim();
            if (t) return t;
          }
        }
        // Prefer Zoho lyte-checkbox lt-prop-label / aria-labelledby raw text (aria-hidden
        // option labels), same as collectRadioCheckboxGroups — labelForElement alone often
        // climbs to the question title for every peer.
        const lyte = p.closest && p.closest("lyte-checkbox");
        if (lyte) {
          const prop = (lyte.getAttribute("lt-prop-label") || "").trim();
          if (prop) return prop;
        }
        // Comeet: `.option-title` holds Yes / I consent / …
        const optTitle =
          (p.closest && p.closest("li") && p.closest("li").querySelector(".option-title")) ||
          (p.parentElement && p.parentElement.querySelector(".option-title"));
        if (optTitle) {
          const t = (optTitle.textContent || "").replace(/\s+/g, " ").trim();
          if (t) return t;
        }
        const labelledby = p.getAttribute && p.getAttribute("aria-labelledby");
        if (labelledby) {
          // Prefer option-specific ids; skip the shared question *_label when possible.
          const ids = labelledby.split(/\s+/).filter(Boolean);
          const prefer = ids.filter((id) => /^(checkbox|radio)_label_/i.test(id));
          const use = prefer.length ? prefer : ids;
          const raw = use
            .map((id) => {
              const node = document.getElementById(id);
              return node ? (node.textContent || "").trim() : "";
            })
            .filter(Boolean)
            .join(" ");
          if (raw && raw.length < 80) return raw;
        }
        return (typeof labelForElement === "function" ? labelForElement(p, p) : "") || "";
      };
      // Match the answer as a whole before splitting it on commas: an option like
      // "Yes – contributed" comes back from the model as "Yes, contributed", and splitting
      // that turned one answer into two ticks — "Yes – designed & owned" (matched by "Yes")
      // plus "Yes – contributed" — two contradictory answers to one question
      // (skyspecs-breezy-hr-20260814T131823Z). Punctuation-insensitive so the dash, the comma
      // and the ampersand spacing don't have to agree.
      const normOpt = (s) =>
        String(s || "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim();
      const wholePeer = peers.find((p) => normOpt(labelOf(p)) === normOpt(value));
      const parts = String(value)
        .split(/[,;]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const targets = wholePeer ? [labelOf(wholePeer)] : parts.length ? parts : [String(value).trim()];
      let any = false;
      const picked = [];
      console.info(
        `[Auto Fill][gpt-fill] idx=${idx} ${inputType}-group "${label}" -> "${String(value).slice(0, 80)}"`
      );
      for (const targetRaw of targets) {
        const target = targetRaw.toLowerCase();
        let peer =
          peers.find((p) => labelOf(p).toLowerCase() === target) ||
          peers.find((p) => {
            const lab = labelOf(p).toLowerCase();
            return lab.includes(target) || target.includes(lab);
          });
        if (!peer && /^(yes|true|y)$/i.test(targetRaw)) {
          peer = peers.find((p) => /yes/i.test(labelOf(p))) || el;
        } else if (!peer && /^(no|false|n)$/i.test(targetRaw)) {
          peer = peers.find((p) => /^no$/i.test(labelOf(p).trim())) || null;
        }
        if (peer) {
          const workableBox =
            peer.closest &&
            (peer.closest('[role="checkbox"]') ||
              peer.closest('label[data-checked], label[aria-labelledby*="_label"]'));
          const peerLabel =
            peer.tagName === "SPL-RADIO"
              ? null
              : (peer.id &&
                  (() => {
                    try {
                      return document.querySelector(`label[for="${CSS.escape(peer.id)}"]`);
                    } catch {
                      return null;
                    }
                  })()) ||
                (peer.closest && peer.closest("li") && peer.closest("li").querySelector("label.checkboxLabel, label")) ||
                (peer.closest && peer.closest("label"));
          if (peer.tagName === "SPL-RADIO") peer.click();
          else if (workableBox) {
            try {
              if (typeof simulateClick === "function") simulateClick(workableBox);
              else workableBox.click();
            } catch {
              try {
                workableBox.click();
              } catch {
                /* ignore */
              }
            }
            if (!peer.checked && peerLabel && peerLabel !== workableBox) {
              try {
                peerLabel.click();
              } catch {
                /* ignore */
              }
            }
            if (!peer.checked) nativeSetChecked(peer, true);
          } else if (peerLabel) peerLabel.click();
          else nativeSetChecked(peer, true);
          picked.push(peer);
          any = true;
        }
      }
      // Checkboxes that offer a plain "No" (Yes/No pick-one wearing checkboxes) — clear
      // siblings. Do NOT treat "None of the above" on a skills multi-select as exclusive
      // (apply-workable-com-20261201T185238Z AWS services).
      if (inputType === "checkbox" && picked.length === 1) {
        const selectAll = /select all that apply|which of the following/i.test(String(label || ""));
        const exclusive =
          !selectAll && peers.some((p) => /^(no)$/i.test(labelOf(p).trim()));
        if (exclusive) {
          for (const p of peers) {
            if (p === picked[0] || !p.checked) continue;
            nativeSetChecked(p, false);
          }
        }
      }
      if (!any) ok = false;
    } else if (el.type === "checkbox") {
      nativeSetChecked(el, /^(yes|true|y)$/i.test(String(value).trim()));
    } else if (tag === "button") {
      const container = el.closest('fieldset, [role="group"], [role="radiogroup"]') || el.parentElement;
      const buttons = container ? [...container.querySelectorAll("button")] : [el];
      const target = String(value).trim().toLowerCase();
      const match =
        buttons.find((b) => (b.textContent || "").trim().toLowerCase() === target) ||
        buttons.find((b) => {
          const t = (b.textContent || "").trim().toLowerCase();
          return t.includes(target) || target.includes(t);
        });
      if (match) {
        const siblingLabels = match.parentElement
          ? [...match.parentElement.children]
              .filter((c) => c.tagName === "BUTTON")
              .map((c) => (c.textContent || "").trim().toLowerCase())
          : [];
        const isYesNoPair =
          siblingLabels.length === 2 && siblingLabels.includes("yes") && siblingLabels.includes("no");
        // Restore the type ATTRIBUTE, not the property: `.type` reads "submit" by default,
        // so writing it back marks a bare <button> (Ashby's Yes/No) as an explicit submit.
        const hadTypeAttr = match.hasAttribute("type");
        const savedTypeAttr = hadTypeAttr ? match.getAttribute("type") : null;
        const neutralizeSubmit = isYesNoPair && (match.type === "submit" || match.type === "reset");
        if (neutralizeSubmit) {
          try {
            match.setAttribute("type", "button");
          } catch {
            /* ignore */
          }
        }
        match.click();
        if (neutralizeSubmit) {
          try {
            if (hadTypeAttr) match.setAttribute("type", savedTypeAttr);
            else match.removeAttribute("type");
          } catch {
            /* ignore */
          }
        }
        // Ashby saves this answer with its own mutation and swallows failures — give it
        // room instead of racing the next generated answer's save.
        if (/(^|\.)ashbyhq\.com$/i.test(location.hostname || "")) {
          await new Promise((resolve) => setTimeout(resolve, 650));
        }
      } else ok = false;
    } else if (looksLikeComboboxPick(el)) {
      console.info(`[Auto Fill][gpt-fill] idx=${idx} combobox "${label}" -> "${value}"`);
      const hearAboutCombobox =
        (typeof detectCategory === "function" && detectCategory(label) === "hear_about") ||
        /\bfirst find out about this (job|role|position)\b/i.test(label || "");
      let pickValue = value;
      if (hearAboutCombobox) {
        const parts = String(value)
          .split(/[,;\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        pickValue =
          parts.find((p) => /linkedin\s*post/i.test(p)) ||
          parts.find((p) => /linkedin/i.test(p) && !/^https?:/i.test(p)) ||
          parts[0] ||
          value;
      }
      ok = await fillReactSelectByClick(el, pickValue);
      if (
        ok &&
        (/greenhouse\.io$/i.test(location.hostname || "") ||
          /oraclecloud\.com$/i.test(location.hostname || "") ||
          (el.closest && el.closest(".select-shell, .cx-select-container")))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        const displayNow = reactSelectDisplayValue(el);
        if (hearAboutCombobox && /linkedin/i.test(displayNow) && !/^https?:/i.test(displayNow)) {
          ok = true;
        } else if (!comboboxValueCommitted(el, pickValue)) {
          // Display can lag after a real pick — retry once before treating GPT's option as unfilled.
          // Hear-about: never retry a second LinkedIn-* label (that toggles multi-select chips).
          if (hearAboutCombobox) {
            ok = Boolean(displayNow);
          } else {
            console.warn(
              `[Auto Fill][gpt-fill] commit verify missed for "${label}" value="${pickValue}" (display="${displayNow}"), retrying`
            );
            ok = await fillReactSelectByClick(el, pickValue);
            await new Promise((resolve) => setTimeout(resolve, 350));
            ok = comboboxValueCommitted(el, pickValue) || ok;
          }
        }
      }
    } else {
      console.info(`[Auto Fill][gpt-fill] idx=${idx} text "${label}" -> "${String(value).slice(0, 80)}"`);
      nativeSet(el, value);
      // Ashby: wait for the 500ms GraphQL debounce after each generated textarea so the
      // next field's focus doesn't cancel an in-flight save (ScorePlay 20260814T053828Z).
      if (/(^|\.)ashbyhq\.com$/i.test(location.hostname || "")) {
        await new Promise((resolve) => setTimeout(resolve, 550));
      }
      // Oracle HCM Knockout `textInput` binding: a second focus→input→blur pass helps the
      // observable commit when the first synthetic write was ignored (salary textarea stayed
      // empty in model while canGenerate was true — 20260812T182256Z).
      if (
        /oraclecloud\.com$/i.test(location.hostname || "") &&
        (el.tagName === "TEXTAREA" || el.tagName === "INPUT") &&
        !textInputCommitted(el, value)
      ) {
        try {
          el.focus();
        } catch {
          /* ignore */
        }
        nativeSet(el, value);
        try {
          el.blur();
        } catch {
          /* ignore */
        }
      }
      // Workday: React can still revert after the first pass — wait briefly and rewrite once
      // (abb-wd3…20260813T185959Z salary/notice empty after gpt-fill while UI flashed filled).
      if (
        /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "") &&
        (el.tagName === "TEXTAREA" || el.tagName === "INPUT") &&
        !textInputCommitted(el, value)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        nativeSet(el, value);
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      ok = textInputCommitted(el, value);
    }
    if (ok) count++;
      if (looksLikeComboboxPick(el)) {
        await new Promise((resolve) => setTimeout(resolve, 350));
      }
    } catch (err) {
      // This one field failed - move on to the next rather than losing the whole batch (see
      // the comment above the try block for why). Logged (not swallowed silently) so a repro
      // shows the actual thrown error in DevTools instead of just "opens and closes" with no
      // trace of why - the Greenhouse combobox fallback chain is elaborate enough that guessing
      // which step failed from the symptom alone hasn't been reliable.
      // Stringify message/stack: Save Sample's console capture turns Error objects into "{}".
      console.error(
        `[Auto Fill] failed to fill field ${idx} ("${label}"): ${err && err.message ? err.message : String(err)}`,
        err && err.stack ? err.stack : err
      );
    }
  }
  document.querySelectorAll("[data-af-idx]").forEach((el) => el.removeAttribute("data-af-idx"));
  document.querySelectorAll("[data-af-label]").forEach((el) => el.removeAttribute("data-af-label"));
  // Same Ashby post-fill settle as runAutofillInPage — generated answers also need the
  // blur-triggered GraphQL save to finish before Submit. Re-nativeSet so insertText
  // commits (jobs-ashbyhq-com-20260814T053828Z GPT textareas).
  if (/(^|\.)ashbyhq\.com$/i.test(location.hostname || "")) {
    await new Promise((resolve) => setTimeout(resolve, 550));
    for (const el of document.querySelectorAll("input, textarea")) {
      if (!el || !el.isConnected) continue;
      const t = (el.type || "").toLowerCase();
      if (t && t !== "text" && t !== "email" && t !== "tel" && t !== "search" && t !== "url" && el.tagName !== "TEXTAREA") {
        continue;
      }
      const v = String(el.value || "").trim();
      if (!v) continue;
      if (el.closest && el.closest("lyte-autocomplete")) continue;
      nativeSet(el, v);
      // Serialized for the same reason as the fill pass: each blur saves the whole form
      // render, and overlapping saves lose answers (Snowflake 20260814T081324Z).
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  // Greenhouse remix react-select sometimes needs a beat after programmatic picks before the
  // single-value label reflects in the DOM (confirmed live: GPT second pass reported fills
  // while the visible dropdown still showed "Select...").
  if (/greenhouse\.io$/i.test(location.hostname || "") || document.querySelector(".select-shell.remix-css-b62m3t-container, .select-shell")) {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return { count };
}

// Confirmed live via a MutationObserver trace (after directly ruling out three other theories
// with live diagnostics first - a wrong DOM element target, stuck/wrong browser focus, and a
// fetchProfile-retry-timing correlation): Greenhouse's own React app independently re-renders
// its phone dial-code picker (bare "Country" label, see isPhoneDialCodePicker elsewhere in this
// file) via its OWN deferred scheduler at some point DURING a run, resetting an already-correct
// value to something unrelated. The mutation's own call stack showed genuine React-DOM commit
// internals (scheduler.production.min.js's postMessage-based yielding), not anything this
// extension's own click/keyboard/focus handling directly causes. Every commit to this field
// also triggers Greenhouse's own fetchProfile() call, which 401s for an anonymous applicant -
// the leading theory is that call's own delayed error-handling resets this field as a side
// effect, entirely inside Greenhouse's own app code, which can't be prevented from outside it.
// Rather than try to prevent something outside this extension's control, this outlasts it
// instead - runs once, after every other field on the page has already been processed (see its
// own call site in the autofillBtn handler), waits for any such delayed reset to have already
// happened, then re-verifies and re-fills this ONE field as the very last step of the whole
// run, so nothing later can still knock it over. Uses fillGreenhouseViaReactFiber's own direct-
// react-fiber technique (a short, self-contained duplicate of just the helpers it needs, not the
// full multi-tier DOM-click fallback chain) since the widget is definitely already mounted by
// this point, live-verified as reliable for exactly this kind of re-fill.
// Check-only (no re-fill attempt of its own) - a standalone duplicate of fillGreenhouseViaReactFiber
// tried to re-fill this field directly, but "tier 1 (React fiber direct)" has never once
// succeeded ANYWHERE in this whole file's own live logs, across dozens of fields, on this exact
// page - only real clicks (tier 2, inside fillReactSelectByClick's own tryGreenhouseRemixSelect)
// have ever actually committed a value. A standalone re-implementation using only the fiber
// approach was never going to be reliable - confirmed live: it correctly detected "+374" as
// wrong, attempted the fiber-only re-fill, and the value never changed at all. Rather than
// duplicate tryGreenhouseRemixSelect's own much larger, already-proven click/keyboard/type-to-
// filter fallback chain a second time in a second place, this function ONLY checks and reports -
// see its call site in the autofillBtn handler, which re-runs runAutofillInPage itself (the same,
// already-proven code that filled this field correctly earlier in the run) when this reports
// wasWrong, instead of re-implementing a weaker copy of it here.
async function checkPhoneCountryPickerInPage(profile) {
  if (!profile || !profile.contact || !profile.contact.country) return { checked: false };
  const picker =
    document.querySelector(".phone-input__country [role='combobox']") ||
    document.querySelector("input#country[role='combobox']") ||
    document.querySelector(".select-shell #country");
  if (!picker) return { checked: false };
  function reactSelectDisplayValue(element) {
    const control = element && element.closest && element.closest('[class*="__control"]');
    if (control) {
      const single = control.querySelector('[class*="__single-value"]');
      if (single && single.textContent) return single.textContent.replace(/\s+/g, " ").trim();
      const multi = [...control.querySelectorAll('[class*="__multi-value__label"]')]
        .map((el) => (el.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (multi.length) return multi.join(", ");
    }
    if (element && element.getAttribute && element.getAttribute("role") === "combobox") {
      const own = (element.textContent || "").replace(/\s+/g, " ").trim();
      if (own && !/^(select|choose)(\s+\.{0,3})?$/i.test(own)) {
        const ariaLabel = ((element.getAttribute("aria-label") || "") + "").trim();
        if (!ariaLabel || own.toLowerCase() !== ariaLabel.toLowerCase()) return own;
      }
    }
    return "";
  }
  // Any GENUINELY correct calling code must be a literal PREFIX of the profile's own full phone
  // number (e.g. "+48" is a prefix of "+48694542078"; "+374" is not) - checking that directly
  // verifies the actual value instead of just its shape (a bare "does this look like SOME +NN
  // code" check can't tell a wrong-but-valid-looking code like "+374" apart from a correct one).
  const phoneDigits = String((profile.contact && profile.contact.phone) || "").replace(/[^\d+]/g, "");
  const isCorrectDialCode = (v) => {
    const code = String(v || "").trim();
    if (!/^\+\d{1,4}$/.test(code)) return false;
    if (phoneDigits.startsWith(code)) return true;
    const bare = code.replace(/^\+/, "");
    const digitsOnly = phoneDigits.replace(/^\+/, "");
    return Boolean(bare) && digitsOnly.startsWith(bare);
  };
  // Waits for any delayed reset to have already happened before checking, rather than checking
  // too early and missing one that's still pending. Was 3000ms - shortened now that #106 fixed
  // the actual root cause (unreliable option discovery causing repeated failed retries, which is
  // what created the delayed-reset window in the first place); this wait is now just a cheap
  // safety margin, not load-bearing the way it was before that fix.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const value = reactSelectDisplayValue(picker);
  console.info(`[Auto Fill][phone-watch] final re-check: country picker shows "${value}"`);
  return { checked: true, wasWrong: !isCorrectDialCode(value), value };
}

// Injected into the page — same self-containment constraint as above (aside from relying on
// field-detector.js, loaded first — see the saveSampleBtn handler). Read-only: runs the same
// DETECT+MATCH logic Auto Fill and Learn use (via the shared collectFormFields()/
// labelForElement()/resolveOwnLabel(), not a separately-drifting copy of them) but never
// mutates the page, so it's safe to run on a page you haven't decided to fill yet.
// This used to carry its own duplicated copy of every detection helper, which had quietly
// fallen behind: missing honeypot filtering, the Workday "Select One"/multiSelectContainer
// combobox detection, button-groups (Ashby-style Yes/No pairs never showed up in a captured
// sample at all), shadow-DOM fields, and several label-resolution fixes (fieldset/legend
// priority, aria-labelledby, the Lever ancestor-sibling climb) - meaning a captured sample no
// longer reliably reflected what a real Auto Fill run would actually see. Migrated to the
// shared module for the same reason Auto Fill and Learn already were: one drifting copy fewer.
function captureSampleInPage(profile, qaBank) {
  function normalizeForMatch(text) {
    return (text || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  }

  function wordOverlapScore(a, b) {
    const wordsA = new Set(normalizeForMatch(a).split(" ").filter((w) => w.length > 2));
    const wordsB = new Set(normalizeForMatch(b).split(" ").filter((w) => w.length > 2));
    if (!wordsA.size || !wordsB.size) return 0;
    let overlap = 0;
    for (const w of wordsA) if (wordsB.has(w)) overlap++;
    return overlap / Math.min(wordsA.size, wordsB.size);
  }

  // Picks the most recent job out of profile.experience for "current company"/"headline"
  // lookups below — prefers an entry with no end date or an explicit "Present"/"Current" end
  // date (a genuinely still-ongoing role) over just assuming index 0 is newest, since that
  // ordering isn't guaranteed by the schema itself.
  function currentExperience(p) {
    const exp = p.experience || [];
    return exp.find((e) => !e.end_date || /present|current/i.test(e.end_date)) || exp[0] || null;
  }

  // Kept in sync with runAutofillInPage — Workday Voivodeship / Province candidates.
  function resolveProvinceFillCandidates(p) {
    const c = (p && p.contact) || {};
    const out = [];
    const push = (v) => {
      const t = String(v || "")
        .replace(/\s+/g, " ")
        .trim();
      if (!t || out.some((x) => x.toLowerCase() === t.toLowerCase())) return;
      out.push(t);
    };
    push(c.state);
    const loc = String(c.location || "").trim();
    if (loc && loc.includes(",")) {
      const parts = loc.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) push(parts[1]);
      if (parts.length >= 3) push(parts[parts.length - 2]);
    }
    const city = String(c.city || "").toLowerCase().trim();
    const country = String(c.country || "").toLowerCase().trim();
    if ((/poland|polska/.test(country) || /warsaw|warszawa/.test(city)) && /warsaw|warszawa/.test(city || loc.toLowerCase())) {
      for (const alias of [
        "Mazowieckie",
        "Masovian",
        "Masovia",
        "Mazovia",
        "Masovian Voivodeship",
        "Mazowieckie Voivodeship",
        "woj. mazowieckie",
      ]) {
        push(alias);
      }
    }
    return out;
  }

  const STRUCTURED_PATTERNS = [
    { re: /^(retype\s+)?e-?mail(\s*address)?\s*$/i, get: (p) => p.contact.email },
    // Kept in sync with runAutofillInPage's negative-lookahead version - excludes "Country
    // Phone Code"/"Phone Device Type"/"Phone Extension" from matching as the phone number itself.
    { re: /^(?!.*\b(code|type|extension|device)\b).*\b(phone|telephone|mobile\s*(phone|number)|cell\s*phone)\b/i, get: (p) => p.contact.phone },
    // Only fields whose SUBJECT is a LinkedIn profile/URL — not questions that merely mention
    // LinkedIn as an example source (apaleo GH 20260813T100213Z: "How did you hear… LinkedIn,
    // or other sources" got the profile URL).
    { re: /linkedin\s*(profile|url|link|address)|^(linked\s*in|linkedin)\s*$/i, get: (p) => p.contact.linkedin },
    {
      re: /github\s*(user\s*name|username|handle|profile|url|link)|please (enter|add) your github|^github\s*$/i,
      get: (p, _el, fieldLabel) =>
        (typeof githubValueFromProfile === "function" && githubValueFromProfile(p, fieldLabel)) || null,
    },
    // Must be a field ASKING for a website/portfolio, not a sentence that names one as an
    // example source. Confirmed live apaleo 20260813T124048Z: "How did you hear… (e.g., Apaleo
    // website, WeAreDevelopers, LinkedIn…)" matched /website/ and filled the profile URL.
    // Website ≠ LinkedIn — never fall back to LinkedIn, and never use a website value that
    // is itself a LinkedIn URL (Stefan profile had website=linkedin on Redcare SR).
    {
      re: /^(personal\s+)?website(\s*(url|link))?$|\bpersonal\s+website\b|^(online\s+)?portfolio(\s*(url|link|website))?$/i,
      get: (p) => {
        const w = String((p.contact && p.contact.website) || "").trim();
        if (w && !/linkedin\.com/i.test(w)) return w;
        // No website on the profile: a GitHub profile is the candidate's own public page and
        // the honest answer here — LinkedIn still stays off website fields (finding 132).
        // jobs-ashbyhq-com-20260814T075709Z left "Website URL" in "need your input".
        return (
          (typeof githubValueFromProfile === "function" && githubValueFromProfile(p, "url")) || null
        );
      },
    },
    {
      re: /^links?\b/i,
      get: (p) => [p.contact.linkedin, p.contact.website].filter(Boolean).join(", ") || null,
    },
    // Split out from a single combined "city|location|address" -> location pattern after a
    // real form asked for "Address" and "City" as two separate fields, both of which got
    // filled with the same value ("Warsaw") since both matched the one combined pattern.
    // Order matters here: more specific patterns are checked first, since a broader one
    // (e.g. "location") would otherwise swallow a field a later, narrower pattern should
    // have matched instead.
    { re: /postal\s*code|zip\s*code|\bzip\b|\bpostcode\b|\bpost\s*code\b/i, get: (p) => p.contact.postal_code },
    // "Home Address" / "Address Line 1" — not "Home Address Line 2" (UKG apply-ukg-com-20261201T174339Z
    // left line 1 for GPT and stuffed the street into line 2 via a learned QA).
    {
      re: /^(home\s+)?address(?:\s*line\s*1)?$|^street\b|address\s*line\s*1\b/i,
      get: (p) => p.contact.street_address,
    },
    // Broadened beyond a bare leading "City" after a real Greenhouse form's "Enter your current
    // location city" fell through unmatched - "city" is the LAST word, not the first, in that
    // phrasing, so the anchored-to-start pattern never matched it even though it's asking for
    // exactly the same profile fact.
    { re: /^city\b|\bcity\s*$|^town\b|\btown\s*$/i, get: (p) => p.contact.city },
    // ContactInfo.state was originally left out of structured matching entirely - some "State"
    // questions carry form-specific conditions a profile value can't know about (e.g. "select
    // N/A unless you live in the US or Australia"). Reported live: BambooHR's plain "Province"
    // field (a real text input, no dropdown/cascading logic at all) was left unmatched as a
    // direct result, meaning it either needed manual input or risked an UNGROUNDED AI guess via
    // generation - a worse outcome than just using the real profile value for the common case.
    // Requires the WHOLE (normalized) label to be just "State"/"Province" and nothing else - an
    // earlier version anchored only to the start (`^(state|province)\b`), which a synthetic test
    // caught matching "State (select N/A unless you live in the US or Australia)" too, since
    // that label genuinely starts with "State" - exactly the conditional-wording risk this was
    // supposed to avoid. Requiring the ENTIRE label correctly excludes any trailing qualifier
    // text, falling through to the old safe behavior (QA bank / manual) for those.
    {
      re: /^(state|province|region|county|voivodeship)(\s*\/\s*(state|province|region|county|voivodeship))?\s*$/i,
      // Prefer contact.state; also region from location / Warsaw→Mazowieckie aliases
      // (myhrabc Workday "Voivodeship / Province" stayed Select One — 20261201T191135Z).
      get: (p) => resolveProvinceFillCandidates(p)[0] || null,
    },
    // Excludes "Country Phone Code" - confirmed live, that field starts with "Country" too and,
    // once excluded from the phone pattern above, would otherwise fall through and get filled
    // with "Poland" (the residence country) instead of being left for the dial-code picker.
    { re: /^country\b(?!.*\b(phone|code|dial)\b)/i, get: (p) => p.contact.country },
    { re: /country of residence|current country of residence/i, get: (p) => p.contact.country },
    { re: /what country are you currently based|country you(?:'re| are) currently based in/i, get: (p) => p.contact.country },
    // Country-of-work wording (Ashby et al.) — any "country … work/job/role" ask maps to
    // contact.country, not a city Places query (jobs-ashbyhq-com-20261210T053537Z).
    {
      re: /\bcountry\b.{0,60}\b(work|working|job|role|employ)/i,
      get: (p) => (p.contact && p.contact.country) || null,
    },
    // "Where are you currently based?" (Ashby Pennylane et al.) is usually a COUNTRY list —
    // prefer country over free-text location/city. Confirmed jobs-ashbyhq-com-20260921T175058Z:
    // contact.location/city "Warsaw" burned ~3 min of Places pacing before "Poland" stuck.
    {
      re: /where.*(you|currently).*(located|based)/i,
      get: (p) => (p.contact && (p.contact.country || p.contact.location || p.contact.city)) || null,
    },
    // Broadened beyond a bare leading "Location" after a Recruitee form's "Where are you
    // currently located? (City, country)" fell through to generation and got answered with the
    // candidate's own tech stack instead (a small local model, given a job description that
    // heavily repeats React/TypeScript/etc., producing a wrong, off-topic non-sequitur for a
    // plain personal-info question) - the same "broaden structured coverage so generation is
    // never even reached" fix as the Workday alias above, not a smarter/costlier check on
    // whatever the model happens to generate.
    { re: /^location\b|current(ly)?\s+located/i, get: (p) => p.contact.location },
    // "Given Name(s)"/"Family Name" are Workday's own terms for first/last name - confirmed
    // live, without these aliases neither pattern matched, so the field fell through to Ollama
    // generation, which returned "Polish" (the candidate's nationality, from the QA bank) for
    // "Family Name" instead of the actual surname - a small local model has no way to reliably
    // resolve a vaguely-worded label a plain profile lookup answers correctly and for free.
    // One input asking for both halves wants the whole name: Playrix labels its single name
    // field "Last and first name*", which matched neither the first- nor the last-name pattern,
    // so the applicant was asked for it (playrix-com-20260815T072339Z).
    {
      re: /^(first|last)\s+and\s+(last|first)\s*names?\b|\bname\s*\(\s*(first and last|last and first)\s*\)/i,
      get: (p) => p.contact.name,
    },
    { re: /^first\s*name|^given\s*name|\bname\s*-\s*first\b|^first$/i, get: (p) => (p.contact.name || "").split(" ")[0] || "" },
    { re: /^preferred(\s+first)?\s*name$/i, get: (p) => (p.contact.name || "").split(" ")[0] || "" },
    { re: /^last\s*name|^family\s*name|^surname\b|\bname\s*-\s*last\b|^last$/i, get: (p) => (p.contact.name || "").split(" ").slice(1).join(" ") },
    // Greenhouse Oportun-style: "Please add your Legal Name (first and middle)…" / Legal Last Name /
    // preferred name — none of the anchored first/last patterns match these long labels.
    // Do NOT match Workday's optional "I have a preferred name" checkbox
    // (leidos/palo/entrust/myhrabc/sonoco 20261201T191xxxZ) — that was filled with "Antoni".
    {
      re: /^(?!.*\bi have a preferred name\b).*(?:\blegal\s+name\b|\blegal\s+first\b|\bpreferred\s+(first\s+)?name\b|\bname in use\b)/i,
      get: (p) => {
        const parts = String(p.contact.name || "").trim().split(/\s+/).filter(Boolean);
        if (!parts.length) return null;
        // Legal/preferred "first and middle" → everything except the last token.
        return parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0];
      },
    },
    {
      re: /\blegal\s+last\s*name\b|\bpreferred\s+last\s*name\b|\bpaternal\s+surname\b/i,
      get: (p) => {
        const parts = String(p.contact.name || "").trim().split(/\s+/).filter(Boolean);
        return parts.length ? parts[parts.length - 1] : null;
      },
    },
    // Excludes referral/nomination-context questions - confirmed live, a real Greenhouse form's
    // "Enter the full name of our employee who suggested this job opportunity" (explicitly
    // described as "Only if the job opportunity was suggested to you by one of our employees")
    // was wrongly filled with the APPLICANT'S OWN name via this pattern, since "full name"
    // appears in the sentence regardless of whose name is actually being asked for - a real,
    // actively wrong answer (implying self-referral / corrupting the referrer field), not just
    // a missed field.
    { re: /^(?!.*\b(referr\w*|recommend\w*|suggest\w*|nominat\w*)\b).*\bfull\s*name\b|^name$/i, get: (p) => p.contact.name },
    { re: /^typed\s*signature\b/i, get: (p) => p.contact.name },
    // "Current company" / "Headline" are plain lookups into the most recent experience entry,
    // not something to hand to Ollama — confirmed live, generation answered these with a full
    // sentence ("I am currently working at X where...") when the form wanted just "X", since a
    // free-text prompt has no way to know a field wants one word instead of a paragraph. Direct
    // profile lookup is also instant and free, unlike a generation call.
    {
      re: /current\s*(company|employer)|^employer$/i,
      get: (p) => (currentExperience(p) || {}).company || null,
    },
    {
      re: /headline|current\s*(job\s*)?title|current\s*position/i,
      get: (p) => {
        const e = currentExperience(p);
        return e ? `${e.title} at ${e.company}` : null;
      },
    },
    { re: /^summary\b/i, get: (p) => p.summary || "" },
  ];

  function matchStructuredField(label) {
    const hearAbout =
      (typeof detectCategory === "function" && detectCategory(label) === "hear_about") ||
      /\b(how|where) did you (?:first |initially |originally |ever )?hear\b|\bwhere you found the job\b|\bfound the job posting\b/i.test(label || "");
    for (const { re, get } of STRUCTURED_PATTERNS) {
      if (re.test(label)) {
        const value = get(profile, null, label);
        if (hearAbout && value && (/^https?:\/\//i.test(String(value)) || /linkedin\.com\/in\//i.test(String(value)))) {
          continue;
        }
        if (value) return value;
      }
    }
    return null;
  }

  // A handful of application-boilerplate questions recur on nearly every ATS but with the
  // company's own name filled into an otherwise-identical template — "Have you ever been
  // employed by New Relic?" vs. a generic stored answer for "Have you ever worked at this
  // company before?" share almost no literal words (employed≠worked, New Relic≠company), so
  // plain word-overlap can never bridge them. Matched by category via regex instead, same
  // idea as STRUCTURED_PATTERNS but for QA-bank lookups.
  const CATEGORY_PATTERNS = [
    // Employment-at-this-company only — requires at/for/here/employed-by, NOT "worked with"
    // (tech/tool). Kept in sync with runAutofillInPage's CATEGORY_PATTERNS.
    {
      key: "worked_here_before",
      re: /(?:have you|did you).{0,50}(?:worked\s+(?:at|for|here)\b|been\s+employed\b)|(?:previously|prior).{0,20}(?:employed|worked)\s+(?:at|for|by|here)\b|\bemployed\s+by\b/i,
    },
    { key: "currently_employed_here", re: /(are you )?currently (working|employed)\b/i },
    {
      key: "familiar_with_employer",
      re: /familiar with .{0,80}before (seeing|applying)|heard of (us|this (company|employer)|the company) before/i,
    },
    // "Eligible to work" confirmed live as a real wording variant (Globalization Partners'
    // Greenhouse form: "Are you currently eligible to work in the country where this role is
    // posted without visa sponsorship?") that "authorized to work" alone didn't catch, meaning
    // a saved answer for the same underlying question never got reused via category match.
    // Kept in sync with runAutofillInPage — ABB "legally entitled"; no bare "right to work".
    {
      key: "authorized_to_work",
      re: /authori[sz]ed to work|legally authorised to work|legally entitled to work|\bentitled to work\b|(?:have|do) you.{0,40}right to work|right to work in (?:this|the)/i,
    },
    { key: "eligible_to_work", re: /eligible to work/i },
    { key: "requires_sponsorship", re: /(require|need|will).{0,25}(sponsorship|visa)/i },
    {
      key: "salary_expectations",
      re: /\bsalary\b|\bcompensation\b|\bremuneration\b|\b(?:pay|rate)\b.{0,20}\bexpect|\bmonthly\s*rate\b|\bdesired\s+(?:net|pay)\b|\bexpected\s+(?:pay|salary)\b/i,
    },
    {
      key: "related_to_employee",
      re: /\brelatives?\b|\brelated to anyone\b|\bfamilial\b|\bfamily\b.{0,40}(?:employ|work|at|with|member|\bin\b)|\bknow anyone\b.{0,30}(?:work|employ)|\brelationship\b.{0,40}(?:family|relative|employ|within|at)|personal or familial relationships/i,
    },
    {
      key: "employee_referral",
      re: /been referred|referred (you )?(for|to) (this|the) role|employee (or contractor )?from the company referred|employee referral/i,
    },
    { key: "lived_abroad", re: /have you (ever )?lived in\b|lived in .{0,40}for more than/i },
    {
      key: "notice_period",
      re: /\bnotice period\b|how much notice|notice would you need|when can you start|earliest (start|availability)|\bavailable from\b|\bavailable to start\b|\bstart date\b|^date available$|\bdate available\b/i,
    },
    { key: "b2b_contract", re: /\bb2b\b.*\b(model|contract|arrangement)\b|\bb2b\s+or\s+b2c\b|\bcontract\s*type\b/i },
    { key: "nationality", re: /\bnationality\b/i },
    {
      key: "english_proficiency",
      re: /\benglish\b.*\b(level|proficiency|fluency|language)\b|\bfluency in english\b|\bdo you have english\b/i,
    },
    {
      key: "polish_proficiency",
      re: /\bpolish\b.*\b(level|proficiency|fluency|language)\b|\bproficiency in polish\b/i,
    },
    {
      key: "years_experience",
      re: /\bhow many years\b.*\bexperience\b|\byears of experience\b.*\b(field|role|have)\b/i,
    },
    {
      key: "hear_about",
      // "How did you FIRST hear about SurveyMonkey?" (jobs-ashbyhq-com-20260814T075709Z): the
      // adverb between "you" and "hear" broke the match, so no hear-about handling ran at all
      // and the Ashby source combobox landed in "need your input".
      re: /\b(where|how) did you (?:first|initially|originally|ever)?\s*(hear|find out|learn)\b|\bhow did you (?:find|discover) (?:us|about|this|our)\b|\breferral source\b|\bapplication source\b|\bfirst find out about this (job|role|position)\b/i,
    },
    {
      key: "reasonable_accommodation",
      re: /\baccommodat|reasonable (support|adjustments)\b/i,
    },
    { key: "relocation", re: /\brelocat|willing to (move|relocate)/i },
    { key: "gender", re: /\bgender\b/i },
    { key: "hispanic_latino", re: /\bhispanic\b|\blatino\b/i },
    { key: "veteran_status", re: /veteran self-ident|\bveteran status\b|protected veteran|are you (a |an )?(protected )?veteran\b/i },
    { key: "disability_status", re: /\bdisabilit/i },
    { key: "race_ethnicity", re: /\brace\b|\bethnicity\b/i },
    { key: "skill_experience", re: /\bexperience\s+(?:working\s+)?with\b|\b(?:do you have|have you)\s+(?:professional\s+)?experience\s+with\b|\bexperience\s+(?:owning|including|building|in|using)\b|\bhands-?on experience\b/i },
  ];
  function detectCategory(text) {
    for (const { key, re } of CATEGORY_PATTERNS) {
      if (re.test(text)) return key;
    }
    return null;
  }

  // Same policy as runAutofillInPage — salary/notice never reuse Q&A.
  function isFormSpecificCompField(label) {
    const cat = detectCategory(label);
    return cat === "salary_expectations" || cat === "notice_period";
  }

  function isPlausibleQaComboboxAnswer(label, answer) {
    const a = String(answer || "").trim();
    if (!a) return false;
    // Screen-reader / aria-live chrome accidentally learned as a "Salutation" answer —
    // confirmed live on Zoho Recruit: Auto Fill tried to pick
    // "One or more results available. Press Up or Down Arrow Keys…" as the Salutation value.
    if (/one or more results available|press (up or down|alt \+|enter to select)|resize the selection list/i.test(a)) {
      return false;
    }
    // Zoho "-None-" / generic empty picklist defaults are not answers — confirmed live:
    // optional Current Job Title QA-matched to "-None-" and still opened the dropdown twice.
    if (typeof isGenericSelectPlaceholder === "function" && isGenericSelectPlaceholder(a)) return false;
    if (/^-*\s*none\s*-*$/i.test(a)) return false;
    if (a.length > 120) return false;
    if (/^country\b/i.test(String(label || "").trim()) && /^\+\d{1,4}$/.test(a)) return false;
    const cat = detectCategory(label);
    if (cat === "hear_about" && /^https?:\/\//i.test(a)) return false;
    if (cat === "authorized_to_work" || cat === "requires_sponsorship") {
      if (/^\+\d{1,4}$/.test(a) || /^\d+$/.test(a)) return false;
      // Pinpoint "Right to Work in the UK status" is a visa-status list, not Yes/No.
      // Confirmed live careers-pod-point-com-20260813T152008Z: QA "No" was a learned miss.
      if (/^(yes|no)$/i.test(a) && /right to work/i.test(String(label || ""))) return false;
    }
    if (cat === "nationality" && /^none$/i.test(a)) return false;
    if (cat === "disability_status" && /^\d+$/.test(a)) return false;
    if (
      (cat === "english_proficiency" ||
        cat === "polish_proficiency" ||
        (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label))) &&
      typeof isUiLocaleAnswer === "function" &&
      isUiLocaleAnswer(a)
    ) {
      return false;
    }
    // Place-shaped QA answers are not language levels
    // (apply-workable-com-20261210T053550Z: "English Level" ← "Warsaw, Poland").
    if (
      (cat === "english_proficiency" ||
        cat === "polish_proficiency" ||
        (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label))) &&
      /,\s*[A-Za-z]/.test(a) &&
      !/\b(native|fluent|advanced|intermediate|basic|beginner|proficient|conversational|read|write|speak|level)\b/i.test(
        a
      )
    ) {
      return false;
    }
    // Kept in sync with runAutofillInPage (easyship GH 20260813T094934Z Hispanic ← "Warsaw").
    if (cat === "hispanic_latino" && !/^(yes|no)\b|decline|prefer not|do not (wish|want)|not hispanic|not latino/i.test(a)) {
      return false;
    }
    // Never put a phone number into a non-phone combobox (Yes/No skill questions, etc.).
    if (/^\+?\d[\d\s().-]{6,}$/.test(a) && !/\b(phone|telephone|mobile\s*(phone|number)|cell)\b/i.test(String(label || ""))) {
      return false;
    }
    // Discharge date Month/Day/Year ≠ veteran status answer.
    if (
      /discharge\s+date|militaryDischargeDate/i.test(String(label || "")) &&
      /veteran|not applicable|^n\/?a$/i.test(a) &&
      !/\d{4}|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(a)
    ) {
      return false;
    }
    return true;
  }

  // "what"/"your" recur across nearly every boilerplate application question ("What is your
  // ___?"), so two genuinely unrelated questions phrased that way can share only these two
  // words and still clear the overlap bar below purely from sentence-template overlap, not
  // actual meaning - confirmed live, "What is your current location?" and "What is your salary
  // expectation...?" both got silently filled with a saved "What is your preferred messenger?
  // Please provide your ID/name" answer this way. Excluded explicitly since neither is filtered
  // by length alone (both 4 chars).
  const MATCH_QA_STOPWORDS = new Set(["what", "your"]);
  function matchQaBank(label, element) {
    if (isFormSpecificCompField(label)) return null;
    const normLabel = normalizeForMatch(label);
    if (normLabel === "country" && element && element.closest && element.closest(".phone-input__country")) {
      return null;
    }
    const labelWords = new Set(normLabel.split(" ").filter((w) => w.length > 2 && !MATCH_QA_STOPWORDS.has(w)));
    const labelCategory = detectCategory(label);
    let best = null;
    let bestScore = 0;
    for (const entry of qaBank) {
      // Never reuse salary/notice bank entries even if another label somehow category-matched.
      if (isFormSpecificCompField(entry.question)) continue;
      if (
        typeof isUiLocaleAnswer === "function" &&
        isUiLocaleAnswer(entry.answer) &&
        (labelCategory === "english_proficiency" ||
          labelCategory === "polish_proficiency" ||
          (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label)))
      ) {
        continue;
      }
      const normQuestion = normalizeForMatch(entry.question);
      // Exact match (after normalizing) always wins outright — this is what makes a
      // legitimately short label like "Country" matchable against a QA-bank entry also
      // titled "Country", without opening the door to it matching any longer question that
      // merely happens to mention the word "country" once (see the general path below).
      if (normLabel && normLabel === normQuestion) return entry;
      // Same recurring boilerplate category, even though the literal wording differs
      // (a different company name filled into the same underlying question).
      // skill_experience is skill-specific — never reuse across different tools/domains
      // (Cloudbeds GH 20260813T085822Z: "Experience with payment processing…" reused a saved
      // "5+ years, including complex production applications" from another skill question and
      // burned failed Yes/No tiers). Fall through to word-overlap instead.
      if (
        labelCategory &&
        labelCategory !== "skill_experience" &&
        detectCategory(entry.question) === labelCategory
      ) {
        return entry;
      }
      const qWords = new Set(normQuestion.split(" ").filter((w) => w.length > 2 && !MATCH_QA_STOPWORDS.has(w)));
      if (!labelWords.size || !qWords.size) continue;
      let overlap = 0;
      for (const w of labelWords) if (qWords.has(w)) overlap++;
      const score = overlap / Math.min(labelWords.size, qWords.size);
      // A ratio/count bar alone isn't enough: two DIFFERENT specific instances of the same
      // boilerplate template ("What's your proficiency level in X?", "...seniority level
      // associated with X?") share every significant word except X and still clear a high
      // ratio, since X is the only thing that ever differs - confirmed live, a saved "English
      // proficiency: Advanced" answer would otherwise get reused for a separate "Polish
      // proficiency" question on the same form (overlap=2, score=0.67), and a saved "Java and
      // Spring Boot" seniority answer for a separate "AWS" seniority question (overlap=5,
      // score=0.83) - both would misrepresent real skills/language claims to an employer.
      // Requiring the combined vocabulary to differ by at most one word closes that gap.
      const unionSize = new Set([...labelWords, ...qWords]).size;
      // Require at least 2 shared significant words — a single shared word is too easy to
      // hit by coincidence (e.g. "country" alone matching an unrelated visa question).
      if (overlap >= 2 && score >= 0.5 && unionSize - overlap <= 1 && score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    return best;
  }

  // Kept in sync with runAutofillInPage's CONSENT_RE — a legal-consent question ("I agree to
  // the Privacy Policy") should never report as auto-fillable from a QA-bank answer, since
  // real autofill won't apply one here either (each consent is a fresh per-document action).
  // "Do you agree to share your CV (without personal data) with our clients..." - a real,
  // per-company data-sharing consent question - only matched "i agree" before, missing this
  // equally common second-person phrasing of the exact same kind of consent decision.
  const CONSENT_RE =
    /\b(i|you) agree\b|\bi accept\b|\bconsent\b|privacy polic|privacy notice|you declare that you have read|terms (and|&)? ?conditions|terms of service|share your (cv|resume|data|information)|\b(i hereby )?certify\b|\btrue and accurate\b/i;
  function isConsentField(label) {
    return CONSENT_RE.test(label);
  }

  const fields = [];

  const { groups, singles, loneCheckboxes } = collectFormFields();

  for (const group of groups) {
    const qaMatch = !isConsentField(group.label) && matchQaBank(group.label);
    fields.push({
      label: `${group.label} (options: ${group.options.map((o) => o.optionLabel).join(", ")})`,
      type: group.kind,
      source: qaMatch ? "learned" : "unmatched",
      value: qaMatch ? qaMatch.answer : null,
    });
  }

  for (const { element, host } of singles) {
    const label = labelForElement(element, host);
    // Kept in sync with runAutofillInPage - structured matching needs the field's own label,
    // not the group-prefixed one (see the matching comment there for the Workday repro).
    const ownLabel = normalizeLabel(resolveOwnLabel(element, host));
    const structuredValue = matchStructuredField(ownLabel);
    if (structuredValue) {
      fields.push({ label, type: element.type || element.tagName.toLowerCase(), source: "profile", value: String(structuredValue) });
      continue;
    }
    const qaMatch = !isConsentField(label) && matchQaBank(label);
    if (qaMatch) {
      fields.push({ label, type: element.type || element.tagName.toLowerCase(), source: "learned", value: qaMatch.answer });
      continue;
    }
    fields.push({ label, type: element.type || element.tagName.toLowerCase(), source: "unmatched", value: null });
  }

  // Ungrouped single checkboxes (no shared `name`) — mirrors runAutofillInPage's own lone-
  // checkbox handling, previously missing here entirely (a Save Sample capture just silently
  // dropped these instead of reporting them as unmatched like every other field type).
  for (const { element, host } of loneCheckboxes) {
    const label = labelForElement(element, host);
    const qaMatch = !isConsentField(label) && matchQaBank(label);
    fields.push({
      label,
      type: element.type,
      source: qaMatch ? "learned" : "unmatched",
      value: qaMatch ? qaMatch.answer : null,
    });
  }

  // Pierces open shadow roots so Save Sample includes SmartRecruiters suggestion rows (and
  // other design-system widgets) that live only inside `<spl-*>` hosts — plain outerHTML
  // cannot see them (confirmed: jobs-smartrecruiters-com-20260804T081827Z with Bucharest
  // suggestions open still serialized an empty `<spl-autocomplete>`).
  function serializeWithOpenShadow(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || "";
    }
    if (node.nodeType === Node.COMMENT_NODE) {
      return `<!--${node.data || ""}-->`;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript") {
      return node.outerHTML || "";
    }
    let attrs = "";
    for (const a of node.attributes || []) {
      attrs += ` ${a.name}="${String(a.value).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
    }
    if (node instanceof HTMLTemplateElement) {
      return `<template${attrs}>${serializeWithOpenShadow(node.content)}</template>`;
    }
    let inner = "";
    if (node.shadowRoot) {
      inner += `<template shadowrootmode="open">`;
      for (const child of node.shadowRoot.childNodes) inner += serializeWithOpenShadow(child);
      inner += `</template>`;
    }
    for (const child of node.childNodes) inner += serializeWithOpenShadow(child);
    const voidish = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(tag);
    if (voidish && !node.shadowRoot && !node.childNodes.length) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }

  const href = location.href || "";
  const junkFrame =
    /^about:/i.test(href) ||
    /google\.com\/recaptcha|recaptcha\/(?:api2|enterprise)|hcaptcha\.com|challenges\.cloudflare\.com/i.test(href);
  return {
    url: location.href,
    html: serializeWithOpenShadow(document.documentElement),
    fields,
    console_log:
      junkFrame
        ? ""
        : typeof window.getAutoFillConsoleLog === "function"
          ? window.getAutoFillConsoleLog()
          : "",
  };
}

// Injected into the page — same self-containment constraint as above. Keep the DETECT
// logic (normalizeLabel/resolveOwnLabel/group detection/isVisible) in sync with
// runAutofillInPage's if you change either.
function runLearnInPage() {
  const href = location.href || "";
  if (
    !href ||
    /^about:/i.test(href) ||
    /google\.com\/recaptcha|recaptcha\/(?:api2|enterprise)|hcaptcha\.com|challenges\.cloudflare\.com/i.test(href)
  ) {
    return [];
  }
  // Label resolution, visibility checks, honeypot/combobox detection, and group/native/shadow
  // field collection all come from field-detector.js, injected into this page before this
  // function runs (see the learnBtn handler) - the exact same collectFormFields() Auto Fill
  // uses, so a field Auto Fill finds/fills is a field Learn can also see and capture, with the
  // same label. Only the read-the-current-value logic below is still local to this function.

  // A react-select-style combobox's own <input> is just its search/filter box — after a real
  // selection, its .value goes back to empty; the actually-chosen text lives in a separate
  // sibling display element (e.g. "select__single-value") instead. Reading element.value
  // directly (as every other field type correctly does) silently learns nothing for these —
  // confirmed live: manually picking "N/A"/answering the consent question, then clicking
  // Learn, saved no Q&A entry for any of them, because there was never really a ".value" to
  // read in the first place.
  function getComboboxValue(element) {
    const controlEl = element.closest('[class*="__control"]') || element.parentElement;
    const prefixMatch = controlEl && controlEl.className && controlEl.className.match(/(\S+)__control\b/);
    const prefix = prefixMatch ? prefixMatch[1] : null;
    const scope = controlEl || element.parentElement || document;
    if (prefix) {
      const single = scope.querySelector(`[class*="${prefix}__single-value"]`);
      if (single && cleanedText(single)) return cleanedText(single);
      const multi = [...scope.querySelectorAll(`[class*="${prefix}__multi-value"]`)]
        .map((el) => cleanedText(el))
        .filter(Boolean);
      if (multi.length) return multi.join(", ");
    }
    // Some custom comboboxes (e.g. a bare <div role="combobox">, confirmed live on an Angular
    // CDK-based ATS's "Country" field with no real underlying <input> or "__control" wrapper
    // at all) have no separate display element — the trigger's own text IS the currently
    // selected value, updated in place once a choice is made. Checked before the broader
    // sibling search below, which walks the whole parent subtree and could otherwise match
    // unrelated page content when there's no real "__control" ancestor to scope it to.
    if (!prefix && element.tagName !== "INPUT" && element.tagName !== "SELECT") {
      const ownText = cleanedText(element);
      if (ownText && !/^select(\.\.\.)?$|^choose\b/i.test(ownText)) return ownText;
    }
    // Generic fallback: any other leaf text sibling in the control that isn't the input
    // itself and isn't just the placeholder ("Select...").
    if (controlEl) {
      const candidate = [...controlEl.querySelectorAll("div, span")].find((el) => {
        if (el === element || el.contains(element) || el.children.length > 0) return false;
        const text = cleanedText(el);
        return text && text.toLowerCase() !== "select...";
      });
      if (candidate) return cleanedText(candidate);
    }
    return element.value || "";
  }

  const learned = [];
  const { groups, singles, loneCheckboxes } = collectFormFields();

  // Radio/checkbox/button groups: one Q/A pair for the whole group ("English level: B2"), not
  // one mis-scoped pair per option ("B2: Yes"). For a checkbox-group (multi-select) every
  // checked option is joined; for a radio-group/button-group there's at most one.
  for (const group of groups) {
    let chosen;
    if (group.kind === "button-group") {
      // Ashby-style button pairs — best-effort: relies on the site marking the chosen button
      // (aria-pressed, or a common "selected/active" class), since a plain click leaves no
      // other DOM trace of which one was picked.
      const selected = group.options.find(
        ({ element }) => element.getAttribute("aria-pressed") === "true" || /\b(selected|active|is-selected|is-active)\b/.test(element.className)
      );
      chosen = selected ? [selected.optionLabel] : [];
    } else {
      chosen = group.options
        .filter(
          ({ element }) =>
            element.checked ||
            element.getAttribute?.("checked") === "true" ||
            element.getAttribute?.("aria-checked") === "true"
        )
        .map(({ optionLabel }) => optionLabel);
    }
    if (chosen.length) {
      if (
        /\bsalary\b|\bcompensation\b|\bremuneration\b|\bnotice period\b|\bavailable from\b|when can you start/i.test(
          group.label || ""
        )
      ) {
        continue;
      }
      learned.push({ question: group.label, answer: chosen.join(", ") });
    }
  }

  for (const { element, host } of singles) {
    const isCombobox = looksLikeComboboxPick(element);
    // A react-select-style combobox's own search <input> is frequently near-zero-width once
    // closed with a value already picked and nothing being actively typed - many
    // implementations auto-size it to the currently-typed text via a CSS grid/data-value sizing
    // trick, so with no text it collapses toward 0px even though the actual selected value is
    // genuinely visible via a separate sibling display element ("select__single-value").
    // Checking the surrounding control container's own box instead of the input's own,
    // possibly-collapsed one - confirmed live: manually picking "None"/"Advanced" from two
    // language-proficiency dropdowns, then running Learn, silently captured neither, because
    // isVisible(element) on the bare <input> reported false right after the pick.
    const visibilityTarget = isCombobox ? element.closest('[class*="__control"]') || element : element;
    if (!isVisible(visibilityTarget)) continue;
    let value;
    if (element.tagName === "SELECT") {
      // A <select> nobody has touched yet still reports its first/placeholder <option> as
      // "selected" (that's just how the native element works) - confirmed live across three
      // different fixtures ("Please select", "Select an option...", "Select Years of
      // Experience"), all learned as if they were real chosen answers. Nearly every such
      // placeholder option has an empty value="" (that's specifically why forms use it - so
      // native required-field validation fails until something real is picked), so excluding
      // empty-value options is a reliable "was anything actually chosen" signal.
      const selected = [...element.selectedOptions].filter((o) => o.value !== "").map((o) => cleanedText(o)).filter(Boolean);
      if (!selected.length) continue;
      value = selected.join(", ");
    } else if (isCombobox) {
      value = getComboboxValue(element);
    } else {
      value = element.value;
    }
    const label = labelForElement(element, host);
    if (label && value && String(value).trim()) {
      // Never Learn salary/notice/available-from — those must stay form-specific via GPT.
      const cat = typeof detectCategory === "function" ? detectCategory(label) : null;
      if (cat === "salary_expectations" || cat === "notice_period") continue;
      if (
        typeof isUiLocaleAnswer === "function" &&
        isUiLocaleAnswer(value) &&
        (cat === "english_proficiency" ||
          cat === "polish_proficiency" ||
          (typeof looksLikeLanguageProficiencyLabel === "function" && looksLikeLanguageProficiencyLabel(label)))
      ) {
        continue;
      }
      if (
        /\bsalary\b|\bcompensation\b|\bremuneration\b|\bnotice period\b|\bavailable from\b|when can you start/i.test(
          label
        )
      ) {
        continue;
      }
      learned.push({ question: label, answer: String(value).trim() });
    }
  }

  for (const { element } of loneCheckboxes) {
    if (!isVisible(element) || !element.checked) continue;
    const label = labelForElement(element, element);
    const value = element.value && element.value !== "on" ? element.value : "Yes";
    if (label) learned.push({ question: label, answer: value });
  }

  return learned;
}

// "what"/"your" recur across nearly every boilerplate application question ("What is your
// ___?"), inflating overlap between genuinely distinct questions - confirmed live, this exact
// gap merged "What is your Ukrainian proficiency level?" and "...English proficiency level?"
// into a single saved QA-bank entry (score 0.8, min word count 5, all from "what"+"your"+
// "proficiency"+"level"), with the second answer silently overwriting the first under the
// wrong question's title. Same fix already applied to matchQaBank/isPlausibleQaMatch.
const WORD_OVERLAP_STOPWORDS = new Set(["what", "your"]);
function wordOverlapScoreSimple(a, b) {
  const norm = (t) => (t || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const wordsA = new Set(norm(a).split(" ").filter((w) => w.length > 2 && !WORD_OVERLAP_STOPWORDS.has(w)));
  const wordsB = new Set(norm(b).split(" ").filter((w) => w.length > 2 && !WORD_OVERLAP_STOPWORDS.has(w)));
  if (!wordsA.size || !wordsB.size) return 0;
  let overlap = 0;
  for (const w of wordsA) if (wordsB.has(w)) overlap++;
  return overlap / Math.min(wordsA.size, wordsB.size);
}

// Same category-boilerplate patterns as runAutofillInPage's own detectCategory — duplicated
// here since this runs in the side panel's own module scope, not the injected page script, so
// it can't share that closure directly. Kept in sync manually if either changes.
const MATCH_CATEGORY_PATTERNS = [
  {
    key: "worked_here_before",
    re: /(?:have you|did you).{0,50}(?:worked\s+(?:at|for|here)\b|been\s+employed\b)|(?:previously|prior).{0,20}(?:employed|worked)\s+(?:at|for|by|here)\b|\bemployed\s+by\b/i,
  },
  { key: "currently_employed_here", re: /(are you )?currently (working|employed)\b/i },
  {
    key: "familiar_with_employer",
    re: /familiar with .{0,80}before (seeing|applying)|heard of (us|this (company|employer)|the company) before/i,
  },
  // Kept in sync with runAutofillInPage's own CATEGORY_PATTERNS - "eligible to work" confirmed
  // live as a real wording variant (Globalization Partners' Greenhouse form) alongside
  // "authorized to work". ABB "legally entitled"; no bare "right to work" (status picklist).
  {
    key: "authorized_to_work",
    re: /authori[sz]ed to work|legally authorised to work|legally entitled to work|\bentitled to work\b|(?:have|do) you.{0,40}right to work|right to work in (?:this|the)/i,
  },
  { key: "eligible_to_work", re: /eligible to work/i },
  { key: "requires_sponsorship", re: /(require|need|will).{0,25}(sponsorship|visa)/i },
  {
    key: "salary_expectations",
    re: /\bsalary\b|\bcompensation\b|\bremuneration\b|\b(?:pay|rate)\b.{0,20}\bexpect|\bmonthly\s*rate\b|\bdesired\s+(?:net|pay)\b|\bexpected\s+(?:pay|salary)\b/i,
  },
  {
    key: "related_to_employee",
    re: /\brelatives?\b|\brelated to anyone\b|\bfamilial\b|\bfamily\b.{0,40}(?:employ|work|at|with|member|\bin\b)|\bknow anyone\b.{0,30}(?:work|employ)|\brelationship\b.{0,40}(?:family|relative|employ|within|at)|personal or familial relationships/i,
  },
  {
    key: "employee_referral",
    re: /been referred|referred (you )?(for|to) (this|the) role|employee (or contractor )?from the company referred|employee referral/i,
  },
  { key: "lived_abroad", re: /have you (ever )?lived in\b|lived in .{0,40}for more than/i },
  {
    key: "notice_period",
    re: /\bnotice period\b|how much notice|notice would you need|when can you start|earliest (start|availability)|\bavailable from\b|\bavailable to start\b|\bstart date\b|^date available$|\bdate available\b/i,
  },
  { key: "b2b_contract", re: /\bb2b\b.*\b(model|contract|arrangement)\b|\bb2b\s+or\s+b2c\b|\bcontract\s*type\b/i },
  { key: "nationality", re: /\bnationality\b/i },
  {
    key: "english_proficiency",
    re: /\benglish\b.*\b(level|proficiency|fluency|language)\b|\bfluency in english\b|\bdo you have english\b/i,
  },
  {
    key: "polish_proficiency",
    re: /\bpolish\b.*\b(level|proficiency|fluency|language)\b|\bproficiency in polish\b/i,
  },
  {
    key: "years_experience",
    re: /\bhow many years\b.*\bexperience\b|\byears of experience\b.*\b(field|role|have)\b/i,
  },
  {
    key: "hear_about",
    // "How did you FIRST hear about SurveyMonkey?" (jobs-ashbyhq-com-20260814T075709Z): the
    // adverb between "you" and "hear" broke the match, so no hear-about handling ran at all
    // and the Ashby source combobox landed in "need your input".
    re: /\b(where|how) did you (?:first|initially|originally|ever)?\s*(hear|find out|learn)\b|\bhow did you (?:find|discover) (?:us|about|this|our)\b|\breferral source\b|\bapplication source\b|\bfirst find out about this (job|role|position)\b/i,
  },
  {
    key: "reasonable_accommodation",
    re: /\baccommodat|reasonable (support|adjustments)\b/i,
  },
  { key: "relocation", re: /\brelocat|willing to (move|relocate)/i },
  { key: "gender", re: /\bgender\b/i },
  { key: "hispanic_latino", re: /\bhispanic\b|\blatino\b/i },
  { key: "veteran_status", re: /veteran self-ident|\bveteran status\b|protected veteran|are you (a |an )?(protected )?veteran\b/i },
  { key: "disability_status", re: /\bdisabilit/i },
  { key: "race_ethnicity", re: /\brace\b|\bethnicity\b/i },
  { key: "skill_experience", re: /\bexperience\s+(?:working\s+)?with\b|\b(?:do you have|have you)\s+(?:professional\s+)?experience\s+with\b|\bexperience\s+(?:owning|including|building|in|using)\b|\bhands-?on experience\b/i },
];
function detectMatchCategory(text) {
  for (const { key, re } of MATCH_CATEGORY_PATTERNS) {
    if (re.test(text)) return key;
  }
  return null;
}

function isUiLocaleAnswer(answer) {
  const a = String(answer || "")
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!a) return false;
  return /^english(\s*[-_/]?\s*(us|uk|gb|au|united states|united kingdom|america))?(\s*\(\s*english[^)]*\s*\))?$/i.test(
    a
  );
}

function looksLikeLanguageProficiencyLabel(label) {
  const t = String(label || "");
  return (
    /\benglish\b.*\b(level|proficiency|fluency|language|conversation)\b|\bfluency in english\b|\bdo you have english\b/i.test(
      t
    ) ||
    /\bpolish\b.*\b(level|proficiency|fluency|language)\b|\bproficiency in polish\b/i.test(t) ||
    /\b(conversation|proficiency|fluency|language)\s*level\b/i.test(t)
  );
}

function isFormSpecificCompQuestion(text) {
  const cat = detectMatchCategory(text);
  return cat === "salary_expectations" || cat === "notice_period";
}

// Defense in depth: even if companion still serves stale salary/notice seeds, never hand
// them to Auto Fill / GPT matching. Also drop UI-locale strings learned as English level.
function filterQaBankForAutofill(qaBank) {
  return (qaBank || []).filter((e) => {
    if (isFormSpecificCompQuestion(e.question)) return false;
    if (looksLikeLanguageProficiencyLabel(e.question) && isUiLocaleAnswer(e.answer)) return false;
    return true;
  });
}

// Same matcher as runAutofillInPage's matchQaBank — duplicated here because that function lives
// inside the injected page script closure. Used for gpt-auto's second-pass QA match before GPT.
const MATCH_QA_BANK_STOPWORDS = new Set(["what", "your"]);
function matchQaBankEntry(label, qaBank) {
  if (isFormSpecificCompQuestion(label)) return null;
  const norm = (t) => (t || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const normLabel = norm(label);
  const labelWords = new Set(normLabel.split(" ").filter((w) => w.length > 2 && !MATCH_QA_BANK_STOPWORDS.has(w)));
  const labelCategory = detectMatchCategory(label);
  let best = null;
  let bestScore = 0;
  for (const entry of qaBank || []) {
    if (isFormSpecificCompQuestion(entry.question)) continue;
    if (looksLikeLanguageProficiencyLabel(label) && isUiLocaleAnswer(entry.answer)) continue;
    const normQuestion = norm(entry.question);
    if (normLabel && normLabel === normQuestion) return entry;
    if (labelCategory && detectMatchCategory(entry.question) === labelCategory) return entry;
    const qWords = new Set(normQuestion.split(" ").filter((w) => w.length > 2 && !MATCH_QA_BANK_STOPWORDS.has(w)));
    if (!labelWords.size || !qWords.size) continue;
    let overlap = 0;
    for (const w of labelWords) if (qWords.has(w)) overlap++;
    const score = overlap / Math.min(labelWords.size, qWords.size);
    const unionSize = new Set([...labelWords, ...qWords]).size;
    if (overlap >= 2 && score >= 0.5 && unionSize - overlap <= 1 && score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

// Sanity-checks an AI-suggested QA-bank match before trusting it — confirmed live, a small
// local model reproducibly matched semantically unrelated questions to the wrong saved answer
// (e.g. "What is your notice period?" -> a saved "Are you a veteran?" answer; "current location
// and right to work status" -> a saved "No"), a failure mode "matched: true" alone gives no way
// to catch, since the server only used to return the answer text, not what it was matched
// against. A category match (the same curated, known-safe boilerplate categories used
// elsewhere) is trusted regardless of literal wording overlap, since bridging exactly that gap
// — different company names, "employed" vs "worked" — is the whole reason AI matching exists.
// Anything else needs at least 2 shared significant words and a real overlap ratio, the same
// threshold the plain-text QA-bank match tier already uses.
// "what"/"your" recur across totally unrelated application-boilerplate questions, since nearly
// every one of these is phrased "What is your ___?" - length alone doesn't filter them out (both
// 4 chars), so two genuinely unrelated "What is your X?" / "What is your Y?" questions can share
// only these two words and still clear the >=2-words/>=0.5-ratio bar below purely from sentence-
// template overlap, not actual meaning. Confirmed live: "What is your current location?" scored
// a false-positive match (overlap=2, score=0.5, right at the threshold) against a saved "What is
// your preferred messenger? Please provide your ID/name" answer this way, and the same gap put
// "salary expectation"/"Ukrainian proficiency"/"English proficiency" on the same form close to
// (though not quite over) the same bar too. Kept to just these two, confirmed-necessary words -
// a broader stopword list (tried "about"/"this"/"please"/...) started rejecting genuine
// paraphrase matches instead (e.g. "how did you hear about us" vs "...about this position").
const QA_MATCH_STOPWORDS = new Set(["what", "your"]);

function isPlausibleQaMatch(newQuestion, matchedQuestion) {
  if (!matchedQuestion) return false;
  // Salary/notice must never reuse bank answers — even if categories would otherwise match.
  if (isFormSpecificCompQuestion(newQuestion) || isFormSpecificCompQuestion(matchedQuestion)) {
    return false;
  }
  // Oracle/OFCCP discharge date parts must not match the veteran-status question.
  if (
    /discharge\s+date|militaryDischargeDate/i.test(String(newQuestion || "")) &&
    /veteran self-ident|\bveteran status\b|protected veteran/i.test(String(matchedQuestion || ""))
  ) {
    return false;
  }
  const newCategory = detectMatchCategory(newQuestion);
  // skill_experience is skill-specific — category alone must not equate different tools
  // (same Cloudbeds GH failure mode as matchQaBank's category short-circuit).
  if (
    newCategory &&
    newCategory !== "skill_experience" &&
    newCategory === detectMatchCategory(matchedQuestion)
  ) {
    return true;
  }
  const norm = (t) => (t || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  // Length > 3 here, not > 2 like the codebase's other word-overlap helpers — short filler
  // words ("are", "you") sitting at exactly the length-3 boundary coincidentally overlapped
  // between two completely unrelated questions in testing ("which areas ARE YOU strongest in"
  // vs "are you a veteran" shared only "are"/"you", yet cleared the >=2/>=0.5 bar). This
  // function's whole job is telling a genuinely-related pairing apart from a coincidental one,
  // so it needs a stricter content-word filter than the "does this look roughly similar"
  // threshold used elsewhere.
  const wordsA = new Set(norm(newQuestion).split(" ").filter((w) => w.length > 3 && !QA_MATCH_STOPWORDS.has(w)));
  const wordsB = new Set(norm(matchedQuestion).split(" ").filter((w) => w.length > 3 && !QA_MATCH_STOPWORDS.has(w)));
  if (!wordsA.size || !wordsB.size) return false;
  let overlap = 0;
  for (const w of wordsA) if (wordsB.has(w)) overlap++;
  const score = overlap / Math.min(wordsA.size, wordsB.size);
  // A ratio/count bar alone isn't enough: two DIFFERENT specific instances of the same
  // boilerplate template ("What's your proficiency level in X?") share every significant word
  // except X and still clear a high ratio, since X is the only thing that ever differs -
  // confirmed live, a saved "English proficiency: Advanced" answer would otherwise get reused
  // for a separate "Polish proficiency" question on the same form (overlap=2, score=0.67),
  // misrepresenting a real language claim to an employer. Requiring the combined vocabulary to
  // differ by at most one word closes that gap - kept in sync with matchQaBank's own version.
  const unionSize = new Set([...wordsA, ...wordsB]).size;
  return overlap >= 2 && score >= 0.5 && unionSize - overlap <= 1;
}

// A shared-ratio bar alone isn't enough to call two questions "the same" - two DIFFERENT
// specific instances of the same boilerplate template ("What is your X proficiency level?") can
// share every significant word except X and still clear a high ratio, since X is the only thing
// that ever differs. Confirmed live: "What is your Ukrainian proficiency level?" and "...English
// proficiency level?" scored 0.8 (3 significant words each, only the language name differs) and
// got silently merged into one entry, with the English answer overwriting the Ukrainian one
// under the Ukrainian question's title - the exact kind of bug this function exists to avoid,
// just triggered by two genuinely different questions instead of one reworded. Requiring the
// combined vocabulary to differ by at most one word closes that gap without losing the ability
// to recognize a bare "Location" and a fuller "What is your current location?" as the same
// question (only "current" differs there).
function isNearDuplicateQuestion(a, b) {
  if (wordOverlapScoreSimple(a, b) < 0.6) return false;
  const norm = (t) => (t || "").toLowerCase().replace(/[^\w\s]/g, " ").replace(/\s+/g, " ").trim();
  const wordsA = new Set(norm(a).split(" ").filter((w) => w.length > 2 && !WORD_OVERLAP_STOPWORDS.has(w)));
  const wordsB = new Set(norm(b).split(" ").filter((w) => w.length > 2 && !WORD_OVERLAP_STOPWORDS.has(w)));
  const union = new Set([...wordsA, ...wordsB]);
  let overlap = 0;
  for (const w of wordsA) if (wordsB.has(w)) overlap++;
  return union.size - overlap <= 1;
}

function mergeQaEntries(existing, newPairs) {
  const merged = existing.filter((e) => !isFormSpecificCompQuestion(e.question));
  for (const pair of newPairs) {
    if (isFormSpecificCompQuestion(pair.question)) continue;
    const matchIndex = merged.findIndex((e) => isNearDuplicateQuestion(e.question, pair.question));
    if (matchIndex === -1) {
      merged.push(pair);
    } else if (merged[matchIndex].answer !== pair.answer) {
      // Update in place instead of silently skipping — confirmed live: a user who corrects a
      // wrong/outdated saved answer on the page and clicks Learn again expects the fix to
      // actually take. The old behavior treated "similar-worded question already exists" as a
      // reason to discard the new answer entirely, which meant a stale or wrong saved answer
      // could never actually be corrected via Learn — only worked around by editing the Q&A
      // tab directly.
      merged[matchIndex] = { ...merged[matchIndex], answer: pair.answer };
    }
  }
  return merged;
}

async function scrapeCurrentTab() {
  const tab = await getPanelTab();
  if (!tab?.id) return;
  el("jobUrl").value = tab.url || "";
  try {
    // allFrames because many career pages embed the actual posting via a cross-origin
    // <iframe> (Greenhouse, Lever, etc.) — the top frame is often just an empty wrapper.
    const injections = await executeInTab(tab.id, { func: extractPageInfo }, { applicationOnly: true });
    const valid = injections.filter((i) => i.result);
    if (!valid.length) {
      el("generateResult").textContent = "Extract failed: no result came back from the page.";
      return;
    }
    // Prefer the top frame for company/URL (it reflects the page you're actually on),
    // but use whichever frame found the most substantial job description text —
    // that's usually the embedded iframe, not the wrapper page.
    const topFrame = valid.find((i) => i.frameId === 0) || valid[0];
    const bestContent = valid.reduce((a, b) => (b.result.jobDescription.length > a.result.jobDescription.length ? b : a));

    el("jobDescription").value = bestContent.result.jobDescription || "";
    // Keep the browser tab URL set above — do not replace with a frame/canonical
    // extract that can shorten or rewrite what the user is actually on.
    el("jobUrl").value = tab.url || "";
    if (topFrame.result.company || bestContent.result.company) {
      el("company").value = topFrame.result.company || bestContent.result.company;
    }
    if (el("jobTitle")) {
      // Prefer the title from the same frame as the winning JD (usually the ATS iframe), not
      // the careers-shell top frame ("International Openings" on Precisely). Still skip
      // browser-sunset banners (SmartRecruiters IE11 overlay).
      const badTitle = (t) =>
        !t ||
        /internet explorer|no longer supported|browser.+(not|no longer)\s+supported/i.test(t) ||
        /^(apply( now)?|application( submitted)?|new application|careers?|career center|job application|job openings?|open positions?|all open positions?|all openings?|open roles?|international openings?|current openings?|.+\bopenings?)$/i.test(
          t
        ) ||
        /^(summary|overview|about (the|this) (role|job|position)|what you[''\u2019]?(ll| will) do|what we[''\u2019]?(re| are) looking for|requirements|qualifications|responsibilities|key responsibilities)$/i.test(
          (t || "").replace(/[\u2018\u2019]/g, "'")
        );
      const titleCandidates = [
        bestContent.result.jobTitle,
        topFrame.result.jobTitle,
        ...valid.map((i) => i.result && i.result.jobTitle),
      ];
      const pickedTitle = titleCandidates.find((t) => !badTitle(t)) || "";
      if (pickedTitle) el("jobTitle").value = pickedTitle;
    }
    el("generateResult").textContent = "";
    // Not awaited - the job description is already populated and useful on its own; the facts
    // fill in a moment later rather than delaying "Extract from page" on a second network call.
    loadJobFacts(bestContent.result.jobDescription || "", bestContent.result.structuredLocation || "");
    updateJobContextPreview();
  } catch (err) {
    // Some pages (chrome://, the Web Store, etc.) block script injection entirely.
    el("generateResult").textContent = `Extract failed: ${err.message}`;
  }
}

// Common tech/tool keywords scanned literally against the job description text - covers
// engineering roles (languages, frameworks, infra) and design/product roles (Figma, Blender,
// shadcn/ui, ...) since this extension applies to both. Deliberately a plain keyword list, not
// an exhaustive taxonomy - the point is a fast, deterministic "what's literally named in this
// posting" read, not a judgment call about what's actually required.
// A few otherwise-obvious entries are deliberately narrowed or dropped because they collide
// with common English words - confirmed live against a real posting: bare "Express" matched
// "designers express intent directly in code" (the verb, not Express.js). Same risk applies to
// bare "Go" (the verb "go"), "Spring" (the season), "REST" (rest as in repose - extremely
// common), "Agile" (nimble/flexible, not necessarily the methodology), and "Sketch" (a rough
// drawing, not necessarily the app) - each either requires a more specific multi-word form
// (Express.js, Spring Boot/Framework, REST API) or is dropped outright (bare Go/Agile/Sketch)
// rather than risk a misleading match, since a keyword scan has no way to judge context the way
// an LLM could.
const TECH_SKILL_KEYWORDS = [
  "JavaScript", "TypeScript", "Python", "Java", "C\\+\\+", "C#", "Golang", "Rust", "Ruby", "PHP",
  "Swift", "Kotlin", "Scala", "SQL", "HTML", "CSS", "Bash",
  "React", "Vue", "Angular", "Svelte", "Next\\.js", "Redux", "shadcn/ui", "Tailwind",
  "Node\\.js", "Express\\.js", "Django", "Flask", "FastAPI", "Spring (?:Boot|Framework)", "Rails",
  "ASP\\.NET(?:\\s+Core)?", "\\.NET", "Entity Framework",
  "AWS", "GCP", "Azure", "Docker", "Podman", "Kubernetes", "OpenShift", "Terraform", "ArgoCD",
  "PostgreSQL", "MySQL", "MongoDB", "Redis", "Kafka", "GraphQL",
  // Was "REST(?:ful)? API" (singular only) - confirmed live, a real posting's "Design, develop,
  // and maintain REST APIs" never matched at all, since the trailing \b word boundary fails
  // right before a plural "s" (both "I" and "s" are word characters, no boundary between them).
  // "s?" covers the plural without needing a second, near-duplicate keyword entry.
  "REST(?:ful)? APIs?",
  "Figma", "Blender", "Rhino", "SketchUp", "Cinema ?4D", "Spline",
  "Adobe (?:XD|Photoshop|Illustrator)",
  "Claude", "ChatGPT", "OpenAI", "TensorFlow", "PyTorch", "LLM",
  // Jenkins/SonarQube/OpenSearch/Dynatrace all confirmed live, missing from a real posting's
  // "Nice to Have" tech list ("Experience building or maintaining CI/CD pipelines using
  // Jenkins", "...SonarQube Jira Confluence OpenSearch Dynatrace NexusIQ...").
  "Git", "CI/CD", "Jenkins", "SonarQube", "OpenSearch", "Dynatrace", "Scrum",
];

const LANGUAGE_NAMES = [
  "English", "German", "French", "Spanish", "Italian", "Portuguese", "Dutch", "Polish", "Russian",
  "Ukrainian", "Mandarin", "Chinese", "Japanese", "Korean", "Arabic", "Swedish", "Norwegian",
  "Danish", "Finnish", "Czech", "Turkish", "Hindi",
];

// Plain-text, keyword/regex-based reads of the job description - no LLM call at all. This used
// to go through /extract-job-facts (Claude or Ollama, whichever settings.answer_provider picked)
// - removed in favor of a deterministic script: no dependency on a local Ollama model being
// installed/running, no per-scrape network round trip, and no risk of an LLM paraphrasing or
// inferring a fact that isn't literally in the text. Each field stays "" (rendered as "Not
// mentioned" by the caller) when nothing matches, same contract the AI version had.
function extractJobFactsFromText(jobDescription) {
  const text = jobDescription || "";

  function extractLocation() {
    const labeled = text.match(/\bLocation\s*:\s*([^\n]{1,80})/i);
    if (labeled) return labeled[1].trim();
    // Falls back to whichever remote/hybrid/on-site keyword appears first - the most commonly
    // literally-stated location fact in a posting that never names an actual city. Returns just
    // the keyword itself, not a surrounding text window - confirmed live, grabbing "up to N
    // trailing chars" produced a garbled mid-word cut ("remote first work enviroment and a
    // great team that s") when the nearest sentence boundary was further away than the window,
    // and there's no reliable way to always land on a clean phrase boundary instead.
    if (/\b(fully\s+remote|remote[- ]first|remote)\b/i.test(text)) return "Remote";
    if (/\bhybrid\b/i.test(text)) return "Hybrid";
    if (/\bon-?site\b/i.test(text)) return "On-site";
    return "";
  }

  function extractSalary() {
    // A currency symbol/code next to a number range is the strongest, least-ambiguous signal -
    // covers "$80,000-$120,000", "€50k - €70k", "40-60 PLN/h", "GBP 45,000 per annum".
    const re =
      /(?:USD|EUR|GBP|PLN|CHF|CAD|AUD|\$|€|£)\s?\d[\d,.]*\s?[kK]?\s?(?:-|–|to)\s?(?:USD|EUR|GBP|PLN|CHF|CAD|AUD|\$|€|£)?\s?\d[\d,.]*\s?[kK]?(?:\s?(?:\/|per)\s?(?:year|yr|annum|month|mo|hour|hr|h)\.?)?/i;
    const m = text.match(re);
    return m ? m[0].trim() : "";
  }

  function extractSeniority() {
    // Checked in a fixed most-to-least-senior priority order rather than "whichever word
    // appears first in the text" - a posting that only mentions seniority once, in passing
    // ("mentorship from senior engineers"), shouldn't outrank an actual "Junior Developer"
    // title elsewhere. Still a plain keyword scan with no title-vs-body distinction, so it's
    // an approximation - the goal is a deterministic best-effort read, not a judgment call.
    const levels = [
      [/\bprincipal\b/i, "Principal"],
      [/\bstaff\b/i, "Staff"],
      [/\blead\b/i, "Lead"],
      [/\bsenior\b|\bsr\.?\s/i, "Senior"],
      [/\bmid-?level\b/i, "Mid-level"],
      [/\bjunior\b|\bjr\.?\s/i, "Junior"],
      [/\bintern(?:ship)?\b/i, "Intern"],
      [/\bentry-?level\b/i, "Entry-level"],
    ];
    for (const [re, label] of levels) {
      if (re.test(text)) return label;
    }
    return "";
  }

  function extractTechSkills() {
    const seen = new Set();
    const found = [];
    for (const kw of TECH_SKILL_KEYWORDS) {
      const m = text.match(new RegExp(`\\b${kw}\\b`, "i"));
      if (!m) continue;
      const key = m[0].toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(m[0]);
    }
    return found.slice(0, 15).join(", ");
  }

  function extractLanguages() {
    const found = [];
    for (const lang of LANGUAGE_NAMES) {
      const m = text.match(new RegExp(`\\b${lang}\\b(?:[^.\\n]{0,40}?\\b(?:fluent|native|proficien\\w*|required|level|C1|C2|B1|B2)\\b)?`, "i"));
      if (m) found.push(m[0].trim());
    }
    return found.join("; ");
  }

  return {
    location: extractLocation(),
    salary_range: extractSalary(),
    tech_skills: extractTechSkills(),
    language_requirements: extractLanguages(),
    seniority_level: extractSeniority(),
  };
}

// Read-only facts pulled from the job description text itself - never an apply-or-not verdict
// (see the removed /check-eligibility feature, which kept getting that judgment call wrong).
// Each field is either what the posting literally states or "Not mentioned"; the person reads
// them and decides for themselves.
function loadJobFacts(jobDescription, structuredLocation) {
  const container = el("jobFacts");
  container.replaceChildren();
  if (!jobDescription) return;
  const facts = extractJobFactsFromText(jobDescription);
  // A schema.org JobPosting's own jobLocation/applicantLocationRequirements (see
  // formatStructuredLocation in extractPageInfo) is authoritative when present - confirmed
  // live, the free-text guess below read a real posting as plain "Remote" from an unrelated
  // company-culture sentence, missing that it's actually restricted to applicants based in one
  // specific country. Only overrides when structured data was actually found; otherwise falls
  // back to the same regex-based guess as before.
  if (structuredLocation) facts.location = structuredLocation;
  container.replaceChildren(
    ...[
      ["Location", facts.location],
      ["Salary", facts.salary_range],
      ["Seniority", facts.seniority_level],
      ["Tech skills", facts.tech_skills],
      ["Languages", facts.language_requirements],
    ].map(([label, value]) => {
      const row = document.createElement("div");
      row.className = "job-fact-row";
      const labelEl = document.createElement("span");
      labelEl.className = "job-fact-label";
      labelEl.textContent = `${label}: `;
      row.appendChild(labelEl);
      row.appendChild(document.createTextNode(value || "Not mentioned"));
      return row;
    })
  );
}

function updateRenderButtonState() {
  el("renderBtn").disabled = el("resumeJson").value.trim().length === 0;
}

function resumeHasRealExperienceBullets(resume) {
  // Every company/role must have real bullets — any experience.bullets: [] means incomplete
  // generation (same rule as empty skills categories).
  if (!resume || !Array.isArray(resume.experience) || !resume.experience.length) return false;
  return resume.experience.every(
    (e) =>
      Array.isArray(e && e.bullets) &&
      e.bullets.some((b) => typeof b === "string" && b.trim().length > 20)
  );
}

function resumeHasRealSkills(resume) {
  // skills is usually { "Languages": ["Python", ...], ... }. Any empty category list []
  // (Languages/Backend/Cloud/…) means GPT left a JD skeleton unfilled — treat as not generated.
  const skills = resume && resume.skills;
  if (!skills || typeof skills !== "object" || Array.isArray(skills)) return false;
  const categories = Object.values(skills);
  if (!categories.length) return false;
  let skillCount = 0;
  for (const items of categories) {
    if (!Array.isArray(items)) return false;
    const filled = items.filter((s) => typeof s === "string" && s.trim().length > 0);
    if (!filled.length) return false; // e.g. "Backend": []
    skillCount += filled.length;
  }
  return skillCount >= 3;
}

function validateResumeShape(resume) {
  // Only a basic sanity check here — the backend accepts several resume JSON
  // shapes (see app/resume_normalize.py) and reports real shape problems itself.
  if (!resume || typeof resume !== "object" || Array.isArray(resume)) return ["a JSON object"];
  if (!Array.isArray(resume.experience)) return ["experience (array)"];
  // Reject the schema-contract example accidentally scraped from our own prompt
  // (live: "Generated via ChatGPT for string" with contact_line starting "string: phone |…").
  if (resume.name === "string") return ["a real name (got schema placeholder 'string')"];
  if (typeof resume.contact_line === "string" && /^string\s*:/i.test(resume.contact_line)) {
    return ["a real contact_line (got schema placeholder)"];
  }
  if (!resume.experience.length) return ["at least one experience entry"];
  const first = resume.experience[0];
  if (!first || first.title === "string" || first.company === "string") {
    return ["real experience titles/companies (got schema placeholder)"];
  }
  // Any experience.bullets [] or skills category [] = truncated GPT reply — not generated.
  if (!resumeHasRealExperienceBullets(resume)) {
    return ["experience bullets (any company with bullets: [] — regenerate; not a finished reply)"];
  }
  if (!resumeHasRealSkills(resume)) {
    return ["skills (any empty [] category like Languages/Backend — regenerate; not a finished reply)"];
  }
  return [];
}

el("scrapeBtn").addEventListener("click", scrapeCurrentTab);

el("settingsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage());
el("refreshBtn").addEventListener("click", () => {
  refreshStatus();
  updateJobContextPreview();
  applyTailorMode();
});
el("resumeJson").addEventListener("input", updateRenderButtonState);

function parseResumeJsonFromPanel() {
  try {
    return JSON.parse(el("resumeJson").value);
  } catch {
    return null;
  }
}

function stripTrailingChatGptFollowups(text) {
  // After the signature, ChatGPT appends suggested-followup chips into the scrape
  // (GptRun-cover-20261204T174503Z: "Make the opening more distinctive",
  // "Add measurable outcomes to my achievements", sometimes glued together).
  const lines = String(text || "").split(/\n/);
  let cut = lines.length;
  const chipStart =
    /^(add |emphasize |make the |make your |address |expand |include |highlight |strengthen |shorten |rewrite |improve |focus on |mention |remove |tone down |quantify |keep |open with |tighten )/i;
  while (cut > 0) {
    const line = lines[cut - 1].trim();
    if (!line) {
      cut -= 1;
      continue;
    }
    const gluedChips =
      chipStart.test(line) &&
      line.length < 220 &&
      !/[.!?]$/.test(line) &&
      (/^(add|emphasize|make|address|expand|include|highlight)\b.+\b(make|add|emphasize|address|expand|include)\b/i.test(
        line
      ) ||
        chipStart.test(line));
    if (gluedChips || (chipStart.test(line) && line.length < 120 && !/[.!?]$/.test(line))) {
      cut -= 1;
      continue;
    }
    break;
  }
  return lines.slice(0, cut).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function stripCoverLetterMarkdown(text) {
  let t = (text || "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/^```[a-zA-Z]*\n?/gm, "")
    .replace(/\n?```$/gm, "")
    .replace(/\u200b/g, "")
    .trim();
  // Leading ChatGPT writing-block chrome ("Writing", "ChatGPT said:") —
  // GptRun-cover-20261204T174503Z REPLY_HEAD started with "Writing\n\n\nDear…".
  for (let i = 0; i < 6; i++) {
    const next = t
      .replace(/^(chatgpt(\s+said)?[:\s]*)+/i, "")
      .replace(/^(writing|thinking|searching|researching|analyzing|working)\s*/i, "")
      .replace(/^\n+/, "")
      .trim();
    if (next === t) break;
    t = next;
  }
  t = stripTrailingChatGptFollowups(t);
  return t.trim();
}

async function buildResumeStubForCoverPersist() {
  // Used only when /save-cover-letter is missing (stale companion) and we fall back to
  // /render, which still requires a resume JSON even though we only need cover Word/PDF.
  const fromPanel = parseResumeJsonFromPanel();
  if (fromPanel && typeof fromPanel === "object" && Array.isArray(fromPanel.experience)) {
    return fromPanel;
  }
  const profile = await apiFetch("/profile");
  const c = (profile && profile.contact) || {};
  const exp = ((profile && profile.experience) || []).slice(0, 3).map((e) => ({
    title: (e && e.title) || "Role",
    company: (e && e.company) || "Company",
    location: (e && e.location) || null,
    dates: [e && e.start_date, e && e.end_date].filter(Boolean).join(" – ") || "Present",
    bullets: e && Array.isArray(e.bullets) && e.bullets.length ? e.bullets : ["—"],
  }));
  if (!exp.length) {
    exp.push({ title: "Professional", company: "—", dates: "—", bullets: ["—"] });
  }
  const skillList =
    profile && Array.isArray(profile.skills) && profile.skills.length ? profile.skills : ["—"];
  return {
    name: c.name || "Applicant",
    contact_line: [c.phone, c.email, c.location].filter(Boolean).join(" | "),
    summary: (profile && profile.summary) || "—",
    skills: { Skills: skillList },
    experience: exp,
    education: ((profile && profile.education) || []).map((e) => ({
      school: (e && e.school) || "—",
      degree: (e && e.degree) || "—",
      location: (e && e.location) || null,
      dates: [e && e.start_date, e && e.end_date].filter(Boolean).join(" – ") || null,
    })),
  };
}

async function persistCoverLetterViaGptRunLog(text, company) {
  const data = await apiFetch("/gpt-run-log", {
    method: "POST",
    body: JSON.stringify({
      company,
      job_url: (el("jobUrl") && el("jobUrl").value.trim()) || null,
      expect_kind: "cover-save",
      log_text: "cover_letter_text persist (extension fallback)\n",
      html_snapshots: [],
      cover_letter_text: text,
    }),
  });
  if (!(data && (data.cover_letter_docx_path || data.cover_letter_pdf_path))) {
    throw new Error("gpt-run-log did not write cover_letter.docx/pdf");
  }
  return data;
}

async function persistCoverLetterViaRender(text, company, reuseDir) {
  const resume = await buildResumeStubForCoverPersist();
  const data = await apiFetch("/render", {
    method: "POST",
    body: JSON.stringify({
      resume,
      company,
      saved_dir: reuseDir,
      cover_letter_text: text,
    }),
  });
  if (!(data && (data.cover_letter_docx_path || data.cover_letter_pdf_path))) {
    throw new Error("Render did not write cover_letter.docx/pdf");
  }
  return data;
}

async function persistCoverLetterWordAndPdf(text, company) {
  const reuseDir = company === lastSavedDirCompany ? lastSavedDir : null;
  try {
    const data = await apiFetch("/save-cover-letter", {
      method: "POST",
      body: JSON.stringify({
        company,
        text,
        saved_dir: reuseDir,
      }),
    });
    lastSavedDir = data.saved_dir;
    lastSavedDirCompany = company;
    return data;
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    const missingRoute = /^404\b/.test(msg) || /not found/i.test(msg);
    if (!missingRoute) throw err;

    // Stale companion (started before /save-cover-letter existed). Prefer /gpt-run-log
    // once that build supports cover_letter_text; else /render which already writes cover files.
    try {
      const viaLog = await persistCoverLetterViaGptRunLog(text, company);
      lastSavedDir = viaLog.saved_dir;
      lastSavedDirCompany = company;
      return viaLog;
    } catch {
      /* try render next */
    }
    try {
      const viaRender = await persistCoverLetterViaRender(text, company, reuseDir);
      lastSavedDir = viaRender.saved_dir;
      lastSavedDirCompany = company;
      return viaRender;
    } catch (fallbackErr) {
      const detail = fallbackErr && fallbackErr.message ? fallbackErr.message : String(fallbackErr);
      throw new Error(
        `Cover letter text is ready, but Word/PDF were not saved (${msg}). ` +
          `Restart companion start.bat so /save-cover-letter is loaded. Fallback also failed: ${detail}`
      );
    }
  }
}

function coverLetterFilesStatus(data) {
  const names = [data && data.cover_letter_docx_path, data && data.cover_letter_pdf_path]
    .filter(Boolean)
    .map((p) => String(p).split(/[\\/]/).pop());
  if (!names.length) return "";
  const folder = data && data.saved_dir ? String(data.saved_dir) : "";
  return folder
    ? ` Word + PDF (${names.join(", ")}) in ${folder}`
    : ` Word + PDF: ${names.join(", ")}.`;
}

async function finishCoverLetterWithFiles(text, company, { quiet = false, resultEl = null, statusPrefix = "" } = {}) {
  el("coverLetter").value = text;
  if (!quiet && resultEl) resultEl.textContent = "Saving cover letter Word + PDF to company folder...";
  const files = await persistCoverLetterWordAndPdf(text, company);
  const fileNote = coverLetterFilesStatus(files);
  const msg = `${statusPrefix || "Cover letter generated."}${fileNote} (no Render needed).`;
  if (!quiet && resultEl) resultEl.textContent = msg;
  await publishPanelFieldUpdate(myTabId, {
    coverLetter: text,
    generateStatus: quiet ? undefined : msg,
    switchToTab: "tab-resume",
  });
  return { text, files };
}

async function generateCoverLetterText({ statusEl = null, quiet = false } = {}) {
  const resultEl =
    statusEl ||
    el("coverLetterResult") ||
    el("generateResult");
  const company = el("company").value.trim();
  const job_description = el("jobDescription").value.trim();
  const job_url = el("jobUrl").value.trim() || null;
  if (!company || !job_description) {
    throw new Error("Fill in company and job description first.");
  }

  // Tailor mode → Resume JSON. Uploaded-resume mode → plain text from the selected file.
  // Same Generate cover letter button for both; always ends with Word+PDF in the company folder.
  let resume = null;
  let resume_text = null;
  if (isUploadedResumeMode()) {
    const ctx = await getResumeContextForAutofill();
    resume_text = ctx && ctx.resume_text ? String(ctx.resume_text).trim() : "";
    if (!resume_text) {
      throw new Error(
        "Select an uploaded resume in 1 · Job (or wait for text extraction) before generating a cover letter."
      );
    }
  } else {
    resume = parseResumeJsonFromPanel();
    if (!resume) {
      throw new Error("Resume JSON must be valid before generating a cover letter.");
    }
    const missing = validateResumeShape(resume);
    if (missing.length) {
      throw new Error(`Resume JSON is incomplete: ${missing.join(", ")}`);
    }
  }

  const body = { company, job_description, job_url, resume, resume_text };
  const settings = await apiFetch("/settings");
  const providerValue = settings.provider;
  const deleteConversation = settings.delete_gpt_conversations !== false;

  // Cover letter always goes through ChatGPT for gpt / gpt-auto / gpt-auto-headless:
  // open tab → paste prompt → take reply → write cover_letter.docx + cover_letter.pdf.
  // Manual "gpt" used to only copy the clipboard and stop — that left no Word/PDF.
  if (
    providerValue === "gpt" ||
    providerValue === "gpt-auto" ||
    providerValue === "gpt-auto-headless"
  ) {
    const isHeadless = providerValue === "gpt-auto-headless";
    if (!quiet && resultEl) {
      resultEl.textContent = isHeadless
        ? "Generating cover letter (headless ChatGPT)..."
        : "Opening ChatGPT and pasting cover letter prompt...";
    }
    const promptData = await apiFetch("/cover-letter-prompt-preview", {
      method: "POST",
      body: JSON.stringify(body),
    });
    lastSavedDir = promptData.saved_dir;
    lastSavedDirCompany = company;
    const combined = `${promptData.system_prompt}\n\n${promptData.user_message}`;
    const coverBaseStatus =
      (resultEl && resultEl.textContent) || "Generating cover letter via ChatGPT...";
    const rawResponse = isHeadless
      ? await runChatGptPromptHeadless(combined, deleteConversation)
      : await runChatGptPrompt(combined, deleteConversation, (step) => {
          if (!quiet && resultEl) {
            resultEl.textContent = `${coverBaseStatus}\n[${new Date().toLocaleTimeString()}] ${step}`;
          }
        }, "cover");
    const text = stripCoverLetterMarkdown(rawResponse);
    if (text.length < 40) {
      throw new Error("ChatGPT cover letter reply was too short.");
    }
    await finishCoverLetterWithFiles(text, company, { quiet, resultEl });
    return text;
  }

  if (!quiet && resultEl) resultEl.textContent = "Generating cover letter...";
  const data = await apiFetch("/generate-cover-letter", { method: "POST", body: JSON.stringify(body) });
  lastSavedDir = data.saved_dir;
  lastSavedDirCompany = company;
  let fileNote = coverLetterFilesStatus(data);
  if (fileNote) {
    el("coverLetter").value = data.text;
    const msg = `Cover letter generated.${formatApiCostLine(data)}${fileNote} (no Render needed).`;
    if (!quiet && resultEl) resultEl.textContent = msg;
    await publishPanelFieldUpdate(myTabId, {
      coverLetter: data.text,
      generateStatus: quiet ? undefined : msg,
      switchToTab: "tab-resume",
    });
  } else {
    await finishCoverLetterWithFiles(data.text, company, {
      quiet,
      resultEl,
      statusPrefix: `Cover letter generated.${formatApiCostLine(data)}`,
    });
  }
  return data.text;
}

el("generateCoverLetterBtn").addEventListener("click", async () => {
  el("generateCoverLetterBtn").disabled = true;
  const resultEl = el("coverLetterResult") || el("generateResult");
  try {
    await generateCoverLetterText({ statusEl: resultEl });
  } catch (err) {
    if (resultEl) resultEl.textContent = err.message;
  } finally {
    el("generateCoverLetterBtn").disabled = false;
  }
});

el("generateBtn").addEventListener("click", async () => {
  const genResultEl = el("generateResult");
  const body = {
    company: el("company").value.trim(),
    job_url: el("jobUrl").value.trim() || null,
    job_description: el("jobDescription").value.trim(),
  };
  if (!body.company || !body.job_description) {
    genResultEl.textContent = "Fill in company and job description first.";
    return;
  }
  el("generateBtn").disabled = true;
  try {
    const { provider: providerValue } = await apiFetch("/settings");
    if (providerValue === "gpt-auto" || providerValue === "gpt-auto-headless") {
      // Same prompt-building the manual "Copy prompt for GPT" flow uses - the only difference
      // from here is WHO submits it (a real ChatGPT tab, automatically, instead of you pasting
      // it in yourself) and how the reply gets back into this page. "gpt-auto-headless" uses
      // companion-service's own out-of-band Playwright browser instead of a visible tab -
      // experimental, see runChatGptPromptHeadless's own comment for why it's kept separate.
      const isHeadless = providerValue === "gpt-auto-headless";
      genResultEl.textContent = "Building prompt...";
      const promptData = await apiFetch("/prompt-preview", { method: "POST", body: JSON.stringify(body) });
      lastSavedDir = promptData.saved_dir;
      lastSavedDirCompany = body.company;

      genResultEl.textContent = isHeadless
        ? "Generating via the headless ChatGPT browser (this can take a little while)..."
        : "Opening ChatGPT tab and generating (this can take a little while)...";
      const combined = `${promptData.system_prompt}\n\n${promptData.user_message}`;
      const { delete_gpt_conversations: deleteConversation = true } = await apiFetch("/settings");
      const baseStatus = genResultEl.textContent;
      const rawResponse = isHeadless
        ? await runChatGptPromptHeadless(combined, deleteConversation)
        : await runChatGptPrompt(combined, deleteConversation, (step) => {
            genResultEl.textContent = `${baseStatus}\n[${new Date().toLocaleTimeString()}] ${step}`;
          }, "resume");

      let parsed;
      try {
        const cleaned = sanitizeJsonControlChars(stripJsonFences(rawResponse));
        try {
          parsed = JSON.parse(cleaned);
        } catch (firstErr) {
          // ChatGPT sometimes appends stray trailing text after otherwise-valid JSON (confirmed
          // live on a different call site: `{"answers":[...]}_]().` ) - extractFirstJsonValue
          // recovers just the balanced JSON value instead of discarding an otherwise-good reply.
          const extracted = extractFirstJsonValue(cleaned);
          if (extracted === cleaned) throw firstErr;
          parsed = JSON.parse(extracted);
        }
      } catch (err) {
        throw new Error(`ChatGPT's reply wasn't valid JSON (${err.message}). Raw reply: ${rawResponse.slice(0, 300)}`);
      }
      const missing = validateResumeShape(parsed);
      if (missing.length) {
        // Do not write incomplete JSON (especially empty bullets: []) into Resume JSON.
        throw new Error(`ChatGPT's reply doesn't match the expected resume shape. Missing/wrong: ${missing.join(", ")}`);
      }

      const resumeJson = JSON.stringify(parsed, null, 2);
      const generateStatus = `Generated via ChatGPT for ${parsed.name || body.company}. Review/edit the JSON below, then Generate PDF.`;
      el("resumeJson").value = resumeJson;
      updateRenderButtonState();
      genResultEl.textContent = generateStatus;
      // Deliver by baked job-tab id so the originating panel gets the JSON even if the user
      // focused the ChatGPT tab mid-run (that panel may not be the one currently on screen).
      await publishPanelFieldUpdate(myTabId, {
        resumeJson,
        generateStatus,
        switchToTab: "tab-resume",
      });
    } else {
      genResultEl.textContent = "Generating via API (takes a few seconds)...";
      const data = await apiFetch("/generate", { method: "POST", body: JSON.stringify(body) });
      const missingClaude = validateResumeShape(data.resume);
      if (missingClaude.length) {
        throw new Error(`Generated resume is incomplete. Missing/wrong: ${missingClaude.join(", ")}`);
      }
      el("resumeJson").value = JSON.stringify(data.resume, null, 2);
      lastSavedDir = data.saved_dir;
      lastSavedDirCompany = body.company;
      updateRenderButtonState();
      genResultEl.textContent = `Generated for ${data.resume.name}.${formatApiCostLine(data)} Review/edit the JSON below, then Generate PDF.`;
    }
  } catch (err) {
    genResultEl.textContent = `Generation failed: ${err.message}`;
  } finally {
    el("generateBtn").disabled = false;
  }
});

el("copyPromptBtn").addEventListener("click", async () => {
  const genResultEl = el("generateResult");
  const body = {
    company: el("company").value.trim(),
    job_url: el("jobUrl").value.trim() || null,
    job_description: el("jobDescription").value.trim(),
  };
  if (!body.company || !body.job_description) {
    genResultEl.textContent = "Fill in company and job description first.";
    return;
  }
  genResultEl.textContent = "Building prompt...";
  el("copyPromptBtn").disabled = true;
  try {
    const data = await apiFetch("/prompt-preview", { method: "POST", body: JSON.stringify(body) });
    const combined = `${data.system_prompt}\n\n${data.user_message}`;
    await navigator.clipboard.writeText(combined);
    // Same JD.txt/link.txt/Prompt(used).txt paper trail "Generate JSON" leaves, saved as soon
    // as the prompt is actually used (not just built) - confirmed live, this manual flow
    // previously saved nothing until "Generate PDF", and even then only resume_data.json +
    // the docx/pdf. Tracking saved_dir here too means a later render for this company reuses
    // the same folder instead of creating a second one.
    lastSavedDir = data.saved_dir;
    lastSavedDirCompany = body.company;
    genResultEl.textContent =
      "Prompt copied to clipboard. Paste it into ChatGPT, then paste its JSON reply into the box below.";
  } catch (err) {
    genResultEl.textContent = `Could not build prompt: ${err.message}`;
  } finally {
    el("copyPromptBtn").disabled = false;
  }
});

el("renderBtn").addEventListener("click", async () => {
  const resultEl = el("result");
  let resume;
  try {
    resume = JSON.parse(el("resumeJson").value);
  } catch (err) {
    resultEl.textContent = `That's not valid JSON: ${err.message}`;
    return;
  }
  const missing = validateResumeShape(resume);
  if (missing.length) {
    resultEl.innerHTML = `This JSON doesn't match the expected resume shape. Missing/wrong: <br><code>${missing.join("<br>")}</code>`;
    return;
  }
  const company = el("company").value.trim();
  if (!company) {
    resultEl.textContent = "Fill in company first.";
    return;
  }
  resultEl.textContent = "Preparing files...";
  el("renderBtn").disabled = true;
  const reuseDir = company === lastSavedDirCompany ? lastSavedDir : null;
  try {
    // Empty cover letter → resume PDF only. Do NOT auto-open GPT here; use the separate
    // "Generate cover letter" button when a letter is wanted.
    const coverText = el("coverLetter").value.trim();
    resultEl.textContent = coverText
      ? "Rendering resume PDF and cover letter (Word + PDF)..."
      : "Rendering resume PDF (no cover letter in the field)...";
    const data = await apiFetch("/render", {
      method: "POST",
      body: JSON.stringify({
        resume,
        company,
        saved_dir: reuseDir,
        cover_letter_text: coverText || null,
      }),
    });
    lastSavedDir = data.saved_dir;
    lastSavedDirCompany = company;
    let html = `Saved to:<br><code>${data.saved_dir}</code>`;
    if (data.cover_letter_docx_path || data.cover_letter_pdf_path) {
      const names = [data.cover_letter_docx_path, data.cover_letter_pdf_path]
        .filter(Boolean)
        .map((p) => p.split(/[\\/]/).pop())
        .join(", ");
      html += `<br>Cover letter: <code>${names}</code>`;
    }
    resultEl.innerHTML = html;
    if (data.pdf_base64) {
      const filename = (data.pdf_path || "").split(/[\\/]/).pop() || "resume.pdf";
      lastGeneratedPdf = { base64: data.pdf_base64, filename };
      await openPdfPreview(data.pdf_base64);
    }
  } catch (err) {
    resultEl.textContent = `Render failed: ${err.message}`;
  } finally {
    updateRenderButtonState();
  }
});

function getTailoredResumeIfAny() {
  // Only attach tailored resume JSON when the side panel actually has one (Generate JSON /
  // paste). Used as extra grounded context for Auto Fill answer/select prompts in tailor mode.
  const raw = el("resumeJson") && el("resumeJson").value.trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isUploadedResumeMode() {
  const modeSelect = el("resumeModeSelect");
  if (modeSelect) return modeSelect.value === "false";
  return el("nonTailorSection") && el("nonTailorSection").style.display !== "none";
}

async function getResumeContextForAutofill() {
  // Tailor → Resume JSON from step 2. Uploaded → extract plain text from the selected file
  // so GPT can answer "what did you build / which tools…" from the real CV, not just the JD.
  if (!isUploadedResumeMode()) {
    return { resume: getTailoredResumeIfAny(), resume_text: null };
  }
  const resumeId = el("resumeSelect") && el("resumeSelect").value;
  if (!resumeId) return { resume: null, resume_text: null };
  try {
    const data = await apiFetch(`/resumes/${encodeURIComponent(resumeId)}/text`);
    const text = data && typeof data.text === "string" ? data.text.trim() : "";
    return { resume: null, resume_text: text || null };
  } catch (err) {
    console.warn("[Auto Fill] could not extract uploaded resume text:", err && err.message ? err.message : err);
    return { resume: null, resume_text: null };
  }
}

function coerceDemographicSelectAnswer(answer, options) {
  // Maps short QA-bank phrases ("No disability", "Not a veteran") onto the long OFCCP /
  // Greenhouse option labels. Confirmed live Aura: "No disability" matched none of
  // "No, I don't have a disability, or a history/record of having a disability" and burned
  // ArrowDown keyboard-nav looking for a string that never appears.
  if (!answer || !options || !options.length) return null;
  const low = String(answer).toLowerCase().trim();
  if (!low) return null;
  const opts = options.map((o) => String(o || "").trim()).filter(Boolean);
  if (!opts.length) return null;

  const hasDisabilityOpts = opts.some((o) => /disabilit/i.test(o));
  if (hasDisabilityOpts) {
    if (/wish to disclose|prefer not|decline to|do not wish/i.test(low)) {
      return opts.find((o) => /disclose|prefer not|decline/i.test(o)) || null;
    }
    const isNo =
      (/no disabilit|don'?t have a disabilit|do not have a disabilit|no,\s*i don'?t|without a disabilit/i.test(low) ||
        /^no$/i.test(low)) &&
      !/^yes\b/i.test(low);
    if (isNo) {
      return (
        opts.find((o) => /don'?t have a disabilit|do not have a disabilit|no,\s*i don'?t have/i.test(o)) ||
        opts.find((o) => /\bno\b/i.test(o) && /disabilit/i.test(o) && !/^yes\b/i.test(o)) ||
        null
      );
    }
    if (/^yes\b|have a disabilit|have a history\/record/i.test(low) && !/don'?t have|do not have/i.test(low)) {
      return opts.find((o) => /^yes\b/i.test(o) && /disabilit/i.test(o)) || null;
    }
  }

  const hasVeteranOpts = opts.some((o) => /veteran/i.test(o));
  if (hasVeteranOpts && /not a veteran|am not a veteran|no.*veteran|not a protected veteran/i.test(low)) {
    return (
      opts.find((o) => /not a veteran|am not a veteran|not a protected veteran/i.test(o)) || null
    );
  }
  return null;
}

function isHearAboutQuestion(label) {
  return /\b(where|how) did you (hear|find out|learn)\b|\breferral source\b|\bapplication source\b|\bfirst find out about this (job|role|position)\b/i.test(
    String(label || "")
  );
}

function oneLinkedInHearOption(options) {
  const labels = (options || []).map((o) => String(o || "").trim()).filter(Boolean);
  return (
    labels.find((t) => /linkedin\s*post/i.test(t)) ||
    labels.find((t) => /linkedin\s*ad/i.test(t)) ||
    labels.find((t) => /linkedin\s*inmail/i.test(t)) ||
    labels.find((t) => /linkedin/i.test(t) && !/^https?:/i.test(t)) ||
    null
  );
}

function coerceSelectAnswersForField(label, answer, options, multi) {
  if (isHearAboutQuestion(label)) {
    const one = oneLinkedInHearOption(options) || coerceSelectAnswer(answer, options);
    return one ? [one] : [];
  }
  return coerceSelectAnswers(answer, options, multi);
}

function coerceSelectAnswer(answer, options) {
  if (!answer || !options || !options.length) return null;
  const target = String(answer).trim();
  const exact = options.find((o) => o === target);
  if (exact) return exact;
  const lower = target.toLowerCase();
  const ci = options.find((o) => o.toLowerCase() === lower);
  if (ci) return ci;
  const demo = coerceDemographicSelectAnswer(target, options);
  if (demo) return demo;
  if (/linkedin/i.test(lower) && !/^https?:/i.test(lower)) {
    const linkedInOpt =
      options.find((o) => /linkedin\s*post/i.test(o)) ||
      options.find((o) => /linkedin/i.test(o) && !/^https?:/i.test(o));
    if (linkedInOpt) return linkedInOpt;
  }
  return options.find((o) => o.toLowerCase().includes(lower) || lower.includes(o.toLowerCase())) || null;
}

// Checkbox multi-selects may return "GRPC, RabbitMQ" — resolve each segment to a real option.
function coerceSelectAnswers(answer, options, multi) {
  if (!multi) {
    const one = coerceSelectAnswer(answer, options);
    return one ? [one] : [];
  }
  const parts = String(answer || "")
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = [];
  const seen = new Set();
  for (const part of parts.length ? parts : [String(answer || "").trim()]) {
    const one = coerceSelectAnswer(part, options);
    if (!one) continue;
    const key = one.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(one);
  }
  return picked;
}

el("autofillBtn").addEventListener("click", async () => {
  const resultEl = el("autofillResult");
  resultEl.textContent = "Detecting fields...";
  el("autofillBtn").disabled = true;
  try {
    const [profile, qaBankRaw, settings] = await Promise.all([apiFetch("/profile"), apiFetch("/qa"), apiFetch("/settings")]);
    const qaBank = filterQaBankForAutofill(qaBankRaw);
    const tab = await getPanelTab();
    if (!tab?.id) {
      resultEl.textContent = "No job tab is attached to this panel.";
      return;
    }
    if (isSkippableAutofillUrl(tab.url || tab.pendingUrl || "")) {
      resultEl.textContent = `This tab is not a job page (${tab.url || "blank"}). Switch to the application tab, then Auto Fill.`;
      return;
    }
    await waitForTabDocument(tab.id);
    // field-detector.js defines the shared DETECT logic (label resolution, visibility,
    // group/combobox collection) as page globals - runAutofillInPage and runLearnInPage both
    // call the same collectFormFields() from it rather than each carrying an independently-
    // drifting copy, so injected first here on every frame.
    await injectPageScripts(tab.id, { applicationOnly: true });
    let bambooCountryPrefilled = false;
    let bambooPrefillSummary = "";
    if (/bamboohr\.com/i.test(tab.url || tab.pendingUrl || "") && profile.contact && profile.contact.country) {
      try {
        const pre = await executeInTab(
          tab.id,
          { func: bambooCountryFillInPage, args: [profile.contact.country, tab.id] },
          { applicationOnly: true }
        );
        const preResult =
          pre &&
          pre.find((i) => i.result && (i.result.ok || i.result.already));
        bambooCountryPrefilled = Boolean(preResult);
        bambooPrefillSummary = pre && pre.length ? JSON.stringify(pre.map((i) => i.result)) : "";
        if (pre && pre.length) {
          console.info("[Auto Fill] bambooCountryFillInPage results:", pre.map((i) => i.result));
        }
      } catch (err) {
        console.warn("[Auto Fill] bambooCountryFillInPage failed:", err && err.message ? err.message : err);
      }
      if (bambooCountryPrefilled) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    const coverLetterText = (el("coverLetter") && el("coverLetter").value.trim()) || "";
    const injections = await executeInTab(
      tab.id,
      {
        func: runAutofillInPage,
        args: [
          profile,
          qaBank,
          {
            autofillTabId: tab.id,
            bambooCountryPrefilled,
            bambooPrefillSummary,
            coverLetterText,
            noticeWeeks: settings && settings.notice_weeks != null ? settings.notice_weeks : 1,
            availabilitySnapMonday:
              settings && settings.availability_snap_monday != null ? settings.availability_snap_monday : true,
          },
        ],
      },
      { applicationOnly: true }
    );
    const valid = (injections || []).filter((i) => i.result);
    let filledCount = valid.reduce((sum, i) => sum + i.result.filled.length, 0);
    const allUnmatched = valid.flatMap((i) => (i.result.unmatched || []).map((u) => ({ ...u, frameId: i.frameId })));

    // Every non-consent unmatched field got stamped with an idx (see runAutofillInPage),
    // whether or not it's eligible for generation — a select/combobox can never safely be
    // generated into, but can still be correctly filled from a real saved answer if the AI
    // match below finds one.
    const idxEligible = allUnmatched.filter((u) => u.idx !== undefined);

    const finalFills = []; // { frameId, idx, value, kind: "matched" | "generated" }
    const matchErrors = [];
    const gptAutoProvider =
      settings.answer_provider === "gpt-auto" || settings.answer_provider === "gpt-auto-headless";
    let generationCandidates = idxEligible.filter(
      (u) => u.canGenerate || (gptAutoProvider && u.gptBatchEligible)
    );
    // GPT/select-pick prompts must never include placeholder chrome like "Select One", and a
    // dropdown with only that left after filtering isn't a real pick. Optional selects are
    // already excluded upstream (only required comboboxes/selects get `options` stamped).
    // Confirmed live on agilent.wd5: a mis-grouped EEO block sent options: ["Select One", ...]
    // into the GPT prompt.
    const isSelectPlaceholderOption = (text) =>
      /^-*\s*(please\s+)?(select|choose)(\s+(one|an\s+option))?\s*\.{0,3}-*$/i.test(String(text || "").trim());
    const realSelectOptions = (options) => {
      if (!Array.isArray(options)) return [];
      const seen = new Set();
      const out = [];
      for (const o of options) {
        const t = String(o || "").trim();
        if (!t || isSelectPlaceholderOption(t)) continue;
        const key = t.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(t);
      }
      return out;
    };
    let selectPickCandidates = idxEligible
      .filter((u) => !u.skipQaMatch)
      .filter((u) => Array.isArray(u.options))
      .map((u) => ({ ...u, options: realSelectOptions(u.options) }))
      .filter((u) => u.options.length > 1);
    // Yes/No radio groups are both canGenerate (gptBatchEligible) AND have options, so they
    // used to be sent twice in the GPT prompt — once as free text, once as OPTIONS.
    // Confirmed live Paylocity 20260813T091014Z: 9 screener radios became questions 1–9
    // (bare `multiQuestionAnswer…` labels) AND 10–18 (same IDs with Yes/No OPTIONS).
    // Keep the select-pick copy; drop the duplicate text-generation entry.
    {
      const selectKeys = new Set(selectPickCandidates.map((u) => `${u.frameId}:${u.idx}`));
      generationCandidates = generationCandidates.filter(
        (u) => !selectKeys.has(`${u.frameId}:${u.idx}`)
      );
    }
    const { resume: tailoredResume, resume_text: uploadedResumeText } = await getResumeContextForAutofill();

    // gpt-auto skips server /match-answers — run the same local category/word-overlap matcher
    // again on stamped fields (catches combobox timing failures and wording variants the first
    // in-page pass missed after a failed fillReactSelectByClick).
    if (
      idxEligible.length &&
      qaBank.length &&
      (settings.answer_provider === "gpt-auto" || settings.answer_provider === "gpt-auto-headless")
    ) {
      const localMatchedKeys = new Set();
      for (const item of idxEligible) {
        // skipQaMatch marks fields (currently just Greenhouse's phone dial-code picker) whose
        // only correct value comes directly from the profile, never from a saved/learned QA-bank
        // answer - a stale bad entry saved for this exact label before this flag existed would
        // otherwise keep getting silently reapplied here forever, regardless of any other fix.
        if (item.skipQaMatch) continue;
        const entry = matchQaBankEntry(item.label, qaBank);
        if (entry && isPlausibleQaMatch(item.label, entry.question)) {
          let value = entry.answer;
          // Select/combobox: only reuse a QA answer that maps onto a REAL option label.
          // Confirmed live Aura Disability Status: bank "No disability" is not in OPTIONS
          // ("No, I don't have a disability…") — filling the short phrase ArrowDown-thrashes,
          // then GPT (still wrongly kept as a candidate — see key bug below) fills the real one.
          const opts = realSelectOptions(item.options);
          if (opts.length > 1) {
            const picked = coerceSelectAnswersForField(item.label, value, opts, Boolean(item.multi));
            if (!picked.length) continue;
            value = picked.join(", ");
          }
          finalFills.push({
            frameId: item.frameId,
            idx: item.idx,
            value,
            kind: "matched",
            label: item.label,
          });
          // Key by frame+idx — selectPickCandidates are object copies from .map(), so a Set of
          // the original idxEligible object refs never removed them (Disability got QA short
          // answer AND a GPT pass).
          localMatchedKeys.add(`${item.frameId}:${item.idx}`);
        }
      }
      generationCandidates = generationCandidates.filter(
        (item) => !localMatchedKeys.has(`${item.frameId}:${item.idx}`)
      );
      selectPickCandidates = selectPickCandidates.filter(
        (item) => !localMatchedKeys.has(`${item.frameId}:${item.idx}`)
      );
    }

    // gpt-auto has no automatic AI-semantic QA-bank match (no server-side model call for it
    // yet) - the free, non-AI exact/category matching in runAutofillInPage already ran above
    // regardless of provider, so this just skips the EXTRA semantic-similarity layer for it.
    const apiCostAcc = emptyApiCostAcc();
    if (
      idxEligible.length &&
      qaBank.length &&
      settings.answer_provider !== "gpt" &&
      settings.answer_provider !== "gpt-auto" &&
      settings.answer_provider !== "gpt-auto-headless"
    ) {
      resultEl.textContent = `Checking saved answers for a semantic match (${idxEligible.length} question(s))...`;
      try {
        // skipQaMatch-flagged fields (Greenhouse's phone dial-code picker) must never get a
        // server-side "semantic match" answer either - if anything, this AI-semantic layer is
        // an even looser matcher than the local word-overlap one skipped for gpt-auto above, so
        // the same stale-bad-QA-bank-entry risk applies at least as much here.
        const matchable = idxEligible.filter((u) => !u.skipQaMatch);
        const data = matchable.length
          ? await apiFetch("/match-answers", {
          method: "POST",
              body: JSON.stringify({ questions: matchable.map((u) => u.label) }),
            })
          : { results: [] };
        if (matchable.length) addApiCost(apiCostAcc, data);
        const matchedIdxSet = new Set();
        matchable.forEach((item, i) => {
          const result = data.results[i];
          if (result && result.matched && isPlausibleQaMatch(item.label, result.matched_question)) {
            finalFills.push({ frameId: item.frameId, idx: item.idx, value: result.answer, kind: "matched", label: item.label });
            matchedIdxSet.add(item);
          }
        });
        // Anything the AI step resolved no longer needs generation / select-picking.
        generationCandidates = generationCandidates.filter((item) => !matchedIdxSet.has(item));
        selectPickCandidates = selectPickCandidates.filter((item) => !matchedIdxSet.has(item));
      } catch (err) {
        matchErrors.push(err.message);
        // Degrade gracefully — a failed match check shouldn't block generation for whatever
        // was already eligible for it.
      }
    }

    const generationErrors = [];
    const gptManualNote =
      settings.answer_provider === "gpt" && (generationCandidates.length || selectPickCandidates.length)
        ? ` "gpt" (manual) answer provider — use "Copy prompt for GPT" per question for: ${[
            ...generationCandidates,
            ...selectPickCandidates,
          ]
            .map((g) => g.label)
            .join(", ")}.`
        : "";

    // Free-text generation + required multi-option select picks, via the same answer_provider.
    const aiCandidates = [
      ...generationCandidates.map((c) => ({ ...c, kind: "text" })),
      ...selectPickCandidates.map((c) => ({
        ...c,
        kind: "select",
        multi: Boolean(c.multi) && !isHearAboutQuestion(c.label),
      })),
    ];

    if (aiCandidates.length && (settings.answer_provider === "gpt-auto" || settings.answer_provider === "gpt-auto-headless")) {
      const isHeadless = settings.answer_provider === "gpt-auto-headless";
      const jobDescription = el("jobDescription").value.trim();
      const company = el("company").value.trim();
      resultEl.textContent = `Building a batched prompt for ${aiCandidates.length} question(s)...`;
      try {
        const promptData = await apiFetch("/prompt-preview-answers", {
          method: "POST",
          body: JSON.stringify({
            questions: aiCandidates.map((c) => c.label),
            job_description: jobDescription,
            company,
            options_per_question: aiCandidates.map((c) => (c.kind === "select" ? c.options : null)),
            multi_per_question: aiCandidates.map((c) => (c.kind === "select" ? Boolean(c.multi) : false)),
            max_length_per_question: aiCandidates.map((c) =>
              typeof c.maxLength === "number" && c.maxLength > 0 && c.maxLength < 5000 ? c.maxLength : null
            ),
            resume: tailoredResume,
            resume_text: uploadedResumeText,
          }),
        });
        resultEl.textContent = isHeadless
          ? "Generating answers via the headless ChatGPT browser (this can take a little while)..."
          : "Opening ChatGPT tab and generating answers (this can take a little while)...";
        const combined = `${promptData.system_prompt}\n\n${promptData.user_message}`;
        const baseStatus = resultEl.textContent;
        const rawResponse = isHeadless
          ? await runChatGptPromptHeadless(combined, settings.delete_gpt_conversations !== false)
          : await runChatGptPrompt(combined, settings.delete_gpt_conversations !== false, (step) => {
              resultEl.textContent = `${baseStatus}\n[${new Date().toLocaleTimeString()}] ${step}`;
            }, "answers");

        let answers;
        try {
          const cleaned = sanitizeJsonControlChars(stripJsonFences(rawResponse));
          let parsed;
          try {
            parsed = JSON.parse(cleaned);
          } catch (firstErr) {
            // ChatGPT sometimes appends stray trailing text after otherwise-valid JSON
            // (confirmed live Zoho batch: `...}]}_]().` ). Recovering via a plain
            // indexOf("{")/lastIndexOf("}") slice (an earlier version of this fix) works for
            // that exact shape, but breaks if any answer string itself contains a literal "{"
            // or "}" (e.g. an answer mentioning code or JSON) - lastIndexOf would grab a LATER
            // brace than the real closing one, or an EARLIER one if the trailing garbage itself
            // contains one, either way slicing wrong. extractFirstJsonValue tracks actual
            // bracket depth (ignoring anything inside string literals) instead of guessing from
            // raw character positions, so it recovers the real balanced value regardless of what
            // either the JSON content or the trailing garbage happens to contain.
            const extracted = extractFirstJsonValue(cleaned);
            if (extracted === cleaned) throw firstErr;
            parsed = JSON.parse(extracted);
          }
          answers = parsed.answers;
          if (!Array.isArray(answers)) throw new Error('Expected an "answers" array');
        } catch (err) {
          throw new Error(`ChatGPT's reply wasn't in the expected shape (${err.message}). Raw reply: ${rawResponse.slice(0, 300)}`);
        }
        // Matched back to aiCandidates by ChatGPT's OWN declared question_number now, not by
        // array position - previously answers[i] was matched to aiCandidates[i] purely by
        // position (the prompt asked for "one entry per question, in the same order", but
        // nothing here ever verified ChatGPT actually honored that). If its reply was ever even
        // ONE entry short, extra, or reordered, EVERY answer after that point would silently
        // shift onto the WRONG question - reported live as one skill-level answer landing on a
        // completely different question, and several questions after it in the same batch
        // ending up totally unfilled. Having each answer self-identify which question it
        // belongs to means one missing/misplaced answer only affects that ONE question - it
        // can't cascade and corrupt every answer after it the way positional mapping could.
        // Falls back to this entry's own array position when question_number is missing/invalid,
        // rather than rejecting it outright - confirmed live, the companion-service is a separate
        // process that doesn't auto-reload, so it can still be serving an OLDER prompt that never
        // asked ChatGPT for question_number at all, in which case EVERY answer would be missing
        // it through no fault of ChatGPT's own. Falling back to position for just that one entry
        // keeps the old (still correct, as long as counts genuinely match) behavior working
        // exactly as before whenever question_number isn't there to rely on, while still using it
        // to guard against misalignment whenever it IS present.
        const byQuestionNumber = new Map();
        answers.forEach((ans, i) => {
          const n = Number(ans && ans.question_number);
          const key = Number.isInteger(n) && n >= 1 && n <= aiCandidates.length ? n : i + 1;
          if (!byQuestionNumber.has(key)) byQuestionNumber.set(key, ans);
        });
        aiCandidates.forEach((item, i) => {
          const ans = byQuestionNumber.get(i + 1);
          if (!ans || ans.answerable === false || !ans.answer) {
            if (isFormSpecificCompQuestion(item.label)) {
              generationErrors.push(`${item.label}: model returned no answer`);
            }
            return;
          }
          let value = stripFormAnswerMarkdown(String(ans.answer));
          if (item.kind === "select") {
            const picked = coerceSelectAnswersForField(item.label, value, item.options, Boolean(item.multi));
            if (!picked.length) return;
            value = picked.join(", ");
          }
          finalFills.push({ frameId: item.frameId, idx: item.idx, value, kind: "generated", label: item.label });
        });
      } catch (err) {
        generationErrors.push(`GPT (auto): ${err.message}`);
      }
    } else if (aiCandidates.length && settings.answer_provider !== "gpt") {
      const jobDescription = el("jobDescription").value.trim();
      const company = el("company").value.trim();
      for (let i = 0; i < aiCandidates.length; i++) {
        const item = aiCandidates[i];
        resultEl.textContent =
          item.kind === "select"
            ? `Picking dropdown option ${i + 1}/${aiCandidates.length}: "${item.label}"...`
            : `Generating answer ${i + 1}/${aiCandidates.length}: "${item.label}"...`;
        try {
          const data = await apiFetch("/generate-answer", {
            method: "POST",
            body: JSON.stringify({
              question: item.label,
              job_description: jobDescription,
              company,
              options: item.kind === "select" ? item.options : null,
              resume: tailoredResume,
              resume_text: uploadedResumeText,
            }),
          });
          addApiCost(apiCostAcc, data);
          if (data.answerable !== false && data.answer) {
            let value = stripFormAnswerMarkdown(String(data.answer));
            if (item.kind === "select") {
              const picked = coerceSelectAnswersForField(item.label, value, item.options, Boolean(item.multi));
              if (!picked.length) continue;
              value = picked.join(", ");
            }
            finalFills.push({ frameId: item.frameId, idx: item.idx, value, kind: "generated", label: item.label });
          } else if (isFormSpecificCompQuestion(item.label)) {
            // Salary/notice must always get an answer (prompt says so); small local models
            // still return answerable:false — surface it instead of silent "need your input"
            // (jobs-smartrecruiters-com-20260813T180741Z).
            generationErrors.push(`${item.label}: model returned no answer`);
          }
        } catch (err) {
          generationErrors.push(`${item.label}: ${err.message}`);
        }
      }
    }

    let matchedCount = 0;
    let generatedCount = 0;
    const byFrame = new Map();
    if (finalFills.length) {
      resultEl.textContent = "Filling in answers...";
      // Re-inject field-detector so label rematch works if the apply drawer remounted
      // (Workable) and wiped data-af-idx stamps while ChatGPT was generating.
      await injectPageScripts(tab.id, { applicationOnly: true });
      for (const f of finalFills) {
        if (!byFrame.has(f.frameId)) byFrame.set(f.frameId, []);
        byFrame.get(f.frameId).push({ idx: f.idx, value: f.value, label: f.label || "" });
      }
      for (const [frameId, answers] of byFrame) {
        const fillResults = await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [frameId] },
          func: fillGeneratedAnswersInPage,
          args: [answers],
        });
        filledCount += fillResults.reduce((sum, r) => sum + (r.result ? r.result.count : 0), 0);
      }
      matchedCount = finalFills.filter((f) => f.kind === "matched").length;
      generatedCount = finalFills.filter((f) => f.kind === "generated").length;
    }

    // Any idx-eligible field whose frame got no matches/generations at all (match-answers found
    // nothing, generation errored for every candidate, or the "gpt" manual provider skipped
    // generation entirely) never appears in finalFills, so the byFrame loop above never runs for
    // that frame and its data-af-idx stamps are left behind in the live DOM. Confirmed live on a
    // BambooHR form: a stray data-af-idx="0" survived on an unrelated field after such a run.
    // Beyond DOM clutter, a stale stamp risks colliding with a fresh idx from the next Autofill
    // run (idx numbering restarts at 0 each run), so every idx-eligible frame gets swept here
    // even when it had nothing to fill.
    const sweptFrameIds = new Set(byFrame.keys());
    const strayFrameIds = new Set(idxEligible.map((item) => item.frameId).filter((id) => !sweptFrameIds.has(id)));
    for (const frameId of strayFrameIds) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [frameId] },
        func: fillGeneratedAnswersInPage,
        args: [[]],
      });
    }

    // Optional second pass: only after the first GPT/select batch wrote something, and only
    // open a second ChatGPT tab if leftovers still need answers. Never when everything from
    // the first batch is already filled (no "confirm" GPT / no City double-open).
    let remainingGenerated = 0;
    const filledAfterFirstGpt = new Set(finalFills.map((f) => `${f.frameId}:${f.idx}`));
    const stillNeedsGptAfterFirst = allUnmatched.some(
      (u) =>
        (u.canGenerate || u.gptBatchEligible) &&
        u.idx !== undefined &&
        !filledAfterFirstGpt.has(`${u.frameId}:${u.idx}`)
    );
    if (
      (settings.answer_provider === "gpt-auto" || settings.answer_provider === "gpt-auto-headless") &&
      finalFills.length > 0 &&
      stillNeedsGptAfterFirst
    ) {
      try {
        resultEl.textContent = "Checking for remaining unanswered fields...";
        await injectPageScripts(tab.id, { applicationOnly: true });
        await new Promise((r) => setTimeout(r, 400));
        const remainingInjections = await executeInTab(
          tab.id,
          {
            func: runAutofillInPage,
            args: [
              profile,
              qaBank,
              {
                autofillTabId: tab.id,
                coverLetterText,
                noticeWeeks: settings && settings.notice_weeks != null ? settings.notice_weeks : 1,
                availabilitySnapMonday:
                  settings && settings.availability_snap_monday != null ? settings.availability_snap_monday : true,
              },
            ],
          },
          { applicationOnly: true }
        );
        const remainingValid = (remainingInjections || []).filter((i) => i.result);
        filledCount += remainingValid.reduce((sum, i) => sum + (i.result.filled || []).length, 0);
        const remainingUnmatched = remainingValid.flatMap((i) =>
          (i.result.unmatched || []).map((u) => ({ ...u, frameId: i.frameId }))
        );
        const remainingIdx = remainingUnmatched.filter((u) => u.idx !== undefined);
        let remGen = remainingIdx.filter((u) => u.canGenerate || u.gptBatchEligible);
        let remSelect = remainingIdx
          .filter((u) => Array.isArray(u.options))
          .map((u) => ({ ...u, options: realSelectOptions(u.options) }))
          .filter((u) => u.options.length > 1);
        {
          const selectKeys = new Set(remSelect.map((u) => `${u.frameId}:${u.idx}`));
          remGen = remGen.filter((u) => !selectKeys.has(`${u.frameId}:${u.idx}`));
        }
        const alreadyLabels = new Set(finalFills.map((f) => `${f.frameId}:${(f.label || "").toLowerCase()}`));
        remGen = remGen.filter((u) => !alreadyLabels.has(`${u.frameId}:${(u.label || "").toLowerCase()}`));
        remSelect = remSelect.filter((u) => !alreadyLabels.has(`${u.frameId}:${(u.label || "").toLowerCase()}`));
        const remCandidates = [
          ...remGen.map((c) => ({ ...c, kind: "text" })),
          ...remSelect.map((c) => ({
            ...c,
            kind: "select",
            multi: Boolean(c.multi) && !isHearAboutQuestion(c.label),
          })),
        ];
        // Second GPT only when leftovers still need answers — not when remCandidates is empty.
        if (remCandidates.length) {
          resultEl.textContent = `Answering ${remCandidates.length} remaining question(s) via GPT...`;
          const isHeadless = settings.answer_provider === "gpt-auto-headless";
          const jobDescription = el("jobDescription").value.trim();
          const company = el("company").value.trim();
          const promptData = await apiFetch("/prompt-preview-answers", {
            method: "POST",
            body: JSON.stringify({
              questions: remCandidates.map((c) => c.label),
              job_description: jobDescription,
              company,
              options_per_question: remCandidates.map((c) => (c.kind === "select" ? c.options : null)),
              multi_per_question: remCandidates.map((c) => (c.kind === "select" ? Boolean(c.multi) : false)),
              max_length_per_question: remCandidates.map((c) =>
                typeof c.maxLength === "number" && c.maxLength > 0 && c.maxLength < 5000 ? c.maxLength : null
              ),
              resume: tailoredResume,
              resume_text: uploadedResumeText,
            }),
          });
          const { delete_gpt_conversations: deleteConversation = true } = await apiFetch("/settings");
          const combined = `${promptData.system_prompt}\n\n${promptData.user_message}`;
          const remBaseStatus = resultEl.textContent;
          const rawResponse = isHeadless
            ? await runChatGptPromptHeadless(combined, deleteConversation)
            : await runChatGptPrompt(combined, deleteConversation, (step) => {
                resultEl.textContent = `${remBaseStatus}\n[${new Date().toLocaleTimeString()}] ${step}`;
              }, "answers");
          let parsed;
          try {
            const cleaned = sanitizeJsonControlChars(stripJsonFences(rawResponse));
            try {
              parsed = JSON.parse(cleaned);
            } catch (firstErr) {
              const extracted = extractFirstJsonValue(cleaned);
              if (extracted === cleaned) throw firstErr;
              parsed = JSON.parse(extracted);
            }
          } catch (err) {
            throw new Error(`Remaining-fields GPT reply wasn't valid JSON (${err.message})`);
          }
          const answers = Array.isArray(parsed && parsed.answers) ? parsed.answers : [];
          const byQuestionNumber = new Map();
          answers.forEach((ans, i) => {
            const n = Number(ans && ans.question_number);
            const key = Number.isInteger(n) && n >= 1 && n <= remCandidates.length ? n : i + 1;
            if (!byQuestionNumber.has(key)) byQuestionNumber.set(key, ans);
          });
          const remFills = [];
          remCandidates.forEach((item, i) => {
            const ans = byQuestionNumber.get(i + 1);
            if (!ans || ans.answerable === false || !ans.answer) return;
            let value = stripFormAnswerMarkdown(String(ans.answer));
            if (item.kind === "select") {
              const picked = coerceSelectAnswersForField(item.label, value, item.options, Boolean(item.multi));
              if (!picked.length) return;
              value = picked.join(", ");
            }
            remFills.push({ frameId: item.frameId, idx: item.idx, value, kind: "generated", label: item.label });
          });
          if (remFills.length) {
            await injectPageScripts(tab.id, { applicationOnly: true });
            const remByFrame = new Map();
            for (const f of remFills) {
              if (!remByFrame.has(f.frameId)) remByFrame.set(f.frameId, []);
              remByFrame.get(f.frameId).push({ idx: f.idx, value: f.value, label: f.label || "" });
            }
            for (const [frameId, answersList] of remByFrame) {
              const fillResults = await chrome.scripting.executeScript({
                target: { tabId: tab.id, frameIds: [frameId] },
                func: fillGeneratedAnswersInPage,
                args: [answersList],
              });
              filledCount += fillResults.reduce((sum, r) => sum + (r.result ? r.result.count : 0), 0);
            }
            remainingGenerated = remFills.length;
            generatedCount += remFills.length;
            for (const f of remFills) finalFills.push(f);
          }
        }
      } catch (err) {
        generationErrors.push(`Remaining fields: ${err && err.message ? err.message : err}`);
      }
    }

    // Final defensive re-check (see checkPhoneCountryPickerInPage's own comment for the full
    // trace) - Greenhouse's own app has been confirmed, live, to independently reset its phone
    // dial-code picker at some point DURING a run via its own deferred React scheduler, unrelated
    // to anything this extension directly does. Runs once, across all frames, only after every
    // other field on the page has already been processed - "outlasts" whatever mid-run reset
    // Greenhouse's own app does, rather than trying to prevent something outside this extension's
    // control. Best-effort: must never block or fail the rest of Auto Fill's own reporting.
    let phoneCountryRefixed = false;
    try {
      const checkResults = await executeInTab(
        tab.id,
        { func: checkPhoneCountryPickerInPage, args: [profile] },
        { applicationOnly: true }
      );
      if (checkResults.some((r) => r.result && r.result.wasWrong)) {
        // Re-runs runAutofillInPage itself rather than a separate, weaker re-implementation -
        // it's the same code that already commits this field correctly via real clicks earlier
        // in the run (a standalone fiber-only re-fill attempt was tried and confirmed live NOT
        // to work - see checkPhoneCountryPickerInPage's own comment). Most other fields' own
        // fillSingle/isReactSelectAlreadySet checks short-circuit quickly when already correct,
        // so this mainly just re-does the one thing that's actually still wrong.
        // Re-injected defensively first, same as before fillGeneratedAnswersInPage above -
        // runAutofillInPage depends on field-detector.js's own globals (collectFormFields etc.),
        // which could be gone if anything remounted the page's own DOM since the first run.
        await injectPageScripts(tab.id, { applicationOnly: true });
        await executeInTab(
          tab.id,
          { func: runAutofillInPage, args: [profile, qaBank, { onlyPhoneCountry: true, autofillTabId: tab.id }] },
          { applicationOnly: true }
        );
        const recheckResults = await executeInTab(
          tab.id,
          { func: checkPhoneCountryPickerInPage, args: [profile] },
          { applicationOnly: true }
        );
        phoneCountryRefixed = recheckResults.some((r) => r.result && r.result.checked && !r.result.wasWrong);
      }
    } catch {
      /* best-effort - a failure here shouldn't affect anything else Auto Fill already did */
    }

    const filledKeys = new Set(finalFills.map((f) => `${f.frameId}:${f.idx}`));
    const shouldReportNeedsHuman = (u) => {
      const lab = (u.label || "").trim();
      if (u.type === "password") return false;
      if (/^(choose password|retype password|middle name|notification|hear more about career opportunities|powered by peopleforce)$/i.test(lab)) {
        return false;
      }
      if (/^autofill application\b/i.test(lab)) return false;
      if (/^(facebook|twitter|instagram|tiktok|xing)\b/i.test(lab)) return false;
      if (/^captcha\b|security\s*code|verification\s*code|confirm you.?re a human|8-character code/i.test(lab)) return false;
      if (/^salutation\b/i.test(lab)) return false;
      if (lab.length > 160) return false;
      return true;
    };
    const needsHuman = allUnmatched
      .filter((u) => u.idx === undefined || !filledKeys.has(`${u.frameId}:${u.idx}`))
      .filter(shouldReportNeedsHuman);

    const generatedNote = [matchedCount && `${matchedCount} matched`, generatedCount && `${generatedCount} generated`]
      .filter(Boolean)
      .join(", ");
    await snapshotConsoleLogsFromTab(tab.id);
    resultEl.textContent = `Filled ${filledCount} field(s)${generatedNote ? ` (${generatedNote})` : ""}.${
      needsHuman.length
        ? ` ${needsHuman.length} need your input: ${needsHuman.map((u) => u.label || "(no label)").join(", ")}.`
        : ""
    }${matchErrors.length ? ` Saved-answer check failed: ${matchErrors.join("; ")}.` : ""}${
      generationErrors.length ? ` ${generationErrors.length} generation failure(s): ${generationErrors.join("; ")}.` : ""
    }${remainingGenerated ? ` (+${remainingGenerated} remaining-field answer(s))` : ""}${
      phoneCountryRefixed ? " Corrected the phone country code, which the site's own app reset mid-run." : ""
    }${gptManualNote}${formatApiCostAcc(apiCostAcc)}`;
  } catch (err) {
    resultEl.textContent = `Auto Fill failed: ${err.message}`;
  } finally {
    el("autofillBtn").disabled = false;
  }
});

// A separate, explicit step from Auto Fill — attaching a file to the page is more consequential
// than filling text (it's what actually gets submitted), so it only runs when clicked, never as
// a side effect of Auto Fill. Works on any site now (not just Workday) — the targeting logic in
// attachResumeFileInPage itself is what tells the real "Resume" field apart from a site's own
// "autofill your whole application from your resume" convenience widget, which only Workday
// actually wants targeted (it's the mandatory first step of that specific flow there).
el("attachResumeBtn").addEventListener("click", async () => {
  const resultEl = el("attachResumeResult");
  el("attachResumeBtn").disabled = true;
  try {
    const tab = await getPanelTab();
    if (!tab?.id) {
      resultEl.textContent = "No job tab is attached to this panel.";
      return;
    }
    const uploadedMode = isUploadedResumeMode();
    let resumeSource = null;
    if (uploadedMode) {
      const resumeId = el("resumeSelect").value;
      if (resumeId) resumeSource = await fetchResumeFileBase64(resumeId);
      if (!resumeSource) {
        resultEl.textContent = "Pick a resume on 1 · Job first.";
        return;
      }
      // Prefer the filename from the /resumes list (option dataset) over Content-Disposition —
      // names with spaces only come back as filename*= and used to parse as the bare fallback
      // "resume" (shown on some ATS upload widgets as ".resume"). Confirmed for Stefan Iacob
      // stack resumes ("Stefan Iacob.pdf"); profiles whose files had no spaces were unaffected.
      const selectedOpt = el("resumeSelect").selectedOptions && el("resumeSelect").selectedOptions[0];
      const listFilename = selectedOpt && selectedOpt.dataset && selectedOpt.dataset.filename;
      if (listFilename) resumeSource.filename = listFilename;
    } else if (lastGeneratedPdf) {
      resumeSource = { base64: lastGeneratedPdf.base64, filename: lastGeneratedPdf.filename, mimeType: "application/pdf" };
    } else {
      resultEl.textContent = "Click Generate PDF first.";
      return;
    }
    resultEl.textContent = "Attaching...";
    const attachResults = await executeInTab(
      tab.id,
      {
        func: attachResumeFileInPage,
        args: [resumeSource.base64, resumeSource.filename, resumeSource.mimeType, isWorkdayHostname(new URL(tab.url).hostname)],
      },
      { applicationOnly: true }
    );
    const attached = attachResults.some((i) => i.result && i.result.attached);
    if (attached) {
      const hit = attachResults.find((i) => i.result && i.result.attached);
      const labelNote = hit.result.label ? ` → ${hit.result.label}` : "";
      resultEl.textContent = `Resume file attached (${resumeSource.filename})${labelNote}.`;
    } else {
      const reason =
        attachResults.map((i) => i.result && i.result.reason).filter(Boolean)[0] ||
        "No Resume/CV upload field found on this page.";
      resultEl.textContent = reason;
    }
  } catch (err) {
    resultEl.textContent = `Attach failed: ${err.message}`;
  } finally {
    el("attachResumeBtn").disabled = false;
  }
});

el("learnBtn").addEventListener("click", async () => {
  const resultEl = el("autofillResult");
  resultEl.textContent = "Learning...";
  el("learnBtn").disabled = true;
  try {
    const tab = await getPanelTab();
    if (!tab?.id) {
      resultEl.textContent = "No job tab is attached to this panel.";
      return;
    }
    // Same shared field-detector.js Auto Fill uses (see its handler above) - Learn calls the
    // identical collectFormFields(), so it can't find a different set of fields than Auto Fill
    // did, or resolve a label differently, on the same page.
    await injectPageScripts(tab.id, { applicationOnly: true });
    const injections = await executeInTab(tab.id, { func: runLearnInPage }, { applicationOnly: true });
    const learnedPairs = injections.filter((i) => i.result).flatMap((i) => i.result);
    if (!learnedPairs.length) {
      resultEl.textContent = "Nothing to learn — no filled-in fields found on this page.";
      return;
    }
    const existing = await apiFetch("/qa");
    const merged = mergeQaEntries(existing, learnedPairs);
    await apiFetch("/qa", { method: "PUT", body: JSON.stringify(merged) });
    resultEl.textContent = `Learned ${merged.length - existing.length} new answer(s) (${merged.length} total saved).`;
  } catch (err) {
    resultEl.textContent = `Learn failed: ${err.message}`;
  } finally {
    el("learnBtn").disabled = false;
  }
});

el("saveSampleBtn").addEventListener("click", async () => {
  const resultEl = el("saveSampleResult");
  resultEl.textContent = "Capturing...";
  el("saveSampleBtn").disabled = true;
  try {
    const [profile, qaBankRaw] = await Promise.all([apiFetch("/profile"), apiFetch("/qa")]);
    const qaBank = filterQaBankForAutofill(qaBankRaw);
    const tab = await getPanelTab();
    if (!tab?.id) {
      resultEl.textContent = "No job tab is attached to this panel.";
      return;
    }
    // Same shared field-detector.js Auto Fill/Learn use (see their handlers) - a captured
    // sample previously ran its own separately-drifting copy of detection, so it could report
    // fields/labels that no longer matched what a real Auto Fill run would actually see.
    await injectPageScripts(tab.id);
    const injections = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: captureSampleInPage,
      args: [profile, qaBank],
    });
    const valid = injections.filter((i) => i.result);
    if (!valid.length) {
      resultEl.textContent = "Nothing captured — this page may block script injection.";
      return;
    }
    const gptRunLogText =
      (activeGptRunLog && formatGptRunLogText(activeGptRunLog)) ||
      (await getStoredGptRunLogText(myTabId)) ||
      "";
    const body = {
      page_url: tab.url || "",
      frames: valid.map((i) => ({
        frame_id: i.frameId,
        url: i.result.url,
        html: i.result.html,
        fields: i.result.fields,
        console_log: consoleLogForFrame(tab.id, i.frameId, i.result.console_log),
      })),
      gpt_run_log: gptRunLogText || null,
    };
    const data = await apiFetch("/save-sample", { method: "POST", body: JSON.stringify(body) });
    const hasLog = valid.some((i) => consoleLogForFrame(tab.id, i.frameId, i.result.console_log).trim());
    const hasGpt = Boolean(gptRunLogText && gptRunLogText.trim());
    resultEl.textContent = `Saved ${data.saved.length} file(s): ${data.saved.join(", ")}${
      hasLog || hasGpt
        ? ` (includes${hasLog ? " console.log" : ""}${hasLog && hasGpt ? " +" : ""}${hasGpt ? " gpt-run.log" : ""})`
        : ""
    }`;
  } catch (err) {
    resultEl.textContent = `Save Sample failed: ${err.message}`;
  } finally {
    el("saveSampleBtn").disabled = false;
  }
});

// Shared by Mode + both provider selects below: PUT /settings replaces the whole object, so
// each fetches the current one first and only changes its own field - otherwise switching one
// (e.g. the answer provider) would silently reset everything else (prompt instructions,
// apply-root folder, model names, the OTHER provider, ...) back to whatever this fetch saw.
async function patchSetting(key, value, label) {
  const statusEl = el("providerStatus");
  statusEl.textContent = "Saving...";
  try {
    const settings = await apiFetch("/settings");
    settings[key] = value;
    await apiFetch("/settings", { method: "PUT", body: JSON.stringify(settings) });
    await applyTailorMode();
    statusEl.textContent = `${label}: ${value}.`;
  } catch (err) {
    statusEl.textContent = `Could not save: ${err.message}`;
  }
}

// Sticky across the whole side panel session (and browser restarts) rather than per-job -
// confirmed live, applications are worked through in batches from one source at a time
// (a list of LinkedIn links, then a separate list of Indeed links, ...), so re-picking the
// platform for every single job would be pure friction; you flip it once when you switch
// batches instead. chrome.storage.local (not the backend /settings) since this is a
// per-browser session preference, not a per-person profile fact.
async function loadStickyPlatform() {
  const { portalPlatform } = await chrome.storage.local.get(["portalPlatform"]);
  if (portalPlatform) el("platformSelect").value = portalPlatform;
}
el("platformSelect").addEventListener("change", () => {
  chrome.storage.local.set({ portalPlatform: el("platformSelect").value });
});
loadStickyPlatform();

// Explicitly requested: picking a platform in one already-open tab's panel should update every
// OTHER already-open tab's own panel too, not just apply to tabs opened later - working through
// a batch of jobs from the same source often means several tabs are already open at once.
// chrome.storage.local itself is already shared browser-wide, but each panel only ever read it
// ONCE at its own load time - this reacts live to a change made in a DIFFERENT tab's panel.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === "local" && changes.portalPlatform) {
    el("platformSelect").value = changes.portalPlatform.newValue;
  }
});

// Pushes one application's record into the local per-person/per-day log a separate
// end-of-day pass reads back to push into the Portal (see PortalLogEntry/compute_person_day_dir
// on the companion-service side) - a manual, explicit action rather than firing automatically
// off Generate JSON/Auto Fill, since not every generation is a real application you want
// tracked (tailoring experiments, re-runs, etc.).
function buildPortalLogEntryFromPanel() {
  // Prefer the Job-step mode control; fall back to which Resume section is visible.
  const tailor = !isUploadedResumeMode();
  let resumeStack;
  let description;
  if (tailor) {
    // Resume dropdown always picks "Full" for a tailored bid regardless of the job's own
    // tech stack, since the resume itself was generated fresh for this specific posting
    // rather than picked from a fixed set of pre-made stack-labeled resumes. Description is
    // the literal word "Tailor" (NOT the stack name) - confirmed live against real existing
    // Portal rows: the specific stack already shows separately via the Resume column's own
    // "[Full]"/"[Java]" bracket, so Description just marks the bid TYPE (tailored or not),
    // same convention already used by real, pre-existing entries in the Portal.
    resumeStack = "Full";
    description = "Tailor";
  } else {
    const selectedOption = el("resumeSelect").selectedOptions[0];
    resumeStack = (selectedOption && selectedOption.dataset.stack) || "";
    description = resumeStack ? `${resumeStack} - not tailor` : "not tailor";
  }
  return {
    platform: el("platformSelect").value,
    company: el("company").value.trim(),
    job_title: el("jobTitle").value.trim(),
    url: el("jobUrl").value.trim(),
    tailor,
    resume_stack: resumeStack,
    description,
  };
}

// One button, one action: writes today's local log entry AND pushes it into the real Portal
// in a single click - merged from two separate buttons/steps now that the Portal push itself
// (companion-service's /portal-sync, a real out-of-band headless Chromium browser via
// Playwright) is confirmed working live. The actual Portal automation now runs entirely
// server-side - no chrome.tabs/chrome.scripting involved at all, so this never hijacks or
// even opens any tab the user can see.
el("portalLogBtn").addEventListener("click", async () => {
  const resultEl = el("portalLogResult");
  resultEl.textContent = "Saving...";
  el("portalLogBtn").disabled = true;
  try {
    const profile = await apiFetch("/profile");
    const entry = buildPortalLogEntryFromPanel();
    if (!entry.company || !entry.job_title || !entry.url) {
      resultEl.textContent = "Fill in Company, Job Title, and Job URL first.";
      return;
    }

    const logResult = await apiFetch("/portal-log", { method: "POST", body: JSON.stringify(entry) });
    resultEl.textContent = `Saved to today's Portal log for ${profile.contact.name || "this profile"} - syncing to the Portal...`;

    try {
      const outcome = await apiFetch("/portal-sync", { method: "POST", body: JSON.stringify(entry) });
      if (outcome && outcome.ok) {
        await apiFetch("/portal-log/mark-synced", { method: "POST", body: JSON.stringify({ indices: [logResult.index] }) });
        resultEl.textContent = outcome.alreadyExists
          ? `Already in the Portal (same profile + today's date) - saved locally, not adding a duplicate: ${entry.company} - ${entry.job_title}.`
          : `Saved and synced to the Portal: ${entry.company} - ${entry.job_title}.`;
      } else {
        resultEl.textContent = `Saved locally, but the Portal push failed: ${(outcome && outcome.error) || "unknown error"}.`;
      }
    } catch (syncErr) {
      resultEl.textContent = `Saved locally, but the Portal push failed: ${syncErr.message}`;
    }
  } catch (err) {
    resultEl.textContent = `Could not save: ${err.message}`;
  } finally {
    el("portalLogBtn").disabled = false;
  }
});

if (el("company")) el("company").addEventListener("input", updateJobContextPreview);
if (el("jobTitle")) el("jobTitle").addEventListener("input", updateJobContextPreview);
if (el("resumeModeSelect")) {
  el("resumeModeSelect").addEventListener("change", async () => {
    const tailorMode = el("resumeModeSelect").value === "true";
    try {
      await apiFetch("/tailor-mode", { method: "PUT", body: JSON.stringify({ tailor_mode: tailorMode }) });
      await applyTailorMode();
    } catch (err) {
      const preview = el("jobContextPreview");
      if (preview) preview.textContent = `Could not save resume mode: ${err.message}`;
    }
  });
}
refreshStatus();
updateJobContextPreview();
applyTailorMode();
scrapeCurrentTab();

// The side panel stays open/docked across tab switches, so it never unloads when
// you go edit Settings in another tab — pick up changes when the window (or this
// panel) regains focus instead of requiring an explicit refresh every time.
window.addEventListener("focus", () => {
  refreshStatus();
  updateJobContextPreview();
  applyTailorMode();
  reclaimPendingPanelFields();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    refreshStatus();
    updateJobContextPreview();
    applyTailorMode();
    reclaimPendingPanelFields();
  }
});
reclaimPendingPanelFields();

// Global keyboard shortcuts (manifest.json's "commands", relayed by background.js's
// chrome.commands.onCommand listener) - every open side panel instance receives this same
// broadcast, so `message.tabId !== myTabId` filters out every tab EXCEPT the one this specific
// panel belongs to, rather than every open panel acting on the shortcut at once.
const SHORTCUT_BUTTON_IDS = {
  "extract-from-page": "scrapeBtn",
  "generate-pdf": "renderBtn",
  "auto-fill": "autofillBtn",
  "learn-page": "learnBtn",
  "save-sample": "saveSampleBtn",
  "attach-resume": "attachResumeBtn",
  "portal-sync": "portalLogBtn",
  "open-settings": "settingsBtn",
  "refresh-panel": "refreshBtn",
};

const SHORTCUT_PANEL_TAB = {
  "extract-from-page": "tab-job",
  "generate-json": "tab-resume",
  "generate-pdf": "tab-resume",
  "auto-fill": "tab-apply",
  "learn-page": "tab-apply",
  "save-sample": "tab-apply",
  "attach-resume": "tab-apply",
  "portal-sync": "tab-apply",
};
// TEMPORARY diagnostic logging - see background.js's own note on the same investigation.
chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === PANEL_FIELD_UPDATE_TYPE) {
    if (message.ownerTabId !== myTabId) return;
    if (applyPanelFieldUpdate(message)) {
      clearPanelFieldUpdate(myTabId);
    }
    return;
  }
  if (message.type !== "SHORTCUT") return;
  console.log("[shortcut-debug] panel received message:", message, "myTabId:", myTabId);
  if (message.tabId !== myTabId) {
    console.log("[shortcut-debug] ignored - not this panel's tab");
    return;
  }
  // "Generate JSON" and "Copy prompt for GPT" share one shortcut - only one of the two is ever
  // visible at a time (see applyTailorMode's isManualGpt toggle), so this fires whichever one
  // currently is, rather than needing a separate shortcut for each.
  const panelTab = SHORTCUT_PANEL_TAB[message.command];
  if (panelTab) switchPanelTab(panelTab);

  const targetId =
    message.command === "generate-json"
      ? el("copyPromptBtn").style.display !== "none"
        ? "copyPromptBtn"
        : "generateBtn"
      : SHORTCUT_BUTTON_IDS[message.command];
  const btn = targetId && el(targetId);
  console.log("[shortcut-debug] target button:", targetId, "found:", !!btn, "disabled:", btn && btn.disabled, "hidden:", btn && btn.style.display === "none");
  // Run even when the button sits on a hidden tab panel (only inline display:none blocks GPT copy path).
  if (btn && !btn.disabled && btn.style.display !== "none") btn.click();
});
