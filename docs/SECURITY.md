# Security

## Secrets and where they live

| Secret | Where | Who sees it |
|---|---|---|
| Website passwords | Scout HQ vault (encrypted) | Skyvern, only while it types, through one grant |
| `SCOUT_BROWSER_TOKEN` | `.env`, connector env, runtime MCP config | Connector, agents' MCP client |
| `SKYVERN_VAULT_TOKEN` | `.env`, Skyvern env | Skyvern |
| `SCOUT_DEVICE_TOKEN` | `.env` | Bridge |
| Skyvern API key | `data/skyvern/config` | Bridge, Skyvern |
| Scout API relay token (`sdt_ar_…`) | `.env` | Bridge only; Skyvern calls the bridge with `SKYVERN_VAULT_TOKEN` |
| Own LLM key (if used) | `skyvern.env` | Skyvern |
| Signed-in sessions | `data/skyvern/browser_sessions` | Skyvern's browser |

`.env`, `skyvern.env` and `data/` are git-ignored. `scripts/setup.sh` creates
the env files with mode 600.

## Rules the code follows

- The agent never receives a password, a code or a Skyvern credential id. Tool
  replies carry a status, a short reason, labels and the task output.
- The vault endpoint needs a different token from the agents' token. An agent
  that knows the bridge token still cannot read `/vault/items`.
- A credential is read only through a live grant: created by the bridge for one
  run, bound to one origin and task, at most `GRANT_MAX_READS` reads within
  `GRANT_TTL_S`, revoked when the run ends. Grants are in memory only.
- The vault endpoint refuses any credential that is not a Scout grant.
- Agent engine: page text never contains a password field's value; the agent
  cannot type into a password field; there is no JavaScript tool; the bridge
  types a login only while the page is on the origin HQ approved, and drops
  it after the fill. Pages cannot reach private networks or this machine.
- The LLM proxy takes only `SKYVERN_VAULT_TOKEN` (never the agents' token) and
  exists only while the relay is configured.
- Log lines go through `redact()`, which hides every field whose name looks like
  a password, secret, token, key, cookie or card number.
- URLs must be https, without user info, IP literals or private host names
  (`DEV_ALLOW_INSECURE_URLS=1` only for local tests).
- Failure reasons from Skyvern are shortened and stripped of control
  characters before they reach the agent.
- No published port except the bridge on `127.0.0.1`. Skyvern and Postgres are
  on an internal network.

## What Skyvern sees

Skyvern's LLM gets screenshots and the page's elements. Skyvern replaces
credential values with placeholders in its prompts, but the page itself (for
example an account page after sign-in) goes to the LLM provider in
`skyvern.env`. Choose a provider whose data terms fit the accounts used.

## Things to do before production

- Pin `SKYVERN_TAG` to a tested version.
- Use the HQ vault (`VAULT_PROVIDER=scout-hq`), never `dev-file`.
- Give the bridge its own HQ device key, so it can be revoked alone.
- Back up `data/skyvern/browser_sessions` only to encrypted storage: it holds
  live sessions.
- Bind `task_id` through the connector (see CONNECTIONS.md, last section).
