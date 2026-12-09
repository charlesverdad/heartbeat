#!/usr/bin/env bash
# Local dev server on :8794 with Access bypassed. The Azure keys come from direnv (.envrc reads them from the keychain),
# never from disk and never on a command line, where any process could read them with `ps`.
set -euo pipefail
cd "$(dirname "$0")"
for k in AZURE_SPEECH_KEY AZURE_OPENAI_KEY AZURE_OPENAI_ENDPOINT; do
	if [ -z "${!k:-}" ]; then
		echo "$k is not set. Copy the keys into the keychain once (README, Local development), then: direnv allow" >&2
		exit 1
	fi
done
node build.mjs
# A clean environment: CLOUDFLARE_INCLUDE_PROCESS_ENV hands every variable to the Worker, so keep only these.
# (Unset the rest here rather than `env -i NAME=value`, which would put the keys on the command line.)
for v in $(compgen -e); do
	case "$v" in PATH | HOME | TERM | USER | TMPDIR | AZURE_SPEECH_KEY | AZURE_OPENAI_KEY | AZURE_OPENAI_ENDPOINT) ;; *) unset "$v" 2>/dev/null || true ;; esac
done
export CLOUDFLARE_INCLUDE_PROCESS_ENV=true
exec npx wrangler dev --port 8794 --var DEV_NO_ACCESS:1 "$@"
