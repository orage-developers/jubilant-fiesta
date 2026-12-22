"use strict";

// Scout browser bridge. Connects Scout (HQ vault and profiles), the Scout
// connector and the agents to a self-hosted Skyvern.
//
//   GET  /healthz            no auth: {ok, version, skyvern, vault}
//   GET  /v1/status          bridge token: details for the connector
//   POST /mcp                bridge token: MCP for the agents
//   *    /vault/items[/:id]  vault token: Skyvern's custom credential vault
//   POST /llm/anthropic/v1/messages  vault token: Skyvern's LLM through the Scout API relay
//   POST /v1/live/...        hidden until BROWSER_STREAMING=1

const http = require("node:http");

const { loadConfig, validateConfig } = require("./config");
const { SkyvernClient } = require("./skyvern-client");
const { GrantStore } = require("./grants");
const { ProfileStore } = require("./profiles");
const { createVault } = require("./vault");
const { Attempts } = require("./attempts");
const { createMcp } = require("./mcp");
const { createVaultEndpoint } = require("./vault-endpoint");
const { createStreaming } = require("./streaming");
const { createLlmProxy } = require("./llm-proxy");
const { bearerMatches, log, sendJson } = require("./util");

function createApp(cfg, deps = {}) {
  const skyvern = deps.skyvern || new SkyvernClient(cfg, deps);
  const vault = deps.vault || createVault(cfg, deps);
  const grants = deps.grants || new GrantStore({ ttlS: cfg.vault.grantTtlS, maxReads: cfg.vault.grantMaxReads });
  const profiles = deps.profiles || new ProfileStore(cfg, skyvern);
  const attempts = new Attempts({ cfg, skyvern, vault, grants, profiles });

  const handlers = [
    createVaultEndpoint({ cfg, grants, vault }),
    createLlmProxy({ cfg, fetchImpl: deps.fetchImpl }),
    createMcp({ cfg, attempts }),
    createStreaming({ cfg, skyvern, attempts }),
  ];

  let healthCache = { at: 0, value: null };

  async function health() {
    if (Date.now() - healthCache.at < 10000 && healthCache.value) return healthCache.value;
    const [skyvernUp, vaultState] = await Promise.all([skyvern.heartbeat(), vault.ready()]);
    const value = {
      ok: skyvernUp,
      version: cfg.version,
      skyvern: skyvernUp ? "up" : "down",
      vault: { provider: vault.name, ready: vaultState.ready, error: vaultState.error || null },
      llm: cfg.llmRelay.url ? "scout-relay" : "skyvern",
    };
    healthCache = { at: Date.now(), value };
    return value;
  }

  async function route(req, res) {
    const pathname = new URL(req.url, "http://bridge").pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET" && pathname === "/healthz") {
      const value = await health();
      sendJson(res, value.ok ? 200 : 503, value);
      return;
    }

    if (req.method === "GET" && pathname === "/v1/status") {
      if (!bearerMatches(req, cfg.bridgeToken)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      sendJson(res, 200, {
        ...(await health()),
        attempts: attempts.counts(),
        grants: grants.size(),
        tools: ["browser_login", "browser_task", "browser_status", "browser_cancel"],
      });
      return;
    }

    for (const handler of handlers) {
      if (await handler(req, res, pathname)) return;
    }
    sendJson(res, 404, { error: "not found" });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      log("error", "request failed", { path: req.url, error: e.message });
      if (!res.headersSent) sendJson(res, e.status || 500, { error: e.status ? e.message : "internal error" });
      else res.end();
    });
  });

  const sweeper = setInterval(() => {
    grants.sweep();
    attempts.sweep();
  }, 30000);
  sweeper.unref();
  server.on("close", () => clearInterval(sweeper));

  return { server, attempts, grants, profiles, skyvern, vault };
}

if (require.main === module) {
  const cfg = loadConfig();
  const problems = validateConfig(cfg);
  if (problems.length > 0) {
    for (const problem of problems) log("error", problem);
    process.exit(1);
  }
  const { server } = createApp(cfg);
  server.listen(cfg.port, cfg.host, () => {
    log("info", "scout-browser bridge listening", {
      port: cfg.port,
      version: cfg.version,
      vault: cfg.vault.provider,
      streaming: cfg.streaming.enabled,
    });
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

module.exports = { createApp };
