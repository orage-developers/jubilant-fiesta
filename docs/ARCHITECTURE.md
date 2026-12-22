# Architecture

## Pieces

| Piece | Code | Job |
|---|---|---|
| MCP server | `bridge/src/mcp.js` | Tools for agents; JSON-RPC over HTTP |
| Attempts | `bridge/src/attempts.js` | Runs one sign-in or task in the background, queues per profile |
| Grants | `bridge/src/grants.js` | Short-lived permission for Skyvern to read one login |
| Vault endpoint | `bridge/src/vault-endpoint.js` | Skyvern's "custom" credential vault, served by the bridge |
| Vault providers | `bridge/src/vault/` | `scout-hq` (HQ contract), `dev-file`, `none` |
| Profiles | `bridge/src/profiles.js` | Person and company browser profiles in Skyvern |
| Skyvern client | `bridge/src/skyvern-client.js` | Calls to Skyvern's `/v1` API |
| LLM proxy | `bridge/src/llm-proxy.js` | Skyvern's model through the Scout API relay (docs/LLM.md) |
| Streaming | `bridge/src/streaming.js` | Hidden: live view embed tokens |

## A sign-in, step by step

1. The agent calls `browser_login {task_id, agent_id, url, site}`.
2. The bridge checks the URL (https, no IP, no private host) and takes its
   origin.
3. `vault.resolve` asks Scout HQ who sent the task and which saved logins of
   that person match the origin. None: `needs_credential`. Several and no
   `credential` argument: `choose_credential` with the labels.
4. The bridge picks the profile (`scout:<company>:person:<user>` or
   `scout:<company>:company`) and waits its turn on it.
5. It creates a **grant** (random id, 10 minutes, 3 reads) and registers a
   Skyvern credential named `scout-grant:<id>` with an empty password and
   `vault_type: custom`. Skyvern calls `POST /vault/items`; the bridge accepts
   it only because the grant is pending and answers with the grant id.
6. It opens a Skyvern browser session with the profile and starts a login run
   (`POST /v1/run/tasks/login`) with that credential.
7. When Skyvern reaches the form it calls `GET /vault/items/<grant>`. The
   bridge counts the read and calls `vault.take` on HQ, which returns the
   password. The bridge passes it on and forgets it.
8. The bridge polls the run. At the end, whatever happened, it deletes the
   Skyvern credential, revokes the grant, closes the session (Skyvern writes
   the cookies back into the profile) and reports the outcome to HQ.
9. The agent gets `logged_in` or `failed` with a short reason.

A browser task is the same without steps 3 (only the owner), 5 and 7.

## Profiles

Skyvern profiles hold cookies and local storage. On a self-hosted Skyvern
(local storage), a session started with a profile writes its changes back to
the same profile when it closes. So:

- `browser_login` with `scope: "person"` signs the person in once; every later
  `browser_task` of that person's tasks starts signed in.
- `scope: "company"` is for the company's shared accounts.
- One session per profile at a time: runs on the same profile queue.
- Different people never share a profile.

## Why a custom vault

Skyvern can store credentials itself, or read them from Bitwarden, 1Password,
Azure and others. The custom vault lets the bridge keep Scout as the only place
where passwords live:

- Skyvern's database holds a reference with an empty password.
- The reference works for one run only (grant), then it is deleted.
- `CREDENTIAL_VAULT_TYPE=custom` makes the bridge Skyvern's default vault, and
  the bridge refuses everything that is not a Scout grant. So nobody can park a
  password in Skyvern, not even from its own UI.

## Limits (v1)

- Captchas, passkeys and device-approval second factors are not handled.
- An SMS or email code is not relayed to the person yet (Skyvern supports
  `totp_url` / `totp_identifier`; the HQ code card can feed it later).
- The `task_id` binding is checked by HQ but passed by the agent (see
  CONNECTIONS.md).
- Grants and attempts live in memory. A bridge restart cancels running
  attempts and revokes all grants.
