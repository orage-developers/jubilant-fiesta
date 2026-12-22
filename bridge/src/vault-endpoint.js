"use strict";

// The bridge's side of Skyvern's "custom" credential vault. Skyvern calls:
//
//   POST   /vault/items        when the bridge registers a credential reference
//   GET    /vault/items/:id    when a sign-in run needs the login (the only secret reply)
//   DELETE /vault/items/:id    when the bridge deletes the reference
//
// with `Authorization: Bearer <SKYVERN_VAULT_TOKEN>`. Skyvern sees the
// password only while it types it; it never stores it. A read is answered
// only for a live grant, at most GRANT_MAX_READS times, within GRANT_TTL_S.

const { GrantStore } = require("./grants");
const { bearerMatches, log, readJson, sendJson } = require("./util");

const PREFIX = "/vault/items";

function createVaultEndpoint({ cfg, grants, vault }) {
  return async function handle(req, res, pathname) {
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return false;
    if (!bearerMatches(req, cfg.vaultToken)) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    const id = decodeURIComponent(pathname.slice(PREFIX.length + 1));

    if (req.method === "POST" && pathname === PREFIX) {
      const body = await readJson(req, 64 * 1024);
      const grantId = GrantStore.grantIdFromName(body.name);
      const grant = grantId ? grants.register(grantId) : null;
      if (!grant) {
        // Only the bridge creates references. Anything else (for example a
        // credential typed into Skyvern's own UI) is refused, so no secret
        // can be parked in this vault.
        sendJson(res, 403, { error: "This vault only accepts Scout grants." });
        return true;
      }
      sendJson(res, 200, { id: grant.id });
      return true;
    }

    if (req.method === "GET" && id) {
      const grant = grants.consumeRead(id);
      if (!grant) {
        sendJson(res, 404, { error: "Credential not available." });
        return true;
      }
      let secret;
      try {
        secret = await vault.take({
          credentialId: grant.credentialId,
          taskId: grant.taskId,
          agentId: grant.agentId,
          grantId: grant.id,
          origin: grant.origin,
        });
      } catch (e) {
        log("warn", "vault take failed", { grant: grant.id, error: e.message });
        sendJson(res, 502, { error: "Credential not available." });
        return true;
      }
      log("info", "credential read by Skyvern", { grant: grant.id, read: grant.reads });
      if (secret.type === "secret") {
        sendJson(res, 200, { type: "secret", secret_value: secret.value, secret_label: secret.label || undefined });
        return true;
      }
      const reply = {
        type: "password",
        username: secret.username,
        password: secret.password,
        totp_type: "none",
      };
      if (secret.totp && secret.totp.secret) {
        reply.totp = secret.totp.secret;
        reply.totp_type = "authenticator";
      }
      sendJson(res, 200, reply);
      return true;
    }

    if (req.method === "DELETE" && id) {
      grants.revoke(id);
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 405, { error: "method not allowed" });
    return true;
  };
}

module.exports = { createVaultEndpoint, PREFIX };
