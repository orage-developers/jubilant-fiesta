# Agent guide: scout-browser

Self-hosted Skyvern plus the Scout bridge. Read README.md first; the docs
folder has the details.

## Rules

- Write all text in files in English.
- Keep code readable, never minified. The bridge uses only Node's standard
  library: do not add npm dependencies without a strong reason.
- Never print, log or commit a password, token or `.env` value. Do not read
  `.env`, `skyvern.env` or anything under `data/`.
- Every new log field goes through `redact()` (`bridge/src/util.js`).
- Agents must never get a secret back from a tool. Add a test when a reply
  changes.
- Streaming stays hidden: no route, tool or health field unless
  `BROWSER_STREAMING=1`.
- `docker compose down -v` or deleting `data/` signs everyone out. Ask first.

## Checks

```bash
cd bridge && npm test
docker compose config -q
```

## Map

| Need | File |
|---|---|
| Agent-driven browser (default engine) | `docs/AGENT-BROWSER.md`, `bridge/src/agent-browser/` |
| Tools and their schemas | `bridge/src/agent-browser/tools.js` (agent), `bridge/src/mcp.js` (Skyvern) |
| Sign-in and task flow | `bridge/src/attempts.js` |
| Skyvern API calls | `bridge/src/skyvern-client.js` |
| Scout HQ contract | `docs/CONNECTIONS.md`, `bridge/src/vault/scout-hq.js` |
| Containers | `docker-compose.yml` |
| LLM for Skyvern (Scout API relay) | `docs/LLM.md`, `bridge/src/llm-proxy.js` |
| Lite mode | `skyvern/entrypoint-lite.sh`, `docker-compose.yml` (skyvern environment) |
| Live view (hidden) | `docs/STREAMING.md`, `bridge/src/streaming.js`, `compose.streaming.yml` |
