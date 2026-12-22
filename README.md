# Scout browser

A real browser for Scout agents, for websites that have no app connection
(no MCP). The **scout-browser bridge** runs a headless Chromium that the agent
drives with its own model, and connects it to Scout:

- **Work on any website**: search, read, click, type, fill forms
  ([docs/AGENT-BROWSER.md](docs/AGENT-BROWSER.md)). No extra LLM bill: the
  agent's own model decides each step.
- **Sign in** with the logins each person saved in Scout. The bridge types
  them; the agent never sees a password. No saved login: Scout shows the
  person a **Connect** button in the chat, and the sign-in continues once
  they connect.
- **Profiles**: sign-ins stay in browser profiles, one per person and one per
  company, so the next task starts signed in.
- **Skyvern (optional)**: `BROWSER_ENGINE=skyvern` lets a self-hosted
  [Skyvern](https://github.com/Skyvern-AI/skyvern) drive each step with its
  own model, which needs an LLM ([docs/LLM.md](docs/LLM.md)).
- **Live view (web streaming)**: prepared and documented, but turned off and
  hidden ([docs/STREAMING.md](docs/STREAMING.md)).

This package is separate from the Scout app and the agent stacks. They connect
to it over one Docker network and one MCP endpoint.

```
 Scout HQ ──(device token)──┐
   vault, task owner        │
                            ▼
 agents ──MCP──▶  scout-browser bridge ──API──▶ Skyvern ──▶ Chromium
 (Hermes,         :8790                 ◀─vault─  (custom credential vault)
  OpenClaw)          ▲
 connector ──health──┘
```

## Contents

| Path | Contents |
|---|---|
| `docker-compose.yml` | The containers: `postgres`, `skyvern`, `bridge` |
| `compose.streaming.yml` | Hidden: live view (Skyvern UI, embed tokens). Not used by default |
| `bridge/` | The bridge (Node 20+, no dependencies): MCP, vault endpoint, profiles, tests |
| `.env.example` | Bridge settings: tokens, vault provider, limits |
| `skyvern.env.example` | Skyvern's LLM provider |
| `scripts/setup.sh` | Creates `.env`, `skyvern.env` and `data/`, with new random tokens |
| `scripts/status.sh` | Container state and bridge health |
| `examples/dev-vault.example.json` | Development vault (no real accounts) |
| `skyvern/entrypoint-lite.sh` | Lite Skyvern start: API and headless browser only |
| `docs/` | Architecture, connections, LLM options, security, streaming |

## Install

Requirements: Docker with Compose v2, about 1.5 GB of free RAM (Skyvern idles
near 800 MB in lite mode and is capped at `SKYVERN_MEM_LIMIT`, 2 GB), and an
LLM for Skyvern: the Scout API relay of Scout HQ or an own key
([docs/LLM.md](docs/LLM.md)).

```bash
./scripts/setup.sh            # creates .env and skyvern.env, never overwrites them
$EDITOR .env                  # SCOUT_HQ_URL, SCOUT_DEVICE_TOKEN, SCOUT_LLM_RELAY_URL/TOKEN
$EDITOR skyvern.env           # only to use an own LLM key instead of the Scout API
docker compose up -d --build
./scripts/status.sh
```

The first Skyvern start runs its database migrations and takes a few minutes.
The bridge waits until Skyvern is healthy.

## Lite mode (Skyvern engine only)

The stack is built for agents, not for people watching:

- headless Chromium; no virtual display, VNC, websockify or screenshot
  streaming worker (`skyvern/entrypoint-lite.sh` replaces the image's entrypoint);
- no uvicorn auto-reload, HAR capture, video compression pass, browser console
  logs or telemetry;
- no Skyvern UI and no published Skyvern port;
- Skyvern capped at `SKYVERN_MEM_LIMIT` (2 GB).

Measured on the test machine: 1.2 GB and 9 processes before, about 800 MB and
one process after. `compose.streaming.yml` (hidden) brings the full mode back.

## Connect agents and the connector

Short version (details in [docs/CONNECTIONS.md](docs/CONNECTIONS.md)):

1. Add the external network `scout-browser` to the agent stack's compose file.
2. Give the connector `SCOUT_BROWSER=1`, `SCOUT_BROWSER_URL=http://scout-browser:8790`
   and `SCOUT_BROWSER_TOKEN` (the same value as in this `.env`).
3. The agents get the MCP server `scout_browser` at `http://scout-browser:8790/mcp`
   with the tools `browser_login`, `browser_task`, `browser_status` and `browser_cancel`.

## Try it without Scout HQ

```bash
cp examples/dev-vault.example.json examples/dev-vault.json
# .env: VAULT_PROVIDER=dev-file
# docker-compose.yml: uncomment the dev-vault.json volume of the bridge
docker compose up -d --build
```

Then call the MCP endpoint on `http://127.0.0.1:8790/mcp` with the bridge
token. The example login is a public test site.

## Develop

```bash
cd bridge
npm test          # node --test, no install needed
```

## Data and backups

Everything that changes at run time is in `data/` (git-ignored):

| Path | Contents | If deleted |
|---|---|---|
| `data/postgres` | Skyvern runs, profiles index | Skyvern history and profile list lost |
| `data/skyvern/browser_sessions` | Browser profiles (cookies) | Every person and company is signed out |
| `data/skyvern/config` | Skyvern API key | Skyvern makes a new one on the next start |
| `data/bridge/profiles.json` | Profile name to Skyvern id cache | Rebuilt from Skyvern |

`docker compose down` keeps all of it. Do not use `down -v` or delete `data/`
unless you want to sign everyone out.
