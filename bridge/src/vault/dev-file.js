"use strict";

// Development vault: a JSON file mounted read-only into the bridge. Never use
// it with real accounts: the passwords sit in a plain file. The file is read
// again on every call, so it can be edited while the bridge runs.
//
// Shape (see examples/dev-vault.example.json):
// {
//   "owner": {"userId": "dev-user", "companyId": "dev-company"},
//   "credentials": [
//     {"id": "c1", "label": "Example", "origin": "https://example.com",
//      "username": "me@example.com", "password": "...", "totp": null}
//   ]
// }

const fs = require("node:fs");

class DevFileVault {
  constructor(cfg) {
    this.name = "dev-file";
    this.file = cfg.vault.devFile;
  }

  load() {
    const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
    return {
      owner: data.owner || { userId: "dev-user", companyId: "dev-company" },
      credentials: Array.isArray(data.credentials) ? data.credentials : [],
    };
  }

  async ready() {
    try {
      this.load();
      return { ready: true, warning: "development vault: do not use real accounts" };
    } catch (e) {
      return { ready: false, error: `cannot read DEV_VAULT_FILE: ${e.code || e.message}` };
    }
  }

  async resolve({ origin }) {
    let data;
    try {
      data = this.load();
    } catch {
      return { ok: false, reason: "vault_unavailable" };
    }
    const credentials = origin
      ? data.credentials.filter((row) => row.origin === origin || (row.allowedOrigins || []).includes(origin))
      : [];
    return {
      ok: true,
      owner: data.owner,
      credentials: credentials.map((row) => ({
        id: String(row.id),
        label: String(row.label || row.username || ""),
        origin: String(row.origin),
        usernameHint: String(row.username || ""),
        type: row.type === "secret" ? "secret" : "password",
        hasTotp: Boolean(row.totp),
      })),
    };
  }

  async take({ credentialId }) {
    const row = this.load().credentials.find((item) => String(item.id) === String(credentialId));
    if (!row) throw new Error("not_found");
    if (row.type === "secret") return { type: "secret", value: String(row.value || ""), label: row.label || null };
    return {
      type: "password",
      username: String(row.username || ""),
      password: String(row.password || ""),
      totp: row.totp ? { secret: String(row.totp) } : null,
    };
  }

  async outcome() {}
}

module.exports = { DevFileVault };
