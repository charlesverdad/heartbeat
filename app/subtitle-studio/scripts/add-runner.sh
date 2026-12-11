#!/usr/bin/env bash
# Register a runner: makes a fresh token, puts it in THIS Mac's keychain, and stores only its
# SHA-256 in D1. The token itself never appears in argv, a file, or the terminal.
#
#   app/subtitle-studio/scripts/add-runner.sh <name> [--local]
#
# Run it on the Mac that will be the runner. Re-running rotates the token. To revoke:
#   npx wrangler d1 execute hb-subtitle-studio --remote --command "UPDATE runners SET revoked=1 WHERE name='<name>'"
set -euo pipefail
cd "$(dirname "$0")/.."
name="${1:?usage: add-runner.sh <name> [--local]}"
[[ "$name" =~ ^[a-z0-9-]{1,40}$ ]] || { echo "name: lowercase letters, digits and dashes" >&2; exit 1; }
where="--remote"; [[ "${2:-}" == "--local" ]] && where="--local"

secret=$(openssl rand -base64 48 | tr -d '\n/+=' | cut -c1-48)
hash=$(printf '%s' "$secret" | shasum -a 256 | cut -d' ' -f1)

# security -i reads its command from stdin, so the token is not in any process's argv.
printf 'add-generic-password -U -s heartbeat-subtitle-runner -a %s -w %s\n' "$name" "$name.$secret" | security -i >/dev/null
unset secret

npx --yes wrangler@4.171.1 d1 execute hb-subtitle-studio "$where" --command \
	"INSERT INTO runners (name, token_hash) VALUES ('$name', '$hash') ON CONFLICT(name) DO UPDATE SET token_hash=excluded.token_hash, revoked=0"
echo "runner '$name' registered; its token is in the keychain as heartbeat-subtitle-runner/$name"
