/**
 * Shared autofill widget drivers (page world).
 * Control-type first: async typeahead/combobox helpers used by Auto Fill injects.
 * Loaded via chrome.scripting.executeScript files[] alongside field-detector.js.
 */
(function () {
  "use strict";

  if (window.__afWidgets && window.__afWidgets.__version === "2") return;

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function cleaned(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("svg, script, style, [aria-hidden='true']").forEach((n) => n.remove());
    return (clone.textContent || "").replace(/\s+/g, " ").trim();
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function isWorkdayHost() {
    return /(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$/i.test(location.hostname || "");
  }

  function looksLikeWorkdayPrompt(el) {
    if (!el || !el.closest) return false;
    if (
      el.closest(
        '[data-automation-id*="prompt"], [data-automation-id="multiselectInputContainer"], [data-automation-id="searchBox"]'
      )
    ) {
      return true;
    }
    if (el.getAttribute && /prompt/i.test(el.getAttribute("data-automation-id") || "")) return true;
    // Workday search inputs near prompt chrome
    if (isWorkdayHost() && el.tagName === "INPUT" && el.getAttribute("placeholder")) {
      const ph = el.getAttribute("placeholder") || "";
      if (/search|type|select/i.test(ph)) return true;
    }
    return false;
  }

  function fieldLabelNear(el) {
    if (!el) return "";
    if (typeof window.resolveOwnLabel === "function") {
      try {
        const t = window.resolveOwnLabel(el);
        if (t) return String(t);
      } catch {
        /* ignore */
      }
    }
    const aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
    if (aria) return aria;
    const labelled = el.getAttribute && el.getAttribute("aria-labelledby");
    if (labelled) {
      const node = document.getElementById(labelled.split(/\s+/)[0]);
      if (node) return cleaned(node);
    }
    return "";
  }

  function isHearAboutLabel(label) {
    const t = String(label || "");
    if (typeof window.detectCategory === "function") {
      try {
        if (window.detectCategory(t) === "hear_about") return true;
      } catch {
        /* ignore */
      }
    }
    return /\b(how|where) did you (?:first |initially |originally |ever )?(hear|find|learn|discover)\b|\bwhere you found the job\b|\bfound the job posting\b|\bfirst find out about this (job|role|position)\b|\breferral source\b|\bapplication source\b/i.test(
      t
    );
  }

  function dispatchKey(el, key) {
    const keyCode = key === "Enter" ? 13 : key === "Escape" ? 27 : key === "ArrowDown" ? 40 : 0;
    const init = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent("keydown", init));
    el.dispatchEvent(new KeyboardEvent("keypress", init));
    el.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  function nativeSet(el, value) {
    const str = String(value ?? "");
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, str);
    else el.value = str;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function simulateClick(el) {
    if (!el) return;
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      try {
        el.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, view: window, buttons: 1 })
        );
      } catch {
        el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      }
    }
  }

  function collectPromptOptions() {
    const nodes = [
      ...document.querySelectorAll('[data-automation-id="promptOption"]'),
      ...document.querySelectorAll('[data-automation-id="promptLeafNode"], [data-automation-id="menuItem"]'),
      ...document.querySelectorAll('[role="option"], [role="listbox"] [role="option"]'),
    ];
    const seen = new Set();
    const out = [];
    for (const n of nodes) {
      if (!isVisible(n) || seen.has(n)) continue;
      const text = cleaned(n);
      if (!text || /^(loading|searching|no (options|matches)|type to search)/i.test(text)) continue;
      seen.add(n);
      out.push({ el: n, text });
    }
    return out;
  }

  function pickOption(options, desiredText) {
    const target = String(desiredText || "")
      .toLowerCase()
      .trim();
    if (!target || !options.length) return null;
    const usable = (t) => t && !/^https?:\/\//i.test(t);
    const norm = (t) => t.toLowerCase().trim();
    // LinkedIn source: prefer the first LinkedIn-* row after typeahead (user: type LinkedIn,
    // Enter, click first match) — leidos/palo/entrust/myhrabc 20261201T191xxxZ.
    if (/^linkedin$/i.test(target)) {
      const linkedInRows = options.filter((o) => usable(o.text) && /linkedin/i.test(o.text));
      if (linkedInRows.length) return linkedInRows[0];
      // After filtering to LinkedIn, Workday may still list only LinkedIn-* — if the list is
      // the typeahead result set, take the first visible row.
      const first = options.find((o) => usable(o.text));
      if (first) return first;
    }
    return (
      options.find((o) => usable(o.text) && norm(o.text) === target) ||
      options.find((o) => usable(o.text) && (norm(o.text).startsWith(target) || norm(o.text).includes(target))) ||
      options.find((o) => usable(o.text) && target.includes(norm(o.text)) && norm(o.text).length >= 4) ||
      null
    );
  }

  function displayLooksCommitted(el, desiredText) {
    if (!el) return false;
    const want = String(desiredText || "")
      .toLowerCase()
      .trim();
    // Workday selectedItem chips
    const selected = [
      ...document.querySelectorAll('[data-automation-id="selectedItem"], [data-automation-id="promptSelectedItem"]'),
    ]
      .map(cleaned)
      .filter(Boolean);
    if (selected.some((t) => /linkedin/i.test(want) && /linkedin/i.test(t) && !/^https?:/i.test(t))) {
      return true;
    }
    if (selected.some((t) => t.toLowerCase() === want || t.toLowerCase().includes(want))) return true;
    const v = String(el.value || "").trim();
    if (v && (v.toLowerCase() === want || (/linkedin/i.test(want) && /linkedin/i.test(v) && !/^https?:/i.test(v)))) {
      return true;
    }
    return false;
  }

  /**
   * Async typeahead: type → optional Enter (trigger network) → wait for options → click match.
   * Returns true if committed, false if attempted and failed, null if not applicable (caller continues).
   */
  async function fillAsyncTypeahead(element, desiredText, opts) {
    const options = opts || {};
    const forceEnter = options.pressEnter !== false;
    const label = fieldLabelNear(element);
    const hearAbout = isHearAboutLabel(label);
    const workdayPrompt = looksLikeWorkdayPrompt(element) || (isWorkdayHost() && hearAbout);
    // Do NOT treat every aria-autocomplete=list as async typeahead — SmartRecruiters City
    // (and similar location widgets) match that attribute and burned ~17s per pass with no
    // promptOption match (jobs-smartrecruiters-com-20261130T162618Z). Only force Enter/poll
    // for Workday prompts, hear-about, or explicit opts.force.
    const wantAsync = workdayPrompt || hearAbout || Boolean(options.force);

    if (!element || !desiredText || !wantAsync) return null;

    if (displayLooksCommitted(element, desiredText)) {
      console.info(`[Auto Fill][async-typeahead] already committed for "${desiredText}"`);
      return true;
    }

    console.info(
      `[Auto Fill][async-typeahead] start desired="${desiredText}" hearAbout=${hearAbout} workdayPrompt=${workdayPrompt} label="${label.slice(0, 80)}"`
    );

    try {
      element.scrollIntoView({ block: "center", inline: "nearest" });
    } catch {
      /* ignore */
    }
    simulateClick(element);
    try {
      element.focus();
    } catch {
      /* ignore */
    }
    await sleep(120);

    // Clear prior filter text
    nativeSet(element, "");
    await sleep(80);
    nativeSet(element, String(desiredText).trim());
    await sleep(workdayPrompt || hearAbout ? 350 : 200);

    if (forceEnter) {
      dispatchKey(element, "Enter");
      await sleep(workdayPrompt ? 500 : 250);
    }

    let match = null;
    const maxPolls = workdayPrompt || hearAbout ? 25 : 15;
    const pollMs = workdayPrompt || hearAbout ? 180 : 120;
    for (let i = 0; i < maxPolls && !match; i++) {
      await sleep(pollMs);
      match = pickOption(collectPromptOptions(), desiredText);
      if (!match && i === 8 && !forceEnter) {
        dispatchKey(element, "Enter");
      }
      if (!match && i === 5) {
        // Some Workday prompts need another input event to refetch
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }

    if (!match) {
      console.info(`[Auto Fill][async-typeahead] no options matched "${desiredText}" after poll`);
      dispatchKey(element, "Escape");
      return false;
    }

    console.info(`[Auto Fill][async-typeahead] clicking option "${match.text}"`);
    simulateClick(match.el);
    await sleep(350);

    if (displayLooksCommitted(element, desiredText) || /linkedin/i.test(match.text)) {
      console.info(`[Auto Fill][async-typeahead] COMMITTED via "${match.text}"`);
      return true;
    }

    // One retry click
    simulateClick(match.el);
    await sleep(300);
    const ok = displayLooksCommitted(element, desiredText) || /linkedin/i.test(match.text);
    console.info(`[Auto Fill][async-typeahead] ${ok ? "COMMITTED" : "FAILED"} after retry`);
    return ok;
  }

  /**
   * Wait until Workday questionnaire definition requests settle (Bee-style readiness).
   * Uses data-af-workday-questionnaire-requests if tracker present; else short idle wait on Workday.
   */
  async function waitForWorkdayReady(timeoutMs) {
    if (!isWorkdayHost()) return false;
    const budget = typeof timeoutMs === "number" ? timeoutMs : 8000;
    const start = Date.now();
    const attr = "data-af-workday-questionnaire-requests";
    // Install a lightweight tracker if Bee-style attribute isn't present yet
    if (!document.documentElement.hasAttribute(attr) && !window.__afWorkdayTrackerInstalled) {
      window.__afWorkdayTrackerInstalled = true;
      let inflight = 0;
      const set = () => document.documentElement.setAttribute(attr, String(inflight));
      set();
      const re = /\/questionnaire\/[^/?]+\/definition/;
      const origFetch = window.fetch;
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : input && input.url;
        if (url && re.test(String(url))) {
          inflight += 1;
          set();
          return Promise.resolve(origFetch.apply(this, arguments)).finally(() => {
            inflight = Math.max(0, inflight - 1);
            set();
          });
        }
        return origFetch.apply(this, arguments);
      };
    }

    let idleMs = 0;
    while (Date.now() - start < budget) {
      const n = Number(document.documentElement.getAttribute(attr) || "0");
      if (n <= 0) {
        idleMs += 150;
        if (idleMs >= 450) {
          console.info("[Auto Fill][workday-ready] idle");
          return true;
        }
      } else {
        idleMs = 0;
      }
      await sleep(150);
    }
    console.info("[Auto Fill][workday-ready] timeout");
    return false;
  }

  window.__afWidgets = {
    __version: "2",
    fillAsyncTypeahead,
    waitForWorkdayReady,
    collectPromptOptions,
    looksLikeWorkdayPrompt,
  };
})();
