/**
 * Shared autofill widget drivers (page world).
 * Control-type first: async typeahead/combobox helpers used by Auto Fill injects.
 * Loaded via chrome.scripting.executeScript files[] alongside field-detector.js.
 */
(function () {
  "use strict";

  if (window.__afWidgets && window.__afWidgets.__version === "11") return;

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

  /** Sonoco-style static listbox button — NOT the Search/typeahead moniker. */
  function looksLikeWorkdayListboxButton(el) {
    if (!el || el.tagName !== "BUTTON") return false;
    const popup = el.getAttribute("aria-haspopup") || "";
    if (popup !== "listbox" && popup !== "true") return false;
    if (el.getAttribute("data-automation-id") === "searchBox") return false;
    if (looksLikeWorkdayPrompt(el)) return false;
    return true;
  }

  function collectListboxOptions(anchor) {
    const ids = new Set();
    if (anchor && anchor.getAttribute) {
      for (const attr of ["aria-controls", "aria-owns"]) {
        for (const id of String(anchor.getAttribute(attr) || "").split(/\s+/)) {
          if (id) ids.add(id);
        }
      }
    }
    const nodes = [];
    for (const id of ids) {
      const box = document.getElementById(id);
      if (box) nodes.push(...box.querySelectorAll('[role="option"]'));
    }
    if (!nodes.length) {
      nodes.push(
        ...document.querySelectorAll('[role="listbox"][aria-expanded="true"] [role="option"], [role="listbox"] [role="option"]')
      );
      // Open Workday listboxes often render at document end without aria-expanded on the ul.
      if (!nodes.length) {
        for (const box of document.querySelectorAll('[role="listbox"]')) {
          if (isVisible(box)) nodes.push(...box.querySelectorAll('[role="option"]'));
        }
      }
    }
    const seen = new Set();
    const out = [];
    for (const n of nodes) {
      if (!isVisible(n) || seen.has(n)) continue;
      if (n.getAttribute("aria-disabled") === "true") continue;
      const text = cleaned(n);
      if (!text || /^select one$/i.test(text) || isGenericPlaceholderText(text)) continue;
      seen.add(n);
      out.push({ el: n, text });
    }
    return out;
  }

  function isGenericPlaceholderText(t) {
    return /^(select one|choose|select|please select)\b/i.test(String(t || "").trim());
  }

  function pickHearAboutListboxOption(options, desiredText) {
    const want = String(desiredText || "").trim();
    let match = pickOption(options, want, { hearAbout: true });
    if (match) return match;
    // Sonoco 20261201T203403Z: no LinkedIn — use job-board / web source.
    if (/^linkedin$/i.test(want) || !want) {
      match = options.find((o) => looksLikeLinkedInSource(o.text));
      if (match) return match;
      const prefs = [
        /website\s*\/\s*job board/i,
        /\bjob board\b/i,
        /\bcompany website\b/i,
        /\bwebsite\b/i,
        /\bonline\b/i,
      ];
      for (const re of prefs) {
        match = options.find((o) => re.test(o.text));
        if (match) return match;
      }
    }
    return null;
  }

  async function fillWorkdayListboxHearAbout(element, desiredText) {
    console.info(
      `[Auto Fill][listbox-hear] open static listbox for "${desiredText}"`
    );
    try {
      element.scrollIntoView({ block: "center", inline: "nearest" });
    } catch {
      /* ignore */
    }
    const expanded = element.getAttribute("aria-expanded") === "true";
    if (!expanded) {
      simulateClick(element);
      await sleep(200);
    }
    let opts = [];
    const start = Date.now();
    while (Date.now() - start < 4000) {
      opts = collectListboxOptions(element);
      if (opts.length) break;
      await sleep(120);
    }
    console.info(
      `[Auto Fill][listbox-hear] options=${opts.length} [${opts
        .slice(0, 8)
        .map((o) => o.text)
        .join(" | ")}]`
    );
    const match = pickHearAboutListboxOption(opts, desiredText);
    if (!match) {
      console.info(`[Auto Fill][listbox-hear] no suitable option for "${desiredText}"`);
      dispatchKey(element, "Escape");
      return false;
    }
    console.info(`[Auto Fill][listbox-hear] clicking "${match.text}"`);
    simulateClick(match.el);
    await sleep(300);
    const display = cleaned(element) || String(element.textContent || "").trim();
    const ok =
      looksLikeLinkedInSource(match.text) ||
      /website|job board|online/i.test(match.text) ||
      (display && !isGenericPlaceholderText(display));
    console.info(`[Auto Fill][listbox-hear] ${ok ? "COMMITTED" : "FAILED"} via "${match.text}" display="${display}"`);
    return ok;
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

  // Workday PANW misspells the source option as "Linkedln" (lowercase L, not I) —
  // paloaltonetworks-wd5…20261210T093139Z. Treat that as LinkedIn for commit/pick checks.
  function looksLikeLinkedInSource(text) {
    const t = String(text || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t || /^https?:\/\//i.test(t)) return false;
    const norm = t.replace(/linkedln/gi, "LinkedIn");
    return /\blinked\s*in\b/i.test(norm);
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
      // Committed chips are not dropdown choices (phone/LinkedIn selectedItem).
      if (n.getAttribute("data-automation-id") === "selectedItem") continue;
      if (n.closest && n.closest('[data-automation-id="selectedItemList"]')) continue;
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
      const linkedInRows = options.filter((o) => usable(o.text) && looksLikeLinkedInSource(o.text));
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
      .map((n) => {
        const aria = String(n.getAttribute("aria-label") || "")
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        const text = cleaned(n)
          .replace(/,?\s*press delete to clear value\.?/i, "")
          .trim();
        return aria || text;
      })
      .filter((t) => t && !/^\d+\s+items?\s+selected$/i.test(t));
  }

  function displayLooksCommitted(el, desiredText) {
    if (!el) return false;
    // Ignore "1 item selected, …" chrome; match the chip.
    const wantRaw = String(desiredText || "")
      .replace(/^\d+\s+items?\s+selected,?\s*/i, "")
      .trim();
    const want = wantRaw.toLowerCase();
    const selected = workdaySelectedChips(el).map((t) =>
      String(t || "")
        .replace(/,?\s*press delete to clear value\.?/i, "")
        .trim()
    );
    if (selected.some((t) => looksLikeLinkedInSource(wantRaw) && looksLikeLinkedInSource(t))) {
      return true;
    }
    if (selected.some((t) => t.toLowerCase() === want || t.toLowerCase().includes(want) || want.includes(t.toLowerCase()))) {
      return true;
    }
    // Dial chip "Poland (+48)" vs desired "Poland" / "+48" / "1 item selected, Poland (+48)".
    if (selected.some((t) => looksLikePhoneCodeOption(t) || /\(\s*\+\d{1,4}\s*\)/.test(t))) {
      if (/^\+?\d{1,4}$/.test(wantRaw) || /\bpoland\b/i.test(want) || /\(\s*\+\d{1,4}\s*\)/.test(wantRaw)) {
        const chipCode = (selected.join(" ").match(/\+\d{1,4}/) || [])[0];
        if (chipCode && (want.includes(chipCode.toLowerCase()) || /poland/i.test(want) || want === chipCode.toLowerCase())) {
          return true;
        }
        if (/poland/i.test(selected.join(" ")) && /poland/i.test(want)) return true;
      }
    }
    // Workday multiselect Search box keeps the filter text in .value after typing — that is
    // NOT a commit (leidos 20261201T201449Z: value="LinkedIn" while promptSelectionLabel empty).
    if (looksLikeWorkdayPrompt(el) || (el.getAttribute && el.getAttribute("data-automation-id") === "searchBox")) {
      return false;
    }
    const v = String(el.value || "").trim();
    if (v && (v.toLowerCase() === want || (looksLikeLinkedInSource(wantRaw) && looksLikeLinkedInSource(v)))) {
      return true;
    }
    return false;
  }

  function hearAboutAlreadyCommitted(el, desiredText) {
    if (displayLooksCommitted(el, desiredText || "LinkedIn")) return true;
    return workdaySelectedChips(el).some((t) => looksLikeLinkedInSource(t));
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
    for (let i = 0; i < 2; i++) {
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
    }
    // Clear stuck "Expanded" / empty Search spinner (entrust 20261201T202825Z).
    for (const clearBtn of document.querySelectorAll(
      '[data-automation-id="clearSearchButton"], [data-uxi-selectinputicon-type="clearSearchButton"]'
    )) {
      if (isVisible(clearBtn)) {
        try {
          simulateClick(clearBtn);
        } catch {
          /* ignore */
        }
      }
    }
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    } catch {
      /* ignore */
    }
  }

  /** Only real busy indicators near the open prompt — never global class*="loading"
   *  (myhrabc 20261201T203155Z: false positives skipped option picks forever). */
  function workdayPromptIsLoading(anchor) {
    const root = workdayPromptRoot(anchor);
    const scopes = [];
    if (root) scopes.push(root);
    for (const pop of document.querySelectorAll(
      '[data-automation-id*="promptDropDown"], [data-automation-id*="popup"], [data-automation-id="responsiveMonikerPrompt"], [class*="wd-popup"]'
    )) {
      if (isVisible(pop)) scopes.push(pop);
    }
    if (!scopes.length) scopes.push(document);
    for (const scope of scopes) {
      for (const n of scope.querySelectorAll('[aria-busy="true"], [role="progressbar"]')) {
        if (isVisible(n)) return true;
      }
      for (const n of scope.querySelectorAll(
        '[data-automation-id*="loading" i], [data-automation-id*="spinner" i], [data-automation-id*="busy" i]'
      )) {
        if (isVisible(n)) return true;
      }
    }
    return false;
  }

  async function waitPromptIdle(anchor, { timeoutMs = 4000, wantOptions = false } = {}) {
    const start = Date.now();
    let sawLoad = false;
    while (Date.now() - start < timeoutMs) {
      const loading = workdayPromptIsLoading(anchor);
      if (loading) sawLoad = true;
      const opts = collectPromptOptions(anchor);
      if (!loading && (!wantOptions || opts.length > 0 || (sawLoad && Date.now() - start > 400))) {
        return opts;
      }
      if (!loading && !wantOptions && Date.now() - start > 250) return opts;
      await sleep(100);
    }
    return collectPromptOptions(anchor);
  }

  function typeWorkdaySearch(el, text) {
    try {
      el.focus();
    } catch {
      /* ignore */
    }
    const proto = window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
    if (setter) setter.call(el, "");
    else el.value = "";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    let ok = false;
    try {
      if (typeof document.execCommand === "function") {
        document.execCommand("selectAll", false, null);
        ok = document.execCommand("insertText", false, text);
      }
    } catch {
      ok = false;
    }
    if (!ok || String(el.value || "") !== text) {
      if (setter) setter.call(el, text);
      else el.value = text;
      try {
        el.dispatchEvent(
          new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text })
        );
      } catch {
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    // Workday React often ignores bulk sets — feed characters if still empty.
    if (String(el.value || "").trim() !== text) {
      if (setter) setter.call(el, "");
      else el.value = "";
      el.dispatchEvent(new Event("input", { bubbles: true }));
      for (const ch of text) {
        try {
          el.dispatchEvent(
            new InputEvent("beforeinput", {
              bubbles: true,
              cancelable: true,
              inputType: "insertText",
              data: ch,
            })
          );
        } catch {
          /* ignore */
        }
        if (setter) setter.call(el, String(el.value || "") + ch);
        else el.value = String(el.value || "") + ch;
        try {
          el.dispatchEvent(
            new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: ch })
          );
        } catch {
          el.dispatchEvent(new Event("input", { bubbles: true }));
        }
        try {
          el.dispatchEvent(
            new KeyboardEvent("keydown", { key: ch, bubbles: true, cancelable: true, composed: true })
          );
          el.dispatchEvent(
            new KeyboardEvent("keyup", { key: ch, bubbles: true, cancelable: true, composed: true })
          );
        } catch {
          /* ignore */
        }
      }
    }
  }

  async function pressWorkdaySearchEnter(element, { clickSearchButton = false } = {}) {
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
   * Hear-about / Workday source:
   *   Search moniker: open → wait load → type → Enter → wait → select
   *   Static listbox (sonoco): open → wait options → click LinkedIn or Website/Job Board
   * Never click promptSearchButton for hear-about search (empty Expanded spinner).
   * Cap 2 attempts if still empty.
   */
  async function fillAsyncTypeahead(element, desiredText, opts) {
    const options = opts || {};
    const forceEnter = options.pressEnter !== false;
    const label = fieldLabelNear(element);
    const hearAbout = isHearAboutLabel(label) || Boolean(options.force && /linkedin/i.test(String(desiredText || "")));
    // Sonoco 20261201T203403Z: button Select One listbox — do NOT use Search/type/Enter path.
    if (hearAbout && looksLikeWorkdayListboxButton(element)) {
      return fillWorkdayListboxHearAbout(element, desiredText || "LinkedIn");
    }
    const workdayPrompt = looksLikeWorkdayPrompt(element) || (isWorkdayHost() && hearAbout && !looksLikeWorkdayListboxButton(element));
    const wantAsync =
      workdayPrompt ||
      (hearAbout && looksLikeWorkdayPrompt(element)) ||
      Boolean(options.force && looksLikeWorkdayPrompt(element));

    if (!element || !desiredText || !wantAsync) {
      // Hear-about listbox already handled; other hear-about without prompt → let combobox path run.
      if (hearAbout && !looksLikeWorkdayPrompt(element) && !looksLikeWorkdayListboxButton(element)) {
        return null;
      }
      if (!wantAsync) return null;
      return null;
    }

    if (hearAboutAlreadyCommitted(element, desiredText)) {
      console.info(`[Auto Fill][async-typeahead] already committed for "${desiredText}"`);
      return true;
    }

    // One attempt is enough when Enter commits Workday's "Linkedln" chip; a second pass
    // re-types LinkedIn and burns another ~6s (paloaltonetworks 20261210T093139Z).
    const HEAR_ABOUT_MAX_ATTEMPTS = 1;
    let hearAttempt = 0;
    if (hearAbout && element.getAttribute) {
      hearAttempt = Number(element.getAttribute("data-af-hear-about-attempts") || "0") || 0;
      if (hearAttempt >= HEAR_ABOUT_MAX_ATTEMPTS) {
        console.info(
          `[Auto Fill][async-typeahead] skip — already tried LinkedIn ${hearAttempt}/${HEAR_ABOUT_MAX_ATTEMPTS} times`
        );
        return hearAboutAlreadyCommitted(element, desiredText);
      }
    }

    const want = String(desiredText).trim();

    const resolveSearchEl = () => {
      let searchEl = element;
      const root = workdayPromptRoot(element);
      if (root) {
        const box =
          root.querySelector('[data-automation-id="searchBox"]') ||
          root.querySelector('input[data-uxi-widget-type="selectinput"]');
        if (box && isVisible(box)) searchEl = box;
      }
      return searchEl;
    };

    const pickFrom = (optsList) => {
      let match = pickOption(optsList, desiredText, { hearAbout });
      if (!match && hearAbout && /^linkedin$/i.test(want) && optsList.length) {
        match =
          optsList.find((o) => looksLikeLinkedInSource(o.text) && !looksLikePhoneCodeOption(o.text)) || null;
      }
      return match;
    };

    const runHearAboutAttempt = async (attemptNo) => {
      console.info(
        `[Auto Fill][async-typeahead] start desired="${desiredText}" attempt=${attemptNo}/${HEAR_ABOUT_MAX_ATTEMPTS} hearAbout=true label="${label.slice(0, 80)}"`
      );

      if (hearAboutAlreadyCommitted(element, desiredText)) {
        console.info("[Auto Fill][async-typeahead] chip already present — skip retype");
        return true;
      }

      dismissOpenWorkdayMenus(element);
      await sleep(200);

      try {
        element.scrollIntoView({ block: "center", inline: "nearest" });
      } catch {
        /* ignore */
      }

      const searchEl = resolveSearchEl();

      // 1) Open
      console.info("[Auto Fill][async-typeahead] open");
      simulateClick(searchEl);
      try {
        searchEl.focus();
      } catch {
        /* ignore */
      }
      await sleep(150);

      // 2) Wait until loading finishes (options may appear before we type)
      console.info("[Auto Fill][async-typeahead] wait until loading finishes");
      let optsList = await waitPromptIdle(searchEl, { timeoutMs: 2500, wantOptions: false });
      let match = pickFrom(optsList);
      if (match) {
        console.info(`[Auto Fill][async-typeahead] option already visible "${match.text}" — select`);
        simulateClick(match.el);
        await sleep(400);
        const ok =
          hearAboutAlreadyCommitted(searchEl, desiredText) || looksLikeLinkedInSource(match.text);
        dismissOpenWorkdayMenus(searchEl);
        console.info(`[Auto Fill][async-typeahead] ${ok ? "COMMITTED" : "FAILED"} via "${match.text}"`);
        return ok;
      }

      // 3) Type
      typeWorkdaySearch(searchEl, want);
      await sleep(300);
      console.info(
        `[Auto Fill][async-typeahead] typed "${String(searchEl.value || "").trim()}" into search`
      );

      // Options sometimes filter as you type — try before Enter.
      optsList = collectPromptOptions(searchEl);
      match = pickFrom(optsList);
      if (!match) {
        // 4) Enter (never promptSearchButton for hear-about)
        console.info(`[Auto Fill][async-typeahead] pressing Enter for "${desiredText}"`);
        dispatchKey(searchEl, "Enter");
        await sleep(250);

        // 5) Wait for search results OR an Enter-committed chip (Linkedln closes the menu).
        console.info("[Auto Fill][async-typeahead] wait after Enter");
        const start = Date.now();
        while (Date.now() - start < 2500 && !match) {
          await sleep(120);
          if (hearAboutAlreadyCommitted(searchEl, desiredText)) {
            console.info(
              `[Auto Fill][async-typeahead] COMMITTED via Enter chip=${JSON.stringify(workdaySelectedChips(searchEl))} (attempt ${attemptNo})`
            );
            dismissOpenWorkdayMenus(searchEl);
            return true;
          }
          optsList = collectPromptOptions(searchEl);
          match = pickFrom(optsList);
          if (match) break;
          if (workdayPromptIsLoading(searchEl)) continue;
        }
      }

      // Enter may have committed without leaving option rows visible.
      if (!match && hearAboutAlreadyCommitted(searchEl, desiredText)) {
        console.info(
          `[Auto Fill][async-typeahead] COMMITTED via chip after Enter chips=${JSON.stringify(workdaySelectedChips(searchEl))} (attempt ${attemptNo})`
        );
        dismissOpenWorkdayMenus(searchEl);
        return true;
      }

      // 6) Select
      if (!match) {
        console.info(
          `[Auto Fill][async-typeahead] no options matched "${desiredText}" (attempt ${attemptNo}); saw ${optsList.length} rows chips=${JSON.stringify(workdaySelectedChips(searchEl))}`
        );
        dismissOpenWorkdayMenus(searchEl);
        return hearAboutAlreadyCommitted(searchEl, desiredText);
      }

      console.info(`[Auto Fill][async-typeahead] clicking option "${match.text}"`);
      simulateClick(match.el);
      await sleep(450);
      // Commit = selectedItem chip (same rule as phone dial), not Search .value.
      const ok =
        hearAboutAlreadyCommitted(searchEl, desiredText) || looksLikeLinkedInSource(match.text);
      console.info(
        `[Auto Fill][async-typeahead] ${ok ? "COMMITTED" : "FAILED"} via "${match.text}" chips=${JSON.stringify(workdaySelectedChips(searchEl))} (attempt ${attemptNo})`
      );
      dismissOpenWorkdayMenus(searchEl);
      return ok;
    };

    const runGenericAttempt = async (attemptNo) => {
      console.info(
        `[Auto Fill][async-typeahead] start desired="${desiredText}" attempt=${attemptNo}/${HEAR_ABOUT_MAX_ATTEMPTS} hearAbout=false label="${label.slice(0, 80)}"`
      );

      dismissOpenWorkdayMenus(element);
      await sleep(150);

      try {
        element.scrollIntoView({ block: "center", inline: "nearest" });
      } catch {
        /* ignore */
      }

      const searchEl = resolveSearchEl();
      simulateClick(searchEl);
      try {
        searchEl.focus();
      } catch {
        /* ignore */
      }
      await sleep(120);
      await waitPromptIdle(searchEl, { timeoutMs: 2500, wantOptions: false });

      if (String(searchEl.value || "").trim().toLowerCase() !== want.toLowerCase()) {
        typeWorkdaySearch(searchEl, want);
        await sleep(workdayPrompt ? 350 : 180);
      }
      console.info(
        `[Auto Fill][async-typeahead] typed "${String(searchEl.value || "").trim()}" into search`
      );

      if (forceEnter) {
        console.info(`[Auto Fill][async-typeahead] pressing Enter for "${desiredText}" (attempt ${attemptNo})`);
        await pressWorkdaySearchEnter(searchEl, { clickSearchButton: true });
        await sleep(workdayPrompt ? 400 : 250);
      }

      let match = null;
      const maxPolls = workdayPrompt ? 25 : 15;
      const pollMs = workdayPrompt ? 160 : 120;
      for (let i = 0; i < maxPolls && !match; i++) {
        await sleep(pollMs);
        const optsList = collectPromptOptions(searchEl);
        match = pickFrom(optsList);
        if (match) break;
        if (workdayPromptIsLoading(searchEl)) continue;
      }

      if (!match) {
        console.info(
          `[Auto Fill][async-typeahead] no options matched "${desiredText}" (attempt ${attemptNo})`
        );
        dismissOpenWorkdayMenus(searchEl);
        return false;
      }

      console.info(`[Auto Fill][async-typeahead] clicking option "${match.text}"`);
      simulateClick(match.el);
      await sleep(450);
      const ok = displayLooksCommitted(searchEl, desiredText);
      console.info(
        `[Auto Fill][async-typeahead] ${ok ? "COMMITTED" : "FAILED"} via "${match.text}" (attempt ${attemptNo})`
      );
      dismissOpenWorkdayMenus(searchEl);
      return ok;
    };

    if (hearAbout) {
      for (let n = hearAttempt + 1; n <= HEAR_ABOUT_MAX_ATTEMPTS; n++) {
        if (element.setAttribute) element.setAttribute("data-af-hear-about-attempts", String(n));
        if (await runHearAboutAttempt(n)) return true;
        if (hearAboutAlreadyCommitted(element, desiredText)) return true;
      }
      dismissOpenWorkdayMenus(element);
      return hearAboutAlreadyCommitted(element, desiredText);
    }

    return runGenericAttempt(1);
  }

  /**
   * Wait until Workday questionnaire definition requests settle.
   * Uses data-af-workday-questionnaire-requests if tracker present; else short idle wait on Workday.
   */
  async function waitForWorkdayReady(timeoutMs) {
    if (!isWorkdayHost()) return false;
    const budget = typeof timeoutMs === "number" ? timeoutMs : 8000;
    const start = Date.now();
    const attr = "data-af-workday-questionnaire-requests";
    // Install a lightweight tracker if the attribute isn't present yet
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
    __version: "11",
    fillAsyncTypeahead,
    waitForWorkdayReady,
    collectPromptOptions,
    looksLikeWorkdayPrompt,
    looksLikeWorkdayListboxButton,
    looksLikeLinkedInSource,
    hearAboutAlreadyCommitted,
    dismissOpenWorkdayMenus,
  };
})();
