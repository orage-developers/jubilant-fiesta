"use strict";

// Scout HQ browser vault. The bridge calls HQ with the stack's device token
// (`sdt_...`, the same "Add PC" key the connector uses). HQ decides whose
// task it is and which saved logins may be used; the bridge never chooses
// a person by itself.
//
// HQ routes (contract in docs/CONNECTIONS.md, section "Scout HQ"):
//   POST /browser/vault/resolve
//   POST /browser/vault/credentials/:id/take
//   POST /browser/vault/outcome
//
// A 404 from HQ means this HQ does not have the browser vault yet: the
// bridge then answers `vault_unavailable` and keeps working without sign-in.

const ID = /^[A-Za-z0-9_-]{1,128}$/;

class ScoutHqVault {
  constructor(cfg, { fetchImpl = globalThis.fetch } = {}) {
    this.name = "scout-hq";
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  async call(path, body) {
    let res;
    try {
      res = await this.fetch(`${this.cfg.vault.hqUrl}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cfg.vault.deviceToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "x-scout-client": `scout-browser/${this.cfg.version}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      return { status: 503, data: { code: "hq_unreachable" } };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  async ready() {
    const { status, data } = await this.call("/browser/vault/resolve", { probe: true });
    if (status === 404) return { ready: false, error: "Scout HQ has no browser vault (update HQ)" };
    if (status === 401 || status === 403) return { ready: false, error: "Scout HQ refused the device token" };
    if (status >= 500) return { ready: false, error: data?.code === "hq_unreachable" ? "Scout HQ is unreachable" : "Scout HQ error" };
    return { ready: true };
  }

  async resolve({ taskId, agentId, origin, scope }) {
    const { status, data } = await this.call("/browser/vault/resolve", { taskId, agentId, origin, scope });
    if (status === 404) return { ok: false, reason: "vault_unavailable" };
    if (status === 403) return { ok: false, reason: data?.code || "not_allowed" };
    if (status === 409) return { ok: false, reason: data?.code || "task_inactive" };
    if (status !== 200 || !data) return { ok: false, reason: "vault_unavailable" };
    const owner = data.owner || {};
    if (!ID.test(String(owner.userId || "")) || !ID.test(String(owner.companyId || ""))) {
      return { ok: false, reason: "owner_unknown" };
    }
    const credentials = Array.isArray(data.credentials) ? data.credentials : [];
    return {
      ok: true,
      owner: { userId: owner.userId, companyId: owner.companyId },
      credentials: credentials
        .filter((row) => row && ID.test(String(row.id || "")))
        .map((row) => ({
          id: String(row.id),
          label: String(row.label || ""),
          origin: String(row.origin || ""),
          usernameHint: String(row.usernameHint || ""),
          type: row.type === "secret" ? "secret" : "password",
          hasTotp: row.hasTotp === true,
        })),
    };
  }

  async take({ credentialId, taskId, agentId, grantId, origin }) {
    if (!ID.test(String(credentialId || ""))) throw new Error("invalid_credential_id");
    const { status, data } = await this.call(
      `/browser/vault/credentials/${encodeURIComponent(credentialId)}/take`,
      { taskId, agentId, grantId, origin },
    );
    if (status !== 200 || !data) throw new Error(data?.code || `take_failed_${status}`);
    if (data.type === "secret") {
      return { type: "secret", value: String(data.value || ""), label: data.label || null };
    }
    return {
      type: "password",
      username: String(data.username || ""),
      password: String(data.password || ""),
      totp: data.totp && data.totp.secret ? data.totp : null,
    };
  }

  /** Asks the person in Scout for a login for `origin` (a Connect card). */
  async requestCredential({ taskId, agentId, origin, url, site }) {
    const { status, data } = await this.call("/browser/vault/request", { taskId, agentId, origin, url, site });
    if (status !== 201 || !data || !ID.test(String(data.questionId || ""))) return { ok: false };
    return { ok: true, questionId: String(data.questionId) };
  }

  /** The site asks for a verification code: a card asks the sender to type it. */
  async requestCode({ taskId, agentId, origin, site, hint }) {
    const { status, data } = await this.call("/browser/vault/code/request", { taskId, agentId, origin, site, hint: hint || null });
    if (status !== 201 || !data || !ID.test(String(data.questionId || ""))) return { ok: false };
    return { ok: true, questionId: String(data.questionId) };
  }

  /** The code the person typed, once (HQ deletes it), or null. */
  async takeCode({ taskId, agentId, questionId }) {
    const { status, data } = await this.call("/browser/vault/code/take", { taskId, agentId, questionId });
    return status === 200 && data && typeof data.code === "string" ? data.code : null;
  }

  /** Waits for a card: "connected" (answered), "declined" or "timeout". */
  async waitCredential({ taskId, agentId, questionId, isCanceled = () => false }) {
    // HQ ends the question itself (10 minutes); this is only a backstop.
    const deadline = Date.now() + 15 * 60 * 1000;
    for (;;) {
      if (isCanceled() || Date.now() > deadline) return "timeout";
      const { status, data } = await this.call("/browser/vault/request/wait", { taskId, agentId, questionId, wait: 20 });
      if (status === 503) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        continue;
      }
      if (status !== 200 || !data) return "timeout";
      if (data.status === "pending") continue;
      if (data.status !== "answered") return "timeout";
      const answers = Array.isArray(data.answers) ? data.answers.map(String) : [];
      return answers.includes("Not now") ? "declined" : "connected";
    }
  }

  async outcome({ credentialId, taskId, agentId, status, reason }) {
    try {
      await this.call("/browser/vault/outcome", { credentialId, taskId, agentId, status, reason });
    } catch {
      // Best effort.
    }
  }
}

module.exports = { ScoutHqVault };
