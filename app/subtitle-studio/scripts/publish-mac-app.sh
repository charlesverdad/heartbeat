#!/usr/bin/env bash
# Upload dist/Subtitle Studio.dmg (scripts/build-mac-app.sh) to R2, where the setup page's
# "Download Subtitle Studio" button serves it from (/video/runner/SubtitleStudio.dmg, behind Access).
# It is too big for the Worker's static assets (25 MiB a file). Run after a build; it changes production.
#
#   scripts/publish-mac-app.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"
DMG="dist/Subtitle Studio.dmg"
[[ -f "$DMG" ]] || { echo "no $DMG: run scripts/build-mac-app.sh first" >&2; exit 1; }
hdiutil verify -quiet "$DMG"
npx --yes wrangler@4.171.1 r2 object put "hb-subtitle-studio/app/SubtitleStudio.dmg" --remote \
	--file "$DMG" --content-type application/x-apple-diskimage
echo "published $(shasum -a 256 "$DMG" | cut -d' ' -f1)"
