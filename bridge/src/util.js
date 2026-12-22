"use strict";

const crypto = require("node:crypto");

const SECRET_KEYS = /pass(word)?|secret|token|totp|authorization|api[-_]?key|cookie|card_(number|cvv)/i;

/** A copy of `value` with every secret-looking field replaced. Used for every
 * log line, so a mistake elsewhere cannot print a password. */
function redact(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
  if (typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEYS.test(key) ? "[redacted]" : redact(item, depth + 1);
  }
  return out;
}

function log(level, message, fields) {
  const line = { at: new Date().toISOString(), level, message };
  if (fields) Object.assign(line, redact(fields));
  const text = JSON.stringify(line);
  if (level === "error" || level === "warn") process.stderr.write(`${text}\n`);
  else process.stdout.write(`${text}\n`);
}

function randomId(prefix, bytes = 16) {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length || left.length === 0) return false;
  return crypto.timingSafeEqual(left, right);
}

/** `Authorization: Bearer <token>` matches `expected`, timing-safe. */
function bearerMatches(req, expected) {
  const header = String(req.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return Boolean(match) && safeEqual(match[1].trim(), expected);
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function readJson(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }
  });
}

/** Cuts text to `maxBytes` UTF-8 bytes. */
function truncate(text, maxBytes) {
  const value = String(text ?? "");
  if (Buffer.byteLength(value) <= maxBytes) return { text: value, truncated: false };
  const cut = Buffer.from(value).subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
  return { text: cut, truncated: true };
}

/** Keeps only short, printable text from a remote failure reason, so a page
 * cannot push a long or odd string into the agent's context. */
function cleanReason(value, max = 300) {
  const text = String(value || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

module.exports = {
  bearerMatches,
  cleanReason,
  log,
  randomId,
  readJson,
  redact,
  safeEqual,
  sendJson,
  sleep,
  truncate,
};
