#!/bin/bash
# Lite Skyvern start for Scout: API only, headless Chromium.
#
# The image's own entrypoint (/app/entrypoint-skyvern.sh) also starts Xvfb,
# x11vnc, websockify and the screenshot streaming worker (run_streaming.py,
# which polls the database every second). Agents need none of that, so this
# script keeps only the database migrations, the first-start API key and the
# API. compose.streaming.yml goes back to the original entrypoint.
set -e

echo "Running database migrations..."
alembic upgrade head
alembic check

SKYVERN_CREDENTIALS_FILE="${SKYVERN_CREDENTIALS_FILE:-/app/.skyvern/credentials.toml}"
mkdir -p "$(dirname "$SKYVERN_CREDENTIALS_FILE")"
if [ ! -f "$SKYVERN_CREDENTIALS_FILE" ]; then
    echo "Creating organization and API token..."
    org_output=$(python scripts/create_organization.py Skyvern-Open-Source)
    api_token=$(echo "$org_output" | awk '/token=/{gsub(/.*token='\''|'\''.*/, ""); print}')
    printf '[skyvern]\nconfigs = [\n    {"env" = "local", "host" = "http://skyvern:8000/api/v1", "orgs" = [{name="Skyvern", cred="%s"}]}\n]\n' "$api_token" > "$SKYVERN_CREDENTIALS_FILE"
    echo "$SKYVERN_CREDENTIALS_FILE written."
fi

exec python -m skyvern.forge
