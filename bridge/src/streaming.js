"use strict";

// Live view of a browser run (web streaming). PREPARED, NOT OFFERED.
//
// While BROWSER_STREAMING is off (the default) this route does not exist:
// it answers 404 like any unknown path, no MCP tool mentions it and the
// health report does not list it. docs/STREAMING.md explains how to turn it
// on and what is still missing in Scout (the viewer in the app).
//
// When on:
//   POST /v1/live/embed-token
//   Authorization: Bearer <SCOUT_BROWSER_TOKEN>   (the connector, not an agent)
//   {attempt_id, task_id, agent_id, parent_origin}
//   -> {token, expires_at, embed_url, permission}
//
// The token is Skyvern's single-use embed token (one minute to post it to
// the iframe). `parent_origin` must be in STREAMING_PARENT_ORIGINS.

const { bearerMatches, readJson, sendJson } = require("./util");

function createStreaming({ cfg, skyvern, attempts }) {
  return async function handle(req, res, pathname) {
    if (!cfg.streaming.enabled) return false;
    if (pathname !== "/v1/live/embed-token") return false;
    if (!bearerMatches(req, cfg.bridgeToken)) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method not allowed" });
      return true;
    }
    const body = await readJson(req, 16 * 1024);
    const parentOrigin = String(body.parent_origin || "");
    if (!cfg.streaming.parentOrigins.includes(parentOrigin)) {
      sendJson(res, 403, { error: "parent_origin is not allowed", code: "origin_not_allowed" });
      return true;
    }
    const attempt = attempts.get(body.attempt_id, { taskId: body.task_id, agentId: body.agent_id });
    if (!attempt || attempt.status !== "running" || !attempt.sessionId) {
      sendJson(res, 409, { error: "no running browser for this attempt", code: "not_running" });
      return true;
    }
    try {
      const token = await skyvern.createEmbedToken(attempt.sessionId, {
        parentOrigin,
        permission: cfg.streaming.permission,
        ttlS: cfg.streaming.ttlS,
      });
      sendJson(res, 200, {
        token: token.token,
        expires_at: token.expires_at,
        embed_url: token.embed_url,
        permission: token.permission,
      });
    } catch (e) {
      sendJson(res, e.status === 404 ? 409 : 502, { error: "live view unavailable", code: "live_view_unavailable" });
    }
    return true;
  };
}

module.exports = { createStreaming };
