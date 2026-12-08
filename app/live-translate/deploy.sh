#!/usr/bin/env bash
# Build and deploy the live translation Worker. Infrastructure (Azure Speech, the custom domain,
# the Access application) belongs to terraform/live-translate; this reads its outputs.
#
# Secrets never pass through the terminal: the Azure key goes straight from `tofu output`
# into `wrangler secret put` on a pipe.
#
#   app/live-translate/deploy.sh            # deploy code + vars
#   app/live-translate/deploy.sh --secret   # also (re)set AZURE_SPEECH_KEY and AZURE_OPENAI_KEY from tofu
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"
# Plain `tofu output` (not bin/tf): the wrapper logs to stdout, which would end up in the secret.
# Needs `bin/tf -f prod init` to have been run once in terraform/live-translate.
tfout() { (cd ../../terraform/live-translate && tofu output -raw "$1"); }

ACCESS_AUD=$(tfout access_aud)
REGION=$(tfout speech_region)
OAI_ENDPOINT=$(tfout openai_endpoint)
TEAM=heartbeatchurch.cloudflareaccess.com

npm test
node build.mjs
npx --yes wrangler@4.171.1 deploy \
	--var "ACCESS_TEAM_DOMAIN:$TEAM" \
	--var "ACCESS_AUD:$ACCESS_AUD" \
	--var "AZURE_SPEECH_REGION:$REGION" \
	--var "AZURE_OPENAI_ENDPOINT:$OAI_ENDPOINT"

if [[ "${1:-}" == "--secret" ]]; then
	tfout speech_key | npx --yes wrangler@4.171.1 secret put AZURE_SPEECH_KEY
	tfout openai_key | npx --yes wrangler@4.171.1 secret put AZURE_OPENAI_KEY
fi
