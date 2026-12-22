#!/usr/bin/env bash
# Shows the containers and the bridge health. Prints no secret.
set -euo pipefail
cd "$(dirname "$0")/.."
port="$(grep -E '^BRIDGE_PORT=' .env 2>/dev/null | cut -d= -f2)"
port="${port:-8790}"
docker compose ps
echo
echo "Bridge health (http://127.0.0.1:${port}/healthz):"
curl -fsS "http://127.0.0.1:${port}/healthz" || echo "bridge not reachable"
echo
