/**
 * Shared autofill widget drivers (page world).
 * Control-type first: async typeahead/combobox helpers used by Auto Fill injects.
 * Loaded via chrome.scripting.executeScript files[] alongside field-detector.js.
 */
(function () {
  "use strict";

  if (window.__afWidgets && window.__afWidgets.__version === "5") return;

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
    const code = key === "Enter" ? "Enter" : key === "Escape" ? "Escape" : key === "ArrowDown" ? "ArrowDown" : key;
    const init = {
      key,
      code,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    for (const type of ["keydown", "keypress", "keyup"]) {
      try {
        el.dispatchEvent(new KeyboardEvent(type, init));
      } catch {
        el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
      }
    }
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

  function workdayPromptRoot(el) {
    if (!el || !el.closest) return null;
    return (
      el.closest('[data-automation-id="multiSelectContainer"]') ||
      el.closest('[data-automation-id="multiselectInputContainer"]') ||
      el.closest('[data-uxi-widget-type="multiselect"]') ||
      el.closest('[data-automation-id^="formField-"]') ||
      null
    );
  }

  function looksLikePhoneCodeOption(text) {
    return /\(\s*\+\d{1,4}\s*\)/.test(String(text || "")) || /^\+\d{1,4}$/.test(String(text || "").trim());
  }

  /**
   * Collect visible prompt/listbox options. When anchor is set, prefer options tied to that
   * field so hear-about LinkedIn cannot click leftover Country Phone Code rows
   * (leidos 20261201T201449Z clicked "Poland (+48)" while LinkedIn was still typed in Search).
   */
  function collectPromptOptions(anchor) {
    const root = workdayPromptRoot(anchor);
    const listboxIds = new Set();
    if (anchor) {
      for (const attr of ["aria-controls", "aria-owns", "aria-activedescendant"]) {
        const raw = (anchor.getAttribute && anchor.getAttribute(attr)) || "";
        for (const id of String(raw).split(/\s+/)) {
          if (id) listboxIds.add(id);
        }
      }
    }

    const nodes = [
      ...document.querySelectorAll('[data-automation-id="promptOption"]'),
      ...document.querySelectorAll('[data-automation-id="promptLeafNode"], [data-automation-id="menuItem"]'),
      ...document.querySelectorAll('[role="option"], [role="listbox"] [role="option"]'),
    ];
    const seen = new Set();
    const scoped = [];
    const global = [];
    for (const n of nodes) {
      if (!isVisible(n) || seen.has(n)) continue;
      const text = cleaned(n);
      if (!text || /^(loading|searching|no (options|matches)|type to search)/i.test(text)) continue;
      seen.add(n);
      const item = { el: n, text };
      let inScope = false;
      if (root && root.contains(n)) inScope = true;
      if (!inScope && listboxIds.size) {
        const list = n.closest('[role="listbox"], [data-automation-id*="prompt"], [id]');
        if (list && list.id && listboxIds.has(list.id)) inScope = true;
      }
      // Active popup often portals outside the field — keep rows that share the open overlay
      // near this multiselect, but never mix phone-code rows into a LinkedIn source search.
      if (!inScope) {
        const popup = n.closest('[data-automation-id*="promptDropDown"], [data-automation-id*="popup"], [class*="wd-popup"]');
        if (popup && isVisible(popup) && root) {
          // Still allow portal options when searching; filtered later for hear-about.
          inScope = true;
        }
      }
      (inScope ? scoped : global).push(item);
    }
    return scoped.length ? scoped : global;
  }

  function pickOption(options, desiredText, opts) {
    const target = String(desiredText || "")
      .toLowerCase()
      .trim();
    if (!target || !options.length) return null;
    const hearAbout = Boolean(opts && opts.hearAbout);
    const usable = (t) => {
      if (!t || /^https?:\/\//i.test(t)) return false;
      // Never let dial-code leftovers satisfy a LinkedIn / source search.
      if (hearAbout && looksLikePhoneCodeOption(t)) return false;
      return true;
    };
    const norm = (t) => t.toLowerCase().trim();
    // LinkedIn source: ONLY LinkedIn-* rows (leidos 20261201T201449Z: first-row fallback
    // clicked "Poland (+48)" from an open phone-code menu).
    if (/^linkedin$/i.test(target) || hearAbout) {
      const linkedInRows = options.filter((o) => usable(o.text) && /linkedin/i.test(o.text));
      if (linkedInRows.length) return linkedInRows[0];
      if (/^linkedin$/i.test(target)) return null;
    }
    return (
      options.find((o) => usable(o.text) && norm(o.text) === target) ||
      options.find((o) => usable(o.text) && (norm(o.text).startsWith(target) || norm(o.text).includes(target))) ||
      options.find((o) => usable(o.text) && target.includes(norm(o.text)) && norm(o.text).length >= 4) ||
      null
    );
  }

  function workdaySelectedChips(anchor) {
    const root = workdayPromptRoot(anchor) || document;
    return [
      ...root.querySelectorAll(
        '[data-automation-id="selectedItem"], [data-automation-id="promptSelectedItem"], [data-automation-id="menuItemSelected"]'
      ),
    ]
      .map(cleaned)
      .filter(Boolean);
  }

  function displayLooksCommitted(el, desiredText) {
    if (!el) return false;
    const want = String(desiredText || "")
      .toLowerCase()
      .trim();
    const selected = workdaySelectedChips(el);
    if (selected.some((t) => /linkedin/i.test(want) && /linkedin/i.test(t) && !/^https?:/i.test(t))) {
      return true;
    }
    if (selected.some((t) => t.toLowerCase() === want || t.toLowerCase().includes(want))) return true;
    // Workday multiselect Search box keeps the filter text in .value after typing — that is
    // NOT a commit (leidos 20261201T201449Z: value="LinkedIn" while promptSelectionLabel empty).
    if (looksLikeWorkdayPrompt(el) || (el.getAttribute && el.getAttribute("data-automation-id") === "searchBox")) {
      return false;
    }
    const v = String(el.value || "").trim();
    if (v && (v.toLowerCase() === want || (/linkedin/i.test(want) && /linkedin/i.test(v) && !/^https?:/i.test(v)))) {
      return true;
    }
    return false;
  }

  /** Close leftover Workday listboxes / prompts so the next field does not click their options. */
  function dismissOpenWorkdayMenus(exceptEl) {
    const escTargets = new Set();
    if (exceptEl) escTargets.add(exceptEl);
    for (const el of document.querySelectorAll(
      '[data-automation-id="searchBox"], [data-uxi-widget-type="selectinput"], button[aria-haspopup="listbox"][aria-expanded="true"], [role="combobox"][aria-expanded="true"]'
    )) {
      escTargets.add(el);
    }
    for (const el of escTargets) {
      try {
        dispatchKey(el, "Escape");
      } catch {
        /* ignore */
      }
    }
    try {
      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          keyCode: 27,
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    } catch {
      /* ignore */
    }
    // Blur active search so "Expanded" prompt chrome collapses.
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    } catch {
      /* ignore */
    }
  }

  async function pressWorkdaySearchEnter(element, { clickSearchButton = true } = {}) {
    // Single Enter on the search input (enterkeyhint=search). Do not spam keydown+keypress+
    // keyup twice — paloalto 20261201T202409Z typed/searched LinkedIn many times.
    dispatchKey(element, "Enter");
    if (!clickSearchButton) return;
    const root = workdayPromptRoot(element) || (element.closest && element.closest("div")) || document;
    const searchBtn =
      (root.querySelector &&
        root.querySelector(
          '[data-automation-id="promptSearchButton"], [data-uxi-selectinputicon-type="promptSearchButton"]'
        )) ||
      null;
    if (searchBtn && isVisible(searchBtn)) {
      console.info("[Auto Fill][async-typeahead] clicking promptSearchButton");
      simulateClick(searchBtn);
      await sleep(200);
    }
  }

  /**
   * Async typeahead: type ONCE → Enter ONCE → wait for options → click first match.
   * Returns true if committed, false if attempted and failed, null if not applicable (caller continues).
   */
  async function fillAsyncTypeahead(element, desiredText, opts) {
    const options = opts || {};
    const forceEnter = options.pressEnter !== false;
    const label = fieldLabelNear(element);
    const hearAbout = isHearAboutLabel(label) || Boolean(options.force && /linkedin/i.test(String(desiredText || "")));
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

    // Hear-about LinkedIn: retry if empty is OK, but cap at 2 type attempts total — not ~7
    // (paloaltonetworks 20261201T202409Z). User: retry when not filled, don't spam.
    const HEAR_ABOUT_MAX_ATTEMPTS = 2;
    let hearAttempt = 0;
    if (hearAbout && element.getAttribute) {
      hearAttempt = Number(element.getAttribute("data-af-hear-about-attempts") || "0") || 0;
      if (hearAttempt >= HEAR_ABOUT_MAX_ATTEMPTS) {
        console.info(
          `[Auto Fill][async-typeahead] skip — already tried LinkedIn ${hearAttempt}/${HEAR_ABOUT_MAX_ATTEMPTS} times`
        );
        return false;
      }
    }

    const want = String(desiredText).trim();
    const runOneAttempt = async (attemptNo) => {
      console.info(
        `[Auto Fill][async-typeahead] start desired="${desiredText}" attempt=${attemptNo}/${HEAR_ABOUT_MAX_ATTEMPTS} hearAbout=${hearAbout} label="${label.slice(0, 80)}"`
      );

      dismissOpenWorkdayMenus(element);
      await sleep(100);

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
      await sleep(100);

      // Retype only when empty / wrong — if value already equals desired, just Enter.
      if (String(element.value || "").trim().toLowerCase() !== want.toLowerCase()) {
        nativeSet(element, "");
        await sleep(40);
        nativeSet(element, want);
        await sleep(hearAbout || workdayPrompt ? 350 : 180);
      }

      if (forceEnter) {
        console.info(`[Auto Fill][async-typeahead] pressing Enter for "${desiredText}" (attempt ${attemptNo})`);
        await pressWorkdaySearchEnter(element, { clickSearchButton: true });
        await sleep(hearAbout || workdayPrompt ? 600 : 250);
      }

      let match = null;
      const maxPolls = hearAbout ? 12 : workdayPrompt ? 20 : 15;
      const pollMs = hearAbout || workdayPrompt ? 160 : 120;
      for (let i = 0; i < maxPolls && !match; i++) {
        await sleep(pollMs);
        const opts = collectPromptOptions(element);
        match = pickOption(opts, desiredText, { hearAbout });
        if (!match && hearAbout && /^linkedin$/i.test(want) && opts.length) {
          match =
            opts.find((o) => /linkedin/i.test(o.text) && !looksLikePhoneCodeOption(o.text)) ||
            opts.find((o) => o.text && !looksLikePhoneCodeOption(o.text)) ||
            null;
        }
      }

      if (!match) {
        console.info(
          `[Auto Fill][async-typeahead] no options matched "${desiredText}" (attempt ${attemptNo})`
        );
        dismissOpenWorkdayMenus(element);
        return false;
      }

      console.info(`[Auto Fill][async-typeahead] clicking option "${match.text}"`);
      simulateClick(match.el);
      await sleep(400);

      const ok =
        displayLooksCommitted(element, desiredText) || (hearAbout && /linkedin/i.test(match.text));
      console.info(
        `[Auto Fill][async-typeahead] ${ok ? "COMMITTED" : "FAILED"} via "${match.text}" (attempt ${attemptNo})`
      );
      dismissOpenWorkdayMenus(element);
      return ok;
    };

    if (hearAbout) {
      // Up to 2 attempts only when still unfilled after the first.
      for (let n = hearAttempt + 1; n <= HEAR_ABOUT_MAX_ATTEMPTS; n++) {
        if (element.setAttribute) element.setAttribute("data-af-hear-about-attempts", String(n));
        if (await runOneAttempt(n)) return true;
        if (displayLooksCommitted(element, desiredText)) return true;
      }
      return false;
    }

    return runOneAttempt(1);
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
    __version: "5",
    fillAsyncTypeahead,
    waitForWorkdayReady,
    collectPromptOptions,
    looksLikeWorkdayPrompt,
    dismissOpenWorkdayMenus,
  };
})();
