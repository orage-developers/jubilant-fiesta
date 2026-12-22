"use strict";

// Browser profiles: where the sign-ins stay (cookies, local storage).
//
//   person   one profile per person in a company: their own accounts
//   company  one profile per company: the team's shared accounts
//   none     a fresh browser, nothing kept
//
// Skyvern profile names: `<prefix>:<companyId>:person:<userId>` and
// `<prefix>:<companyId>:company`. The bridge keeps name -> Skyvern id in a
// small JSON file so it does not search Skyvern on every run.
//
// A profile is used by one session at a time (Skyvern writes the profile
// back when the session closes). `withProfile` queues runs on the same
// profile.

const fs = require("node:fs");
const path = require("node:path");
const { log } = require("./util");

const SCOPES = new Set(["person", "company", "none"]);
const ID = /^[A-Za-z0-9_-]{1,128}$/;

function profileName(prefix, scope, owner) {
  if (scope === "none") return null;
  if (!owner || !ID.test(String(owner.companyId || ""))) throw new Error("owner_unknown");
  if (scope === "company") return `${prefix}:${owner.companyId}:company`;
  if (!ID.test(String(owner.userId || ""))) throw new Error("owner_unknown");
  return `${prefix}:${owner.companyId}:person:${owner.userId}`;
}

class ProfileStore {
  constructor(cfg, skyvern) {
    this.cfg = cfg;
    this.skyvern = skyvern;
    this.file = cfg.profiles.stateFile;
    this.ids = this.load();
    this.queues = new Map();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return new Map(Object.entries(data.profiles || {}));
    } catch {
      return new Map();
    }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const part = `${this.file}.part`;
      fs.writeFileSync(part, JSON.stringify({ profiles: Object.fromEntries(this.ids) }, null, 2));
      fs.renameSync(part, this.file);
    } catch (e) {
      log("warn", "could not write the profile state file", { error: e.message });
    }
  }

  /** The Skyvern profile id for `name`, created when missing. */
  async ensure(name, description) {
    const known = this.ids.get(name);
    if (known) return known;
    let row = await this.skyvern.findProfileByName(name);
    if (!row) {
      try {
        row = await this.skyvern.createProfile({ name, description });
      } catch (e) {
        // Another run created it in the meantime.
        if (e.status !== 409) throw e;
        row = await this.skyvern.findProfileByName(name);
      }
    }
    if (!row || !row.browser_profile_id) throw new Error("profile_unavailable");
    this.ids.set(name, row.browser_profile_id);
    this.save();
    return row.browser_profile_id;
  }

  /** Forget a cached id (for example after Skyvern answered 404 for it). */
  forget(name) {
    if (this.ids.delete(name)) this.save();
  }

  /** Runs `fn` alone on the profile `name` (null = no profile, no queue). */
  async withProfile(name, fn) {
    if (!name) return fn();
    const previous = this.queues.get(name) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => { release = resolve; });
    const tail = previous.then(() => mine);
    this.queues.set(name, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(name) === tail) this.queues.delete(name);
    }
  }
}

module.exports = { ProfileStore, SCOPES, profileName };
