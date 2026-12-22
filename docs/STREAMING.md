# Live view (web streaming): prepared, hidden

**Status: not enabled.** The pieces are in place so a later release can show
the person the agent's browser live (and let them take over, for example for a
captcha). Nothing in Scout uses it yet, and with the default settings nothing
of it is visible: no route, no MCP tool, no health field.

## What exists

| Piece | Where | Default |
|---|---|---|
| Bridge route `POST /v1/live/embed-token` | `bridge/src/streaming.js` | Absent (404) unless `BROWSER_STREAMING=1` |
| Sessions with `needs_live_view` | `bridge/src/attempts.js` | Only when streaming is on |
| Skyvern UI and published API ports | `compose.streaming.yml` | Not started |
| Settings | `BROWSER_STREAMING`, `STREAMING_PARENT_ORIGINS`, `STREAMING_PERMISSION`, `STREAMING_TTL_S` | Off |

## How it works

Skyvern streams a browser session over CDP screencast through its API and
offers an embeddable viewer: `/embed/browser-sessions/<session id>` on the
Skyvern UI. A backend mints a single-use embed token
(`POST /v1/browser_sessions/<id>/embed_tokens` with `parent_origin` and
`permission` `view` or `control`), and the page that frames the viewer posts the
token to the iframe within one minute.

The bridge does the minting, so the Skyvern API key never leaves the server:

```
Scout app ──▶ HQ ──▶ connector ──▶ bridge POST /v1/live/embed-token
                                      {attempt_id, task_id, agent_id, parent_origin}
                                   ◀── {token, expires_at, embed_url, permission}
Scout app frames embed_url and posts the token to the iframe.
```

- `parent_origin` must be in `STREAMING_PARENT_ORIGINS` (exact origins).
- Only a running attempt has a live session; otherwise 409 `not_running`.
- `STREAMING_PERMISSION=view` by default; `control` lets the viewer click and
  type, which should stay a person's explicit choice.

## Turn it on (test machine only)

```bash
# .env
STREAMING_PARENT_ORIGINS=https://app.example.com
STREAMING_APP_URL=https://browser-ui.example.com
STREAMING_PUBLIC_API_URL=https://browser-api.example.com/api/v1
STREAMING_PUBLIC_WSS_URL=wss://browser-api.example.com/api/v1

docker compose -f docker-compose.yml -f compose.streaming.yml up -d
```

The UI and API ports are published on `127.0.0.1` only. A remote viewer needs a
TLS reverse proxy in front of both (API websockets included).

## Still missing before release

1. **Scout app**: a viewer panel in the chat (iframe + postMessage of the
   token), opened from a running browser attempt.
2. **HQ**: a user route that checks the person owns the task and forwards the
   request to the device (`/chat/messages/:id/browser/live`).
3. **Connector**: a bridge route that calls `/v1/live/embed-token` with the
   bridge token, so HQ never needs it.
4. **Agents**: a tool result field `live_view_available` so an agent can say
   "you can watch this", and a way to hand control to the person
   (`STREAMING_PERMISSION=control`) for captchas.
5. Remote access: a TLS proxy and auth in front of the Skyvern UI and API.
