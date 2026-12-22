#!/usr/bin/env bash
# Creates .env and skyvern.env from the examples (never overwrites them),
# fills the random tokens and creates the data folders. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."

random() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  sed -i "s/^SCOUT_BROWSER_TOKEN=$/SCOUT_BROWSER_TOKEN=$(random)/" .env
  sed -i "s/^SKYVERN_VAULT_TOKEN=$/SKYVERN_VAULT_TOKEN=$(random)/" .env
  sed -i "s/^SKYVERN_DB_PASSWORD=$/SKYVERN_DB_PASSWORD=$(random)/" .env
  echo "Created .env with new tokens. Fill SCOUT_HQ_URL and SCOUT_DEVICE_TOKEN (or set VAULT_PROVIDER)."
else
  echo ".env exists, left as is."
fi

if [ ! -f skyvern.env ]; then
  cp skyvern.env.example skyvern.env
  chmod 600 skyvern.env
  echo "Created skyvern.env. Fill one LLM provider key."
else
  echo "skyvern.env exists, left as is."
fi

mkdir -p data/postgres data/bridge data/skyvern/{artifacts,videos,har,log,downloads,browser_sessions,config}
echo "Data folders ready under ./data."
echo "Next: docker compose up -d --build   then   ./scripts/status.sh"
