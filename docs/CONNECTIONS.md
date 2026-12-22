# Connections: Scout HQ, connector, agents

The bridge has three neighbours. Each connection is optional and fails
closed: if one is missing, the bridge refuses that part and keeps the rest
working.

| Neighbour | Direction | Address | Auth |
|---|---|---|---|
| Scout HQ | bridge → HQ | `SCOUT_HQ_URL` | `Authorization: Bearer <SCOUT_DEVICE_TOKEN>` (`sdt_...`) |
| Connector | connector → bridge | `http://scout-browser:8790` | `Authorization: Bearer <SCOUT_BROWSER_TOKEN>` |
| Agents | agent → bridge (MCP) | `http://scout-browser:8790/mcp` | `Authorization: Bearer <SCOUT_BROWSER_TOKEN>` |
| Skyvern | both ways | `http://skyvern:8000`, `http://bridge:8790/vault/items` | `x-api-key` / `SKYVERN_VAULT_TOKEN` |

## 1. Scout HQ: browser vault contract

The bridge asks HQ three things. HQ decides; the bridge never picks a person
or a login on its own. These routes are **a contract for Scout HQ**: an HQ
without them answers 404, and the bridge then reports `vault_unavailable`
(sign-in off, browser tasks with `scope: "none"` still work).

All routes: `POST`, JSON, device auth (`requireDevice`). Replies to `take`
carry `Cache-Control: no-store`.

### `POST /browser/vault/resolve`

Who sent this task, and which of that person's saved logins match the site.

```json
{ "taskId": "…", "agentId": "…", "origin": "https://example.com", "scope": "person" }
```

`origin` is `null` for a browser task without sign-in (the bridge only needs
the owner, to pick the profile). `{ "probe": true }` is a health check: answer
200 `{ "ok": true }`.

HQ checks, in this order:

1. The device owns the agent `agentId` (same company, registered on this PC).
2. `taskId` is an active run of that agent on this device, sent by a person
   (not a routine without an owner).
3. For `scope: "company"`, the company allows shared browser profiles.

Reply 200:

```json
{
  "owner": { "userId": "…", "companyId": "…" },
  "credentials": [
    { "id": "…", "label": "me@example.com", "origin": "https://example.com",
      "usernameHint": "me@example.com", "type": "password", "hasTotp": false }
  ]
}
```

Only logins of `owner.userId` whose origin (or allowed origins) equals
`origin`. No secret in this reply.

Errors: 403 `{code:"not_task_owner"|"agent_not_on_device"|"scope_not_allowed"}`,
409 `{code:"task_inactive"}`.

### `POST /browser/vault/credentials/:id/take`

The secret, for one Skyvern read.

```json
{ "taskId": "…", "agentId": "…", "grantId": "sg_…", "origin": "https://example.com" }
```

HQ checks the same as `resolve`, plus: the credential belongs to the task's
owner and its origin matches. HQ may limit takes per task (suggested: 3).

Reply 200: `{ "type": "password", "username": "…", "password": "…", "totp": null }`
or, with an authenticator key, `"totp": { "secret": "BASE32…" }`.
A `"type": "secret"` login answers `{ "type": "secret", "value": "…", "label": "…" }`.

### `POST /browser/vault/request` and `/request/wait`

No saved login fits: the bridge asks HQ to show the sender a Connect card.

```json
{ "taskId": "…", "agentId": "…", "origin": "https://example.com", "url": "https://example.com/login", "site": "example.com" }
```

Reply 201 `{ "questionId": "…" }`. Then `POST /browser/vault/request/wait`
`{taskId, agentId, questionId, wait: 20}` long-polls: `{status: "pending"}`,
`{status: "answered", answers: ["CONNECTED"]}` (or `["Not now"]`), or
`{status: "cancelled"}`. The card gives the person 10 minutes.

### Verification codes (2FA)

- `POST /browser/vault/code/request` `{taskId, agentId, origin, site, hint?}`:
  201 `{questionId}`; the sender sees a card to type the code.
- The person's app sends it to `POST /browser/vault/code/submit`
  `{messageId, questionId, code}` (person token). HQ seals it for 10 minutes
  and answers the question `CODE_PROVIDED`; `/request/wait` reports that.
- `POST /browser/vault/code/take` `{taskId, agentId, questionId}`:
  `{code}` once, then 404.
- Saved logins may carry an authenticator key (`totpSeed`, HQ flag
  `WEB_LOGIN_ALLOW_TOTP_SEEDS=1`); `take` then returns
  `totp: {secret, digits, period, algorithm}`.

### `POST /browser/vault/outcome`

```json
{ "credentialId": "…", "taskId": "…", "agentId": "…", "status": "logged_in", "reason": null }
```

`status` is `logged_in` or `failed`. HQ may store `lastUsedAt` and show the
result to the person. Reply 200 `{ "ok": true }`.

### Where the logins come from

The Scout desktop vault (Profile & Settings > Credential vault) keeps
passwords in the operating system's credential store, on that computer only.
Cloud agents run on another machine, so HQ needs its own copy, encrypted at
rest, that the person saves on purpose for agent use. The web-login work in
Scout (encrypted HQ vault, `/me/web-credentials`) is the natural store for
these routes: `resolve` lists those handles and `take` opens one.

## 2. Connector

The connector does not proxy browser traffic. It:

- checks `GET /healthz` and reports it in its heartbeat as
  `health.browser = { ready, version, skyvern, vault }`;
- registers the MCP server in the runtimes it manages (OpenClaw:
  `openclaw mcp set scout_browser …`; Hermes: `mcp_servers.scout_browser` in
  `config.yaml`);
- tells the agent its `task_id` and `agent_id`, which every tool needs.

Connector environment:

| Variable | Example | Meaning |
|---|---|---|
| `SCOUT_BROWSER` | `1` | Turn the integration on (default off) |
| `SCOUT_BROWSER_URL` | `http://scout-browser:8790` | Bridge address on the shared network |
| `SCOUT_BROWSER_TOKEN` | (from this `.env`) | Bridge token |

`GET /v1/status` (bridge token) gives the connector more detail: running
attempts, live grants and the tool list.

## 3. Agents (MCP)

Streamable HTTP, JSON replies, no server-sent events.

OpenClaw:

```bash
openclaw mcp set scout_browser '{"url":"http://scout-browser:8790/mcp","transport":"streamable-http","headers":{"Authorization":"Bearer <SCOUT_BROWSER_TOKEN>"},"enabled":true}'
```

Hermes (`config.yaml`):

```yaml
mcp_servers:
  scout_browser:
    url: http://scout-browser:8790/mcp
    headers:
      Authorization: Bearer <SCOUT_BROWSER_TOKEN>
```

### Tools

Default engine (`BROWSER_ENGINE=agent`): `browser_open`, `browser_snapshot`,
`browser_click`, `browser_type`, `browser_select`, `browser_press`,
`browser_scroll`, `browser_back`, `browser_wait`, `browser_extract`, `browser_screenshot`,
`browser_sign_in`, `browser_close`. See [AGENT-BROWSER.md](AGENT-BROWSER.md).

Skyvern engine (`BROWSER_ENGINE=skyvern`):

| Tool | Arguments | Answers |
|---|---|---|
| `browser_login` | `task_id`, `agent_id`, `url`, `site?`, `credential?`, `scope?` (`person`, `company`) | `logged_in`, `needs_credential`, `choose_credential` (+ labels), `running`, `failed` |
| `browser_task` | `task_id`, `agent_id`, `url`, `goal`, `extract_schema?`, `max_steps?`, `scope?` (`person`, `company`, `none`) | `completed` (+ `output`), `running`, `queued`, `failed` |
| `browser_status` | `task_id`, `agent_id`, `attempt_id` | same as the attempt |
| `browser_cancel` | `task_id`, `agent_id`, `attempt_id` | `canceled` |

A call waits at most `RUN_CHUNK_S` (120 s). Longer runs answer `running`; the
agent then calls `browser_status`. Only the same `task_id` and `agent_id` can
read an attempt.

Typical flow:

1. `browser_login {url: "https://portal.example.com/login", site: "Example portal"}` → `logged_in`
2. `browser_task {url: "https://portal.example.com/invoices", goal: "Download the December invoice"}` → `completed`

### Failure reasons

| Reason | Meaning |
|---|---|
| `vault_unavailable` | HQ has no browser vault yet, or is unreachable |
| `vault_disabled` | `VAULT_PROVIDER=none` |
| `not_task_owner`, `task_inactive`, `agent_not_on_device` | HQ refused the task |
| `owner_unknown` | No owner for the profile; use `scope: "none"` |
| `https_required`, `ip_address_not_allowed`, `private_host_not_allowed` | URL refused |
| `run_timeout` | The run took longer than `RUN_MAX_S` |
| other text | Skyvern's failure reason, shortened |

### Binding of `task_id`

v1 trusts the `task_id` and `agent_id` the agent passes, and HQ checks that
they are an active run of that agent on this device. A later version should
let the connector add them itself (a per-run token), so an agent cannot name
another agent's task on the same machine.
