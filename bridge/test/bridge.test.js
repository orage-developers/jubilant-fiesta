"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const { loadConfig } = require("../src/config");
const { createApp } = require("../src/server");
const { GrantStore } = require("../src/grants");
const { profileName } = require("../src/profiles");
const { checkUrl } = require("../src/urls");
const { redact } = require("../src/util");

const BRIDGE_TOKEN = "b".repeat(32);
const VAULT_TOKEN = "v".repeat(32);
const PASSWORD = "correct horse battery staple";

function config(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scout-browser-test-"));
  const cfg = loadConfig({
    BROWSER_ENGINE: "skyvern",
    SCOUT_BROWSER_TOKEN: BRIDGE_TOKEN,
    SKYVERN_VAULT_TOKEN: VAULT_TOKEN,
    SKYVERN_API_KEY: "test",
    VAULT_PROVIDER: "none",
    RUN_CHUNK_S: "5",
    RUN_POLL_MS: "250",
    PROFILE_STATE_FILE: path.join(dir, "profiles.json"),
    ...overrides,
  });
  return cfg;
}

/** A vault with one login for https://example.com. */
function fakeVault({ credentials } = {}) {
  const taken = [];
  const outcomes = [];
  return {
    name: "fake",
    taken,
    outcomes,
    async ready() { return { ready: true }; },
    async resolve({ origin }) {
      const rows = credentials || [{ id: "cred1", label: "me@example.com", origin: "https://example.com", usernameHint: "me@example.com", type: "password" }];
      return {
        ok: true,
        owner: { userId: "user1", companyId: "company1" },
        credentials: origin ? rows.filter((row) => row.origin === origin) : [],
      };
    },
    async take(args) {
      taken.push(args);
      return { type: "password", username: "me@example.com", password: PASSWORD, totp: null };
    },
    async outcome(args) { outcomes.push(args); },
  };
}

/** Behaves like Skyvern: registering a custom credential POSTs to the
 * bridge's vault; a login run GETs the secret from it. */
function fakeSkyvern(baseUrl, { loginResult = "completed" } = {}) {
  const calls = [];
  const runs = new Map();
  let seq = 0;
  const vaultCall = async (method, suffix, body) => {
    const res = await fetch(`${baseUrl()}/vault/items${suffix}`, {
      method,
      headers: { authorization: `Bearer ${VAULT_TOKEN}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const credentials = new Map();
  return {
    calls,
    secretsSeen: [],
    async heartbeat() { return true; },
    async createCustomCredential({ name, username }) {
      calls.push(["createCustomCredential", name]);
      const { status, data } = await vaultCall("POST", "", { name, type: "password", username, password: "" });
      if (status !== 200) throw Object.assign(new Error(`vault refused ${status}`), { status });
      const id = `cred_${++seq}`;
      credentials.set(id, data.id);
      return { credential_id: id };
    },
    async deleteCredential(id) {
      calls.push(["deleteCredential", id]);
      await vaultCall("DELETE", `/${credentials.get(id)}`);
    },
    async findProfileByName() { return null; },
    async createProfile({ name }) { calls.push(["createProfile", name]); return { browser_profile_id: "bp_1", name }; },
    async createSession({ browserProfileId }) { calls.push(["createSession", browserProfileId]); return { browser_session_id: "pbs_1" }; },
    async getSession() {
      // Like Skyvern: the session starts as "created" and runs a moment later.
      this.sessionPolls = (this.sessionPolls || 0) + 1;
      return this.sessionPolls % 2 === 1 ? { status: "created" } : { status: "running", browser_address: "ws://x" };
    },
    async closeSession(id) { calls.push(["closeSession", id]); },
    async runLogin({ credentialId }) {
      const itemId = credentials.get(credentialId);
      const { status, data } = await vaultCall("GET", `/${itemId}`);
      this.secretsSeen.push({ status, data });
      const id = `wr_${++seq}`;
      runs.set(id, { status: status === 200 ? loginResult : "failed", failure_reason: status === 200 ? null : "no credential" });
      return { run_id: id };
    },
    async runTask() {
      const id = `tsk_${++seq}`;
      runs.set(id, { status: "completed", output: { total: 42 } });
      return { run_id: id };
    },
    async getRun(id) { return runs.get(id); },
    async cancelRun() {},
    async createEmbedToken() { return { token: "t", expires_at: "x", embed_url: "u", permission: "view" }; },
  };
}

async function start(cfg, deps) {
  let base = "";
  const skyvern = deps.skyvern || fakeSkyvern(() => base, deps.skyvernOptions);
  const app = createApp(cfg, { ...deps, skyvern });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  return { ...app, base, skyvern, close: () => new Promise((resolve) => app.server.close(resolve)) };
}

async function mcp(base, method, params, token = BRIDGE_TOKEN) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function tool(base, name, args) {
  const { body } = await mcp(base, "tools/call", { name, arguments: args });
  return JSON.parse(body.result.content[0].text);
}

test("checkUrl refuses non-https, credentials in the URL and private hosts", () => {
  assert.equal(checkUrl("http://example.com").reason, "https_required");
  assert.equal(checkUrl("https://u:p@example.com").reason, "url_has_credentials");
  assert.equal(checkUrl("https://127.0.0.1/").reason, "ip_address_not_allowed");
  assert.equal(checkUrl("https://localhost/").reason, "private_host_not_allowed");
  assert.equal(checkUrl("https://example.com/login").origin, "https://example.com");
  assert.equal(checkUrl("http://localhost:3000", { allowInsecure: true }).ok, true);
});

test("profile names per person and per company", () => {
  const owner = { userId: "u1", companyId: "c1" };
  assert.equal(profileName("scout", "person", owner), "scout:c1:person:u1");
  assert.equal(profileName("scout", "company", owner), "scout:c1:company");
  assert.equal(profileName("scout", "none", owner), null);
  assert.throws(() => profileName("scout", "person", { companyId: "c1" }), /owner_unknown/);
});

test("grants: register once, limited reads, expiry", () => {
  let now = 0;
  const grants = new GrantStore({ ttlS: 60, maxReads: 2, now: () => now });
  const grant = grants.create({ credentialId: "c" });
  assert.equal(GrantStore.grantIdFromName(GrantStore.credentialName(grant.id)), grant.id);
  assert.equal(grants.consumeRead(grant.id), null, "no read before registration");
  assert.ok(grants.register(grant.id));
  assert.equal(grants.register(grant.id), null, "second registration refused");
  assert.ok(grants.consumeRead(grant.id));
  assert.ok(grants.consumeRead(grant.id));
  assert.equal(grants.consumeRead(grant.id), null, "read limit");
  const other = grants.create({ credentialId: "c" });
  grants.register(other.id);
  now = 61000;
  assert.equal(grants.consumeRead(other.id), null, "expired");
});

test("redact hides secret fields", () => {
  const out = redact({ password: "x", nested: { api_key: "y", ok: 1 }, totp: "z" });
  assert.deepEqual(out, { password: "[redacted]", nested: { api_key: "[redacted]", ok: 1 }, totp: "[redacted]" });
});

test("MCP needs the bridge token and lists the tools", async () => {
  const app = await start(config(), { vault: fakeVault() });
  try {
    assert.equal((await mcp(app.base, "tools/list", {}, "wrong")).status, 401);
    const init = await mcp(app.base, "initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    const list = await mcp(app.base, "tools/list", {});
    const names = list.body.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["browser_login", "browser_task", "browser_status", "browser_cancel"]);
  } finally {
    await app.close();
  }
});

test("browser_login signs in; the agent never gets the password", async () => {
  const vault = fakeVault();
  const app = await start(config(), { vault });
  try {
    const reply = await tool(app.base, "browser_login", {
      task_id: "task1", agent_id: "agent1", url: "https://example.com/login", site: "Example",
    });
    assert.equal(reply.status, "logged_in");
    assert.ok(!JSON.stringify(reply).includes(PASSWORD));
    // Skyvern got the password from the vault endpoint, once.
    assert.equal(app.skyvern.secretsSeen[0].status, 200);
    assert.equal(app.skyvern.secretsSeen[0].data.password, PASSWORD);
    assert.equal(vault.taken.length, 1);
    assert.equal(vault.taken[0].credentialId, "cred1");
    // The reference was deleted, the session closed, the grant revoked.
    const kinds = app.skyvern.calls.map((c) => c[0]);
    assert.ok(kinds.includes("deleteCredential"));
    assert.ok(kinds.includes("closeSession"));
    assert.deepEqual(app.skyvern.calls.find((c) => c[0] === "createProfile"), ["createProfile", "scout:company1:person:user1"]);
    assert.equal(app.grants.size(), 0);
    assert.equal(vault.outcomes[0].status, "logged_in");
  } finally {
    await app.close();
  }
});

test("the vault endpoint refuses foreign credentials and wrong tokens", async () => {
  const app = await start(config(), { vault: fakeVault() });
  try {
    const wrong = await fetch(`${app.base}/vault/items/x`, { headers: { authorization: `Bearer ${BRIDGE_TOKEN}` } });
    assert.equal(wrong.status, 401, "the agents' token does not open the vault");
    const foreign = await fetch(`${app.base}/vault/items`, {
      method: "POST",
      headers: { authorization: `Bearer ${VAULT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "My bank", type: "password", username: "a", password: "b" }),
    });
    assert.equal(foreign.status, 403);
    const unknown = await fetch(`${app.base}/vault/items/sg_nope`, { headers: { authorization: `Bearer ${VAULT_TOKEN}` } });
    assert.equal(unknown.status, 404);
  } finally {
    await app.close();
  }
});

test("no saved login and several saved logins", async () => {
  const none = await start(config(), { vault: fakeVault({ credentials: [] }) });
  try {
    const reply = await tool(none.base, "browser_login", { task_id: "t", agent_id: "a", url: "https://example.com" });
    assert.equal(reply.status, "needs_credential");
  } finally {
    await none.close();
  }
  const two = [
    { id: "c1", label: "work", origin: "https://example.com", usernameHint: "w@x", type: "password" },
    { id: "c2", label: "personal", origin: "https://example.com", usernameHint: "p@x", type: "password" },
  ];
  const many = await start(config(), { vault: fakeVault({ credentials: two }) });
  try {
    const reply = await tool(many.base, "browser_login", { task_id: "t", agent_id: "a", url: "https://example.com" });
    assert.equal(reply.status, "choose_credential");
    assert.deepEqual(reply.credentials.map((c) => c.label), ["work", "personal"]);
    const chosen = await tool(many.base, "browser_login", { task_id: "t", agent_id: "a", url: "https://example.com", credential: "personal" });
    assert.equal(chosen.status, "logged_in");
  } finally {
    await many.close();
  }
});

test("browser_task returns output and attempts are private to their agent", async () => {
  const app = await start(config(), { vault: fakeVault() });
  try {
    const reply = await tool(app.base, "browser_task", {
      task_id: "t", agent_id: "a", url: "https://example.com", goal: "Read the total", scope: "company",
    });
    assert.equal(reply.status, "completed");
    assert.equal(reply.output, JSON.stringify({ total: 42 }));
    const other = await tool(app.base, "browser_status", { task_id: "t", agent_id: "someone-else", attempt_id: reply.attempt_id });
    assert.equal(other.reason, "unknown_attempt");
  } finally {
    await app.close();
  }
});

test("with VAULT_PROVIDER=none, sign-in is refused and scope none still works", async () => {
  const app = await start(config(), {});
  try {
    const login = await tool(app.base, "browser_login", { task_id: "t", agent_id: "a", url: "https://example.com" });
    assert.equal(login.status, "failed");
    assert.equal(login.reason, "vault_disabled");
    const task = await tool(app.base, "browser_task", { task_id: "t", agent_id: "a", url: "https://example.com", goal: "x", scope: "none" });
    assert.equal(task.status, "completed");
  } finally {
    await app.close();
  }
});

test("streaming is hidden unless enabled", async () => {
  const off = await start(config(), { vault: fakeVault() });
  try {
    const res = await fetch(`${off.base}/v1/live/embed-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
      body: "{}",
    });
    assert.equal(res.status, 404);
  } finally {
    await off.close();
  }
  const on = await start(config({ BROWSER_STREAMING: "1", STREAMING_PARENT_ORIGINS: "https://app.example.com" }), { vault: fakeVault() });
  try {
    const res = await fetch(`${on.base}/v1/live/embed-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${BRIDGE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ parent_origin: "https://evil.example", attempt_id: "x", task_id: "t", agent_id: "a" }),
    });
    assert.equal(res.status, 403);
  } finally {
    await on.close();
  }
});

test("LLM proxy: Skyvern's plain call goes to the Scout relay streamed and comes back as one message", async () => {
  const http = require("node:http");
  const seen = [];
  const events = [
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "look" } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "{\"actions\":" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "[]}" } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tu_1", name: "click", input: {} } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"id\":" } },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "7}" } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 42 } },
    { type: "message_stop" },
  ];
  const hq = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      seen.push({ path: req.url, key: req.headers["x-api-key"], body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => hq.listen(0, "127.0.0.1", resolve));
  const relayUrl = `http://127.0.0.1:${hq.address().port}`;
  const app = await start(config({ SCOUT_LLM_RELAY_URL: relayUrl, SCOUT_LLM_RELAY_TOKEN: "sdt_ar_test" }), { vault: fakeVault() });
  try {
    const call = (key) => fetch(`${app.base}/llm/anthropic/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 128000, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal((await call(BRIDGE_TOKEN)).status, 401, "the agents' token does not open the LLM");
    const res = await call(VAULT_TOKEN);
    assert.equal(res.status, 200);
    const message = await res.json();
    assert.equal(seen[0].path, "/llm/anthropic/v1/messages");
    assert.equal(seen[0].key, "sdt_ar_test", "the relay token is added by the bridge");
    assert.equal(seen[0].body.stream, true, "the relay gets a streamed request");
    assert.equal(message.id, "msg_1");
    assert.equal(message.stop_reason, "end_turn");
    assert.equal(message.usage.output_tokens, 42);
    assert.deepEqual(message.content[0], { type: "thinking", thinking: "look", signature: "sig" });
    assert.deepEqual(message.content[1], { type: "text", text: "{\"actions\":[]}" });
    assert.deepEqual(message.content[2], { type: "tool_use", id: "tu_1", name: "click", input: { id: 7 } });
  } finally {
    await app.close();
    await new Promise((resolve) => hq.close(resolve));
  }
});

test("LLM proxy is absent without a relay", async () => {
  const app = await start(config(), { vault: fakeVault() });
  try {
    const res = await fetch(`${app.base}/llm/anthropic/v1/messages`, { method: "POST", headers: { "x-api-key": VAULT_TOKEN }, body: "{}" });
    assert.equal(res.status, 404);
  } finally {
    await app.close();
  }
});

test("no saved login: the person is asked in Scout, connects, and the sign-in continues", async () => {
  let saved = false;
  let answer;
  const answered = new Promise((resolve) => { answer = resolve; });
  const asked = [];
  const vault = fakeVault();
  const baseResolve = vault.resolve;
  vault.resolve = async (args) => {
    const out = await baseResolve(args);
    return saved ? out : { ...out, credentials: [] };
  };
  vault.requestCredential = async (args) => { asked.push(args); return { ok: true, questionId: "q1" }; };
  vault.waitCredential = async () => { await answered; return "connected"; };
  const app = await start(config({ RUN_CHUNK_S: "1" }), { vault });
  try {
    const first = await tool(app.base, "browser_login", { task_id: "task1", agent_id: "agent1", url: "https://example.com/login" });
    assert.equal(first.status, "waiting_for_user");
    assert.equal(asked[0].origin, "https://example.com");
    assert.equal(asked[0].site, "example.com");
    saved = true;
    answer();
    const done = await tool(app.base, "browser_status", { task_id: "task1", agent_id: "agent1", attempt_id: first.attempt_id });
    assert.equal(done.status, "logged_in");
    assert.equal(done.credential_event, "CONNECTED");
    assert.equal(vault.taken.length, 1);
  } finally {
    await app.close();
  }
});

test("no saved login: Not now ends with needs_credential", async () => {
  const vault = fakeVault({ credentials: [] });
  vault.requestCredential = async () => ({ ok: true, questionId: "q1" });
  vault.waitCredential = async () => "declined";
  const app = await start(config(), { vault });
  try {
    const reply = await tool(app.base, "browser_login", { task_id: "t", agent_id: "a", url: "https://example.com" });
    assert.equal(reply.status, "needs_credential");
    assert.equal(reply.reason, "person_declined");
    assert.equal(reply.credential_event, undefined);
  } finally {
    await app.close();
  }
});
