"use strict";

// Vault providers. A provider answers three questions, and only `take`
// ever returns a secret:
//
//   resolve({taskId, agentId, origin, scope})
//     -> {ok:true, owner:{userId, companyId}, credentials:[{id, label, origin, usernameHint, type, hasTotp}]}
//      | {ok:false, reason}
//     Who sent this task, and which of that person's saved logins match the
//     origin. `origin` is null for a browser task without sign-in.
//
//   take({credentialId, taskId, agentId, grantId, origin})
//     -> {type:"password", username, password, totp?:{secret, ...}|null}
//      | {type:"secret", value, label?}
//     The secret, for one Skyvern read. Callers never log it or store it.
//
//   outcome({credentialId, taskId, agentId, status, reason})
//     Best effort report back to Scout. Never throws.

const { ScoutHqVault } = require("./scout-hq");
const { DevFileVault } = require("./dev-file");

class NoVault {
  constructor() {
    this.name = "none";
  }

  async ready() {
    return { ready: false, error: "sign-in is off (VAULT_PROVIDER=none)" };
  }

  async resolve({ origin }) {
    if (origin) return { ok: false, reason: "vault_disabled" };
    return { ok: false, reason: "owner_unknown" };
  }

  async take() {
    throw new Error("vault_disabled");
  }

  async outcome() {}
}

function createVault(cfg, deps = {}) {
  switch (cfg.vault.provider) {
    case "scout-hq":
      return new ScoutHqVault(cfg, deps);
    case "dev-file":
      return new DevFileVault(cfg);
    default:
      return new NoVault();
  }
}

module.exports = { createVault, NoVault };
