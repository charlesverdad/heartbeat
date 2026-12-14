#!/usr/bin/env bash
# Build the runner bundle and the self-contained installer, ready to be served by the Worker as
# static assets from public/video/runner/ (git-ignored; deploy.sh runs this).
#
#   scripts/build-runner-bundle.sh [--out DIR] [--base URL]
#
# Writes into DIR (default public/video/runner):
#   runner.tar.gz         the runner (runner/*.py) and the youtube/zh_subs modules it imports
#   runner.tar.gz.sha256  its SHA-256
#   VERSION               the runner version, from runner/daemon.py
#   install.command       runner/install.command.in with the version, the site address and the
#                         archive's SHA-256 filled in, and the archive appended as base64 after
#                         the __ARCHIVE__ line. One file, so the download needs no sign-in of its own.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$(cd ../.. && pwd)"
OUT="public/video/runner"
BASE="https://live-translate.heartbeatchurch.com.au"
while [[ $# -gt 0 ]]; do
	case "$1" in
		--out) OUT="$2"; shift 2 ;;
		--base) BASE="$2"; shift 2 ;;
		*) echo "unknown option $1" >&2; exit 2 ;;
	esac
done
BASE="${BASE%/}"

# --base ends up in the installer a person runs: only a plain address is accepted (https://host[:port][/path],
# or http for a loopback dev server), never shell, sed or XML metacharacters.
HOST_PATH='([A-Za-z0-9.-]+)(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?'
if ! { [[ "$BASE" =~ ^https://$HOST_PATH$ ]] || [[ "$BASE" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]{1,5})?(/[A-Za-z0-9._/-]*)?$ ]]; } || [[ "$BASE" == *..* ]]; then
	echo "refusing --base: it must be https://host[:port][/path] (letters, digits, . _ - /), or http://127.0.0.1 or http://localhost for development" >&2
	exit 2
fi
# BASE is written into the installer as a single-quoted shell literal (a quote inside it would be closed and reopened).
shq() { local q="'" s="$1"; s="${s//$q/$q\\$q$q}"; printf "'%s'" "$s"; }
# ... and escaped for the sed replacement that puts it there.
sed_escape() { printf '%s' "$1" | sed -e 's/[\\&|]/\\&/g'; }

VERSION="$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' runner/daemon.py)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "cannot read VERSION from runner/daemon.py" >&2; exit 1; }

# What the runner imports from the repo. check_imports below fails the build if this list drifts.
RUNNER_FILES=(client.py daemon.py stages.py redact.py localfiles.py payload.py activity.py stagecache.py)
ZH_FILES=(service.py asr.py asr_suspects.py filter_song.py sentences.py provider.py bilingual_ass.py
	build_bilingual.py build_srt.py cjk.py fa.py latin.py qa_bilingual.py to_traditional.py fetch_fonts.py
	TRANSLATION_BRIEF.md TRANSLATION_BRIEF_fa.md ASR_RESOLVER_BRIEF.md glossary_zh.json glossary_fa.json asr_vocab.txt)
CAPTION_FILES=(yt_captions.py)

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/app/subtitle-studio/runner" "$STAGE/youtube/zh_subs" "$STAGE/youtube/captions"
for f in "${RUNNER_FILES[@]}"; do cp "runner/$f" "$STAGE/app/subtitle-studio/runner/$f"; done
for f in "${ZH_FILES[@]}"; do cp "$REPO/youtube/zh_subs/$f" "$STAGE/youtube/zh_subs/$f"; done
for f in "${CAPTION_FILES[@]}"; do cp "$REPO/youtube/captions/$f" "$STAGE/youtube/captions/$f"; done
cp runner/requirements.txt "$STAGE/requirements.txt"
printf '%s\n' "$VERSION" > "$STAGE/VERSION"

# Every module the bundled files import from the repo must be in the bundle.
python3 -I - "$STAGE" "$REPO" <<'PY'
import ast, pathlib, sys
stage, repo = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
local = {p.stem for d in ("youtube/zh_subs", "youtube/captions") for p in (repo / d).glob("*.py")}
local |= {p.stem for p in (repo / "app/subtitle-studio/runner").glob("*.py")}
have = {p.stem for p in stage.rglob("*.py")}
bad = []
for f in stage.rglob("*.py"):
    for node in ast.walk(ast.parse(f.read_text(encoding="utf-8"))):
        names = [a.name.split(".")[0] for a in node.names] if isinstance(node, ast.Import) else [node.module.split(".")[0]] if isinstance(node, ast.ImportFrom) and node.module and not node.level else []
        bad += [f"{f.relative_to(stage)} imports {n}" for n in names if n in local and n not in have]
if bad:
    sys.exit("the bundle is missing modules:\n  " + "\n  ".join(sorted(set(bad))))
PY

mkdir -p "$OUT"
rm -f "$OUT/runner.tar.gz" "$OUT/runner.tar.gz.sha256" "$OUT/VERSION" "$OUT/install.command"
# no mac metadata files, no caches, stable order
find "$STAGE" -name '__pycache__' -prune -exec rm -rf {} + 2>/dev/null || true
OUT_ABS="$(cd "$OUT" && pwd)"
COPYFILE_DISABLE=1 tar -czf "$OUT_ABS/runner.tar.gz" -C "$STAGE" .
SHA="$(shasum -a 256 "$OUT/runner.tar.gz" | cut -d' ' -f1)"
printf '%s  runner.tar.gz\n' "$SHA" > "$OUT/runner.tar.gz.sha256"
printf '%s\n' "$VERSION" > "$OUT/VERSION"

sed -e "s|@VERSION@|$VERSION|" -e "s|@BASE_URL@|$(sed_escape "$(shq "$BASE")")|" -e "s|@ARCHIVE_SHA256@|$SHA|" runner/install.command.in > "$OUT/install.command"
base64 < "$OUT/runner.tar.gz" >> "$OUT/install.command"
chmod 755 "$OUT/install.command"
echo "runner $VERSION: $OUT/runner.tar.gz ($SHA), $OUT/install.command"
