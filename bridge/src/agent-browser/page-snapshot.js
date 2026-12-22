"use strict";

// The page as the agent reads it: compact text, one line per element, with
// a reference (`[e12]`) on everything it can act on. Runs inside the page
// (page.evaluate), so it uses no Node API. It marks each interactive element
// with data-scout-ref; the action tools find them by that attribute.
//
// Never in the output: the value of a password field, and of fields marked
// as one-time codes or card numbers. They show as (filled) or (empty).

/* eslint-disable no-undef */
function scoutSnapshot({ maxChars }) {
  const INTERACTIVE = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]",
    "[role=menuitem]", "[role=option]", "[role=switch]", "[role=combobox]", "[role=textbox]",
    "[role=searchbox]", "[contenteditable='']", "[contenteditable=true]",
  ].join(",");
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "SVG", "CANVAS", "PATH"]);
  const BLOCK = new Set(["P", "LI", "TD", "TH", "DT", "DD", "BLOCKQUOTE", "PRE", "FIGCAPTION", "LABEL", "CAPTION", "SPAN", "DIV", "SECTION", "ARTICLE", "MAIN", "ASIDE", "HEADER", "FOOTER", "NAV", "FORM", "FIELDSET", "LEGEND", "TR", "TABLE", "TBODY", "UL", "OL", "DL", "STRONG", "EM", "B", "I", "SMALL"]);
  const SECRET_AUTOCOMPLETE = /(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/i;

  for (const el of document.querySelectorAll("[data-scout-ref]")) el.removeAttribute("data-scout-ref");

  const out = [];
  let size = 0;
  let n = 0;
  let truncated = false;

  const clean = (text, max = 160) => {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };
  const push = (line) => {
    if (truncated) return false;
    if (size + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    out.push(line);
    size += line.length + 1;
    return true;
  };
  const visible = (el) => {
    if (el.closest("[aria-hidden=true]")) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0 && style.overflow !== "visible") return false;
    return true;
  };
  const labelOf = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const text = by.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
      if (clean(text)) return clean(text);
    }
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
    const own = clean(el.innerText || el.textContent || "");
    if (own && !["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName)) return own;
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "");
  };
  const isSecret = (el) => {
    const type = (el.getAttribute("type") || "").toLowerCase();
    return type === "password" || SECRET_AUTOCOMPLETE.test(el.getAttribute("autocomplete") || "");
  };
  const shortHref = (href) => {
    try {
      const u = new URL(href, location.href);
      if (u.protocol === "javascript:") return "";
      // Tracking links (long queries) cost tokens and say nothing: cut them.
      const search = u.search.length > 40 ? "?…" : u.search;
      if (u.origin === location.origin) return `${u.pathname}${search}`.slice(0, 100);
      return `${u.origin}${u.pathname}${search}`.slice(0, 140);
    } catch {
      return "";
    }
  };

  const describe = (el, ref) => {
    const tag = el.tagName;
    const role = (el.getAttribute("role") || "").toLowerCase();
    const label = labelOf(el);
    const flags = [];
    if (el.disabled || el.getAttribute("aria-disabled") === "true") flags.push("disabled");
    const q = (text) => (text ? ` "${text}"` : "");
    if (tag === "A" || role === "link") {
      const href = tag === "A" ? shortHref(el.getAttribute("href")) : "";
      return `[${ref}] link${q(label)}${href ? ` -> ${href}` : ""}`;
    }
    if (tag === "SELECT") {
      const options = Array.from(el.options).slice(0, 12).map((o) => clean(o.text, 40));
      const chosen = el.selectedOptions[0] ? clean(el.selectedOptions[0].text, 60) : "";
      return `[${ref}] select${q(label)} selected="${chosen}" options: ${options.join(" | ")}${el.options.length > 12 ? " | …" : ""}`;
    }
    if (tag === "TEXTAREA" || (tag === "INPUT" && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"].includes((el.type || "").toLowerCase())) || role === "textbox" || role === "searchbox" || el.isContentEditable) {
      const type = tag === "INPUT" ? (el.type || "text").toLowerCase() : tag === "TEXTAREA" ? "multiline" : "editable";
      if (isSecret(el)) {
        return `[${ref}] ${type === "password" ? "password" : "secret"} field${q(label)} (${el.value ? "filled" : "empty"})${flags.length ? ` ${flags.join(" ")}` : ""}`;
      }
      const value = tag === "INPUT" || tag === "TEXTAREA" ? clean(el.value, 80) : clean(el.innerText, 80);
      return `[${ref}] textbox${q(label)}${type !== "text" ? ` (${type})` : ""}${value ? ` value="${value}"` : ""}${flags.length ? ` ${flags.join(" ")}` : ""}`;
    }
    if (tag === "INPUT" && ["checkbox", "radio"].includes((el.type || "").toLowerCase())) {
      return `[${ref}] ${el.type.toLowerCase()}${q(label)}${el.checked ? " checked" : ""}${flags.length ? ` ${flags.join(" ")}` : ""}`;
    }
    if (role === "checkbox" || role === "switch" || role === "radio") {
      return `[${ref}] ${role}${q(label)}${el.getAttribute("aria-checked") === "true" ? " checked" : ""}`;
    }
    if (tag === "INPUT" && (el.type || "").toLowerCase() === "file") return `[${ref}] file input${q(label)} (not supported)`;
    const value = tag === "INPUT" ? clean(el.value) : "";
    const kind = role && !["button", "presentation", "none"].includes(role) ? role : "button";
    return `[${ref}] ${kind}${q(label || value)}${flags.length ? ` ${flags.join(" ")}` : ""}`;
  };

  const walk = (root) => {
    for (const el of root.children || []) {
      if (truncated) return;
      if (SKIP.has(el.tagName.toUpperCase())) continue;
      if (!visible(el)) continue;
      if (el.matches(INTERACTIVE)) {
        n += 1;
        const ref = `e${n}`;
        el.setAttribute("data-scout-ref", ref);
        push(describe(el, ref));
        // A link or button that wraps fields (rare) still shows them.
        if (el.querySelector(INTERACTIVE) && !["A", "BUTTON"].includes(el.tagName)) walk(el);
        continue;
      }
      if (/^H[1-6]$/.test(el.tagName)) {
        const text = clean(el.innerText, 200);
        if (text) push(`${"#".repeat(Number(el.tagName[1]))} ${text}`);
        if (el.querySelector(INTERACTIVE)) walk(el);
        continue;
      }
      if (el.tagName === "IFRAME") {
        let inner = null;
        try {
          inner = el.contentDocument;
        } catch {
          inner = null;
        }
        if (inner && inner.body) walk(inner.body);
        else push(`[frame from ${shortHref(el.getAttribute("src") || "") || "another site"}: not readable]`);
        continue;
      }
      if (el.tagName === "IMG") {
        const alt = clean(el.getAttribute("alt"), 100);
        if (alt) push(`[image "${alt}"]`);
        continue;
      }
      if (el.shadowRoot) walk(el.shadowRoot);
      const hasInteractive = el.querySelector(INTERACTIVE) || el.querySelector("iframe");
      if (!hasInteractive && BLOCK.has(el.tagName)) {
        const text = clean(el.innerText, 600);
        if (text) push(el.tagName === "LI" ? `- ${text}` : text);
        continue;
      }
      walk(el);
    }
  };

  if (document.body) walk(document.body);
  return { title: clean(document.title, 200), text: out.join("\n"), truncated, refs: n };
}

/** Plain text of the page for reading (no references), length-capped. */
function scoutExtract({ maxChars }) {
  const text = (document.body ? document.body.innerText : "").replace(/\n{3,}/g, "\n\n").trim();
  return { title: document.title, text: text.slice(0, maxChars), truncated: text.length > maxChars };
}

module.exports = { scoutSnapshot, scoutExtract };
