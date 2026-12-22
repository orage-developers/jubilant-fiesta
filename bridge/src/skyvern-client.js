"use strict";

// Thin client for the self-hosted Skyvern API (base router at /v1). Only the
// calls the bridge needs. Every call carries `x-api-key`.

const { readSkyvernApiKey } = require("./config");

const TERMINAL = new Set(["completed", "failed", "terminated", "timed_out", "canceled"]);

class SkyvernError extends Error {
  constructor(status, message, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

class SkyvernClient {
  constructor(cfg, { fetchImpl = globalThis.fetch } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
  }

  apiKey() {
    const key = readSkyvernApiKey(this.cfg);
    if (!key) throw new SkyvernError(503, "Skyvern API key is not available yet");
    return key;
  }

  async request(method, path, body, { auth = true } = {}) {
    const headers = { accept: "application/json" };
    if (auth) headers["x-api-key"] = this.apiKey();
    if (body !== undefined) headers["content-type"] = "application/json";
    let res;
    try {
      res = await this.fetch(`${this.cfg.skyvern.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.skyvern.requestTimeoutMs),
      });
    } catch (e) {
      throw new SkyvernError(503, `Skyvern is unreachable: ${e.message}`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text.slice(0, 500) };
    }
    if (!res.ok) {
      const detail = data && (data.detail || data.error || data.message);
      throw new SkyvernError(res.status, `Skyvern ${method} ${path} failed (${res.status})${detail ? `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`, data);
    }
    return data;
  }

  async heartbeat() {
    try {
      await this.request("GET", "/api/v1/heartbeat", undefined, { auth: false });
      return true;
    } catch {
      return false;
    }
  }

  // Credentials. The bridge only creates "custom" vault references: Skyvern
  // stores no password, it asks the bridge at run time.
  createCustomCredential({ name, username }) {
    return this.request("POST", "/v1/credentials", {
      name,
      credential_type: "password",
      credential: { username, password: "" },
      vault_type: "custom",
    });
  }

  deleteCredential(credentialId) {
    return this.request("POST", `/v1/credentials/${encodeURIComponent(credentialId)}/delete`);
  }

  // Browser profiles (cookies, local storage). On a self-hosted Skyvern, a
  // session started with a profile writes its changes back into it on close.
  async findProfileByName(name) {
    const params = new URLSearchParams({ page: "1", page_size: "100", search_key: name });
    const rows = await this.request("GET", `/v1/browser_profiles?${params}`);
    const list = Array.isArray(rows) ? rows : rows?.browser_profiles || [];
    return list.find((row) => row && row.name === name) || null;
  }

  createProfile({ name, description }) {
    return this.request("POST", "/v1/browser_profiles", { name, description });
  }

  // Browser sessions.
  createSession({ browserProfileId, timeoutMin, liveView = false }) {
    const body = { timeout: timeoutMin };
    if (browserProfileId) body.browser_profile_id = browserProfileId;
    if (liveView) body.needs_live_view = true;
    return this.request("POST", "/v1/browser_sessions", body);
  }

  getSession(sessionId) {
    return this.request("GET", `/v1/browser_sessions/${encodeURIComponent(sessionId)}`);
  }

  closeSession(sessionId) {
    return this.request("POST", `/v1/browser_sessions/${encodeURIComponent(sessionId)}/close`);
  }

  createEmbedToken(sessionId, { parentOrigin, permission, ttlS }) {
    return this.request("POST", `/v1/browser_sessions/${encodeURIComponent(sessionId)}/embed_tokens`, {
      parent_origin: parentOrigin,
      permission,
      ttl_seconds: ttlS,
    });
  }

  // Runs.
  runLogin({ url, credentialId, browserSessionId, prompt }) {
    const body = {
      url,
      credential_type: "skyvern",
      credential_id: credentialId,
      browser_session_id: browserSessionId,
    };
    if (prompt) body.prompt = prompt;
    return this.request("POST", "/v1/run/tasks/login", body);
  }

  runTask({ url, prompt, browserSessionId, dataExtractionSchema, maxSteps }) {
    const body = { prompt, url, browser_session_id: browserSessionId };
    if (this.cfg.skyvern.engine) body.engine = this.cfg.skyvern.engine;
    if (dataExtractionSchema) body.data_extraction_schema = dataExtractionSchema;
    if (maxSteps) body.max_steps = maxSteps;
    return this.request("POST", "/v1/run/tasks", body);
  }

  getRun(runId) {
    return this.request("GET", `/v1/runs/${encodeURIComponent(runId)}`);
  }

  cancelRun(runId) {
    return this.request("POST", `/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }
}

module.exports = { SkyvernClient, SkyvernError, TERMINAL };
