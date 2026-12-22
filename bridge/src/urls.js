"use strict";

// Checks for the pages the bridge opens. A sign-in is bound to one exact
// origin: the credential is only handed out for a run that started there.

const net = require("node:net");

const PRIVATE_HOSTS = /^(localhost|.*\.localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i;

/** `{ok, url, origin}` or `{ok:false, reason}`. */
function checkUrl(raw, { allowInsecure = false } = {}) {
  let url;
  try {
    url = new URL(String(raw || "").trim());
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
  if (url.username || url.password) return { ok: false, reason: "url_has_credentials" };
  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
    return { ok: false, reason: "https_required" };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowInsecure) {
    if (net.isIP(host)) return { ok: false, reason: "ip_address_not_allowed" };
    if (PRIVATE_HOSTS.test(host)) return { ok: false, reason: "private_host_not_allowed" };
  }
  return { ok: true, url: url.toString(), origin: url.origin };
}

module.exports = { checkUrl };
