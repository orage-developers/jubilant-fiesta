# LLM for Skyvern

Skyvern needs a vision model: at each step it sends a screenshot and the
page's elements and gets back the next actions. The Scout agent that calls
the tools does not take part in that loop.

## Options (checked 2026-12-22)

| Option | Works | Notes |
|---|---|---|
| **Scout API (HQ relay) through the bridge** | Yes, recommended | Company's Claude 5.5, usage filed in HQ, token stays in the bridge |
| Own provider key (Anthropic, OpenAI, OpenRouter, …) | Yes | Simplest, a separate bill |
| Hermes agent as the provider (its OpenAI-compatible API) | No | See below |
| Claude subscription (the Hermes plugin's Claude Code child) | Not recommended | See below |

### Scout API (HQ relay) through the bridge

```
Skyvern ── Anthropic Messages, not streamed ──▶ bridge /llm/anthropic/v1/messages
bridge  ── same body + stream: true + relay token ──▶ <HQ>/llm/anthropic/v1/messages
HQ      ── Claude 5.5 (company key, usage row) ──▶ events ──▶ bridge ──▶ one JSON message ──▶ Skyvern
```

What was checked against a stand-in relay with HQ's rules:

- Skyvern (litellm) honours `ANTHROPIC_BASE_URL` and calls `<base>/v1/messages`
  with `x-api-key`.
- `LLM_KEY=ANTHROPIC_CLAUDE5.5_SONNET` sends `model: claude-sonnet-5-5`, one of
  the three models the relay allows. Screenshots go as image blocks, which the
  relay passes through. `max_tokens: 128000` is capped to 64000 by the relay;
  `thinking: adaptive` stays; `temperature` is dropped by the relay.
- Skyvern does **not** stream, and the relay refuses non-streamed calls
  (`stream must be true`). The bridge closes that gap (`bridge/src/llm-proxy.js`):
  it forces `stream: true` and folds the events (text, thinking, signatures,
  tool use, usage, stop reason) back into one message.

Setup:

1. On HQ, the company is in `SCOUT_LANE_CLAUDE_COMPANIES`.
2. Mint a relay token for the stack's device:
   `backend/scripts/mint-relay-token.ts` (writes it to a 0600 file, never prints it).
3. `.env`: `SCOUT_LLM_RELAY_URL=<HQ URL>`, `SCOUT_LLM_RELAY_TOKEN=<sdt_ar_…>`.
4. `skyvern.env`: the "Scout API" block, with `ANTHROPIC_API_KEY` set to this
   stack's `SKYVERN_VAULT_TOKEN`.
5. `docker compose up -d`. `/healthz` shows `"llm": "scout-relay"`.

`LLM_KEY=ANTHROPIC_CLAUDE5_5_HAIKU` is cheaper and faster for simple pages.

### Why not the Hermes agent as the provider

Hermes' API server (`/v1/chat/completions`) runs a full agent turn per call:
its core prompt and tools are added, the caller's system message is layered on
top as text, and each call is stored in a session. Skyvern makes dozens of
calls per run and expects exact JSON back. So every Skyvern step would become
a slow agent turn that may answer in prose, spend the agent's quota and fill
its memory. Not workable.

### Why not the Claude subscription directly

The Hermes plugin `claude-subscription-directsdk` talks to a Claude Code child
over a loopback relay inside the Hermes container. Exposing that to Skyvern
would need a shim on an internal interface. It is fragile (tied to the plugin's
internals and the CLI version), it serves one request at a time, and using a
personal subscription to drive a separate automation service is unlikely to
fit the subscription's terms. Use the Scout API relay instead.

## Other way round: the agent drives the browser

If no model should run inside Skyvern at all, the agent itself can be the
brain: the bridge would hand the agent a browser (CDP) with the person's
profile, the agent uses its own browser tools, and the bridge only types the
saved login into the field (the agent never sees it). Skyvern's AI steps
(`browser_login`, `browser_task`) are then not used. That is a different mode,
not built yet.
