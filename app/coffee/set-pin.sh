#!/usr/bin/env bash
# Copy the barista PIN from the macOS keychain into the Pages secret STATION_PIN (production and previews).
# The PIN never touches disk or the terminal.
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"
for env in production preview; do
	security find-generic-password -s heartbeat-coffee-station-pin -w | npx --yes wrangler@4.171.0 pages secret put STATION_PIN --project-name hb-coffee --env "$env"
done
