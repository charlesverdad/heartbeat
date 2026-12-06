#!/usr/bin/env bash
# Build and upload Hebrews to Cloudflare Pages by hand. CI does the same on pushes to main
# (.github/workflows/coffee.yml). The Pages project and domain belong to terraform/coffee.
#
#   app/coffee/deploy.sh            # production (main)
#   app/coffee/deploy.sh my-branch  # a preview at <branch>.hb-coffee.pages.dev
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"
BRANCH=${1:-main}
npm test
node build.mjs
npx --yes wrangler@4.171.0 pages deploy dist --project-name=hb-coffee --branch="$BRANCH" --commit-dirty=true
