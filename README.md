# Scout browser (Skyvern)

A real browser for Scout agents, for websites that have no app connection
(no MCP). It runs a self-hosted [Skyvern](https://github.com/Skyvern-AI/skyvern)
and the **scout-browser bridge**, which connects it to Scout:

- **Sign in** to sites without MCP, with the logins each person saved in their
  Scout credential vault. The agent never sees a password.
- **Fill in private data** from the vault just in time. Skyvern reads the
  password from the bridge only while it types it, and stores nothing.
- **Profiles**: the sign-ins are kept in Skyvern browser profiles, one per
  person and one per company, so the next task starts signed in.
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
| `docs/` | Architecture, connections, security, streaming |

## Install

Requirements: Docker with Compose v2, about 4 GB of RAM for Skyvern's browser,
and an LLM key for Skyvern.

```bash
./scripts/setup.sh            # creates .env and skyvern.env, never overwrites them
$EDITOR skyvern.env           # one LLM provider key
$EDITOR .env                  # SCOUT_HQ_URL and SCOUT_DEVICE_TOKEN, or VAULT_PROVIDER
docker compose up -d --build
./scripts/status.sh
```

The first Skyvern start runs its database migrations and takes a few minutes.
The bridge waits until Skyvern is healthy.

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
