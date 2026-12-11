#!/usr/bin/env bash
# Build and deploy Subtitle Studio (/video on the live-translation host).
# Infrastructure (D1, R2, Access) belongs to terraform/subtitle-studio; this reads its outputs.
# No secrets are involved: runner tokens are registered with scripts/add-runner.sh.
#
#   app/subtitle-studio/deploy.sh            # tests, D1 migrations, deploy
#   app/subtitle-studio/deploy.sh --force    # also on a Sunday (Sydney time)
#
# Needs `bin/tf -f prod init` to have been run once in terraform/subtitle-studio.
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"

# Sunday is service day: live captions run on the same host. Don't deploy into a service.
if [[ "$(TZ=Australia/Sydney date +%u)" == "7" && "${1:-}" != "--force" ]]; then
	echo "It's Sunday in Sydney: not deploying during service day. Pass --force if you're sure." >&2
	exit 1
fi

# The sign-in bypass is for local `wrangler dev --var` only; it must never be in a deployed config.
if grep -q "DEV_NO_ACCESS" wrangler.jsonc; then
	echo "wrangler.jsonc mentions DEV_NO_ACCESS: remove it before deploying (it switches off sign-in)." >&2
	exit 1
fi

tfout() { (cd ../../terraform/subtitle-studio && tofu output -raw "$1"); }
D1_ID=$(tfout d1_database_id)
ACCESS_AUD=$(tfout access_aud)
TEAM=heartbeatchurch.cloudflareaccess.com

npm test
python3 runner/test_runner.py

# wrangler.jsonc keeps a placeholder D1 id; the deploy config gets the real one.
trap "rm -f wrangler.deploy.jsonc" EXIT
sed "s/00000000-0000-0000-0000-000000000000/$D1_ID/" wrangler.jsonc > wrangler.deploy.jsonc
W="npx --yes wrangler@4.171.1"
$W d1 migrations apply hb-subtitle-studio --remote -c wrangler.deploy.jsonc
$W deploy -c wrangler.deploy.jsonc \
	--var "ACCESS_TEAM_DOMAIN:$TEAM" \
	--var "ACCESS_AUD:$ACCESS_AUD"
