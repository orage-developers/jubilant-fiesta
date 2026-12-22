"use strict";

// Browser sessions the agents drive themselves (BROWSER_ENGINE=agent).
//
// One browser per profile, shared: a headless Chromium on a persistent
// profile directory, so sign-ins stay between tasks. Profiles follow
// profiles.js: one per person in a company, one per company, or a throwaway
// one. Every (task, agent) gets its own tab in the profile's browser, so
// several agents work at once on the same profile (the company's, mostly)
// and share its sign-ins. At most MAX_TABS_PER_PROFILE tabs per profile
// (more wait up to PROFILE_WAIT_S, then `profile_busy`) and at most
// MAX_BROWSER_SESSIONS browsers (`browser_busy`).
//
// Sign-ins to one site on one profile run one at a time: the next agent
// finds the profile already signed in and skips the vault.
//
// Idle tabs close after SESSION_IDLE_S; a browser closes with its last tab;
// closing keeps the profile.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { log, randomId, sleep } = require("../util");

/** Hosts a page may never reach: this machine, private networks, metadata. */
function blockedHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (!host.includes(".") && !net.isIP(host)) return true; // docker service names (bridge, skyvern, …)
  const version = net.isIP(host);
  if (version === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80") || host === "::";
  return false;
}

class BrowserSessions {
  constructor(cfg, { chromium } = {}) {
    this.cfg = cfg;
    this.opts = cfg.agentBrowser;
    this.chromium = chromium || require("playwright-core").chromium;
    this.byKey = new Map(); // `${taskId}|${agentId}` -> session (one tab)
    this.browsers = new Map(); // profile name (or temp id) -> shared browser
  }

  key(taskId, agentId) {
    return `${taskId}|${agentId}`;
  }

  get(taskId, agentId) {
    const session = this.byKey.get(this.key(taskId, agentId));
    if (session) session.usedAt = Date.now();
    return session || null;
  }

  count() {
    return this.byKey.size;
  }

  browserCount() {
    return this.browsers.size;
  }

  profileDir(name) {
    if (!name) return path.join(this.opts.profilesDir, "tmp", randomId("p", 8));
    const hash = crypto.createHash("sha256").update(name).digest("hex").slice(0, 32);
    return path.join(this.opts.profilesDir, hash);
  }

  /** The session (tab) of this task, in the browser of `profile`. */
  async open({ taskId, agentId, profile, scope }) {
    const key = this.key(taskId, agentId);
    const current = this.byKey.get(key);
    if (current && current.profile === profile && !current.closed) {
      current.usedAt = Date.now();
      return current;
    }
    if (current) await this.close(current);

    const browserKey = profile || randomId("tmp", 8);
    const deadline = Date.now() + this.opts.profileWaitS * 1000;
    for (;;) {
      const existing = this.browsers.get(browserKey);
      if (!existing || existing.sessions.size + existing.pending < this.opts.maxTabsPerProfile) break;
      if (Date.now() > deadline) throw Object.assign(new Error("profile_busy"), { code: "profile_busy" });
      await sleep(500);
    }
    const browser = await this.browserFor(browserKey, profile);
    browser.pending += 1;
    const session = {
      id: randomId("bs", 10),
      key,
      taskId,
      agentId,
      profile,
      scope,
      browser,
      page: null,
      pages: new Set(),
      usedAt: Date.now(),
      closed: false,
      queue: Promise.resolve(),
      signIn: null,
    };
    try {
      await browser.ready;
      const blank = browser.context.pages().find((page) => !browser.claimed.has(page));
      session.page = blank || (await browser.context.newPage());
    } catch (e) {
      browser.pending -= 1;
      if (browser.sessions.size === 0 && browser.pending === 0) await this.closeBrowser(browser);
      throw e;
    }
    browser.pending -= 1;
    this.track(session, session.page);
    browser.sessions.add(session);
    this.byKey.set(key, session);
    log("info", "browser session opened", { session: session.id, scope, tabs: browser.sessions.size });
    return session;
  }

  /** A tab of the session; a link that opens a new tab moves the agent there. */
  track(session, page) {
    session.browser.claimed.add(page);
    session.pages.add(page);
    page.on("popup", (popup) => {
      if (session.closed) return popup.close().catch(() => {});
      this.track(session, popup);
      session.page = popup;
    });
    page.on("close", () => {
      session.pages.delete(page);
      session.browser.claimed.delete(page);
      if (session.page === page) session.page = [...session.pages].pop() || session.page;
    });
  }

  /** The shared browser of a profile, launching it once. */
  async browserFor(browserKey, profile) {
    let browser = this.browsers.get(browserKey);
    if (browser && !browser.closed) return browser;
    if (this.browsers.size >= this.opts.maxSessions) {
      const idle = [...this.browsers.values()]
        .filter((b) => b.pending === 0 && [...b.sessions].every((s) => Date.now() - s.usedAt > 30000 && !s.signIn))
        .sort((a, b) => a.usedAt() - b.usedAt())[0];
      if (!idle) throw Object.assign(new Error("browser_busy"), { code: "browser_busy" });
      await this.closeBrowser(idle);
    }
    const dir = this.profileDir(profile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    browser = {
      key: browserKey,
      dir,
      temporary: !profile,
      context: null,
      sessions: new Set(),
      claimed: new WeakSet(),
      pending: 0,
      closed: false,
      signInLocks: new Map(),
      usedAt() {
        return Math.max(0, ...[...this.sessions].map((s) => s.usedAt));
      },
    };
    this.browsers.set(browserKey, browser);
    browser.ready = this.launch(browser).catch((e) => {
      this.browsers.delete(browserKey);
      browser.closed = true;
      throw e;
    });
    return browser;
  }

  async launch(browser) {
    browser.context = await this.chromium.launchPersistentContext(browser.dir, {
      headless: true,
      executablePath: this.opts.executablePath || undefined,
      viewport: { width: 1280, height: 900 },
      locale: this.opts.locale,
      acceptDownloads: false,
      args: ["--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check"],
    });
    browser.context.setDefaultTimeout(15000);
    browser.context.setDefaultNavigationTimeout(this.opts.navigationTimeoutMs);
    if (!this.cfg.security.allowInsecureUrls) {
      await browser.context.route("**/*", (route) => {
        let host = "";
        try {
          host = new URL(route.request().url()).hostname;
        } catch {
          return route.abort();
        }
        const scheme = route.request().url().split(":")[0];
        if (["data", "blob", "about"].includes(scheme)) return route.continue();
        return blockedHost(host) ? route.abort("blockedbyclient") : route.continue();
      });
    }
  }

  /** Runs `fn` alone on the session (its actions never overlap). */
  run(session, fn) {
    const next = session.queue.then(() => fn());
    session.queue = next.catch(() => {});
    session.usedAt = Date.now();
    return next;
  }

  /**
   * Runs `fn(waited)` alone among the sign-ins to `origin` in this profile's
   * browser. `waited` is true when another tab signed in to that site first.
   */
  async signInLock(session, origin, fn) {
    const locks = session.browser.signInLocks;
    const before = locks.get(origin);
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const chain = (before || Promise.resolve()).then(() => mine);
    locks.set(origin, chain);
    try {
      if (before) await before;
      return await fn(Boolean(before));
    } finally {
      release();
      if (locks.get(origin) === chain) locks.delete(origin);
    }
  }

  async close(session) {
    if (!session || session.closed) return;
    session.closed = true;
    if (this.byKey.get(session.key) === session) this.byKey.delete(session.key);
    const browser = session.browser;
    browser.sessions.delete(session);
    for (const page of [...session.pages]) await page.close().catch(() => {});
    log("info", "browser session closed", { session: session.id, tabs: browser.sessions.size });
    if (browser.sessions.size === 0 && browser.pending === 0) await this.closeBrowser(browser);
  }

  async closeBrowser(browser) {
    if (browser.closed) return;
    browser.closed = true;
    if (this.browsers.get(browser.key) === browser) this.browsers.delete(browser.key);
    for (const session of [...browser.sessions]) {
      session.closed = true;
      if (this.byKey.get(session.key) === session) this.byKey.delete(session.key);
    }
    browser.sessions.clear();
    try {
      await browser.ready;
      if (browser.context) await browser.context.close();
    } catch (e) {
      log("warn", "could not close a browser", { error: e.message });
    }
    if (browser.temporary) fs.rmSync(browser.dir, { recursive: true, force: true });
  }

  async sweep() {
    const limit = Date.now() - this.opts.idleS * 1000;
    for (const session of [...this.byKey.values()]) {
      if (session.usedAt < limit && !session.signIn) await this.close(session);
    }
  }

  async closeAll() {
    for (const browser of [...this.browsers.values()]) await this.closeBrowser(browser);
  }
}

module.exports = { BrowserSessions, blockedHost };
