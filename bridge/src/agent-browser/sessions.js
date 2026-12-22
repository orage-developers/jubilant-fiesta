"use strict";

// Browser sessions the agents drive themselves (BROWSER_ENGINE=agent).
//
// One session per (task, agent): a headless Chromium on a persistent profile
// directory, so sign-ins stay between tasks. Profiles follow profiles.js:
// one per person in a company, one per company, or a throwaway one. A
// profile directory is used by one session at a time (Chromium locks it);
// another task waits up to PROFILE_WAIT_S, then gets `profile_busy`.
//
// Idle sessions close after SESSION_IDLE_S; closing keeps the profile.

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
    this.byKey = new Map(); // `${taskId}|${agentId}` -> session
    this.byProfile = new Map(); // profile name -> session key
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

  profileDir(name) {
    if (!name) return path.join(this.opts.profilesDir, "tmp", randomId("p", 8));
    const hash = crypto.createHash("sha256").update(name).digest("hex").slice(0, 32);
    return path.join(this.opts.profilesDir, hash);
  }

  /** The session of this task, opened on `profile` (closing another one first). */
  async open({ taskId, agentId, profile, scope }) {
    const key = this.key(taskId, agentId);
    const current = this.byKey.get(key);
    if (current && current.profile === profile && !current.closed) {
      current.usedAt = Date.now();
      return current;
    }
    if (current) await this.close(current);

    if (profile) {
      const deadline = Date.now() + this.opts.profileWaitS * 1000;
      while (this.byProfile.has(profile)) {
        const holder = this.byKey.get(this.byProfile.get(profile));
        if (!holder || holder.closed) {
          this.byProfile.delete(profile);
          break;
        }
        if (Date.now() > deadline) throw Object.assign(new Error("profile_busy"), { code: "profile_busy" });
        await sleep(500);
      }
    }
    if (this.byKey.size >= this.opts.maxSessions) {
      const idlest = [...this.byKey.values()].sort((a, b) => a.usedAt - b.usedAt)[0];
      if (idlest && Date.now() - idlest.usedAt > 30000) await this.close(idlest);
      else throw Object.assign(new Error("browser_busy"), { code: "browser_busy" });
    }

    const dir = this.profileDir(profile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const session = {
      id: randomId("bs", 10),
      key,
      taskId,
      agentId,
      profile,
      scope,
      dir,
      temporary: !profile,
      context: null,
      page: null,
      owner: null,
      usedAt: Date.now(),
      closed: false,
      queue: Promise.resolve(),
      signIn: null,
    };
    this.byKey.set(key, session);
    if (profile) this.byProfile.set(profile, key);
    try {
      session.context = await this.chromium.launchPersistentContext(dir, {
        headless: true,
        executablePath: this.opts.executablePath || undefined,
        viewport: { width: 1280, height: 900 },
        locale: this.opts.locale,
        acceptDownloads: false,
        args: ["--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check"],
      });
    } catch (e) {
      this.forget(session);
      throw e;
    }
    session.context.setDefaultTimeout(15000);
    session.context.setDefaultNavigationTimeout(this.opts.navigationTimeoutMs);
    if (!this.cfg.security.allowInsecureUrls) {
      await session.context.route("**/*", (route) => {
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
    // A link that opens a new tab: the agent goes on in the new tab.
    session.context.on("page", (page) => {
      session.page = page;
    });
    session.page = session.context.pages()[0] || (await session.context.newPage());
    log("info", "browser session opened", { session: session.id, scope });
    return session;
  }

  /** Runs `fn` alone on the session (actions never overlap). */
  run(session, fn) {
    const next = session.queue.then(() => fn());
    session.queue = next.catch(() => {});
    session.usedAt = Date.now();
    return next;
  }

  forget(session) {
    session.closed = true;
    if (this.byKey.get(session.key) === session) this.byKey.delete(session.key);
    if (session.profile && this.byProfile.get(session.profile) === session.key) this.byProfile.delete(session.profile);
  }

  async close(session) {
    if (!session || session.closed) return;
    this.forget(session);
    try {
      if (session.context) await session.context.close();
    } catch (e) {
      log("warn", "could not close a browser session", { session: session.id, error: e.message });
    }
    if (session.temporary) fs.rmSync(session.dir, { recursive: true, force: true });
    log("info", "browser session closed", { session: session.id });
  }

  async sweep() {
    const limit = Date.now() - this.opts.idleS * 1000;
    for (const session of [...this.byKey.values()]) {
      if (session.usedAt < limit && !session.signIn) await this.close(session);
    }
  }

  async closeAll() {
    for (const session of [...this.byKey.values()]) await this.close(session);
  }
}

module.exports = { BrowserSessions, blockedHost };
