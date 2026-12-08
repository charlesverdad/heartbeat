#!/usr/bin/env bash
# Local dev server on :8794 with Access bypassed. The Azure keys go from `tofu output` straight into
# wrangler's environment (never onto disk; no .dev.vars).
set -euo pipefail
cd "$(dirname "$0")"
tfout() { (cd ../../terraform/live-translate && tofu output -raw "$1"); }
AZURE_SPEECH_KEY=$(tfout speech_key)
AZURE_OPENAI_KEY=$(tfout openai_key)
AZURE_OPENAI_ENDPOINT=$(tfout openai_endpoint)
node build.mjs
# A clean environment: CLOUDFLARE_INCLUDE_PROCESS_ENV hands every variable to the Worker, so pass only these.
exec env -i PATH="$PATH" HOME="$HOME" TERM="${TERM:-dumb}" CLOUDFLARE_INCLUDE_PROCESS_ENV=true \
	AZURE_SPEECH_KEY="$AZURE_SPEECH_KEY" AZURE_OPENAI_KEY="$AZURE_OPENAI_KEY" AZURE_OPENAI_ENDPOINT="$AZURE_OPENAI_ENDPOINT" \
	npx wrangler dev --port 8794 --var DEV_NO_ACCESS:1 "$@"
