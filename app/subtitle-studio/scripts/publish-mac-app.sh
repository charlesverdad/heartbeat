#!/usr/bin/env bash
# Upload dist/Subtitle Studio.dmg (scripts/build-mac-app.sh) to R2, where the setup page's
# "Download Subtitle Studio" button serves it from (/video/runner/SubtitleStudio.dmg, behind Access).
# It is too big for the Worker's static assets (25 MiB a file) and for one `wrangler r2 object put`
# (about 300 MB), so it goes up in 200 MB parts (app/SubtitleStudio.dmg.part000, 001, …) that the
# Worker streams back as one file. Run after a build; it changes production.
#
#   scripts/publish-mac-app.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"
DMG="dist/Subtitle Studio.dmg"
[[ -f "$DMG" ]] || { echo "no $DMG: run scripts/build-mac-app.sh first" >&2; exit 1; }
hdiutil verify -quiet "$DMG"
W="npx --yes wrangler@4.171.1"
PARTS="$(mktemp -d)"
trap 'rm -rf "$PARTS"' EXIT
split -b 200m -a 3 -d "$DMG" "$PARTS/part" 2>/dev/null || split -b 200m -a 3 "$DMG" "$PARTS/part"
n=0
for f in "$PARTS"/part*; do
	key="app/SubtitleStudio.dmg.part$(printf '%03d' "$n")"
	$W r2 object put "hb-subtitle-studio/$key" --remote --file "$f" --content-type application/octet-stream
	n=$((n + 1))
done
# Parts left over from a bigger earlier build would be served after this one's: remove them.
for i in $(seq "$n" 9); do
	$W r2 object delete "hb-subtitle-studio/app/SubtitleStudio.dmg.part$(printf '%03d' "$i")" --remote >/dev/null 2>&1 || true
done
# The version goes into the download's filename ("Subtitle Studio 0.5.1.dmg") and the setup page's button.
# Read from the runner, the same place build-mac-app.sh takes it from.
VERSION="$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' runner/daemon.py)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "cannot read VERSION from runner/daemon.py" >&2; exit 1; }
printf '%s\n' "$VERSION" > "$PARTS/version"
$W r2 object put "hb-subtitle-studio/app/SubtitleStudio.version" --remote --file "$PARTS/version" --content-type text/plain
echo "published $VERSION in $n parts, $(shasum -a 256 "$DMG" | cut -d' ' -f1)"
