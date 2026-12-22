"use strict";

// Configuration of the Scout browser bridge. Every value comes from the
// environment, so the same image runs on every stack. Nothing here is a
// secret by default: the tokens must be given by the operator.

const fs = require("node:fs");

const VERSION = "0.2.0";

function flag(value, fallback = false) {
  if (value === undefined || value === null || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function int(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function list(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function trimSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function loadConfig(env = process.env) {
  const cfg = {
    version: VERSION,
    host: env.HOST || "0.0.0.0",
    port: int(env.PORT, 8790, 1, 65535),

    // Bearer token that agents (MCP) and the Scout connector use to call
    // the bridge. Required.
    bridgeToken: env.SCOUT_BROWSER_TOKEN || "",

    // Bearer token that Skyvern uses to call the bridge's credential
    // endpoint (Skyvern "custom" credential vault). Required, and it must
    // differ from the bridge token: Skyvern never gets the agents' token.
    vaultToken: env.SKYVERN_VAULT_TOKEN || "",

    // agent (default): the agent drives a headless Chromium with its own
    // model through the browser_* tools (agent-browser/). skyvern: Skyvern's
    // own AI runs each step (browser_login / browser_task), with an LLM key.
    engine: env.BROWSER_ENGINE === "skyvern" ? "skyvern" : "agent",

    agentBrowser: {
      profilesDir: env.BROWSER_PROFILES_DIR || "/data/profiles",
      executablePath: env.CHROMIUM_PATH || "",
      locale: env.BROWSER_LOCALE || "en-US",
      idleS: int(env.SESSION_IDLE_S, 600, 60, 7200),
      profileWaitS: int(env.PROFILE_WAIT_S, 30, 0, 600),
      // Browsers (one per profile in use) and tabs (one per agent) per browser.
      maxSessions: int(env.MAX_BROWSER_SESSIONS, 3, 1, 20),
      maxTabsPerProfile: int(env.MAX_TABS_PER_PROFILE, 5, 1, 20),
      snapshotMaxChars: int(env.SNAPSHOT_MAX_CHARS, 12000, 2000, 60000),
      navigationTimeoutMs: int(env.NAVIGATION_TIMEOUT_MS, 30000, 5000, 120000),
    },

    skyvern: {
      url: trimSlash(env.SKYVERN_URL || "http://skyvern:8000"),
      apiKey: env.SKYVERN_API_KEY || "",
      credentialsFile: env.SKYVERN_CREDENTIALS_FILE || "/skyvern-config/credentials.toml",
      engine: env.SKYVERN_ENGINE || "",
      sessionTimeoutMin: int(env.SKYVERN_SESSION_TIMEOUT_MIN, 30, 5, 240),
      requestTimeoutMs: int(env.SKYVERN_REQUEST_TIMEOUT_MS, 30000, 1000, 300000),
    },

    vault: {
      // scout-hq: the Scout HQ browser vault contract (docs/CONNECTIONS.md).
      // dev-file: a local JSON file, for development only.
      // none: sign-in is off; browser tasks still work.
      provider: env.VAULT_PROVIDER || "scout-hq",
      hqUrl: trimSlash(env.SCOUT_HQ_URL || ""),
      deviceToken: env.SCOUT_DEVICE_TOKEN || "",
      devFile: env.DEV_VAULT_FILE || "",
      grantTtlS: int(env.GRANT_TTL_S, 600, 60, 3600),
      grantMaxReads: int(env.GRANT_MAX_READS, 3, 1, 10),
    },

    runs: {
      chunkS: int(env.RUN_CHUNK_S, 120, 5, 540),
      maxS: int(env.RUN_MAX_S, 900, 60, 7200),
      pollMs: int(env.RUN_POLL_MS, 3000, 250, 60000),
      sessionStartS: int(env.SESSION_START_S, 90, 5, 600),
      keepS: int(env.ATTEMPT_KEEP_S, 3600, 60, 86400),
      maxOutputBytes: int(env.MAX_OUTPUT_BYTES, 20000, 1000, 1000000),
      maxConcurrent: int(env.MAX_CONCURRENT_RUNS, 3, 1, 50),
    },

    profiles: {
      prefix: env.PROFILE_PREFIX || "scout",
      stateFile: env.PROFILE_STATE_FILE || "/data/profiles.json",
    },

    security: {
      // Only for local tests against http:// pages or private hosts.
      allowInsecureUrls: flag(env.DEV_ALLOW_INSECURE_URLS),
    },

    // LLM for Skyvern through the Scout API relay of Scout HQ (llm-proxy.js).
    // Off unless both are set. The token is a relay token (sdt_ar_...).
    llmRelay: {
      url: trimSlash(env.SCOUT_LLM_RELAY_URL || ""),
      token: env.SCOUT_LLM_RELAY_TOKEN || "",
      timeoutMs: int(env.SCOUT_LLM_RELAY_TIMEOUT_MS, 300000, 10000, 900000),
    },

    // Live view (web streaming). Prepared, not offered: off by default and
    // no tool or route is visible while it is off. See docs/STREAMING.md.
    streaming: {
      enabled: flag(env.BROWSER_STREAMING),
      parentOrigins: list(env.STREAMING_PARENT_ORIGINS),
      permission: env.STREAMING_PERMISSION === "control" ? "control" : "view",
      ttlS: int(env.STREAMING_TTL_S, 300, 60, 3600),
    },
  };
  return cfg;
}

function validateConfig(cfg) {
  const problems = [];
  if (!cfg.bridgeToken || cfg.bridgeToken.length < 24) {
    problems.push("SCOUT_BROWSER_TOKEN is missing or shorter than 24 characters");
  }
  if (cfg.engine === "skyvern" && (!cfg.vaultToken || cfg.vaultToken.length < 24)) {
    problems.push("SKYVERN_VAULT_TOKEN is missing or shorter than 24 characters");
  }
  if (cfg.bridgeToken && cfg.bridgeToken === cfg.vaultToken) {
    problems.push("SCOUT_BROWSER_TOKEN and SKYVERN_VAULT_TOKEN must be different");
  }
  if (!["scout-hq", "dev-file", "none"].includes(cfg.vault.provider)) {
    problems.push(`VAULT_PROVIDER must be scout-hq, dev-file or none (got "${cfg.vault.provider}")`);
  }
  if (cfg.vault.provider === "scout-hq" && (!cfg.vault.hqUrl || !cfg.vault.deviceToken)) {
    problems.push("VAULT_PROVIDER=scout-hq needs SCOUT_HQ_URL and SCOUT_DEVICE_TOKEN");
  }
  if (cfg.vault.provider === "dev-file" && !cfg.vault.devFile) {
    problems.push("VAULT_PROVIDER=dev-file needs DEV_VAULT_FILE");
  }
  if (Boolean(cfg.llmRelay.url) !== Boolean(cfg.llmRelay.token)) {
    problems.push("SCOUT_LLM_RELAY_URL and SCOUT_LLM_RELAY_TOKEN go together");
  }
  return problems;
}

/** The Skyvern API key: SKYVERN_API_KEY, else the credentials.toml that
 * Skyvern writes on its first start (read again until it exists). */
function readSkyvernApiKey(cfg) {
  if (cfg.skyvern.apiKey) return cfg.skyvern.apiKey;
  try {
    const text = fs.readFileSync(cfg.skyvern.credentialsFile, "utf8");
    const match = /cred\s*=\s*"([^"]+)"/.exec(text);
    return match ? match[1] : "";
  } catch {
    return "";
  }
}

module.exports = { VERSION, loadConfig, validateConfig, readSkyvernApiKey };
