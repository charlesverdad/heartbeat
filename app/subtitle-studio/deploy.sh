#!/usr/bin/env bash
# Build and deploy Subtitle Studio (/video on the live-translate host).
# Infrastructure (D1, R2, Access) belongs to terraform/subtitle-studio; this reads its outputs.
# Runner keys are made on the website (/video/#/setup); no runner secret is involved here.
#
#   app/subtitle-studio/deploy.sh            # tests, runner bundle, D1 migrations, deploy
#   app/subtitle-studio/deploy.sh --force    # also on a Sunday (Sydney time)
#   app/subtitle-studio/deploy.sh --secret   # also set the Worker's Azure keys (AZURE_OPENAI_KEY, AZURE_SPEECH_KEY)
#
# --secret pipes `tofu output -raw openai_key` (terraform/live-translate; plain tofu, not bin/tf,
# which logs to stdout) straight into `wrangler secret put`. The key is never echoed, never in
# argv, never in a file. Only needed the first time and after the key is rotated.
#
# Needs `bin/tf -f prod init` to have been run once in terraform/subtitle-studio (and, for
# --secret, terraform/live-translate).
set -euo pipefail
cd "$(dirname "$0")"
: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set: load direnv (it reads the keychain item heartbeat-cloudflare-api-token)}"

FORCE=0
SECRET=0
for a in "$@"; do
	case "$a" in
		--force) FORCE=1 ;;
		--secret) SECRET=1 ;;
		*) echo "unknown option: $a" >&2; exit 2 ;;
	esac
done

# Sunday is service day: live captions run on the same host. Don't deploy into a service.
if [[ "$(TZ=Australia/Sydney date +%u)" == "7" && "$FORCE" != "1" ]]; then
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
(cd ../../youtube/zh_subs && python3 test_pipeline.py)

# The installer and the runner bundle are built here and served from public/video/runner/
# (git-ignored). The installer embeds the bundle, so nothing else has to be downloaded.
scripts/build-runner-bundle.sh

# wrangler.jsonc keeps a placeholder D1 id; the deploy config gets the real one.
trap "rm -f wrangler.deploy.jsonc" EXIT
sed "s/00000000-0000-0000-0000-000000000000/$D1_ID/" wrangler.jsonc > wrangler.deploy.jsonc
W="npx --yes wrangler@4.171.1"
VARS=(--var "ACCESS_TEAM_DOMAIN:$TEAM" --var "ACCESS_AUD:$ACCESS_AUD")

if [[ "$SECRET" == "1" ]]; then
	# The endpoint is not secret; it comes from the same terraform outputs as the key.
	OAI_ENDPOINT=$(cd ../../terraform/live-translate && tofu output -raw openai_endpoint)
	VARS+=(--var "AZURE_OPENAI_ENDPOINT:$OAI_ENDPOINT")
fi

$W d1 migrations apply hb-subtitle-studio --remote -c wrangler.deploy.jsonc
$W deploy -c wrangler.deploy.jsonc "${VARS[@]}"

if [[ "$SECRET" == "1" ]]; then
	# stdout of tofu goes straight into wrangler's stdin: the key is in no variable and no argv.
	(cd ../../terraform/live-translate && tofu output -raw openai_key) | $W secret put AZURE_OPENAI_KEY -c wrangler.deploy.jsonc
	echo "AZURE_OPENAI_KEY set on the Worker."
	# The Speech key for transcription through the Worker (the Mac app's default), the same way.
	(cd ../../terraform/live-translate && tofu output -raw speech_key) | $W secret put AZURE_SPEECH_KEY -c wrangler.deploy.jsonc
	echo "AZURE_SPEECH_KEY set on the Worker."
fi
