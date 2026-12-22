"use strict";

// One grant = permission for Skyvern to read one Scout vault credential,
// for one sign-in run, for a short time. Grants live only in memory: a
// restart revokes all of them, which is the safe direction.
//
// Life of a grant:
//   pending     created by the bridge before it registers the Skyvern credential
//   registered  Skyvern called POST /vault/items for it and got its id back
//   revoked     the run ended, the TTL passed or Skyvern deleted it

const { randomId } = require("./util");

const NAME_PREFIX = "scout-grant:";

class GrantStore {
  constructor({ ttlS, maxReads, now = () => Date.now() }) {
    this.ttlMs = ttlS * 1000;
    this.maxReads = maxReads;
    this.now = now;
    this.grants = new Map();
  }

  /** `binding` = {credentialId, taskId, agentId, origin, owner}. Never holds a secret. */
  create(binding) {
    const id = randomId("sg", 24);
    const grant = {
      id,
      state: "pending",
      reads: 0,
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlMs,
      skyvernCredentialId: null,
      ...binding,
    };
    this.grants.set(id, grant);
    return grant;
  }

  static credentialName(grantId) {
    return `${NAME_PREFIX}${grantId}`;
  }

  static grantIdFromName(name) {
    const value = String(name || "");
    return value.startsWith(NAME_PREFIX) ? value.slice(NAME_PREFIX.length) : null;
  }

  live(id) {
    const grant = this.grants.get(String(id || ""));
    if (!grant || grant.state === "revoked") return null;
    if (this.now() > grant.expiresAt) {
      this.revoke(grant.id);
      return null;
    }
    return grant;
  }

  /** Skyvern registers the reference. Only a pending grant can be registered. */
  register(id) {
    const grant = this.live(id);
    if (!grant || grant.state !== "pending") return null;
    grant.state = "registered";
    return grant;
  }

  /** Counts one read. Returns the grant, or null when no read is left. */
  consumeRead(id) {
    const grant = this.live(id);
    if (!grant || grant.state !== "registered") return null;
    if (grant.reads >= this.maxReads) return null;
    grant.reads += 1;
    return grant;
  }

  revoke(id) {
    const grant = this.grants.get(String(id || ""));
    if (!grant) return false;
    grant.state = "revoked";
    this.grants.delete(grant.id);
    return true;
  }

  sweep() {
    for (const grant of this.grants.values()) {
      if (this.now() > grant.expiresAt) this.revoke(grant.id);
    }
  }

  size() {
    return this.grants.size;
  }
}

module.exports = { GrantStore };
