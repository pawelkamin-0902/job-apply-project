// Loaded into the target page (via chrome.scripting.executeScript's `files:` option)
// BEFORE either runAutofillInPage or runLearnInPage runs there - every function here becomes a
// global (window.foo) in that page, so both entry points can call the SAME collectFormFields()
// instead of each carrying its own independently-drifting copy of label resolution, visibility
// checks, and group/combobox detection.
//
// This is the single source of truth for "what fields exist on this page and what are their
// labels" - Auto Fill and Learn each still decide what to DO with that list on their own (fill
// vs. read-the-current-value), since that part genuinely differs between them, but neither one
// can find a field the other doesn't anymore, or resolve its label differently, because they're
// not running separate detection code at all now.
//
// Still must be self-contained in the sense that it has no build step / imports - it's plain
// script loaded via a <script> tag (or chrome.scripting.executeScript's files:), so it can only
// rely on browser globals (document, window), same as any other injected script.
//
// Idempotent on re-inject: Auto Fill / Learn / Save Sample / phone re-pass call injectPageScripts
// repeatedly on the same tab. Top-level `const`/`let` would throw SyntaxError on the second
// inject ("Identifier has already been declared") — use `var` / function declarations only.

// ---- shared label/text helpers ----
// Decorative icons (an inline <svg><desc><p>SVGs not supported...</p></desc></svg> fallback,
// aria-hidden font-icon spans, etc.) contribute their fallback text to a label's plain
// .textContent, silently corrupting the resolved label (seen on Workable: an address-icon SVG
// turned "Address" into "AddressSVGs not supported by this browser."). Strip anything marked
// aria-hidden or living inside an <svg> before reading text.
function cleanedText(el) {
  if (!el) return "";
  const clone = el.cloneNode(true);
  // A <button> nested inside a label/legend/heading (a "Clear"/"Edit"/"Remove" action sitting
  // right inside a section's own <h3>, confirmed live on a Zoho Recruit form:
  // <h3>Primary Information<button>Clear</button></h3>) is UI chrome, not part of the actual
  // label text - without stripping it, the heading-ancestor search below reads the label as the
  // garbled "Primary Information Clear".
  clone.querySelectorAll('[aria-hidden="true"], svg, script, style, button').forEach((n) => n.remove());
  return (clone.textContent || "").trim();
}

function normalizeLabel(raw) {
  // Required/optional marker noise shows up in a different shape on every ATS (leading "*",
  // trailing "* (required)", a colon right before a trailing "*", etc.) — strip it here once
  // instead of trying to special-case every site's pattern.
  let text = (raw || "").replace(/ /g, " ").trim();
  // Comeet Bootstrap dropdown aria-label: "Choose answer for How did you hear about Muse Group?"
  text = text.replace(/^choose (an )?answer for\s+/i, "").trim();
  text = text.replace(/\(\s*(required|optional)\s*\)\s*$/i, "").trim();
  // Screen-reader-only "Required" text right after the asterisk (Teamtailor: <sup>*</sup>
  // <span class="sr-only">Required</span> concatenates to "...*Required" via textContent). The
  // asterisk itself is often marked aria-hidden and already stripped by cleanedText by the time
  // this runs (Teamtailor: "First name" + hidden "*" + sr-only "Required" -> "First
  // nameRequired" with no "*" left at all) — so the asterisk here is optional, not required, to
  // still catch that case as well as sites where it stays as visible text.
  text = text.replace(/\*?\s*(required|optional)\s*$/i, "").trim();
  // "✱" (U+2731, a heavy asterisk-like star) is Lever's own required-marker glyph - confirmed
  // live: every Lever label ("Full name✱", "Email✱", ...) kept its trailing "✱" uncleaned,
  // since only the plain "*"/"•" characters were covered here before.
  text = text.replace(/[:\s]*[*•✱][:\s]*$/, "").trim();
  text = text.replace(/^[*•✱]\s*/, "").trim();
  // SmartRecruiters spl-textarea character counter appended to resolved label text
  // ("Are there any restrictions… 171/1440") when proximity resolution reads a wrapper.
  text = text.replace(/\s+\d+\/\d+$/, "").trim();
  // Lever location autocomplete status text concatenated into the label when the widget is
  // idle/empty ("Current location No location found. Try entering a different locationLoading").
  text = text.replace(/\s*no location found\.?\s*try entering a different location/i, "").trim();
  text = text.replace(/\s*loading\s*$/i, "").trim();
  return text.replace(/\s+/g, " ").trim();
}

// Element.closest() stops at a shadow root. SmartRecruiters nests <spl-input> inside
// <spl-autocomplete>'s open shadow, so a climb from that inner host never sees the light-DOM
// <sr-question-field-select> or its <span slot="label-content">. Confirmed live
// jobs-smartrecruiters-com-20260813T160201Z: English-level select resolved as "(no label)".
function closestCrossingShadow(el, selector) {
  let node = el;
  for (let i = 0; i < 12 && node; i++) {
    if (node.nodeType === 1 && node.matches && node.matches(selector)) return node;
    if (node.closest) {
      const hit = node.closest(selector);
      if (hit) return hit;
    }
    const root = node.getRootNode && node.getRootNode();
    if (root && root !== document && root.host) {
      node = root.host;
      continue;
    }
    break;
  }
  return null;
}

// SmartRecruiters oneclick-ui screening questions: real question text lives in a
// `<span slot="label-content">` on the spl-* host (spl-input, spl-textarea, spl-radio-group),
// inside `[data-test="question-container"]` — not on the inner shadow <input>/<textarea> and
// not on the host's empty `label=""` / `inlinelabelcontent` attribute. Confirmed live on
// jobs.smartrecruiters.com/.../screening: without this, Yes/No spl-radio questions were
// invisible to group detection and text fields inherited the wrong sibling question text.
// Select questions put that slot on the *container* (`sr-question-field-select`), not on
// `spl-autocomplete` (which has `label=""` and aria-label="Select What is your …?").
function findSmartRecruitersQuestionLabel(host) {
  if (!host || !host.closest) return null;
  const container = closestCrossingShadow(
    host,
    "[data-test='question-container'], sr-question-field-radio, sr-question-field-text, sr-question-field-textarea, sr-question-field-select, sr-question-field-autocomplete"
  );
  const widget =
    closestCrossingShadow(host, "spl-radio-group, spl-input, spl-textarea, spl-autocomplete") ||
    (container && container.querySelector && container.querySelector("spl-radio-group, spl-input, spl-textarea, spl-autocomplete"));
  const readSlot = (root) => {
    if (!root || !root.querySelector) return "";
    const slotLabel = root.querySelector('span[slot="label-content"]');
    return slotLabel && cleanedText(slotLabel) ? cleanedText(slotLabel) : "";
  };
  const fromWidget = readSlot(widget);
  if (fromWidget && !isSmartRecruitersErrorChrome(fromWidget)) return fromWidget;
  const fromContainer = readSlot(container);
  if (fromContainer && !isSmartRecruitersErrorChrome(fromContainer)) return fromContainer;
  const ariaHost = closestCrossingShadow(host, "spl-autocomplete") || widget;
  if (ariaHost && ariaHost.getAttribute) {
    const aria = stripSmartRecruitersSelectPrefix((ariaHost.getAttribute("aria-label") || "").trim());
    if (aria && !isGenericSelectPlaceholder(aria) && !isSmartRecruitersErrorChrome(aria)) return aria;
  }
  const radioGroup =
    closestCrossingShadow(host, "spl-radio-group") ||
    (container && container.querySelector && container.querySelector("spl-radio-group"));
  if (radioGroup) {
    const fieldset = radioGroup.querySelector("fieldset[aria-labelledby]");
    const labelledby = fieldset && fieldset.getAttribute("aria-labelledby");
    if (labelledby) {
      const labelEl = document.getElementById(labelledby.split(/\s+/)[0]);
      if (labelEl && cleanedText(labelEl)) return cleanedText(labelEl);
    }
  }
  return null;
}

// Profile has no ContactInfo.github — scrape github.com/{user} from website/summary/bullets.
// Prefer a profile URL (no /repo path). "link"/"url"/"account" labels get https://github.com/{user}.
function githubValueFromProfile(profile, label) {
  const blocked =
    /^(orgs|settings|topics|features|marketplace|explore|about|login|signup|notifications|pulls|issues|search|new)$/i;
  const urlRe =
    /(?:https?:\/\/)?(?:www\.)?github\.com\/+([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)(?:\/)?(?![A-Za-z0-9])/i;
  const handles = [];
  const addFrom = (raw) => {
    if (raw == null) return;
    if (typeof raw === "string") {
      const m = raw.match(urlRe);
      if (m && !blocked.test(m[1])) handles.push(m[1]);
      return;
    }
    if (Array.isArray(raw)) {
      raw.forEach(addFrom);
      return;
    }
    if (typeof raw === "object") Object.values(raw).forEach(addFrom);
  };
  const c = (profile && profile.contact) || {};
  addFrom(c.github);
  addFrom(c.website);
  if (!handles.length && c.github && !/[./:\s]/.test(String(c.github).trim())) {
    handles.push(String(c.github).trim());
  }
  if (!handles.length) addFrom(profile);
  const handle = handles[0] || null;
  if (!handle) return null;
  if (/link|url|account|profile|details/i.test(String(label || ""))) return `https://github.com/${handle}`;
  return handle;
}

function stripSmartRecruitersSelectPrefix(text) {
  return (text || "").replace(/^select\s+/i, "").trim();
}

function isSmartRecruitersErrorChrome(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return /^value is( required)?$/i.test(t) || /^this field is required$/i.test(t);
}

function parseSmartRecruitersScreeningQuestions() {
  const form = document.querySelector("sr-screening-questions-form[definition]");
  if (!form) return [];
  try {
    const def = JSON.parse(form.getAttribute("definition") || "{}");
    return Array.isArray(def.questions) ? def.questions : [];
  } catch {
    return [];
  }
}

// Option labels for an SR select/radio from the form `definition` JSON (no need to open the
// menu). Confirmed live jobs-smartrecruiters-com-20260813T184723Z: "How did you first hear
// about IFS?" discovery found 0 DOM options while LinkedIn/Facebook/… were in definition.
function smartRecruitersOptionsForLabel(label) {
  const want = String(label || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!want) return [];
  for (const q of parseSmartRecruitersScreeningQuestions()) {
    const got = String((q && q.label) || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    if (!got) continue;
    if (!(got === want || want.startsWith(got) || got.startsWith(want.slice(0, Math.min(48, want.length))))) {
      continue;
    }
    const field = Array.isArray(q.questionsFields) ? q.questionsFields[0] : null;
    const vals = (field && (field.questionsFieldValues || field.values)) || [];
    return vals.map((v) => String((v && v.label) || "").trim()).filter(Boolean);
  }
  return [];
}

function splFieldHost(el) {
  if (!el) return null;
  return closestCrossingShadow(
    el,
    "spl-autocomplete, spl-input, spl-textarea, spl-radio-group, spl-checkbox, sr-question-field-select, sr-question-field-text, sr-question-field-textarea, sr-question-field-radio, sr-question-field-autocomplete"
  );
}

function uuidFromSmartRecruitersNode(node) {
  if (!node) return "";
  for (const attr of ["id", "name"]) {
    const v = (node.getAttribute && node.getAttribute(attr)) || "";
    const m = String(v).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (m) return m[1].toLowerCase();
  }
  return "";
}

// Authoritative required flag for SmartRecruiters oneclick-ui screening.
// `definition` JSON on <sr-screening-questions-form> is the source of truth
// (GitHub `required:false` vs English/EU `required:true`). Host `required=""` /
// `.c-spl-form-field-required-mark` / fieldset aria-required back it up.
// Returns true / false / null (not an SR field — caller falls through).
function isSmartRecruitersRequiredField(element, host) {
  const widget = splFieldHost(host) || splFieldHost(element);
  const questions = parseSmartRecruitersScreeningQuestions();
  if (questions.length) {
    const ids = [uuidFromSmartRecruitersNode(element), uuidFromSmartRecruitersNode(host), uuidFromSmartRecruitersNode(widget)].filter(Boolean);
    for (const id of ids) {
      const q = questions.find((x) => x && String(x.id || "").toLowerCase() === id);
      if (q && typeof q.required === "boolean") return q.required;
    }
    const label = findSmartRecruitersQuestionLabel(host || widget || element) || "";
    if (label && !isSmartRecruitersErrorChrome(label)) {
      const want = String(label).replace(/\s+/g, " ").trim().toLowerCase();
      const q = questions.find((x) => {
        const got = String((x && x.label) || "").replace(/\s+/g, " ").trim().toLowerCase();
        return got && (got === want || want.startsWith(got) || got.startsWith(want));
      });
      if (q && typeof q.required === "boolean") return q.required;
    }
  }
  if (!widget) return null;
  if (widget.hasAttribute("required")) return true;
  if ((widget.getAttribute("aria-required") || "").toLowerCase() === "true") return true;
  const root = widget.shadowRoot;
  if (root) {
    if (root.querySelector("fieldset[aria-required='true']")) return true;
    if (root.querySelector(".c-spl-form-field-required-mark")) return true;
    const inner = root.querySelector("spl-internal-form-field");
    if (inner && inner.shadowRoot && inner.shadowRoot.querySelector(".c-spl-form-field-required-mark")) return true;
  }
  if ((widget.getAttribute("aria-required") || "").toLowerCase() === "false") return false;
  return null;
}

// Workable apply.workable.com screening selects (`data-ui=QA_*` + illustrated-input).
function isWorkableQaSelect(element) {
  if (!element || !element.closest) return false;
  if (!/(^|\.)workable\.com$/i.test(location.hostname || "")) return false;
  // CA_* = custom application questions (English Level, etc.); QA_* = screening.
  // Same illustrated combobox + hidden mirror pattern — apply-workable-com-20261210T061532Z
  // English Level (CA_2566) never committed because helpers only looked for QA_*.
  if (element.id && /^input_(QA|CA)_\d+_input$/i.test(element.id)) return true;
  if (
    element.closest(
      '[data-ui^="QA_"][data-input-type="select"], [data-ui^="CA_"][data-input-type="select"]'
    )
  ) {
    return true;
  }
  return Boolean(
    element.getAttribute &&
      element.getAttribute("role") === "combobox" &&
      element.closest('[data-role="illustrated-input"]')
  );
}

function workableQaSelectWrap(element) {
  if (!element || !element.closest) return null;
  return (
    element.closest(
      '[data-ui^="QA_"][data-input-type="select"], [data-ui^="CA_"][data-input-type="select"]'
    ) ||
    element.closest('[data-ui^="QA_"], [data-ui^="CA_"]') ||
    null
  );
}

function workableQaNameFromElement(element) {
  const wrap = workableQaSelectWrap(element);
  const fromWrap =
    wrap && wrap.getAttribute && /^(QA|CA)_/i.test(wrap.getAttribute("data-ui") || "")
      ? wrap.getAttribute("data-ui")
      : null;
  if (fromWrap) return fromWrap;
  if (element && element.name && /^(QA|CA)_/i.test(element.name)) return element.name;
  if (element && element.id) {
    const m = String(element.id).match(/^input_((?:QA|CA)_\d+)_input$/i);
    if (m) return m[1];
  }
  return null;
}

function workableQaHiddenMirror(element) {
  const qaName = workableQaNameFromElement(element);
  if (!qaName) return null;
  const wrap = workableQaSelectWrap(element);
  try {
    const scoped =
      wrap &&
      wrap.querySelector(
        `input[name="${CSS.escape(qaName)}"][aria-hidden="true"], input[name="${CSS.escape(qaName)}"]`
      );
    if (scoped) return scoped;
    return document.querySelector(
      `input[name="${CSS.escape(qaName)}"][aria-hidden="true"], input[name="${CSS.escape(qaName)}"]`
    );
  } catch {
    return null;
  }
}

// True only when Workable's React select actually committed (hidden mirror has a value and
// the wrapper is not in data-error). Typed filter text in the visible combobox alone is NOT
// a commit — apply-workable-com-20261204T173741Z: boxes showed "3+ years" / "B2B contract"
// while submit still said required / data-error=true.
function workableQaSelectCommitted(element) {
  if (!isWorkableQaSelect(element)) return null;
  const wrap = workableQaSelectWrap(element);
  if (wrap && wrap.getAttribute("data-error") === "true") return false;
  const mirror = workableQaHiddenMirror(element);
  if (!mirror) return false;
  return Boolean(String(mirror.value || "").trim());
}

// Workable apply.workable.com screening selects: the visible combobox
// (`role=combobox` / illustrated-input) has no required/aria-required. Required is on a
// hidden mirror `<input name="QA_*" required aria-hidden>` plus a `*` sibling of the
// aria-labelledby label. apply-workable-com-20261204T173134Z skipped AWS Glue / DMS /
// Redshift / English / cooperation / notice as "optional" and only GPT'd the salary
// textarea (which alone had aria-required=true).
// Returns true / false / null (not Workable QA — caller falls through).
function isWorkableRequiredField(element, host) {
  const el = element || host;
  if (!el || !el.closest) return null;
  if (!/(^|\.)workable\.com$/i.test(location.hostname || "")) return null;

  const wrap =
    el.closest('[data-ui^="QA_"], [data-ui^="CA_"]') ||
    el.closest('[data-input-type="select"]') ||
    (el.closest('[data-role="illustrated-input"]') &&
      el.closest('[data-role="illustrated-input"]').parentElement) ||
    null;

  const qaName =
    (wrap && wrap.getAttribute && /^(QA|CA)_/i.test(wrap.getAttribute("data-ui") || "")
      ? wrap.getAttribute("data-ui")
      : null) ||
    (el.name && /^(QA|CA)_/i.test(el.name) ? el.name : null) ||
    (el.id && /^(?:input_)?((?:QA|CA)_\d+)/i.test(el.id)
      ? el.id.replace(/^input_/, "").replace(/_input$/, "")
      : null);

  if (qaName) {
    try {
      const mirror = document.querySelector(
        `input[name="${CSS.escape(qaName)}"][required], input[name="${CSS.escape(qaName)}"][aria-required="true"]`
      );
      if (mirror) return true;
    } catch {
      /* ignore */
    }
  }

  if (wrap) {
    const hiddenReq = wrap.querySelector(
      'input[required], input[aria-required="true"], textarea[required], textarea[aria-required="true"]'
    );
    if (hiddenReq) return true;
  }

  // Asterisk sits beside the label node referenced by aria-labelledby, not inside it.
  const labelledby = (el.getAttribute && el.getAttribute("aria-labelledby")) || "";
  const labelId = String(labelledby).split(/\s+/).find(Boolean);
  if (labelId) {
    const labelNode = document.getElementById(labelId);
    if (labelNode) {
      let scope = labelNode.parentElement;
      for (let d = 0; d < 4 && scope; d++, scope = scope.parentElement) {
        const raw = scope.textContent || "";
        if (/\(\s*optional\s*\)/i.test(raw)) return false;
        if (/[*•✱]/.test(raw)) return true;
      }
    }
  }

  // Known Workable optional profile fields.
  const ui = (el.getAttribute && el.getAttribute("data-ui")) || "";
  if (/^(headline|phone|address|summary|cover_letter)$/i.test(ui)) return false;
  if (el.id && /^(headline|input_phone|address|summary|cover_letter)$/i.test(el.id)) return false;

  return wrap || qaName ? false : null;
}

// Pinpoint HQ (pinpointhq.com / careers.pod-point.com): required is marked with
// `.external-form__label--required` on the field label (and/or `required` in the
// react-on-rails component JSON). Native `required`/`aria-required` are often absent
// on react-select filter inputs — confirmed live careers-pod-point-com-20260813T181131Z:
// Country + Right to Work stayed optional, so residence Country was never filled (left as
// Poland) and RTW was silently skipped while optional Gender/Ethnicity still opened.
// Returns true / false / null (not a Pinpoint field — caller falls through).
function isPinpointRequiredField(element, host) {
  const el = element || host;
  if (!el || !el.closest) return null;
  const onPinpoint = el.closest(
    ".external-form__fieldset, .external-form, [id*='Form::Address'], [id*='Form::Questions::'], [id*='Equalitymonitoring'], [id*='Phonenumberinput']"
  );
  if (!onPinpoint) return null;

  function labelLooksRequired(labelEl) {
    if (!labelEl) return false;
    if (labelEl.classList && labelEl.classList.contains("external-form__label--required")) return true;
    if (labelEl.querySelector && labelEl.querySelector(".external-form__label--required")) return true;
    return false;
  }

  if (el.id) {
    try {
      const byFor = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (labelLooksRequired(byFor)) return true;
      if (byFor && byFor.classList && byFor.classList.contains("external-form__label") && !labelLooksRequired(byFor)) {
        // Explicit Pinpoint label without --required → optional (Gender, Ethnicity, …).
        return false;
      }
    } catch (_) {
      /* ignore invalid id */
    }
  }

  let node = el;
  for (let depth = 0; depth < 10 && node; depth++, node = node.parentElement) {
    const prev = node.previousElementSibling;
    if (prev && prev.matches && prev.matches("label.external-form__label")) {
      return labelLooksRequired(prev);
    }
    // Address Country: label is previous sibling of #address-country wrapper.
    if (node.id === "address-country" || (node.classList && node.classList.contains("pad-v-3"))) {
      const own = node.querySelector(":scope > label.external-form__label, :scope > .external-form__label");
      if (own) return labelLooksRequired(own);
    }
  }

  // react-on-rails JSON on the nearest component root (questionDetails.required / required).
  let root = el;
  for (let depth = 0; depth < 12 && root; depth++, root = root.parentElement) {
    if (!root.id || !/react-component/i.test(root.id)) continue;
    const script =
      (root.nextElementSibling &&
        root.nextElementSibling.matches &&
        root.nextElementSibling.matches("script.js-react-on-rails-component") &&
        root.nextElementSibling) ||
      (root.parentElement &&
        root.parentElement.querySelector(`script.js-react-on-rails-component[data-dom-id="${CSS.escape(root.id)}"]`));
    if (!script) continue;
    try {
      const data = JSON.parse(script.textContent || "{}");
      if (data && data.questionDetails && typeof data.questionDetails.required === "boolean") {
        return data.questionDetails.required;
      }
      if (typeof data.required === "boolean") return data.required;
    } catch (_) {
      /* ignore */
    }
    break;
  }

  return null;
}

// Climbs from `host` looking for a <label> that belongs specifically to it, stopping once an
// ancestor contains more than one form control (past that point a label found there would
// belong to the whole group, not this one field). This is the fallback for sites where every
// <label for=""> is present but never actually resolves.
//
// Deliberately does NOT count custom comboboxes ([role="combobox"]) as controls here, even
// though that under-counts a row like Zoho Recruit's "Salutation" combobox sitting beside the
// real "First Name" text input (both end up reading First Name's own real, but positional-only,
// <label> - confirmed live). Counting the combobox stops the climb one level too early for BOTH
// fields at once, since neither has an id/for link to that label either - the combobox's wrong
// label gets fixed, but the actual text input loses its only path to its own correct label and
// falls back to its raw `name` attribute instead. A blank/garbled "First Name" is a bigger
// problem than a wrong "Salutation", so this stays narrow until a fix exists that doesn't cost
// the more consequential field its label.
// Pinpoint HQ (careers.pod-point.com / pinpointhq.com) numbers section fieldsets
// ("1. Personal Details", "2. Profile", "3. Questions"). Using that <legend> as EVERY
// nested field's label made Address Line 1/2, Town, and Postcode all resolve to the
// section title and reuse one QA answer (postcode "02-472") — confirmed live
// careers-pod-point-com-20260813T152008Z.
function isSectionFieldsetLegend(text) {
  const t = (text || "").replace(/\s+/g, " ").trim();
  if (!t) return false;
  if (/^\d+\.\s/.test(t)) return true;
  return /^(personal details|profile|questions|diversity and inclusion)\b/i.test(t);
}

// Pinpoint address/question widgets: the real name is `label.external-form__label` as a
// previous sibling of the control (no `for=` on Country / Address Line 1 / Town / Postcode).
function findPinpointOwnLabel(element) {
  if (!element || !element.closest) return null;
  if (!element.closest(".external-form__fieldset, [id*='Form::Address'], [id*='Form::Questions::'], .pad-v-3")) {
    return null;
  }
  let node = element;
  for (let depth = 0; depth < 8 && node; depth++, node = node.parentElement) {
    const prev = node.previousElementSibling;
    if (prev && prev.matches && prev.matches("label.external-form__label")) {
      const title = prev.querySelector(".external-form__label--title");
      const text = cleanedText(title || prev);
      if (text && !isSectionFieldsetLegend(text) && text.length < 240) return text;
    }
  }
  return null;
}

function findLabelInAncestors(host) {
  let node = host.parentElement;
  for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
    if (queryLabelClimbControls(node).length > 1) break;
    const label = node.querySelector("label");
    if (label && cleanedText(label)) return cleanedText(label);
  }
  return null;
}

// Composite/grouped fields (Personio: "First" only makes sense combined with its role="group"
// ancestor's own "Name" label) — returns the group's own label, or null.
function findGroupContextLabel(host) {
  let node = host.parentElement;
  for (let depth = 0; depth < 6 && node; depth++, node = node.parentElement) {
    if (node.getAttribute && node.getAttribute("role") === "group") {
      const labelledby = node.getAttribute("aria-labelledby");
      if (labelledby) {
        const text = labelledby
          .split(/\s+/)
          .map((id) => {
            const el = document.getElementById(id);
            return el ? cleanedText(el) : "";
          })
          .filter(Boolean)
          .join(" ");
        if (text) return text;
      }
      const ariaLabel = node.getAttribute("aria-label");
      if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    }
  }
  return null;
}

// Climbs from `host` looking specifically for a heading tag (h1-h6) among each ancestor level's
// own previous siblings - see the call site in resolveOwnLabel for why this needs to run, and
// run deeper than the generic short-text sibling climb further down this file.
//
// Can't gate this the same way findLabelInAncestors gates on "more than one control found -
// stop": a join.com date-picker's month AND year comboboxes legitimately share ONE overarching
// heading ("When are you available to start working with us?") several levels up, and that
// shared ancestor level necessarily contains both controls at once - stopping there would defeat
// the fix entirely (confirmed live: it did, in an earlier version of this function).
//
// Instead, gate on the heading's own container being a landmark region: Zoho Recruit wraps a
// whole multi-field SECTION (First/Last name, email, phone, skills, ...) in one
// `role="region" aria-label="Primary Information"` div holding both that section's own <h3> and
// every field inside it - confirmed live, without this check every field lacking a closer label
// climbed straight past its own per-field wrapper into that shared section heading (further
// garbled by the section's own "Clear" button text living inside the same <h3> - see cleanedText
// above). A real per-question heading (the join.com case) never sits inside a landmark region
// shared with unrelated OTHER questions, so this only excludes genuine whole-section titles.
var CONTROL_SELECTOR = 'input:not([type="hidden"]), select, textarea, [label]';

// MUI Outlined multiline TextField (Dover app.dover.com apply, and others) renders a second
// <textarea aria-hidden="true" readonly tabindex="-1"> purely for auto-height measurement
// beside the real control. isVisible() already drops those mirrors from collectFormFields, but
// the label-climb "how many controls are in this ancestor?" guards used raw querySelectorAll —
// the mirror made every multiline field look like a shared 2-control wrapper, so the climb
// bailed before the sibling FormLabel ("Have you managed a workload…") and fell through to the
// UUID `name` (app-dover-com-20260908T183457Z). Only count inert textarea mirrors here — do NOT
// treat every aria-hidden control as a decoy (select2 keeps the real <select> aria-hidden).
function isDecoyFormControl(el) {
  if (!el) return true;
  if (el.hidden || (el.hasAttribute && el.hasAttribute("hidden"))) return true;
  if (el.tagName !== "TEXTAREA") return false;
  if (el.getAttribute && el.getAttribute("aria-hidden") === "true") return true;
  if (el.readOnly && el.getAttribute && el.getAttribute("tabindex") === "-1") return true;
  return false;
}

function queryLabelClimbControls(node) {
  if (!node || !node.querySelectorAll) return [];
  return [...node.querySelectorAll(CONTROL_SELECTOR)].filter((el) => !isDecoyFormControl(el));
}

function controlsWithin(el) {
  if (!el || !el.querySelectorAll) return [];
  const found = queryLabelClimbControls(el);
  if (
    /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) &&
    el.type !== "hidden" &&
    !isDecoyFormControl(el) &&
    !found.includes(el)
  ) {
    found.push(el);
  }
  return found;
}

// A heading that covers the whole form ("Apply to this position") is a title, not one field's
// label. Measured by what follows the heading up to the next heading, NOT by what its parent
// holds: plenty of forms are flat, one <h3> per field inside a single section div (Breezy
// renders exactly that), and there the parent legitimately holds every control. Radios and
// checkboxes sharing a `name` are one question, so they count once, and the bar is deliberately
// as high as three, since a heading really can cover a small cluster of controls making up one
// field - Breezy's "Desired Salary" covers a currency select, an amount and a period.
function isSharedSectionHeading(node) {
  const seen = new Set();
  let controls = 0;
  for (let sib = node && node.nextElementSibling; sib; sib = sib.nextElementSibling) {
    if (/^H[1-6]$/.test(sib.tagName) || (sib.querySelector && sib.querySelector("h1, h2, h3, h4, h5, h6"))) break;
    for (const el of controlsWithin(sib)) {
      const key = (el.type === "radio" || el.type === "checkbox") && el.name ? `${el.type}:${el.name}` : el;
      if (seen.has(key)) continue;
      seen.add(key);
      if (++controls > 3) return true;
    }
  }
  return false;
}

function findHeadingInAncestors(host) {
  let node = host;
  for (let depth = 0; depth < 15 && node; depth++, node = node.parentElement) {
    // Same guard as findLabelInAncestors: an ancestor holding more than one form control is a
    // shared section, not this one field's own container, so a heading found there titles the
    // whole section rather than this specific question - confirmed live, Lever wraps a whole
    // card of 4-5 distinct custom questions under one shared "Additional questions for remote
    // positions in Poland" <h4>, and without this check every question in that card resolved
    // to that same shared heading instead of its own real text.
    if (queryLabelClimbControls(node).length > 1) break;
    let prev = node.previousElementSibling;
    for (let i = 0; i < 3 && prev; i++, prev = prev.previousElementSibling) {
      if (/^H[1-6]$/.test(prev.tagName)) {
        const container = node.parentElement;
        if (container && container.getAttribute && container.getAttribute("role") === "region") return null;
        // The guard above only counts controls INSIDE the climbed node, so a form title beside
        // a single-control wrapper still slipped through: Playrix's whole apply form is
        // <h2>Apply to this position</h2> followed by one wrapper per field, so the name and
        // email inputs both resolved to that heading instead of their own placeholder
        // (playrix-com-20260815T072339Z).
        if (isSharedSectionHeading(prev)) continue;
        const text = cleanedText(prev);
        if (text) return text;
      }
      // Walking back past another field means any heading further back belongs to that field
      // or to the section around both, never to this one.
      if (controlsWithin(prev).length) return null;
    }
  }
  return null;
}

// Matches a combobox's OWN not-yet-selected placeholder text, not a real question - "Select",
// "Select...", "Choose an option", "-Select-", etc. Deliberately does NOT match an INFORMATIVE
// aria-label that happens to start the same way (BambooHR's Country button carries aria-label
// "Country United States" - the currently selected value, genuinely useful) since this requires
// the WHOLE trimmed string to be just the generic verb/phrase and nothing else.
function isGenericSelectPlaceholder(text) {
  const t = (text || "").trim();
  return (
    /^-*\s*(please\s+)?(select|choose)(\s+(one|an\s+option))?\s*\.{0,3}-*$/i.test(t) ||
    /^no\s+selection$/i.test(t) ||
    /^not\s+selected$/i.test(t) ||
    /^select\s+option$/i.test(t) ||
    // Workday closed listbox buttons put the field title + "Select One" in aria-label /
    // textContent ("How Did You Hear About Us? Select One", "Voivodeship / Province Select One",
    // "Phone Device Type Select One"). Treating that as a real display made Auto Fill skip
    // required dropdowns as already-set (sonoco/entrust/myhrabc 20261201T191xxxZ).
    /\bselect\s+one\b/i.test(t) ||
    // Zoho Recruit picklists use "-None-" as the empty/default option (Salutation, Current Job
    // Title). Treating it as a real answer made Auto Fill open the dropdown twice just to
    // "select" the already-default empty value — confirmed live on 3m-consultancy.
    /^-+\s*none\s*-+$/i.test(t) ||
    /^none$/i.test(t)
  );
}

// Lever's own generic text-input placeholder - "Type your response", identical on EVERY custom
// text-type question on the site, never the real question text itself (that lives in a sibling
// <div class="application-label"> - see resolveOwnLabel's own ancestor-climb). Same reasoning as
// isGenericSelectPlaceholder just above: a defense-in-depth filter, in case that ancestor-climb
// ever fails to find a match for some other Lever question shape - without this, the raw
// placeholder fallback below would still accept this meaningless boilerplate as a label.
function isGenericTextPlaceholder(text) {
  return /^type\s+your\s+(response|answer)\.{0,3}$/i.test((text || "").trim());
}

// `host` is the element to resolve DOM-proximity/attribute-based labels from — usually the same
// as `element`, except for shadow-DOM custom elements (SmartRecruiters' <spl-input>) where
// `element` is the real control inside an open shadow root but `host` is the outer custom
// element carrying the actual `label` attribute and sitting in the light-DOM tree.
function resolveOwnLabel(element, host) {
  host = host || element;
  // Workday's SMS opt-in checkbox has no text of its own beyond a "Terms and Conditions"
  // link, so every proximity guess lands on a neighbouring field's blob ("PhonePhone Device
  // Type…", "Email Addressname@example.com") — naming it lets isOptionalOptInConsent leave
  // this optional marketing tick alone instead of judging it by whichever blob won.
  if (element.getAttribute && element.getAttribute("data-automation-id") === "phone-sms-opt-in") {
    return "Receive text messages (SMS opt-in)";
  }
  const srLabel = findSmartRecruitersQuestionLabel(host);
  if (srLabel) return srLabel;
  if (host.hasAttribute && host.hasAttribute("label")) {
    const v = host.getAttribute("label").trim();
    if (v) return v;
  }
  // Zoho Recruit's Crux/Lyte field widgets declare the real question on the custom element
  // itself as `cx-prop-label` (e.g. <crux-phone-component cx-prop-label="Mobile">, 
  // <crux-picklist-component cx-prop-label="Salutation">). Confirmed live on
  // manningglobal.zohorecruit.eu: without reading this, the Mobile number <input>'s sibling
  // climb hit the dial-code picker's visible "(+40)" + "Loading" chrome first and resolved
  // the field as "(+40) Loading" (unmatched), and the Salutation combobox wrongly inherited
  // the neighbouring "First Name" <label>. Same category as the host `label` attribute check
  // above — a component-authored label beats proximity guesses. Checked before id/for and
  // sibling climbs so those weaker signals can't win first.
  const cxHost =
    (element.closest && element.closest("[cx-prop-label]")) ||
    (host !== element && host.closest && host.closest("[cx-prop-label]")) ||
    (host.hasAttribute && host.hasAttribute("cx-prop-label") ? host : null);
  if (cxHost) {
    const v = (cxHost.getAttribute("cx-prop-label") || "").trim();
    if (v) return v;
  }
  // PeopleForce Vue phone widget: real label is on a sibling <label for="...phone_numbers">
  // outside the pf-phone-number mount; the inner <input type="tel"> has no label[for=id] link.
  // Confirmed live on fotc.peopleforce.io and adroiti.peopleforce.io apply forms.
  if (element.closest && element.closest('[data-component="pf-phone-number"]')) {
    const formRoot =
      element.closest("#new_career_application_form, form[action*='career'], form") || document;
    const pfPhoneLabel =
      (formRoot.querySelector &&
        (formRoot.querySelector('label[for="career_application_form_phone_numbers"]') ||
          formRoot.querySelector('label[for*="phone_numbers"]') ||
          formRoot.querySelector('label.required[for*="phone"]'))) ||
      document.querySelector('label[for="career_application_form_phone_numbers"]');
    if (pfPhoneLabel && cleanedText(pfPhoneLabel)) return cleanedText(pfPhoneLabel);
  }
  if (element.id) {
    // Prefer the same tree as the control (open shadow roots: Manatal #application-root).
    // document.querySelector cannot see label[for] inside a shadow tree.
    const root = (element.getRootNode && element.getRootNode()) || document;
    const scope = root.querySelector ? root : document;
    let labelEl = null;
    try {
      labelEl = scope.querySelector(`label[for="${CSS.escape(element.id)}"]`);
    } catch {
      labelEl = null;
    }
    if (!labelEl && scope !== document) {
      try {
        labelEl = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      } catch {
        labelEl = null;
      }
    }
    if (labelEl && cleanedText(labelEl)) return cleanedText(labelEl);
    // HTMLLabelElement association within the same tree (incl. open shadow).
    if (element.labels && element.labels.length) {
      for (const lab of element.labels) {
        if (cleanedText(lab)) return cleanedText(lab);
      }
    }
  }
  // Workable wraps controls inside a giant <label> whose textContent includes the field value
  // (summary textarea) or intl-tel-input's country list — use aria-labelledby / phone_label first.
  const labelledby = element.getAttribute && element.getAttribute("aria-labelledby");
  if (labelledby) {
    const text = labelledby
      .split(/\s+/)
      .map((id) => {
        const el = document.getElementById(id);
        return el ? cleanedText(el) : "";
      })
      .filter(Boolean)
      .join(" ");
    if (text) return text;
  }
  if (element.classList && element.classList.contains("iti__tel-input")) {
    const phoneLabel =
      document.getElementById("phone_label") ||
      (element.closest("label") && element.closest("label").querySelector("[id$='_label']"));
    const phoneText = phoneLabel && cleanedText(phoneLabel);
    if (phoneText) return phoneText.replace(/\s*\(optional\)\s*/i, "").trim();
  }
  const pinpointOwn = findPinpointOwnLabel(element);
  if (pinpointOwn) return pinpointOwn;
  const parentLabel = element.closest ? element.closest("label") : null;
  if (parentLabel && cleanedText(parentLabel)) {
    // Lever EEO: <label><div class="application-label">Gender</div><select>…all options…</select>
    // — cleanedText(label) concatenated "GenderSelect ...MaleFemaleDecline…"
    // (jobs-lever-co-20260813T202607Z). Prefer the dedicated application-label node.
    const leverAppLab = parentLabel.querySelector && parentLabel.querySelector(".application-label");
    if (leverAppLab && cleanedText(leverAppLab)) return cleanedText(leverAppLab);
    const parentText = cleanedText(parentLabel);
    const ownValue = (element.value || "").trim();
    if (!(ownValue && parentText.includes(ownValue) && parentText.length > ownValue.length + 20)) {
      // If a wrapping label's text is mostly <select> option soup, ignore it.
      if (
        element.tagName === "SELECT" &&
        parentLabel.querySelector("select") === element &&
        parentText.length > 40 &&
        /select\s*\.\.\./i.test(parentText)
      ) {
        /* fall through */
      } else {
        return parentText;
      }
    }
  }
  // A checkbox/radio whose own text is an unwrapped sibling right after it —
  // `<li class="option"><input type="checkbox"><span>5-6 Years</span></li>` (Breezy HR, and a
  // common Angular/handwritten-form shape). With no id/label[for] and no wrapping <label>,
  // resolution used to fall through to the previous-sibling climb, which reads the PREVIOUS
  // option's text: skyspecs-breezy-hr-20260814T111134Z came back one off for every option
  // ("5-6 Years" labelled the 4-5 Years box) and the first option, having no previous sibling
  // and sharing its <ul> with the other two inputs, fell all the way through to the raw name.
  // Same shape carries Breezy's SMS opt-in text, which otherwise resolved to "Phone Number".
  const cbType = ((element.type || "") + "").toLowerCase();
  if (cbType === "checkbox" || cbType === "radio") {
    let sib = element.nextElementSibling;
    for (let i = 0; i < 2 && sib; i++, sib = sib.nextElementSibling) {
      if (!/^(SPAN|LABEL|STRONG|B|EM)$/.test(sib.tagName)) continue;
      const sibText = cleanedText(sib);
      if (sibText && sibText.length <= 400) return sibText;
    }
  }
  // <fieldset><legend> is the standard, authoritative way to associate a label with a group of
  // controls - checked before aria-label/aria-labelledby since Workday's own custom "Select
  // One" button carries a generic, useless aria-label ("Select One Required" - just its own
  // placeholder/state, not the actual question) while the real question sits in the <legend>
  // one level up. Confirmed live: without this check ahead of aria-label, every CrowdStrike
  // Workday questionnaire question resolved to the literal string "Select One" instead of the
  // real question text.
  const fieldset = element.closest ? element.closest("fieldset") : null;
  if (fieldset) {
    const legend = fieldset.querySelector("legend");
    const legendText = legend && cleanedText(legend);
    // Workday MM/YYYY: Month and Year spinbuttons share one "From"/"To" legend. Returning
    // only the legend made both controls look identical ("Work Experience 1 - From"), so
    // Auto Fill couldn't tell month from year. Confirmed live on
    // intapp.wd1.myworkdayjobs.com — combine legend + aria-label ("From Month", "To Year").
    const datePart = ((element.getAttribute && element.getAttribute("aria-label")) || "").trim();
    if (legendText && /^(from|to)\b/i.test(legendText) && /^(month|year)$/i.test(datePart)) {
      return `${legendText} ${datePart}`;
    }
    if (legendText && !isSectionFieldsetLegend(legendText)) return legendText;
  }
  // aria-labelledby handled above (before wrapping <label>).
  // A combobox's OWN aria-label is sometimes just its current, still-unselected placeholder
  // state ("Select", "Select...", "Choose an option") rather than the actual question -
  // confirmed live: Rippling's custom Select widget renders `aria-label="Select"` on every
  // single custom question with no fieldset/legend and no id/for/aria-labelledby link to its
  // real question text at all (a plain, unassociated sibling <p> several ancestor levels up is
  // the ONLY place the real text lives). Trusting it made SEVEN different questions - including
  // "...unrestricted right to work...", "...require sponsorship...", and "...salary
  // expectations..." - all resolve to the literal identical string "Select", which then let one
  // unrelated stored QA-bank answer ("Fluent", from a language-proficiency question) get matched
  // onto every one of them at once. Skipping a generic placeholder value here just falls through
  // to the proximity/heading/sibling-text checks below instead, same as if no aria-label had
  // been set at all.
  if (
    element.getAttribute &&
    element.getAttribute("aria-label") &&
    !isGenericSelectPlaceholder(element.getAttribute("aria-label"))
  )
    return element.getAttribute("aria-label").trim();
  // SuccessFactors RCM application forms: the real question sits in the table-row
  // `<label id="label_tor__...">` while the visible control is a paginated picklist
  // `<input role="combobox" class="rcmpaginatedselectinput">` (sometimes with a generic
  // aria-label like "Details" for a cascading child picklist).
  const sfRow = element.closest && element.closest("tr");
  if (sfRow) {
    const sfLabel = sfRow.querySelector("label[id^='label_tor__'], th label, .formFieldLabel label");
    const sfText = sfLabel && cleanedText(sfLabel);
    if (sfText) return sfText;
  }
  if (host !== element && host.getAttribute && host.getAttribute("aria-label")) {
    const hostAria = stripSmartRecruitersSelectPrefix(host.getAttribute("aria-label").trim());
    if (hostAria && !isGenericSelectPlaceholder(hostAria)) return hostAria;
  }
  const autocompleteHost = host.closest && host.closest("spl-autocomplete");
  if (autocompleteHost && autocompleteHost !== host) {
    const autoAria = stripSmartRecruitersSelectPrefix((autocompleteHost.getAttribute("aria-label") || "").trim());
    if (autoAria && !isGenericSelectPlaceholder(autoAria)) return autoAria;
  }
  // A real <label> found in a shallow ancestor (findLabelInAncestors bails out if that ancestor
  // holds more than one control, so it's a fairly reliable signal) beats a generic placeholder
  // hint — confirmed live: an Ashby "Location" combobox had no id/label[for] pair at all (the
  // visible input carries no id), so this used to fall through to its placeholder, "Start
  // typing...", instead of the real "Location" label one level up in the DOM — meaning a saved
  // profile location never matched it, silently, even though the correct label was right there
  // in the markup.
  const proximityLabel = findLabelInAncestors(host);
  if (proximityLabel) return proximityLabel;
  // A <h1>-<h6> is an unambiguous "this is the actual question" signal, unlike a plain sibling
  // div or a generic placeholder - confirmed live on join.com's Chakra-based screening-question
  // flow, where every question renders as <div><h2>{real question}</h2><div>{control(s), several
  // levels deep}</div></div>. Two different fields there each lost their real question to a
  // closer, weaker signal: a number input's generic i18n placeholder ("Please provide a number",
  // same boilerplate string for every integer question on the site) beat the h2 only because
  // placeholder was checked first; a custom date-picker's own month/year comboboxes each read
  // their currently-selected VALUE display div ("July", "2026") as their label, since that div is
  // a much shallower sibling-of-an-ancestor than the real h2 (which sits ~12 levels up, inside
  // the date-picker's own open-calendar-popup wrapper markup - deeper than the plain short-text
  // sibling climb below ever reaches). A heading match is checked ahead of both for exactly this
  // reason, and searches deeper than that plain-text climb since matching on tag name (not just
  // "any short text") keeps the false-positive risk low even at that depth.
  const headingLabel = findHeadingInAncestors(host);
  if (headingLabel) return headingLabel;
  // Some form frameworks skip both a real <label> and any ARIA labelling entirely — Lever's own
  // custom-question fields, confirmed live, put the question text in a plain sibling
  // <div class="application-label"> of an ANCESTOR of the field (a "label div and
  // field-wrapper div both children of one shared question container" shape), not a direct
  // sibling of the field itself. Without this, resolution fell all the way through to the
  // field's raw `name` attribute instead ("cards[38843bea-...][field0]") — meaningless to a
  // human, and worse, meaningless to the consequential-field safety check and the answer-
  // generation prompt too, since neither ever saw the real question ("What would be your
  // monthly gross salary expectations in PLN?"). Climbs several ancestor levels, checking each
  // one's own previous siblings, stopping as soon as usable text is found - gated the same way
  // findLabelInAncestors/findHeadingInAncestors are (stop once an ancestor holds more than one
  // real control) so this doesn't run past its own field's wrapper into a shared section's text.
  // Widened from 4 to 10 levels - confirmed live, Rippling's own custom Select wraps its
  // combobox 6 levels deep inside per-widget framework divs (select-controller, a bare
  // wrapper, customQuestions..., etc.) before reaching the field wrapper whose previous
  // sibling is the real floating <p> question text; depth 4 never climbed far enough to reach
  // it, so every one of these fields fell through all the way to a meaningless raw `name`.
  //
  // CONFIRMED LIVE this must run BEFORE the placeholder fallback below, not after (an earlier
  // version had it after) - Lever's own custom-question <input>s all carry the exact same
  // generic placeholder, "Type your response" (analogous to a combobox's own generic "Select"
  // placeholder, just never filtered the same way), so the placeholder check used to return
  // that meaningless boilerplate immediately, before this Lever-specific climb - the one
  // actually meant to solve this exact case - ever got a chance to run at all. Reported live: a
  // real Lever application had two real questions ("When are you available to start working?",
  // "Please share a link to your portfolio or previous work.") both resolve to the literal
  // string "Type your response" instead.
  let node = host;
  for (let depth = 0; depth < 10 && node; depth++, node = node.parentElement) {
    // See isDecoyFormControl — MUI multiline mirrors must not trip this shared-wrapper bail.
    if (queryLabelClimbControls(node).length > 1) break;
    let prev = node.previousElementSibling;
    for (let i = 0; i < 3 && prev; i++, prev = prev.previousElementSibling) {
      // A sibling holding a dropdown is the field NEXT DOOR, and all the text it renders is
      // that dropdown's own selected value or placeholder — never a label for this field.
      // Playrix puts a messenger select ("Telegram") right before the handle input and a
      // "Russian language level" select right before the free-text box, so both took the
      // neighbour's text and the textarea was then answered "No knowledge"
      // (playrix-com-20260815T072339Z). Restricted to dropdowns: a sibling wrapping radios or
      // text inputs usually also carries that question's real prose, which several ATSes
      // (Rippling, Workday) rely on for the label.
      if (prev.querySelector && prev.querySelector('select, [role="combobox"], [role="listbox"]')) continue;
      if (/^H[1-6]$/.test(prev.tagName) && isSharedSectionHeading(prev)) continue;
      const text = cleanedText(prev);
      // Dover / MUI screening questions are often long single-line FormLabels; 200 cut off
      // mid-sentence on some boards and left the UUID name. Cap stays well below a full JD.
      if (!text || text.length >= 500) continue;
      // Skip phone dial-code / flag-picker chrome that sits as a previous sibling of the
      // real number input inside Zoho's <crux-phone-component> (and similar split phone
      // widgets). Confirmed live: cleanedText of that sibling is "(+40) Loading" — a
      // calling-code display plus a transient "Loading" status, not a question label. The
      // cx-prop-label check above usually wins first; this is the safety net when that
      // attribute is missing.
      if (/^\(\+\d{1,4}\)/.test(text)) continue;
      if (/^(\+\d{1,4}|\(\+\d{1,4}\))\s*(loading)?$/i.test(text)) continue;
      return text;
    }
  }
  const placeholder = element.getAttribute && element.getAttribute("placeholder");
  if (placeholder && placeholder.trim() && !isGenericTextPlaceholder(placeholder)) return placeholder.trim();
  return element.name || (host.getAttribute && host.getAttribute("name")) || "";
}

// All Jobs Pro step panels (and similar Bootstrap card forms): the only <label> on a dropdown
// is often the placeholder text ("Please select") while the real question sits in `.card-header`.
function findStepPanelTitle(element) {
  const card = element.closest && element.closest(".card, .step_panel, .panel");
  if (!card) return null;
  const header = card.querySelector(".card-header strong, .card-header, .panel-heading");
  if (!header) return null;
  const text = cleanedText(header);
  if (!text) return null;
  return text.replace(/^step\s+\d+\s*[-–:]\s*/i, "").trim() || text;
}

function labelForElement(element, host) {
  let own = normalizeLabel(resolveOwnLabel(element, host));
  if (isGenericSelectPlaceholder(own)) {
    const stepTitle = findStepPanelTitle(element);
    if (stepTitle) own = normalizeLabel(stepTitle);
  }
  const groupLabel = normalizeLabel(findGroupContextLabel(host || element) || "");
  if (groupLabel && groupLabel.toLowerCase() !== own.toLowerCase()) {
    return own ? `${groupLabel} - ${own}` : groupLabel;
  }
  return own;
}

// ---- visibility ----
function isVisible(element) {
  // select2 hides the real <select> (aria-hidden, near-zero size) and shows a fake widget in
  // its place — it's still the real, fillable control, unlike a genuine decoy.
  if (element.tagName === "SELECT" && element.classList.contains("select2-hidden-accessible")) return true;
  // select2's own search box and intl-tel-input's country search box are internal UI for a
  // field that's already detected elsewhere (the real <select>, or the phone <input>) — not
  // separate fields the applicant needs to fill themselves.
  if (element.classList.contains("select2-search__field") || element.classList.contains("iti__search-input")) return false;
  if (isCharacterCounterField(element)) return false;
  if (element.name === "g-recaptcha-response" || element.id === "g-recaptcha-response") return false;
  // SuccessFactors site language selector — not part of the job application form.
  if (
    element.closest &&
    (element.closest(".rcmUserLangDropDown, #rcmQuickApplyMenu") ||
      element.classList.contains("sfDropMenuBtn") ||
      element.classList.contains("globalSearchSelector"))
  ) {
    return false;
  }
  // All Jobs Pro: conditional follow-up fields (e.g. sponsorship details) start display:none.
  if (element.closest && element.closest(".js_hidden_initially, [hidden], [aria-hidden='true']")) return false;
  // intl-tel-input's flag/dial-code control is `role="combobox"` (Workable: `.iti__selected-flag`)
  // beside the real phone <input>. Treating it as its own field opens the country list during
  // Auto Fill, then Escape/blur closes Workable's Evergreen apply *dialog* — confirmed live on
  // jobs.workable.com view/... apply drawer. Country is set via setPhoneValue on the tel input.
  if (
    element.classList.contains("iti__selected-flag") ||
    element.classList.contains("iti__selected-country") ||
    (element.closest && element.closest(".iti__flag-container"))
  ) {
    return false;
  }
  // Zoho Recruit's own Lyte-framework dropdown search/filter box (e.g. a "Current Location"
  // combobox's own type-to-filter input, id="searchsingle_..._Current_Location") is the same
  // category of internal-search-box UI as the two above - not itself a question, just a filter
  // for the combobox it's nested inside. The `lyteSearchInput` class lives on the wrapping
  // `<lyte-input>`, not the plain `<input>` itself (which carries no distinguishing class of its
  // own), so this needs `.closest()`, not `.classList.contains()` - confirmed live: without it,
  // the bare input surfaced as its own separate blank-label "unmatched" field.
  if (element.closest && element.closest(".lyteSearchInput")) return false;
  // select2's whole rendered widget (the fake dropdown/search box replacing the real, hidden
  // <select> above) is presentational chrome for a field detected separately - not just its
  // search box specifically. Confirmed live: its own `role="combobox"` span matched detection
  // as a second, duplicate field sharing the real select's label (sometimes with a garbled
  // label made of the real select's own concatenated option text, picked up via label
  // resolution's sibling-climbing fallback).
  if (element.closest && element.closest(".select2-container")) return false;
  // PeopleForce career-site footer language picker (`#career_locale`) — not an application
  // question. Confirmed live on fotc.peopleforce.io: resolved via footer "Powered by PeopleForce"
  // proximity and surfaced as a bogus unmatched field, while real screening questions never
  // reached gpt-auto because `isRequiredField` missed PeopleForce's `label.required` class.
  if (element.id === "career_locale" || (element.name === "locale" && element.closest("footer"))) return false;
  // PeopleForce pf-phone-number: hidden Vue sync input and country-picker button are not
  // separate questions — only the visible tel input is fillable.
  if (element.closest && element.closest('[data-component="pf-phone-number"]')) {
    if (element.hasAttribute("hidden") || element.type === "hidden") return false;
    if (element.tagName === "BUTTON") return false;
  }
  // Salary/currency display chrome (readonly "EUR - Euro" beside desired_salary) — not a field.
  if (element.readOnly && element.classList && element.classList.contains("tw-pointer-events-none")) {
    return false;
  }
  if (element.type === "search") return false;
  // Zoho Recruit's own phone-number widget (<crux-phone-component>) renders its country/dial-
  // code picker as a separate `<lyte-dropdown lt-prop-user-value="dial_code">` sibling of the
  // real number input, inside a plain `<div role="combobox">` with no label of its own anywhere
  // nearby - confirmed live, it surfaced as its own blank-label "unmatched" field. Same category
  // as select2/intl-tel-input's search boxes above: decorative UI for a field whose real,
  // labeled value belongs to a DIFFERENT part of the same logical phone field (the component's
  // own `cx-prop-label`), not a separate question the applicant answers.
  if (element.closest && element.closest('[lt-prop-user-value="dial_code"]')) return false;
  // A checkbox/radio the CSS hides while its own <label> stays visible is a styled control —
  // the input is the real state, the label (plus a decorative box span) is what the applicant
  // clicks. This is the general form of the Comeet / Pinpoint / HiBob cases handled by class
  // name below, and it has to run before the display/size checks because these inputs are
  // usually `display:none`, not merely clipped. Confirmed live on Playrix, where the required
  // "I acknowledge … Privacy Notice" gate never reached detection (loneCheckboxes=0) and its
  // Submit button stays disabled until that box is ticked. A conditional field that is hidden
  // for real hides its label along with the input, so it still fails here.
  if (element.tagName === "INPUT" && (element.type === "checkbox" || element.type === "radio")) {
    let styledLabel = null;
    if (element.id) {
      try {
        styledLabel = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      } catch {
        styledLabel = null;
      }
    }
    if (!styledLabel && element.closest) styledLabel = element.closest("label");
    if (styledLabel && !(element.closest && element.closest('[aria-hidden="true"]'))) {
      const labStyle = getComputedStyle(styledLabel);
      const labRect = styledLabel.getBoundingClientRect();
      if (labStyle.display !== "none" && labStyle.visibility !== "hidden" && labRect.width > 1 && labRect.height > 1) {
        return true;
      }
    }
  }
  const style = getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  // Checks the whole ancestor chain, not just the element itself - confirmed live, a jobvite
  // "paste your resume as text" box had `aria-hidden="true"` on a wrapping <div>, not on the
  // <textarea>/buttons inside it, so those leaked through as fillable (and the "Cancel"/"Save"
  // buttons inside it got mis-detected as a fake 2-option answer group). A real interactive
  // control simply never belongs inside an aria-hidden ancestor in a well-built page - genuine
  // fields aren't hidden this way, only decoys/inactive-state UI are.
  if (element.closest && element.closest('[aria-hidden="true"]')) return false;
  // rangeslider.js-style widgets (and similar) hide the REAL native `<input type="range">`
  // behind a fully custom-rendered slider visual, keeping the native input around at
  // near-zero width/opacity purely so its own value stays the actual form-submission source of
  // truth - the same "real control, fake decorative visual on top of it" shape as select2's
  // hidden SELECT above, not an a11y decoy (which is virtually always a plain text input, never
  // a range slider). Confirmed live on a Teamtailor "How many years of experience..." question:
  // `<input type="range" style="width:1px; height:100%; opacity:0; ...">`, its value mirrored
  // by a separate, fully custom `.rangeslider` div elsewhere in the DOM - the rect-size check
  // below would otherwise treat it exactly like a Workable a11y decoy and silently drop the
  // entire field, with no unmatched entry left even to ask the applicant about it.
  if (element.tagName === "INPUT" && element.type === "range") return true;
  // Workday's MM/YYYY date widget (formField-startDate / formField-endDate): the real editable
  // controls are role="spinbutton" inputs with data-automation-id dateSectionMonth-input /
  // dateSectionYear-input, visually overlaid by a display div and often near-zero sized —
  // confirmed live on intapp.wd1.myworkdayjobs.com Work Experience dates. Same "real control,
  // decorative visual on top" shape as the range case above; without this they never reach
  // Auto Fill at all.
  const dateAutoId = element.getAttribute && element.getAttribute("data-automation-id");
  if (
    dateAutoId === "dateSectionMonth-input" ||
    dateAutoId === "dateSectionYear-input" ||
    (element.getAttribute("role") === "spinbutton" &&
      element.closest &&
      element.closest('[data-automation-id="dateInputWrapper"]'))
  ) {
    return true;
  }
  // Comeet (and Bootstrap "styled-form" kits): native radio/checkbox is opacity:0 / near-zero
  // size under a Font Awesome check stack + `.option-title`. Confirmed live on
  // www.comeet.com/.../devops-engineer apply iframe: Yes/No and "I consent" radios failed
  // the rect check below and never entered collectRadioCheckboxGroups — whole questionnaire
  // tail missing from Auto Fill. Same "real control, decorative visual on top" shape as range.
  if (
    element.tagName === "INPUT" &&
    (element.type === "radio" || element.type === "checkbox") &&
    element.name &&
    element.closest &&
    element.closest("li.styled-form-component, ul.options li, label.checkboxLabel, .styled-form-component")
  ) {
    const row =
      element.closest("li.styled-form-component, ul.options li, .styled-form-component") ||
      element.closest("label");
    if (row) {
      const rr = row.getBoundingClientRect();
      if (rr.width > 1 && rr.height > 1) return true;
    }
  }
  // Pinpoint HQ: Yes/No radios are visually hidden inside `.checkable-input`; the visible
  // control is `.checkable-input__label`. Same clipped-native-input shape as Comeet/HiBob —
  // without this, referral Yes/No never entered collectRadioCheckboxGroups (groups=0) on
  // careers.pod-point.com 20260813T152008Z.
  if (
    element.tagName === "INPUT" &&
    (element.type === "radio" || element.type === "checkbox") &&
    element.closest &&
    element.closest(".checkable-input")
  ) {
    const row = element.closest(".checkable-input");
    const lab = row && row.querySelector("label.checkable-input__label");
    const sized = lab || row;
    if (sized) {
      const rr = sized.getBoundingClientRect();
      if (rr.width > 1 && rr.height > 1) return true;
    }
  }
  // react-select generally: a NON-searchable select renders a zero-size proxy input
  // (`inputmode="none" aria-readonly="true"`, class `…dummyInput`) and a searchable one a
  // ~2px input, with the visible box being the `…__control` a couple of levels up. Keyed on
  // react-select's own stable input id (`react-select-N-input`) rather than a class prefix,
  // since the prefix is per-site (Playrix uses `select-field__`, not `react-select__`).
  // Confirmed live playrix-com-20260815T072339Z: English level, Russian level and "How did
  // you hear about our job posting?" — all required — were invisible to detection entirely.
  if (
    element.tagName === "INPUT" &&
    (/^react-select-.*-input$/.test(element.id || "") ||
      /dummyInput/.test(String((element.getAttribute && element.getAttribute("class")) || "")))
  ) {
    let box = element.parentElement;
    for (let i = 0; i < 4 && box; i++, box = box.parentElement) {
      if (!/control/i.test(String((box.getAttribute && box.getAttribute("class")) || ""))) continue;
      const cs = getComputedStyle(box);
      if (cs.display === "none" || cs.visibility === "hidden") break;
      const rr = box.getBoundingClientRect();
      if (rr.width > 1 && rr.height > 1) return true;
      break;
    }
  }
  // Pinpoint react-select: the filter <input> can be ~2px wide inside a real visible control
  // (`hide-sm-block` desktop widget). Treat the control box as the visibility source.
  if (element.closest && element.closest(".react-select__control")) {
    const control = element.closest(".react-select__control");
    const cs = getComputedStyle(control);
    if (cs.display !== "none" && cs.visibility !== "hidden") {
      const rr = control.getBoundingClientRect();
      if (rr.width > 1 && rr.height > 1) return true;
    }
  }
  // HiBob careers (`*.careers.hibob.com`): `.brd-input` / `.bchk-input` are clipped 1×1px
  // a11y radios/checkboxes; the visible control is the sibling <label tabindex="0">.
  // Confirmed live muchbetter-careers-hibob-com-20260813T124619Z: Yes/No questionnaire +
  // consent never reached Auto Fill (groups=0) because the rect check below dropped them.
  if (
    element.tagName === "INPUT" &&
    (element.type === "radio" || element.type === "checkbox") &&
    (element.classList.contains("brd-input") ||
      element.classList.contains("bchk-input") ||
      (element.closest && element.closest("b-radio-button, b-checkbox, careers-ui-yes-no-question-control")))
  ) {
    let lab = null;
    if (element.id) {
      try {
        lab = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
      } catch {
        lab = null;
      }
    }
    if (!lab) lab = element.parentElement;
    if (lab) {
      const rr = lab.getBoundingClientRect();
      if (rr.width > 1 && rr.height > 1) return true;
    }
  }
  const rect = element.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return false; // visually-hidden a11y decoys (Workable)
  if (element.offsetParent === null && style.position !== "fixed" && style.position !== "sticky") return false;
  return true;
}

// Honeypot/decoy fields: confirmed live on a BambooHR "Fabric" form — a text input named
// "nickname_hpcsaf", labeled "Please leave this field blank", tabindex="-1", sitting inside an
// aria-hidden ancestor (not itself aria-hidden, so isVisible() above doesn't catch it) but
// otherwise normal-sized and unhidden by CSS, so it passes every other visibility check too. It
// carried all five standard password-manager "don't touch this" attributes at once
// (data-lpignore, data-1p-ignore, data-bwignore, data-dashlane-ignore, data-protonpass-ignore) —
// the same signal 1Password/Bitwarden/Dashlane/LastPass/ProtonPass already honor to avoid
// exactly this trap.
function isHoneypot(element) {
  return (
    element.hasAttribute("data-lpignore") ||
    element.hasAttribute("data-1p-ignore") ||
    element.hasAttribute("data-bwignore") ||
    element.hasAttribute("data-dashlane-ignore") ||
    element.hasAttribute("data-protonpass-ignore")
  );
}

// Character-counter display inputs (All Jobs Pro: `charsremaining` beside a textarea) — not
// applicant-facing fields, just UI chrome updated by onkeyup handlers.
function isCharacterCounterField(element) {
  if (element.tagName !== "INPUT") return false;
  const name = (element.name || element.id || "").toLowerCase();
  return /chars?\s*remaining|charcount|char_count|remainingchars/.test(name);
}

// Fields Auto Fill should never touch or surface in "need your input" — account passwords,
// marketing opt-in checkboxes, optional middle name when the profile has no value.
function isAutofillExcludedField(element) {
  if (!element) return false;
  // Cookie-consent CMP chrome (OneTrust / Cookiebot / similar) — not part of the application.
  // The broader "styled checkbox with a visible label" visibility rule now surfaces these
  // Preference Centre toggles as lone checkboxes on captures that leave the banner open
  // (playrix-com-20260815T072339Z).
  if (
    element.closest &&
    element.closest(
      "#onetrust-banner-sdk, #onetrust-pc-sdk, #onetrust-consent-sdk, .ot-sdk-container, #CybotCookiebotDialog, .cc-window, [class*='cookie-consent'], [id*='cookie-consent']"
    )
  ) {
    return true;
  }
  const type = (element.type || "").toLowerCase();
  if (type === "password") return true;
  const label = normalizeLabel(resolveOwnLabel(element) || "");
  if (/^choose password$|^retype password$/i.test(label)) return true;
  if (type === "checkbox" && /^(notification|hear more about career opportunities)$/i.test(label)) {
    return true;
  }
  if (/^middle name$/i.test(label)) return true;
  // CAPTCHA / human-verification - never fill, never GPT. Confirmed live on Zoho Recruit:
  // CAPTCHA was canGenerate:true and sent to ChatGPT (which then produced garbage JSON).
  if (/^captcha\b|security\s*code|enter\s*(the\s*)?(code|characters)\s*(you\s*)?see|verification\s*code|confirm you.?re a human|8-character code/i.test(label)) {
    return true;
  }
  // Optional social vanity fields that aren't LinkedIn/Website/portfolio — confirmed live on
  // Zoho 3m-consultancy: Facebook was listed as "need your input" and burned GPT/select time
  // despite being optional and having no profile value.
  if (/^(facebook|twitter|instagram|tiktok|xing)\b/i.test(label)) return true;
  // Manatal (mnkt / careers-page.com) resume widget: a readonly display input shows
  // "Select the attachment" beside the real hidden <input type="file">. Filling it as text
  // is wrong — Attach Resume owns the file input (careers-xaba-ai-20260922T055436Z).
  const manatalTestId = (element.getAttribute && element.getAttribute("data-testid")) || "";
  if (/^m-attachment-input$/i.test(manatalTestId)) return true;
  if (
    element.readOnly &&
    element.closest &&
    element.closest('[data-testid="m-attachment-container"]') &&
    (element.type || "").toLowerCase() !== "file"
  ) {
    return true;
  }
  if (element.readOnly && /select the attachment/i.test(element.placeholder || "")) return true;
  return false;
}

// Zoho Recruit lyte-autocomplete (Zip/City): a decorative `div.lyteDummyEventContainer
// [role=combobox]` sits beside the real `<input>`. Collecting BOTH made Auto Fill burn minutes
// opening/closing the fake combobox with trustedClick (debugger banner flash) for a postal code
// that the sibling text input already accepts via nativeSet — confirmed live on
// 3m-consultancy.zohorecruit.com (Zip DIV alone: ~2.5 minutes of open/close churn).
function isZohoAutocompleteChrome(element) {
  if (!element || !element.closest) return false;
  const auto = element.closest("lyte-autocomplete");
  if (!auto) return false;
  if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") return false;
  // Dummy combobox / drop-button chrome — keep the real input only.
  if (element.classList && element.classList.contains("lyteDummyEventContainer")) return true;
  if (element.getAttribute("role") === "combobox" && auto.querySelector("input")) return true;
  return false;
}

function looksLikeComboboxPick(element) {
  // intl-tel-input flag control — not a form question (see isVisible / setPhoneValue).
  if (
    element.classList.contains("iti__selected-flag") ||
    element.classList.contains("iti__selected-country") ||
    (element.closest && element.closest(".iti__flag-container"))
  ) {
    return false;
  }
  // Zoho Recruit lyte-autocomplete (Zip/City/State): free-text inputs with a suggestion list
  // that opens on focus (`lt-prop-open-on-focus="true"`). Treating them as combobox picks made
  // Auto Fill open/close the dropdown on every fill — confirmed live on 3m-consultancy after
  // the decorative role=combobox chrome was already excluded. Typed profile values (postal,
  // city name) are correct as plain text; do not run fillReactSelectByClick.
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
    // SmartRecruiters City / place-of-residence: <spl-autocomplete data-test="location-
    // autocomplete"> (inner shadow <input> looks like plain text). Confirmed live on
    // jobs.smartrecruiters.com oneclick-ui: structured City fill typed "Warsaw" via nativeSet
    // and never opened/clicked a suggestion — the widget requires a real list pick.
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
    (element.tagName === "BUTTON" &&
      (element.getAttribute("aria-haspopup") === "true" ||
        element.classList.contains("fab-SelectToggle"))) ||
    // Comeet Bootstrap dropdown: `<a class="dropdown-toggle" aria-haspopup="true" name="How
    // did you hear…">` — not a button/role=combobox. Confirmed live on comeet.co apply iframe.
    (element.tagName === "A" &&
      (element.getAttribute("aria-haspopup") === "true" ||
        element.getAttribute("aria-haspopup") === "listbox" ||
        element.hasAttribute("dropdown-toggle") ||
        element.classList.contains("dropdown-toggle")))
  );
}

// ---- DETECT ----
function collectNativeElements() {
  return [
    ...document.querySelectorAll(
      // `[role="combobox"]` covers fully custom comboboxes with no real underlying
      // <input>/<select> at all (confirmed live: an Angular CDK-based ATS renders its
      // "Country" field as a bare, non-form <div role="combobox">, backed only by an Angular
      // FormControl with no native form element anywhere) — without this, such a field is
      // invisible to detection entirely (never even reaches `unmatched`, let alone gets
      // filled), not just hard to fill once found.
      // `button[aria-haspopup="listbox"]` covers Workday's own "Select One" single-pick
      // dropdown (confirmed live: a CrowdStrike questionnaire's Yes/No custom questions are
      // each a plain `<button aria-haspopup="listbox">Select One</button>` with no
      // role="combobox" anywhere) - it's the only visible, clickable part of that field.
      // `button[aria-haspopup="true"]` covers BambooHR's own "Fabric" design-system Select
      // component (confirmed live: a "Country" field is a plain
      // `<button aria-haspopup="true" aria-expanded="false" aria-label="Country Poland">`, with
      // the real underlying `<select>` deliberately hidden - aria-hidden, near-zero size - and
      // no role="combobox" anywhere on the button either) - without this, the whole field was
      // invisible to detection entirely, not just hard to fill, which was reported live as
      // "country selection is not correct" when what was actually happening is the field was
      // never being found or filled at all (and city/province, real text inputs that this
      // BambooHR form updates based on the selected country, ended up wrong as a direct
      // consequence of country silently never being set first).
      // `[role="button"][aria-haspopup="true"]` covers HiBob's own Angular CDK Overlay-based
      // "Country" combobox trigger (confirmed live: a plain
      // `<div role="button" aria-haspopup="true" aria-expanded="false" aria-labelledby="label-
      // /candidate/country">`, no `role="combobox"` anywhere, and NOT a real `<button>` tag -
      // reported live as "country selection is not working," which was actually this field never
      // being detected in the first place, same class of bug as the BambooHR case below (this
      // one just uses a styled <div>, not an actual <button>, so the existing
      // `button[aria-haspopup="true"]` selector's tag restriction excluded it entirely). Kept
      // paired with the SAME `aria-haspopup="true"` qualifier already trusted for the <button>
      // case above, rather than matching any `[role="button"]` alone, for the exact same
      // false-positive reasons documented below for `aria-multiselectable`/`aria-expanded`.
      // `[aria-multiselectable="true"]` covers a disclosure-style multi-select trigger
      // (confirmed live on a Homerun-style ATS "select all that apply" question): the real
      // checkbox group exists in the DOM but sits inside a `display:none` wrapper (a decoy for a
      // custom dropdown UI, same as any other framework that hides its real inputs behind a
      // fancier widget), and the trigger button itself carries `role="button"`, not
      // `role="combobox"` and no `aria-haspopup` - without this, the whole question was invisible
      // to detection entirely, not just hard to fill (worse than unmatched: a required question
      // silently missing from the report, with no warning before the real page's own validation
      // rejected the blank submission). Deliberately narrow: an earlier version of this used the
      // much broader `button[aria-expanded]` instead, which also matches plain disclosure widgets
      // that have nothing to do with answering a question - confirmed live, it pulled in phone
      // country-code picker buttons (already correctly handled elsewhere via setPhoneValue),
      // generic icon buttons, and "import your resume" banners as bogus extra fields, several of
      // which then got nonsense values learned/reported. `button[aria-haspopup="true"/"listbox"]`
      // and `aria-multiselectable="true"` are specific enough that neither false-positives on
      // any of those.
      'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="file"]), textarea, select, [role="combobox"], button[aria-haspopup="listbox"], button[aria-haspopup="true"], [role="button"][aria-haspopup="true"], a.dropdown-toggle[aria-haspopup], a[dropdown-toggle][aria-haspopup], [aria-multiselectable="true"]'
    ),
  ]
    .filter(isVisible)
    .filter((el) => !isHoneypot(el) && !isCharacterCounterField(el) && !isAutofillExcludedField(el) && !isZohoAutocompleteChrome(el))
    .filter((el) => {
      // That same button renders a plain hidden native <input type="text"> right beside it as
      // an accessibility/focus proxy - the same logical field as the button, not a second one,
      // so it's excluded here rather than reported as a separate (mislabeled) field.
      const prev = el.previousElementSibling;
      return !(el.tagName === "INPUT" && prev && prev.tagName === "BUTTON" && prev.getAttribute("aria-haspopup") === "listbox");
    })
    // Workday's own global nav bar - the language switcher and the settings/accessibility gear
    // icon in the top utility bar - are BOTH plain `<button aria-haspopup="listbox">`, the exact
    // same shape as a real "Select One" form dropdown, and both carry
    // `data-automation-id="utilityMenuButton"`. Confirmed across 9 different Workday tenants
    // (Cisco, JLL, Kainos, Live Nation, RBS, Spectris, Zoom, plus the original bdx-wd1 report):
    // every single one surfaced these two as blank-label "unmatched" noise, since they're site
    // chrome with no real question text anywhere nearby - not a field the applicant ever needs
    // to fill. Same "exclude by ATS-specific automation id" approach already used for phone
    // country-code pickers and file-upload action buttons elsewhere in this function.
    .filter((el) => el.getAttribute("data-automation-id") !== "utilityMenuButton")
    .filter((el) => {
      const dataUi = (el.getAttribute && el.getAttribute("data-ui")) || "";
      if (/autofill|import.*resume|resume.*import/i.test(dataUi)) return false;
      if (el.closest && el.closest('[data-ui="autofill-button"]')) return false;
      return true;
    })
    // Zoho Recruit lyte-dropdown picklists (Salutation, Current Job Title): the visible trigger
    // is `div.lyteDummyEventContainer[role=combobox]`. Keep those — they are the real control.
    // (Autocomplete chrome is filtered above via isZohoAutocompleteChrome.)
    // A custom element that hosts its OWN open shadow root (e.g. a SmartRecruiters `<spl-*>`
    // location/combobox widget whose real, interactive input lives inside that shadow root -
    // collectShadowElements below already finds it separately) must not ALSO be collected here
    // just because the outer host itself happens to carry role="combobox"/aria-haspopup - that
    // reflects the HOST's own open/closed display state, not a second, independently fillable
    // field. Reported live on SmartRecruiters: a location field got filled correctly once, then
    // Auto Fill immediately tried "the same field again" (a fresh search, "no data found", the
    // widget then visually collapsing) - the host combobox and its own shadow-internal input
    // were both ending up as separate `singles` entries for what's really one physical widget,
    // so it got processed twice. Excluding shadow-hosting elements here means the shadow-
    // internal input (the genuine fillable target) is the only entry collected for it.
    .filter((el) => el.id !== "career_locale")
    .filter((el) => !(el.name === "locale" && el.closest && el.closest("footer")))
}

// Open shadow roots hosting real form controls — not only hyphenated custom elements.
// SmartRecruiters uses <spl-*>; Manatal career pages (careers.xaba.ai / api.careers-page.com)
// attach the whole application form under a plain `<div id="application-root">` open shadow
// (careers-xaba-ai-20260922T055436Z: detect groups=0/singles=0 while name/email/phone/cover
// were visible). The hyphen-only gate skipped that host entirely.
function collectShadowElements() {
  // querySelector (singular) here was a real bug: a single custom element whose shadow root
  // renders MULTIPLE fields (e.g. a schema-driven form component rendering five separate
  // questions from one JSON "definition" attribute — seen live on a SmartRecruiters screening-
  // questions form) would only ever surface the first one, silently dropping the rest.
  function collectFrom(root) {
    const found = [];
    for (const host of root.querySelectorAll("*")) {
      if (!host.shadowRoot) continue;
      for (const inner of host.shadowRoot.querySelectorAll("input, select, textarea")) {
        // Same exclusions as collectNativeElements — file uploads are Attach Resume's job.
        if (inner.tagName === "INPUT" && (inner.type || "").toLowerCase() === "file") continue;
        if (inner.tagName === "INPUT" && /^(hidden|submit|button)$/i.test(inner.type || "")) continue;
        if (!isVisible(inner) || isHoneypot(inner) || isCharacterCounterField(inner) || isAutofillExcludedField(inner)) {
          continue;
        }
        // spl-autocomplete nests spl-input → inner <input>; label/aria-label live on the outer
        // spl-autocomplete host, not spl-input (label="" there). Confirmed live: ethnicity/
        // gender/disability selects resolved to blank labels without this climb.
        // closest() from a spl-input *inside* spl-autocomplete's shadow cannot see that host —
        // climb out of nested open shadows (jobs-smartrecruiters-com-20260813T160201Z).
        let labelHost = host;
        const autocomplete =
          (typeof closestCrossingShadow === "function" && closestCrossingShadow(host, "spl-autocomplete")) ||
          (host.closest && host.closest("spl-autocomplete"));
        if (autocomplete) labelHost = autocomplete;
        found.push({ element: inner, host: labelHost });
      }
      found.push(...collectFrom(host.shadowRoot));
    }
    return found;
  }
  return collectFrom(document);
}

// SmartRecruiters screening questions use custom `<spl-radio role="radio">` under
// `<spl-radio-group>`. Live oneclick-ui screening often has `name=""` (not `question_*`),
// so grouping by name missed every Yes/No (jobs-smartrecruiters-com-20260813T160201Z:
// groups=0 for "eligible to work in the EU?" / "reside in Germany?").
function splRadioOptionLabel(el) {
  const attr = (el.getAttribute && el.getAttribute("label")) || "";
  if (attr && attr.trim()) return normalizeLabel(attr);
  const slot = el.querySelector && el.querySelector('span[slot="label-content"]');
  if (slot && cleanedText(slot)) return normalizeLabel(cleanedText(slot));
  return normalizeLabel(cleanedText(el) || "");
}

function querySelectorAllDeepLocal(selector, root) {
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

function isVisibleSplRadio(el) {
  if (isVisible(el)) return true;
  const row =
    (typeof closestCrossingShadow === "function" &&
      (closestCrossingShadow(el, "sr-question-field-radio") || closestCrossingShadow(el, "spl-radio-group"))) ||
    (el.closest && (el.closest("sr-question-field-radio") || el.closest("spl-radio-group"))) ||
    el;
  const rect = row.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function collectSplRadioGroups(claimed) {
  const byKey = new Map();
  // Live oneclick-ui puts <spl-radio> inside <sr-screening-questions-form>'s open shadow —
  // document.querySelectorAll("spl-radio") returns [] (jobs-smartrecruiters-com-20260813T180741Z:
  // groups=0 while 4 Yes/No radios were on screen).
  for (const el of querySelectorAllDeepLocal("spl-radio")) {
    const group =
      (typeof closestCrossingShadow === "function" && closestCrossingShadow(el, "spl-radio-group")) ||
      (el.closest && el.closest("spl-radio-group"));
    if (!group) continue;
    if (!isVisibleSplRadio(el)) continue;
    const name = (el.getAttribute("name") || "").trim();
    const key = name || group;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(el);
  }
  const groups = [];
  for (const radios of byKey.values()) {
    if (radios.length < 2) continue;
    const group =
      (typeof closestCrossingShadow === "function" && closestCrossingShadow(radios[0], "spl-radio-group")) ||
      radios[0].closest("spl-radio-group");
    let groupLabel = group && findSmartRecruitersQuestionLabel(group);
    if (!groupLabel) groupLabel = findSmartRecruitersQuestionLabel(radios[0]);
    if (!groupLabel) continue;
    groups.push({
      kind: "radio-group",
      label: normalizeLabel(groupLabel),
      options: radios.map((el) => ({
        element: el,
        optionLabel: splRadioOptionLabel(el),
      })),
    });
    radios.forEach((r) => claimed.add(r));
  }
  return groups;
}

// Groups radio/checkbox inputs sharing a `name` into one question with N options, using the
// nearest <fieldset>+<legend> or role="group" ancestor for the group's own label — covers both
// single-select radio groups and multi-select checkbox groups (Teamtailor).
function isRadioCheckboxGroupInput(el) {
  if (!el || !el.name) return false;
  const t = (el.type || "").toLowerCase();
  if (t !== "radio" && t !== "checkbox") return false;
  // Workable hides native radios/checkboxes (aria-hidden + tabindex=-1) and paints
  // div[role=radio|checkbox] instead. Radiogroups already had this bypass; apply.workable.com
  // "Select all that apply" skills use role="group" + data-ui="QA_*" with unique names
  // (apply-workable-com-20261201T182203Z: groups=0, 15 unchecked boxes).
  const group =
    (el.closest &&
      el.closest(
        'fieldset[role="radiogroup"], [role="radiogroup"], [role="group"][aria-labelledby], [role="group"][data-ui^="QA_"]'
      )) ||
    null;
  if (!group) return isVisible(el);
  const gs = getComputedStyle(group);
  if (gs.display === "none" || gs.visibility === "hidden") return false;
  const rect = group.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function collectRadioCheckboxGroups() {
  const byName = new Map();
  for (const el of document.querySelectorAll('input[type="radio"], input[type="checkbox"]')) {
    if (!isRadioCheckboxGroupInput(el)) continue;
    if (!byName.has(el.name)) byName.set(el.name, []);
    byName.get(el.name).push(el);
  }
  const groups = [];
  const claimed = new Set();
  for (const els of byName.values()) {
    if (els.length < 2) continue; // a lone checkbox with its own name is a single field, not a group question
    let groupLabel = null;
    let node = els[0].parentElement;
    for (let depth = 0; depth < 6 && node && !groupLabel; depth++, node = node.parentElement) {
      if (node.tagName === "FIELDSET") {
        const legend = node.querySelector("legend");
        const legendText = legend && cleanedText(legend);
        if (legendText && !isSectionFieldsetLegend(legendText)) groupLabel = legendText;
        if (!groupLabel) {
          // Workable (and others) use <fieldset role="radiogroup" aria-labelledby="…_label">
          // with no <legend> — only YES/NO option labels live inside the fieldset.
          const labelledby = node.getAttribute("aria-labelledby");
          if (labelledby) {
            const el = document.getElementById(labelledby.split(/\s+/)[0]);
            if (el && cleanedText(el)) groupLabel = cleanedText(el);
          }
        }
        if (!groupLabel) {
          // Some ATSs (Ashby) skip <legend> entirely and put the question in a plain <label>
          // inside the <fieldset> instead — findable only by elimination: it's the one label
          // whose `for` doesn't point at one of this group's own options.
          const optionIds = new Set(els.map((o) => o.id).filter(Boolean));
          const candidate = [...node.querySelectorAll("label")].find((l) => {
            const forId = l.getAttribute("for");
            return !forId || !optionIds.has(forId);
          });
          if (candidate && cleanedText(candidate)) groupLabel = cleanedText(candidate);
        }
      } else if (node.getAttribute && node.getAttribute("role") === "group") {
        const labelledby = node.getAttribute("aria-labelledby");
        if (labelledby) {
          const el = document.getElementById(labelledby.split(/\s+/)[0]);
          if (el && cleanedText(el)) groupLabel = cleanedText(el);
        }
      } else if (node.getAttribute && node.getAttribute("role") === "radiogroup") {
        // SAP SuccessFactors EEO radios: <ul role="radiogroup" aria-labelledby="56:_groupLabel">
        // with option labels on sibling <label for="56:_item_N"> — no <fieldset>.
        const labelledby = node.getAttribute("aria-labelledby");
        if (labelledby) {
          for (const id of labelledby.split(/\s+/)) {
            const el = id && document.getElementById(id);
            if (el && cleanedText(el)) {
              groupLabel = cleanedText(el);
              break;
            }
            // UKG (apply.ukg.com): aria-labelledby points at a missing `…_legend` id while the
            // real question lives on `…_label` (apply-ukg-com-20261201T174339Z). Without this,
            // the group label fell through to the UUID `name` and GPT saw nonsense.
            if (id && /_legend$/i.test(id)) {
              const alt = document.getElementById(id.replace(/_legend$/i, "_label"));
              if (alt && cleanedText(alt)) {
                groupLabel = cleanedText(alt);
                break;
              }
            }
          }
        }
        if (!groupLabel && node.id) {
          let forLab = null;
          try {
            forLab = document.querySelector(`label[for="${CSS.escape(node.id)}"]`);
          } catch {
            forLab = null;
          }
          if (forLab && cleanedText(forLab)) groupLabel = cleanedText(forLab);
        }
      }
    }
    if (!groupLabel && els[0].name && /^tor__/i.test(els[0].name)) {
      const sfLabel = document.getElementById(`label_${els[0].name}`);
      if (sfLabel && cleanedText(sfLabel)) groupLabel = cleanedText(sfLabel);
    }
    if (!groupLabel) {
      // Zoho Recruit: shared-name checkboxes sit under `.crc-form-row` with the question in a
      // sibling `<label class="crm-from-label" id="crc-label-{name}">` — no <fieldset> and no
      // role="group", so the climb above never finds a label and every option used to fall
      // through as a separate lone checkbox (canGenerate:false). Confirmed live on
      // easyslotbooking.zohorecruit.in: "Did you worked on this technologies?" (GRPC /
      // RabbitMQ / Minimal API) was reported four times instead of one multi-option group
      // eligible for GPT select-picking.
      const row = els[0].closest && els[0].closest(".crc-form-row");
      if (row) {
        const lab = row.querySelector("label.crm-from-label, label");
        if (lab && cleanedText(lab)) groupLabel = cleanedText(lab);
      }
      if (!groupLabel && els[0].name) {
        const byId = document.getElementById(`crc-label-${els[0].name}`);
        if (byId && cleanedText(byId)) groupLabel = cleanedText(byId);
      }
    }
    // Pinpoint HQ (pinpointhq.com): Yes/No radios sit under `.pad-v-3` with the real question
    // in `.external-form__label--title`, while the enclosing Questions <fieldset> is dozens of
    // divs above (climb of 6 never reaches it). Confirmed live newfireglobal.pinpointhq.com
    // 20260812T161501Z: group label fell through to the Rails `name`
    // `application_form[…][boolean_answer]` and GPT never got the referral question.
    if (!groupLabel) {
      const pinpointWrap =
        els[0].closest &&
        els[0].closest(
          ".pad-v-3, [id*='Questions::Boolean'], [id*='Form::Questions::'], [id*='Questions::']"
        );
      const pinpointTitle =
        (pinpointWrap &&
          pinpointWrap.querySelector(
            ".external-form__label--title, label.external-form__label .external-form__label--title"
          )) ||
        (pinpointWrap && pinpointWrap.querySelector("label.external-form__label"));
      if (pinpointTitle && cleanedText(pinpointTitle)) groupLabel = cleanedText(pinpointTitle);
    }
    // Paylocity screener radios: question lives in `.multi-question p > .type-semibold`,
    // options are Yes/No labels, shared `name="multiQuestionAnswerNNNN"`. No fieldset /
    // role="group", so the climb above never finds a label and the name fallback used to
    // send GPT "multiQuestionAnswer1813837" instead of the real question — confirmed live
    // recruiting.paylocity.com 20260813T091014Z (Bart & Associates).
    if (!groupLabel) {
      const paylocityWrap =
        els[0].closest &&
        els[0].closest(".multi-question, .editable-screener, .form-group.drag-edit, .text-question");
      const paylocityTitle =
        (paylocityWrap && paylocityWrap.querySelector("span.type-semibold, p .type-semibold")) ||
        (paylocityWrap && paylocityWrap.querySelector("p > label, p label, p"));
      if (paylocityTitle && cleanedText(paylocityTitle)) groupLabel = cleanedText(paylocityTitle);
    }
    // Breezy HR: every question is `<li class="question"><div class="multiplechoice">
    // <h3>{question}<span class="required">*</span></h3><ul class="options">…`. No fieldset,
    // no role=group, and the shared name is machine-generated
    // (`section_1750669039657_question_1`), so the name fallback below used to win and send
    // that name downstream as the question — skyspecs-breezy-hr-20260814T111134Z reported all
    // four screening questions by their name, with canGenerate=false.
    if (!groupLabel) {
      const breezyQ = els[0].closest && els[0].closest(".multiplechoice, li.question");
      const breezyH = breezyQ && breezyQ.querySelector("h3, h4, .question-title");
      if (breezyH && cleanedText(breezyH)) groupLabel = cleanedText(breezyH);
    }
    // Voluntary EEO blocks whose only "question" is a heading-less paragraph (Breezy's
    // veteran/disability OFCCP text). Deriving the label from the eeoc-scoped name keeps the
    // options grouped AND lets detectCategory see "veteran status" / "race ethnicity" /
    // "gender", which is what marks them optional-demographic and leaves them alone.
    if (!groupLabel && els[0].closest && els[0].closest('[data-section="eeoc"], .eeoc-form-container')) {
      const n = (els[0].name || "").trim().replace(/^eeoc[._-]/i, "").replace(/[._-]+/g, " ").trim();
      if (n) groupLabel = n;
    }
    // UKG / similar: option aria-label is "Yes, <full question>" when group aria-labelledby
    // is broken — recover the question before falling back to a UUID name.
    if (!groupLabel) {
      for (const el of els) {
        const aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
        const m = aria.match(/^(?:yes|no)[,:\s]+(.+)$/i);
        if (m && m[1].trim().length > 8) {
          groupLabel = m[1].trim();
          break;
        }
      }
    }
    // Comeet stamps the full question text on each radio's `name` (and often a nearby
    // `legend.question-title`). Use that when fieldset climb missed — name values like
    // "gender" stay excluded by requiring spaces / "?" / length.
    // Skip Rails/Pinpoint-style control names (`application_form[…][boolean_answer]`) and
    // Paylocity `multiQuestionAnswerNNNN` — those are not human questions.
    if (!groupLabel && els[0].name) {
      const n = els[0].name.trim();
      if (
        !/[\[\]]/.test(n) &&
        !/answers_attributes|application_form|multiQuestionAnswer/i.test(n) &&
        // Breezy `section_1750669039657_question_1` is a timestamped id, not a question. Kept
        // to this exact shape: a bare `\d{6,}` test also swallowed Rippling's
        // `customQuestions.<hex>.<uuid>` names, and those groups have no other label source,
        // so they fell apart into lone Yes/No checkboxes (ats-rippling-com-20260803T083443Z).
        !/^section_\d+_question_\d+$/i.test(n) &&
        // UKG Position_Specific_Questions_<uuid> — machine id, not a question
        // (apply-ukg-com-20261201T174339Z).
        !/^position_specific_questions_[0-9a-f_]+$/i.test(n) &&
        !/^[0-9a-f]{8}(_[0-9a-f]{4}){3}_[0-9a-f]{12}$/i.test(n)
      ) {
        if (n.length > 20 || /\s/.test(n) || /\?/.test(n)) groupLabel = n;
      }
    }
    if (!groupLabel) {
      const qTitle =
        els[0].closest &&
        els[0].closest("fieldset, .question") &&
        els[0].closest("fieldset, .question").querySelector("legend.question-title, .question-title");
      if (qTitle && cleanedText(qTitle)) groupLabel = cleanedText(qTitle);
    }
    // HiBob Yes/No: question text is a sibling `.label` on
    // `<careers-ui-yes-no-question-control>`, not aria-labelledby on the radiogroup
    // (muchbetter-careers-hibob-com-20260813T124619Z). Climb never finds a fieldset, name is
    // `bfe-tqr4-10`, so the group was dropped and radios vanished (clipped + tabindex=-1).
    if (!groupLabel) {
      const hibobQ = els[0].closest && els[0].closest("careers-ui-yes-no-question-control");
      const hibobLab = hibobQ && hibobQ.querySelector(":scope > .label, .label");
      if (hibobLab && cleanedText(hibobLab)) groupLabel = cleanedText(hibobLab);
    }
    // Lever: shared-name Yes/No (and multi-select) checkboxes sit under
    // `.application-question` with the real question in `.application-label` — no fieldset /
    // role="group". Name is `cards[uuid][fieldN]` (brackets excluded by the name fallback
    // above), so every option used to fall through as a lone checkbox labeled "Yes"/"No"
    // and Autofill checked BOTH (jobs-lever-co-20260813T202607Z Lyra).
    if (!groupLabel) {
      const leverQ =
        els[0].closest &&
        els[0].closest(
          "li.application-question, .application-question, .custom-question, [data-qa='candidatePronounsCheckboxes']"
        );
      let leverLab =
        leverQ && leverQ.querySelector(".application-label, .application-label .text, .text");
      // Pronouns: label is a preceding sibling of the checkbox list, not inside the ul.
      if (!leverLab && els[0].closest) {
        const pronounsUl = els[0].closest("#candidatePronounsCheckboxes, [data-qa='candidatePronounsCheckboxes']");
        const field = pronounsUl && pronounsUl.closest(".application-field, .application-question, label, li");
        leverLab =
          (field && field.querySelector(".application-label")) ||
          (field && field.previousElementSibling && field.previousElementSibling.classList &&
            field.previousElementSibling.classList.contains("application-label") &&
            field.previousElementSibling) ||
          (pronounsUl &&
            pronounsUl.parentElement &&
            pronounsUl.parentElement.parentElement &&
            pronounsUl.parentElement.parentElement.querySelector(".application-label"));
      }
      if (leverLab && cleanedText(leverLab)) groupLabel = cleanedText(leverLab);
    }
    if (!groupLabel) continue; // no real group question found — leave these to be handled individually
    groups.push({
      kind: els[0].type === "checkbox" ? "checkbox-group" : "radio-group",
      label: normalizeLabel(groupLabel),
      options: els.map((el) => {
        // Zoho Lyte checkboxes put the real option text ("GRPC") in an aria-hidden span
        // referenced by aria-labelledby, and also on the host's lt-prop-label. cleanedText
        // strips aria-hidden, so resolveOwnLabel alone returns "" and then climbs to the
        // question label — every option would look identical. Prefer lt-prop-label / raw
        // labelledby text before resolveOwnLabel.
        let optionLabel = "";
        const lyte = el.closest && el.closest("lyte-checkbox");
        if (lyte) {
          const prop = (lyte.getAttribute("lt-prop-label") || "").trim();
          if (prop) optionLabel = prop;
        }
        // Comeet: visible answer text is `.option-title` beside the zero-size radio.
        if (!optionLabel) {
          const optTitle =
            (el.closest && el.closest("li") && el.closest("li").querySelector(".option-title")) ||
            (el.parentElement && el.parentElement.querySelector(".option-title"));
          if (optTitle && cleanedText(optTitle)) optionLabel = cleanedText(optTitle);
        }
        // Pinpoint checkable-input: visible "Yes"/"No" on `.checkable-input__label`, while
        // aria-labelledby points at a display:none div that concatenates the full question +
        // "yes"/"no" — using that made yesNoGroup detection fail (options never matched
        // /^(yes|no)$/) so referral stayed canGenerate:false. Prefer the visible label.
        if (!optionLabel) {
          let checkableLab = null;
          if (el.id) {
            try {
              checkableLab = document.querySelector(
                `label.checkable-input__label[for="${CSS.escape(el.id)}"]`
              );
            } catch {
              checkableLab = null;
            }
          }
          if (!checkableLab && el.closest) {
            const wrap = el.closest(".checkable-input");
            if (wrap) checkableLab = wrap.querySelector("label.checkable-input__label");
          }
          if (checkableLab && cleanedText(checkableLab)) optionLabel = cleanedText(checkableLab);
        }
        if (!optionLabel) {
          const labelledby = el.getAttribute && el.getAttribute("aria-labelledby");
          if (labelledby) {
            optionLabel = labelledby
              .split(/\s+/)
              .map((id) => {
                const node = document.getElementById(id);
                return node ? (node.textContent || "").trim() : "";
              })
              .filter(Boolean)
              .join(" ");
          }
        }
        if (!optionLabel && el.id) {
          const workableOpt =
            document.getElementById(`radio_label_${el.id}`) ||
            document.getElementById(`checkbox_label_${el.id}`);
          if (workableOpt && cleanedText(workableOpt)) optionLabel = cleanedText(workableOpt);
        }
        // UKG custom radios: visible "Yes"/"No" in `.radio-module_selector-label`, while
        // aria-label is "Yes, Do you have any personal…". Prefer the short visible text so
        // yesNoGroup / relatives→No matching works (apply-ukg-com-20261201T174339Z).
        if (!optionLabel && el.closest) {
          const ukgWrap = el.closest(
            ".radio-module_selector__tTwv3, .radio-module_selector, [class*='radio-module_selector']"
          );
          const ukgLab =
            ukgWrap && ukgWrap.querySelector("[class*='selector-label'], [id$='-label']");
          if (ukgLab && cleanedText(ukgLab) && cleanedText(ukgLab).length <= 40) {
            optionLabel = cleanedText(ukgLab);
          }
        }
        if (!optionLabel) {
          const aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
          const short = aria.match(/^(yes|no)\b/i);
          if (short) optionLabel = short[1];
        }
        if (!optionLabel) optionLabel = resolveOwnLabel(el) || "";
        return { element: el, optionLabel: normalizeLabel(optionLabel) };
      }),
    });
    els.forEach((el) => claimed.add(el));
  }
  // Ashby "How did you hear about us?" (and similar): each option is a checkbox with a UNIQUE
  // `name` (the option text, e.g. name="LinkedIn") inside one <fieldset>. The shared-name loop
  // above never groups them (els.length < 2), so they used to surface as 11 lone checkboxes
  // asking for manual input — confirmed live jobs.ashbyhq.com 20260813T092428Z.
  // Workable QA "Select all that apply" uses the same unique-name pattern inside role="group"
  // (apply-workable-com-20261201T182203Z).
  groups.push(...collectUniqueNameCheckboxGroups(claimed));
  return { groups, claimed };
}

function collectUniqueNameCheckboxGroups(claimed) {
  const groups = [];
  const containers = [
    ...document.querySelectorAll("fieldset"),
    ...document.querySelectorAll('[role="group"][aria-labelledby], [role="group"][data-ui^="QA_"]'),
  ];
  for (const container of containers) {
    const boxes = [...container.querySelectorAll('input[type="checkbox"]')].filter((el) => {
      if (claimed.has(el)) return false;
      return isRadioCheckboxGroupInput(el);
    });
    if (boxes.length < 2) continue;
    const names = new Set(boxes.map((el) => el.name).filter(Boolean));
    if (names.size < 2) continue;
    const other = [...container.querySelectorAll("input, select, textarea")].filter((el) => {
      if (boxes.includes(el)) return false;
      const t = (el.type || "").toLowerCase();
      return t !== "hidden" && t !== "submit" && t !== "button";
    });
    if (other.length) continue;
    const optionIds = new Set(boxes.map((o) => o.id).filter(Boolean));
    const optionTexts = new Set(
      boxes
        .map((el) => {
          const byId =
            (el.id &&
              (document.getElementById(`checkbox_label_${el.id}`) ||
                document.getElementById(`radio_label_${el.id}`))) ||
            null;
          return cleanedText(byId) || resolveOwnLabel(el) || el.name || "";
        })
        .map((t) => String(t).trim().toLowerCase())
        .filter(Boolean)
    );
    let groupLabel = null;
    const labelledby = container.getAttribute && container.getAttribute("aria-labelledby");
    if (labelledby) {
      const labEl = document.getElementById(labelledby.split(/\s+/)[0]);
      if (labEl && cleanedText(labEl)) groupLabel = cleanedText(labEl);
    }
    if (!groupLabel) {
      const candidate = [...container.querySelectorAll("label")].find((l) => {
        const forId = l.getAttribute("for");
        if (forId && optionIds.has(forId)) return false;
        const t = cleanedText(l);
        if (!t || optionTexts.has(t.toLowerCase())) return false;
        return true;
      });
      if (candidate && cleanedText(candidate)) groupLabel = cleanedText(candidate);
    }
    if (!groupLabel) continue;
    groups.push({
      kind: "checkbox-group",
      label: normalizeLabel(groupLabel),
      options: boxes.map((el) => {
        let optionLabel = "";
        if (el.id) {
          const byId =
            document.getElementById(`checkbox_label_${el.id}`) ||
            document.getElementById(`radio_label_${el.id}`);
          if (byId && cleanedText(byId)) optionLabel = cleanedText(byId);
        }
        if (!optionLabel) optionLabel = resolveOwnLabel(el) || el.name || "";
        return { element: el, optionLabel: normalizeLabel(optionLabel) };
      }),
    });
    boxes.forEach((el) => claimed.add(el));
  }
  return groups;
}

function ashbyFieldQuestionLabel(element) {
  if (!element || !element.closest) return "";
  const entry = element.closest(".ashby-application-form-field-entry, [data-field-path]");
  if (!entry) return "";
  const lab = entry.querySelector("label.ashby-application-form-question-title, label");
  return lab ? cleanedText(lab) : "";
}

function isAshbyLocationField(element) {
  if (!element || !element.closest) return false;
  const entry = element.closest("[data-field-path]");
  const path = (entry && entry.getAttribute("data-field-path")) || "";
  if (/_systemfield_location/i.test(path)) return true;
  if (element.id && /^_?systemfield_location$/i.test(element.id)) return true;
  const q = ashbyFieldQuestionLabel(element);
  if (/^location\b/i.test(q)) return true;
  // Open Home Foundation etc.: "Where are you located?" (20261210T062547Z).
  if (/where (are|do) you (located|live|reside)|current (city|location)|city,? country/i.test(q)) {
    return true;
  }
  return false;
}

// Ashby `_systemfield_location` with country wording is a COUNTRY autocomplete, not city Places.
// Confirmed 20261210T072207Z: "What country will you be working from?" — typing Warsaw found
// nothing; "Warsaw, Poland" listed bare "Poland" which city-mode wrongly refused to click.
function isAshbyCountryLocationField(element) {
  if (!isAshbyLocationField(element)) return false;
  const q = `${ashbyFieldQuestionLabel(element) || ""}`;
  return /what country|which country|country will you|working from|work from|based (in|from) which country|select (the )?country|country (are|do) you|country you(?:'re| are) (working|based)/i.test(
    q
  );
}

// Ashby custom-question autocomplete with a chevron toggle is a FIXED filtered list (countries,
// Yes/No sources, …), not Google Places. Confirmed jobs-ashbyhq-com-20260921T175058Z: "Where
// are your currently based?" matched the Places `where are you` wording, typed "Warsaw" with
// long location pacing (~3 min), and only succeeded after chevron discovery found "Poland".
function isAshbyFixedAutocompleteField(element) {
  if (!element || !element.closest) return false;
  if (isAshbyLocationField(element)) return false;
  const entry = element.closest("[data-field-path], .ashby-application-form-field-entry");
  if (!entry && !/ashby-application-form-input-autocomplete/i.test(String(element.className || ""))) {
    return false;
  }
  return Boolean(ashbyComboboxChevronButton(element));
}

function ashbyComboboxChevronButton(element) {
  if (!element || !element.closest) return null;
  const container =
    element.closest('[class*="_inputContainer"], [class*="inputContainer"]') || element.parentElement;
  if (!container || !container.querySelector) return null;
  const btn = container.querySelector(
    'button[class*="_toggleButton"], button[class*="toggleButton"], button[aria-label*="toggle" i]'
  );
  return btn && btn !== element ? btn : null;
}

function isAshbyRequiredField(element) {
  if (!element || !element.closest) return false;
  const entry = element.closest(".ashby-application-form-field-entry, [data-field-path]");
  if (!entry) return false;
  const lab = entry.querySelector("label.ashby-application-form-question-title, label");
  if (!lab) return false;
  // CSS-module class `_required_f7cvd_91` on the question label — no native `required` /
  // `aria-required` on the control, and Location's <input> has no id so label[for] never
  // matches. Confirmed live jobs.ashbyhq.com 20260813T092428Z: required Location was treated
  // as an optional combobox and skipped entirely.
  return /_required_/.test(String(lab.className || ""));
}

function isLocationTypeaheadInput(element) {
  if (!element) return false;
  if (isAshbyLocationField(element)) return true;
  const ph = (element.getAttribute && element.getAttribute("placeholder")) || "";
  const role = (element.getAttribute && element.getAttribute("role")) || "";
  return /start typing/i.test(ph) && role === "combobox";
}

// Modal/form chrome ("Cancel", "Submit application", …) — never Yes/No-style answers.
// Confirmed live on jobs.workable.com: Cancel + Submit sit as sibling <button>s in
// `[data-role="dialog-actions"]`; the sibling-button fallback walked up into the dialog,
// grabbed the first descendant <label> ("First name"), and Auto Fill treated Cancel/Submit
// as answers to First name — clicking Cancel closes the apply drawer.
// Ashby Yes/No answers are `<button type="submit">` — not form-chrome Submit.
function isAshbyYesNoAnswerButton(button) {
  if (!button || button.tagName !== "BUTTON") return false;
  const parent = button.parentElement;
  if (!parent) return false;
  if (/\byesno\b/i.test(String(parent.className || ""))) return true;
  const labels = [...parent.children]
    .filter((c) => c.tagName === "BUTTON")
    .map((c) => (c.textContent || "").trim().toLowerCase());
  return labels.length === 2 && labels.includes("yes") && labels.includes("no");
}

function isFormChromeActionButton(button) {
  if (!button) return true;
  if (
    button.closest &&
    button.closest(
      '[data-role="dialog-actions"], [data-ui="application-form-actions"], [class*="dialog-actions"], [class*="modal-footer"], [class*="ModalFooter"]'
    )
  ) {
    return true;
  }
  // Dropbox/CMS step footers: Save & Continue sits next to section Add under the Employment
  // fieldset legend — www-dropbox-jobs-20261201T185623Z mis-grouped them as GPT answers.
  if (button.hasAttribute && button.hasAttribute("data-step-next-btn")) return true;
  const id = String((button.id || "") + " " + ((button.getAttribute && button.getAttribute("name")) || ""));
  if (/^add[-_]?(work|education|experience|skill|another)?/i.test(id.trim()) || /\badd-(work|education)/i.test(id)) {
    return true;
  }
  const dataUi = (button.getAttribute && button.getAttribute("data-ui")) || "";
  if (/cancel|submit|close|dismiss/i.test(dataUi)) return true;
  if ((button.type === "submit" || button.type === "reset") && !isAshbyYesNoAnswerButton(button)) return true;
  // Normalize "Save & Continue" / "Save + Continue" to match the and-form chrome regex.
  const t = (button.textContent || "")
    .replace(/\s+/g, " ")
    .replace(/\s*[&+]\s*/g, " and ")
    .trim();
  return /^(cancel|close|dismiss|submit(\s+application)?|apply(\s+now)?|save(\s+and\s+continue)?|save(\s+changes)?|back|next|continue|skip|add(\s+(another|more))?)$/i.test(
    t
  );
}

function claimAshbyYesNoProxy(parent, claimed) {
  if (!parent || !claimed) return;
  const proxy = parent.querySelector('input[type="checkbox"][tabindex="-1"]');
  if (proxy) claimed.add(proxy);
}

// Ashby-style Yes/No pairs rendered as plain <button>s instead of real radio inputs.
function collectButtonGroups(claimed) {
  const groups = [];
  for (const container of document.querySelectorAll('fieldset, [role="group"], [role="radiogroup"]')) {
    if (container.querySelector('input[type="radio"], input[type="checkbox"]')) continue;
    // A file-upload widget's own "Attach"/"Dropbox"/"Google Drive"/"Enter manually" action
    // buttons sit inside a `role="group"` with a real `<input type="file">` alongside them -
    // confirmed live, a Greenhouse "Resume/CV" upload section got mis-detected as a fake
    // 4-option answer question, risking clickGroupOption auto-clicking "Attach"/"Dropbox"/etc.
    // if some unrelated QA-bank entry ever scored a loose word-overlap match against "Resume/
    // CV" - a real file input anywhere in the same group is a reliable, ATS-agnostic signal
    // these are upload actions, never a real multi-choice answer.
    if (container.querySelector('input[type="file"]')) continue;
    // Dropbox Employment / Education fieldsets wrap repeating cards + Add + Save & Continue —
    // never a multi-choice question (www-dropbox-jobs-20261201T185623Z → GPT on "Employment").
    if (
      container.querySelector(
        '#work-experience-container, #education-container, #add-work-experience, #add-education, [id^="work-experience-"], [id^="work_title_"], [id^="edu_"]'
      )
    ) {
      continue;
    }
    const buttons = [...container.querySelectorAll("button")].filter((b) => {
      const t = (b.textContent || "").trim();
      // Neither button-group pass previously checked visibility at all - confirmed live, a
      // jobvite "paste your resume as text" box hidden via aria-hidden="true" on an ancestor
      // (not caught by isVisible before that check existed either way) had "Cancel"/"Save"
      // action buttons inside it mis-detected as a fake 2-option answer to "Type or paste your
      // Resume here" (the label meant for the actual paste textarea, picked up via ancestor
      // climbing). Real UI action buttons the user never sees can't be a real question.
      if (!t || t.length > 20 || claimed.has(b) || !isVisible(b)) return false;
      if (isFormChromeActionButton(b)) return false;
      // Workday EEO / "Select One" dropdowns are plain <button aria-haspopup="listbox">
      // widgets — each is its OWN combobox field, not a Yes/No answer option. Confirmed live
      // on agilent.wd5.myworkdayjobs.com: Gender / Race / Hispanic / Veteran Status all sat
      // inside one Equal Employment Opportunity role="group", got claimed here as a single
      // button-group whose "options" were literally ["Select One","Select One",...], and
      // vanished from singles — Auto Fill then only "saw" that one fake group + consent.
      if (b.getAttribute("aria-haspopup") === "listbox" || b.getAttribute("aria-haspopup") === "true") {
        return false;
      }
      if (isGenericSelectPlaceholder(t)) return false;
      return true;
    });
    if (buttons.length < 2 || buttons.length > 6) continue;
    let groupLabel = null;
    if (container.tagName === "FIELDSET") {
      const legend = container.querySelector("legend");
      if (legend) groupLabel = cleanedText(legend);
    }
    if (!groupLabel) {
      const labelledby = container.getAttribute("aria-labelledby");
      if (labelledby) {
        const el = document.getElementById(labelledby.split(/\s+/)[0]);
        if (el) groupLabel = cleanedText(el);
      }
    }
    if (!groupLabel) continue;
    groups.push({
      kind: "button-group",
      label: normalizeLabel(groupLabel),
      options: buttons.map((b) => ({ element: b, optionLabel: normalizeLabel(b.textContent) })),
    });
    buttons.forEach((b) => claimed.add(b));
    claimAshbyYesNoProxy(container, claimed);
  }
  // Broader fallback: some Ashby forms wrap a Yes/No button pair in a plain <div> with no
  // fieldset/role="group"/role="radiogroup" at all (confirmed live — a real "Are you currently
  // based in Poland?" question built exactly this way), so the pass above never finds a
  // container to look inside in the first place. Handles whatever the fieldset/role pass above
  // didn't already claim, keyed off any 2-6 sibling <button>s sharing a parent, with the
  // group's own label found via the nearest ancestor's own <label> (real question labels always
  // sit in a shallow ancestor of their answer buttons on every ATS seen so far, not deep inside
  // an unrelated container).
  const seenParents = new Set();
  for (const btn of document.querySelectorAll("button")) {
    if (claimed.has(btn)) continue;
    const parent = btn.parentElement;
    if (!parent || seenParents.has(parent)) continue;
    seenParents.add(parent);
    // Same file-upload-widget exclusion as the container-based pass above, for a form whose
    // upload section happens to lack a role="group" wrapper.
    if (parent.querySelector('input[type="file"]')) continue;
    const buttons = [...parent.children].filter((b) => {
      if (b.tagName !== "BUTTON" || claimed.has(b)) return false;
      const t = (b.textContent || "").trim();
      if (!t || t.length > 20 || !isVisible(b)) return false;
      if (isFormChromeActionButton(b)) return false;
      // Same Workday Select One / combobox-trigger exclusion as the container pass above.
      if (b.getAttribute("aria-haspopup") === "listbox" || b.getAttribute("aria-haspopup") === "true") {
        return false;
      }
      if (isGenericSelectPlaceholder(t)) return false;
      return true;
    });
    if (buttons.length < 2 || buttons.length > 6) continue;
    let groupLabel = null;
    let node = parent;
    for (let depth = 0; depth < 6 && node && !groupLabel; depth++, node = node.parentElement) {
      const labelledby = node.getAttribute && node.getAttribute("aria-labelledby");
      if (labelledby) {
        const el = document.getElementById(labelledby.split(/\s+/)[0]);
        if (el && cleanedText(el)) groupLabel = cleanedText(el);
      }
      if (!groupLabel) {
        // Prefer a <label> that is an immediate neighbor of the button row (Ashby Yes/No),
        // never `querySelector("label")` on a dialog/form shell — that returns the first
        // field label in the body (Workable Cancel/Submit → "First name").
        const prev = parent.previousElementSibling;
        if (prev && prev.tagName === "LABEL" && cleanedText(prev)) groupLabel = cleanedText(prev);
        const childLabel = [...parent.children].find((c) => c.tagName === "LABEL" && cleanedText(c));
        if (!groupLabel && childLabel) groupLabel = cleanedText(childLabel);
      }
      if (!groupLabel && depth <= 2 && node.querySelectorAll) {
        // Shallow only: a label that does not wrap another text field (those are form
        // inputs' own labels, not this button group's question).
        for (const lab of node.querySelectorAll("label")) {
          if (!cleanedText(lab)) continue;
          if (lab.querySelector('input:not([type="hidden"]), textarea, select')) continue;
          groupLabel = cleanedText(lab);
          break;
        }
      }
    }
    if (!groupLabel) continue;
    groups.push({
      kind: "button-group",
      label: normalizeLabel(groupLabel),
      options: buttons.map((b) => ({ element: b, optionLabel: normalizeLabel(b.textContent) })),
    });
    buttons.forEach((b) => claimed.add(b));
    claimAshbyYesNoProxy(parent, claimed);
  }
  return groups;
}

// The single entry point both runAutofillInPage and runLearnInPage call. Returns:
//   groups: [{ kind, label, options: [{element, optionLabel}] }]  - radio/checkbox/button groups
//   singles: [{ element, host }]  - plain text/textarea/select/combobox fields (host !== element
//                                   only for shadow-DOM elements)
//   loneCheckboxes: [{ element, host }]  - a lone checkbox/radio with no shared `name`, so it's
//                                          its own yes/no field rather than part of a group
//   claimed: Set of elements already spoken for by a group (useful if a caller needs it)
function collectFormFields() {
  const claimed = new Set();
  const splGroups = collectSplRadioGroups(claimed);
  const { groups: rcGroups, claimed: rcClaimed } = collectRadioCheckboxGroups();
  rcClaimed.forEach((el) => claimed.add(el));
  const buttonGroups = collectButtonGroups(claimed);
  const nativeElements = collectNativeElements().filter((el) => !claimed.has(el));
  const shadowElements = collectShadowElements();
  const allSingleTargets = [...nativeElements.map((element) => ({ element, host: element })), ...shadowElements];

  const singles = [];
  const loneCheckboxes = [];
  for (const target of allSingleTargets) {
    if (isAutofillExcludedField(target.element)) continue;
    if (target.element.type === "radio" || target.element.type === "checkbox") {
      loneCheckboxes.push(target);
    } else {
      singles.push(target);
    }
  }

  return { groups: [...splGroups, ...rcGroups, ...buttonGroups], singles, loneCheckboxes, claimed };
}

// ---- Answer coercion for typed controls (shared by Auto Fill + GPT fill) ----
// Zoho crux-number-component / type=number: only digits are valid. Confirmed live on
// exavalu.zohorecruit.in — QA dumped "5,000-6,000 EUR/month" into ₹ salary fields and
// "Immediately / ASAP - up to 1 week notice." into Notice Period (maxlength 9).
function isNumericInputField(element) {
  if (!element) return false;
  const t = (element.type || "").toLowerCase();
  if (t === "number") return true;
  const mode = (element.getAttribute("inputmode") || element.inputMode || "").toLowerCase();
  if (mode === "numeric" || mode === "decimal") return true;
  if (element.closest && element.closest("crux-number-component")) return true;
  return false;
}

function fieldCurrencyCode(element) {
  if (!element || !element.closest) return null;
  const host = element.closest("crux-number-component, [cx-prop-currency-code], [currency-symbol]");
  if (!host) return null;
  const code = (host.getAttribute("cx-prop-currency-code") || "").trim().toUpperCase();
  if (code) return code;
  const sym = (host.getAttribute("currency-symbol") || "").trim();
  if (sym === "₹" || sym === "Rs" || sym === "Rs.") return "INR";
  if (sym === "€") return "EUR";
  if (sym === "£") return "GBP";
  if (sym === "$" || sym === "US$") return "USD";
  const lab = host.querySelector && host.querySelector(".lyteLabel, label.lyteLabel");
  const labText = lab ? (lab.textContent || "").trim() : "";
  if (labText === "₹") return "INR";
  if (labText === "€") return "EUR";
  if (labText === "£") return "GBP";
  if (labText === "$") return "USD";
  return null;
}

// `var` (not `const`): this file is re-injected on the same page; redeclaring const throws.
var FX_TO_USD = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.27,
  INR: 0.012,
  PLN: 0.25,
  AUD: 0.65,
  CAD: 0.74,
  CHF: 1.12,
  JPY: 0.0067,
  SGD: 0.74,
  AED: 0.27,
  ZAR: 0.055,
};

function currencyCodeFromLabel(label) {
  const m = String(label || "").match(/\(\s*(USD|EUR|GBP|INR|PLN|AUD|CAD|CHF|JPY|SGD|AED|ZAR|RON|CZK|HUF|SEK|NOK|DKK|CHF)\s*\)/i);
  return m ? m[1].toUpperCase() : null;
}

function convertCurrencyAmount(amount, fromCode, toCode) {
  const from = String(fromCode || "").toUpperCase();
  const to = String(toCode || "").toUpperCase();
  if (!from || !to || from === to) return amount;
  const fromRate = FX_TO_USD[from];
  const toRate = FX_TO_USD[to];
  if (!fromRate || !toRate) return amount;
  return (amount * fromRate) / toRate;
}

function parseSalaryBlob(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const currencyMatch = s.match(/\b(USD|EUR|GBP|INR|PLN|AUD|CAD|CHF|JPY|SGD|AED|ZAR|RON|CZK|HUF|SEK|NOK|DKK)\b|(?:^|[\s])([€£$₹])/i);
  let currency = null;
  if (currencyMatch) {
    currency = (currencyMatch[1] || "").toUpperCase() || null;
    if (!currency) {
      const sym = currencyMatch[2];
      currency = sym === "€" ? "EUR" : sym === "£" ? "GBP" : sym === "₹" ? "INR" : sym === "$" ? "USD" : null;
    }
  }
  const period = /\b(year|yearly|annual|annum|\/\s*yr|p\.?\s*a\.?)\b/i.test(s)
    ? "year"
    : /\b(month|monthly|\/\s*mo|p\.?\s*m\.?)\b/i.test(s)
      ? "month"
      : /\b(hour|hourly|\/\s*hr)\b/i.test(s)
        ? "hour"
        : /\b(day|daily|\/\s*day|day\s*rate)\b/i.test(s)
          ? "day"
          : null;
  const nums = [...s.replace(/,/g, "").matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])).filter((n) => !Number.isNaN(n) && n > 0);
  if (!nums.length) return null;
  return { min: Math.min(...nums), max: Math.max(...nums), currency, period };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function mondayOnOrAfter(date) {
  const d = new Date(date);
  d.setHours(12, 0, 0, 0);
  const day = d.getDay();
  if (day === 1) return d;
  d.setDate(d.getDate() + (day === 0 ? 1 : 8 - day));
  return d;
}

/** Notice is 1 or 2 weeks only. With Monday snap: 1w → first Monday after a full week; 2w → the next Monday after that (≥ 2 weeks out). */
function normalizeNoticeWeeks(noticeWeeks) {
  return Number(noticeWeeks) === 2 ? 2 : 1;
}

function computeEarliestStartDate(noticeWeeks, snapToMonday) {
  const weeks = normalizeNoticeWeeks(noticeWeeks);
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const minNotice = new Date(today);
  minNotice.setDate(minNotice.getDate() + weeks * 7);

  if (snapToMonday === false) {
    return minNotice;
  }

  const minOneWeek = new Date(today);
  minOneWeek.setDate(minOneWeek.getDate() + 7);
  let firstMonday = mondayOnOrAfter(minOneWeek);

  if (weeks === 1) {
    return firstMonday;
  }

  let secondMonday = new Date(firstMonday);
  secondMonday.setDate(secondMonday.getDate() + 7);
  if (secondMonday < minNotice) {
    secondMonday = mondayOnOrAfter(minNotice);
  }
  return secondMonday;
}

function isAvailabilityOrNoticeLabel(label) {
  const t = String(label || "").toLowerCase();
  return (
    /\bnotice period\b|how much notice|weeks?\s+of\s+notice|notice would you need/i.test(t) ||
    /\bwhen can you start\b|earliest (start|availability)|\bavailable from\b|\bavailable to start\b|\bstart date\b|^date available$|\bdate available\b/i.test(
      t
    )
  );
}

function guessDateFormatOrder(element, profileCountry) {
  const ph = String((element && (element.placeholder || element.getAttribute("aria-label"))) || "").toLowerCase();
  if (element && element.type === "date") return "iso";
  if (/yyyy-mm-dd|yyyy\/mm\/dd/.test(ph)) return "iso";
  if (/mm\/dd\/yyyy|mm-dd-yyyy|mm\.dd\.yyyy/.test(ph)) return "mdy";
  if (/dd\/mm\/yyyy|dd-mm-yyyy|dd\.mm\.yyyy/.test(ph)) return "dmy";
  const c = String(profileCountry || "").toLowerCase();
  if (/\b(united states|usa|u\.s\.)\b/.test(c)) return "mdy";
  if (
    /\b(poland|germany|france|spain|italy|netherlands|belgium|sweden|portugal|austria|greece|ireland|denmark|finland|hungary|czech|slovakia|romania|uk|united kingdom|britain)\b/i.test(
      c
    )
  ) {
    return "dmy";
  }
  return "mdy";
}

function formatCalendarDate(date, order) {
  const y = date.getFullYear();
  const m = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  if (order === "iso") return `${y}-${m}-${day}`;
  if (order === "dmy") return `${day}/${m}/${y}`;
  return `${m}/${day}/${y}`;
}

/**
 * Profile-driven notice / availability answer: "1 week" for notice questions, formatted date for pickers.
 * prefs: { noticeWeeks, availabilitySnapMonday }
 */
function isCalendarDatePicker(element) {
  if (!element || !element.getAttribute) return false;
  const type = (element.type || "").toLowerCase();
  if (type === "date" || type === "datetime-local") return true;
  const popup = element.getAttribute("aria-haspopup") || "";
  const hint = [
    element.getAttribute("aria-label") || "",
    element.placeholder || "",
    element.id || "",
    element.className || "",
    (element.getAttribute("data-test-id") || ""),
  ].join(" ");
  if (popup === "dialog" && /select date|datepicker|ocpicker|calendar|startdate|start[_-]?date|available/i.test(hint)) {
    return true;
  }
  if (
    element.closest &&
    element.closest(
      '.ocpicker-module_picker, [class*="datepicker"], [class*="ocpicker"], [class*="DatePicker"], [data-test-id*="startdate" i]'
    )
  ) {
    return popup === "dialog" || /select date/i.test(hint);
  }
  return false;
}

function resolveAvailabilityFillValue(label, element, profile, prefs) {
  if (!isAvailabilityOrNoticeLabel(label)) return null;
  const weeks = normalizeNoticeWeeks((prefs && prefs.noticeWeeks) ?? 1);
  const snapMonday = prefs && prefs.availabilitySnapMonday !== false;
  const blob = String(label || "").toLowerCase();
  const type = ((element && element.type) || "").toLowerCase();
  const numeric = isNumericInputField(element);
  const country = profile && profile.contact && profile.contact.country;
  const startDate = computeEarliestStartDate(weeks, snapMonday);
  // UKG/Ultimate date dialogs (aria-haspopup=dialog, "Select date") accept typed ISO better
  // than a locale guess — apply-ukg-com-20261201T174339Z left the field blank after dmy/GPT.
  const order = isCalendarDatePicker(element) ? "iso" : guessDateFormatOrder(element, country);

  const asksNoticePhrase =
    /\bnotice period\b|how much notice|weeks?\s+of\s+notice|notice would you need/i.test(blob);
  const asksDate =
    type === "date" ||
    /^date available$/i.test(String(label || "").trim()) ||
    /\bdate available\b|\bavailable from\b|\bstart date\b|\bearliest (start|availability)\b/i.test(blob);

  if (asksNoticePhrase && !asksDate) {
    if (numeric) return String(weeks * 7);
    return weeks === 1 ? "1 week" : "2 weeks";
  }
  if (asksDate || (/when can you start/i.test(blob) && !asksNoticePhrase)) {
    return formatCalendarDate(startDate, order);
  }
  if (/when can you start|available to start/i.test(blob)) {
    if (numeric) return String(weeks * 7);
    return weeks === 1 ? "1 week" : "2 weeks";
  }
  if (asksNoticePhrase) {
    return weeks === 1 ? "1 week" : "2 weeks";
  }
  return formatCalendarDate(startDate, order);
}

function parseNoticePeriodDays(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  if (/^\d{1,4}$/.test(s)) return parseInt(s, 10);
  const week = s.match(/(\d+)\s*weeks?\b/i);
  if (week) return parseInt(week[1], 10) * 7;
  const month = s.match(/(\d+)\s*months?\b/i);
  if (month) return parseInt(month[1], 10) * 30;
  const day = s.match(/(\d+)\s*days?\b/i);
  if (day) return parseInt(day[1], 10);
  if (/\b(a|one)\s+week\b/i.test(s) || /\bup to\s+(a|one)\s+week\b/i.test(s)) return 7;
  if (/\b(a|one)\s+month\b/i.test(s)) return 30;
  if (/^(immediate(ly)?|asap|available\s+now|no\s+notice)\b/i.test(s)) return 0;
  if (/\bimmediately\b|\basap\b/i.test(s) && !/\d/.test(s) && !/\bweek\b|\bmonth\b|\bday\b/i.test(s)) return 0;
  return null;
}

function fieldSalaryPeriod(label) {
  const t = String(label || "");
  if (/\b(year|yearly|annual|annum|p\.?\s*a\.?|ctc|lpa)\b/i.test(t)) return "year";
  if (/\b(month|monthly|p\.?\s*m\.?)\b/i.test(t)) return "month";
  if (/\b(hour|hourly)\b/i.test(t)) return "hour";
  if (/\b(day|daily|day\s*rate)\b/i.test(t)) return "day";
  return null;
}

// Short form maxlength (Workable text often 127). Ignore unset (-1) and huge caps
// like cover_letter maxlength=200000 — those are not "keep it under N chars" hints.
function fieldMaxLength(element) {
  if (!element) return null;
  let n = typeof element.maxLength === "number" ? element.maxLength : -1;
  if (!(n > 0)) {
    const attr = element.getAttribute && element.getAttribute("maxlength");
    if (attr && /^\d+$/.test(attr)) n = parseInt(attr, 10);
  }
  if (!(n > 0) || n >= 5000) return null;
  return n;
}

function fitTextToMaxLength(text, maxLen) {
  const s = String(text == null ? "" : text);
  if (!maxLen || maxLen <= 0 || s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const sentence = cut.match(/^[\s\S]*[.!?](?=\s|$)/);
  if (sentence && sentence[0].trim().length >= Math.min(40, Math.floor(maxLen * 0.45))) {
    return sentence[0].trim();
  }
  const word = cut.replace(/\s+\S*$/, "").trim();
  if (word.length >= Math.min(20, Math.floor(maxLen * 0.35))) return word;
  return cut.trim();
}

function coerceAnswerForField(label, element, answer) {
  const raw = String(answer == null ? "" : answer).trim();
  if (!raw) return raw;
  const numeric = isNumericInputField(element);
  const maxLen = fieldMaxLength(element);
  const fit = (s) => {
    const out = String(s);
    if (maxLen && out.length > maxLen) return null;
    return out;
  };
  const finish = (s) => {
    if (s == null) return null;
    return maxLen ? fitTextToMaxLength(s, maxLen) : String(s);
  };

  if (/notice\s*period/i.test(label) || (/notice/i.test(label) && numeric) || (/\bavailable from\b|\bavailable to start\b/i.test(label) && numeric)) {
    // Radios/selects need the option text ("Immediately available"), not "0" days — confirmed
    // live jobs.ashbyhq.com 20260813T092428Z: GPT picked the right band then coerce rewrote it
    // to "0" and the click missed every option.
    const t = (element && (element.type || element.tagName) || "").toLowerCase();
    if (/^(radio|checkbox|select-one|select-multiple|select)$/i.test(t)) return finish(raw);
    // Free-text notice fields want the full phrase ("7 days"), not a bare day count — confirmed
    // live job-boards.greenhouse.io/easyship 20260813T094934Z: GPT wrote "7 days", coerce
    // stripped it to "7".
    if (!numeric) return finish(raw);
    const days = parseNoticePeriodDays(raw);
    if (days == null) return null;
    return fit(String(days));
  }

  if (/\b(salary|ctc|compensation|remuneration)\b/i.test(label)) {
    const parsed = parseSalaryBlob(raw);
    if (!parsed) {
      if (numeric) {
        const m = raw.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
        return m ? fit(m[0]) : null;
      }
      return finish(raw);
    }
    let amount = parsed.max != null ? parsed.max : parsed.min;
    const wantPeriod = fieldSalaryPeriod(label);
    if (wantPeriod === "year" && parsed.period === "month") amount *= 12;
    else if (wantPeriod === "month" && parsed.period === "year") amount = Math.round(amount / 12);
    else if (wantPeriod === "year" && parsed.period === "hour") amount = Math.round(amount * 2080);
    else if (wantPeriod === "month" && parsed.period === "hour") amount = Math.round(amount * 160);

    const targetCur = fieldCurrencyCode(element) || currencyCodeFromLabel(label);
    if (targetCur && parsed.currency && targetCur !== parsed.currency) {
      amount = convertCurrencyAmount(amount, parsed.currency, targetCur);
    }
    amount = Math.round(amount);
    if (numeric) return fit(String(amount));
    // Free-text salary fields (Personio "Expected salary", etc.) need an explicit period when
    // the label doesn't name one — otherwise "6000 EUR" is ambiguous monthly vs yearly.
    const cur = targetCur || parsed.currency || null;
    const period = wantPeriod || parsed.period || null;
    let out = String(amount);
    if (cur) out += ` ${cur}`;
    if (period === "month") out += " per month";
    else if (period === "year") out += " per year";
    else if (period === "hour") out += " per hour";
    else if (period === "day") out += " per day";
    return fit(out);
  }

  if (numeric) {
    const m = raw.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return m ? fit(m[0]) : null;
  }
  return finish(raw);
}

// Workable (and Chrome UI) language switchers display "English US ‎(English US)‎" with bidi
// marks. That string is a locale name, not an English *proficiency* answer — confirmed live
// apply.workable.com 20260813T101015Z: "What is your english conversation level?" was filled
// with that locale via a learned QA-bank entry instead of Fluent/C1.
function isUiLocaleAnswer(answer) {
  const a = String(answer || "")
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!a) return false;
  if (
    /^english(\s*[-_/]?\s*(us|uk|gb|au|united states|united kingdom|america))?(\s*\(\s*english[^)]*\s*\))?$/i.test(
      a
    )
  ) {
    return true;
  }
  return false;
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

// ---- Detect/fill helpers (keep GPT answers elsewhere; these only classify + commit) ----
// Portal mode + canonical label keys + React-safe value commit. Used by Auto Fill / Learn so
// detection and "write this answer into the control" stay shared and portal-aware.

function detectDomainMode() {
  const host = String(location.hostname || "").toLowerCase();
  const href = String(location.href || "").toLowerCase();
  if (/(^|\.)myworkdayjobs\.com$|(^|\.)myworkday\.com$|(^|\.)workdayjobs\.com$/.test(host) || /workday/i.test(href)) {
    return "workday";
  }
  if (/(^|\.)greenhouse\.io$|(^|\.)boards\.greenhouse\.io$/.test(host) || /greenhouse/i.test(href)) return "greenhouse";
  if (/(^|\.)lever\.co$/.test(host) || /lever\.co/i.test(href)) return "lever";
  if (/(^|\.)ashbyhq\.com$/.test(host)) return "ashby";
  if (/(^|\.)bamboohr\.com$/.test(host)) return "bamboohr";
  if (/(^|\.)smartrecruiters\.com$/.test(host)) return "smartrecruiters";
  if (/(^|\.)icims\.com$/.test(host)) return "icims";
  if (/(^|\.)workable\.com$/.test(host)) return "workable";
  if (/(^|\.)jobvite\.com$/.test(host)) return "jobvite";
  if (/(^|\.)successfactors\.com$/.test(host)) return "successfactors";
  if (/oraclecloud\.com$/i.test(host) || /hcmui\/candidateexperience/i.test(href)) return "oracle";
  if (/(^|\.)zohorecruit\./.test(host) || /(^|\.)zoho\.com$/.test(host)) return "zoho";
  if (/(^|\.)teamtailor\.com$/.test(host)) return "teamtailor";
  if (/(^|\.)personio\./.test(host)) return "personio";
  if (/(^|\.)comeet\./.test(host)) return "comeet";
  return "generic";
}

// Map messy ATS labels → stable keys. Profile fill + GPT prompts
// can use the key; GPT still supplies free-text for questions that don't map.
function canonicalFieldKey(label) {
  const t = normalizeLabel(label || "").toLowerCase();
  if (!t) return null;
  if (/^(retype\s+)?e-?mail(\s*address)?$/.test(t) || /^email address$/.test(t)) return "email";
  if (/^(first(\s*\/\s*given)?\s*name|given\s*name)$/.test(t)) return "first_name";
  if (/^(last(\s*\/\s*family)?\s*name|family\s*name|surname)$/.test(t)) return "last_name";
  if (/^(full\s*name|legal\s*name|name)$/.test(t) || /^last and first name$/.test(t)) return "full_name";
  if (/^(street(\s*name|\s*address)?|address(\s*line)?\s*1?|address line1)$/.test(t) || /^address$/.test(t)) {
    return "street_address";
  }
  if (/address\s*line\s*2|apartment|suite|unit\b/.test(t)) return "address_line2";
  if (/^(city|town)$/.test(t) || /\bcity\s*$/.test(t) || /^current location$/.test(t) || /enter your current location city/i.test(t)) {
    return "city";
  }
  if (/^(state|province)$/.test(t)) return "state";
  if (/postal\s*code|zip\s*code|\bzip\b|\bpostcode\b|\bpost\s*code\b/.test(t)) return "postal_code";
  if (
    /^country$/.test(t) ||
    /what country do you currently reside|country.*(reside|live|based)/i.test(t) ||
    /\bcountry\b.{0,60}\b(work|working|job|role|employ)/i.test(t)
  ) {
    if (/\b(phone|code|dial|calling)\b/.test(t)) return null;
    return "country";
  }
  if (/linkedin/.test(t) && /(profile|url|link|address)|^linkedin$/.test(t)) return "linkedin";
  if (/github/.test(t)) return "github";
  if (/^(personal\s+)?website(\s*(url|link))?$|portfolio/.test(t)) return "website";
  if (/^(?!.*\b(code|type|extension|device)\b).*\b(phone|telephone|mobile\s*(phone|number)|cell\s*phone)\b/.test(t)) {
    return "phone";
  }
  if (/cover\s*letter/.test(t)) return "cover_letter";
  if (/^available from$|earliest (start|availability)|notice period|how much notice/.test(t)) return "availability";
  return null;
}

function classifyControlType(element) {
  if (!element) return "unknown";
  const tag = element.tagName;
  const type = String(element.type || "").toLowerCase();
  if (tag === "SELECT") {
    if (element.classList.contains("select2-hidden-accessible") || (element.closest && element.closest(".select2-container"))) {
      return "select2";
    }
    return "native_select";
  }
  if (type === "checkbox") return "checkbox";
  if (type === "radio") return "radio";
  if (type === "file") return "file";
  if (element.closest && element.closest(".ql-container, .ql-editor, [class*='quill']")) return "quill";
  if (element.classList && (element.classList.contains("selectize-input") || element.closest(".selectize-control"))) {
    return "selectize";
  }
  if (typeof looksLikeComboboxPick === "function" && looksLikeComboboxPick(element)) return "combobox";
  if (tag === "TEXTAREA") return "textarea";
  if (tag === "INPUT") return "input";
  if (tag === "BUTTON") return "button";
  return "other";
}

// React-safe write of a text value. Portal-aware insertText for Workday/Ashby (same rules as
// runAutofillInPage.nativeSet). Does not open combobox menus — callers still use click-pick
// for those. Prefer this over scattered `element.value =` so GPT answers stick.
function commitControlValue(element, value, opts) {
  if (!element) return false;
  const options = opts || {};
  const str = value == null ? "" : String(value);
  const controlType = classifyControlType(element);
  if (controlType === "combobox" || controlType === "button" || controlType === "file") {
    return false;
  }
  if (controlType === "native_select" || controlType === "select2") {
    const select = element.tagName === "SELECT" ? element : null;
    if (!select) return false;
    const target = str.trim().toLowerCase();
    const optionsList = [...select.options];
    let matches = optionsList.filter((o) => (o.textContent || "").trim().toLowerCase() === target);
    if (!matches.length) {
      matches = optionsList.filter((o) => {
        const t = (o.textContent || "").trim().toLowerCase();
        return t && (t.includes(target) || target.includes(t));
      });
    }
    if (!matches.length) return false;
    if (select.multiple) optionsList.forEach((o) => { o.selected = matches.includes(o); });
    else select.value = matches[0].value;
    select.dispatchEvent(new Event("input", { bubbles: true }));
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  const proto = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
  const mode = detectDomainMode();
  const zohoAutocomplete = element.closest && element.closest("lyte-autocomplete");
  if (!zohoAutocomplete && !options.skipFocus) {
    try {
      element.focus();
    } catch {
      /* ignore */
    }
  }

  const needsInsertTextCommit =
    (mode === "workday" || mode === "ashby") &&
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
  } else {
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
    element.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, cancelable: true }));
  }

  element.dispatchEvent(new Event("change", { bubbles: true }));
  if (zohoAutocomplete) {
    const esc = { key: "Escape", code: "Escape", bubbles: true, cancelable: true };
    element.dispatchEvent(new KeyboardEvent("keydown", esc));
    element.dispatchEvent(new KeyboardEvent("keyup", esc));
  }
  if (!options.keepFocus) {
    try {
      element.blur();
    } catch {
      /* ignore */
    }
  }
  return true;
}

function profileValueForCanonicalKey(profile, key) {
  if (!profile || !key) return null;
  const c = profile.contact || {};
  const name = profile.name || {};
  if (key === "email") return c.email || null;
  if (key === "first_name") return name.first || name.first_name || null;
  if (key === "last_name") return name.last || name.last_name || null;
  if (key === "full_name") {
    if (name.full) return name.full;
    const parts = [name.first || name.first_name, name.last || name.last_name].filter(Boolean);
    return parts.length ? parts.join(" ") : null;
  }
  if (key === "street_address") return c.street_address || c.address || null;
  if (key === "address_line2") return c.address_line2 || c.street_address_2 || null;
  if (key === "city") return c.city || null;
  if (key === "state") return c.state || null;
  if (key === "postal_code") return c.postal_code || c.zip || null;
  if (key === "country") return c.country || null;
  if (key === "linkedin") return c.linkedin || null;
  if (key === "website") {
    const w = String(c.website || "").trim();
    if (w && !/linkedin\.com/i.test(w)) return w;
    return typeof githubValueFromProfile === "function" ? githubValueFromProfile(profile, "url") : null;
  }
  if (key === "github") {
    return typeof githubValueFromProfile === "function" ? githubValueFromProfile(profile, "url") : c.github || null;
  }
  if (key === "phone") return c.phone || null;
  return null;
}
