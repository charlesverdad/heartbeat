#!/usr/bin/env bash
# Build "Subtitle Studio.app" (a menu-bar app that runs the subtitle runner) and put it in a .dmg.
#
#   scripts/build-mac-app.sh [--base URL]
#
# Writes dist/Subtitle Studio.app and dist/Subtitle Studio.dmg (git-ignored). Downloads are cached in
# dist/cache and checked against pinned SHA-256 sums. Needs Xcode's Swift (not a developer account:
# the app is signed ad hoc, so the first open goes through System Settings › Privacy & Security ›
# Open Anyway). Apple silicon only, as the runner is.
#
# Inside the app (Contents/Resources):
#   python/   python-build-standalone (relocatable CPython) with yt-dlp, opencc and mlx-whisper installed
#             (the Whisper models are not in the app: the runner fetches them on first use)
#   bin/      ffmpeg, ffprobe (static arm64, with libass), deno (yt-dlp's JavaScript), yt-dlp (a wrapper)
#   app/      the runner bundle (scripts/build-runner-bundle.sh) and the burn fonts
# Decided by Opus-5.5 (DESIGN.md "The Mac app"). To update a pinned tool: change its URL and SHA-256 here.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$(cd ../.. && pwd)"
BASE="https://live-translate.heartbeatchurch.com.au"
while [[ $# -gt 0 ]]; do
	case "$1" in
		--base) BASE="$2"; shift 2 ;;
		*) echo "unknown option $1" >&2; exit 2 ;;
	esac
done
BASE="${BASE%/}"

PY_VER=3.13.18
PY_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261211/cpython-${PY_VER}+20261211-aarch64-apple-darwin-install_only_stripped.tar.gz"
PY_SHA=20f92cc152f5aa46ea47acace237833feb7c1b2a538e7845cca186aa69f99041
FFMPEG_URL="https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffmpeg.zip"
FFMPEG_SHA=1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1
FFPROBE_URL="https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1/ffprobe.zip"
FFPROBE_SHA=6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd
DENO_URL="https://github.com/denoland/deno/releases/download/v2.9.9/deno-aarch64-apple-darwin.zip"
DENO_SHA=09a92f9c78ae8f6215631156dd5585f038aa81f9e20d185d6f8a7dcfe925e17f
YTDLP_VER=2026.12.12
OPENCC_VER=0.1.7
MLX_WHISPER_VER=0.4.3   # Whisper on this Mac, the default (decided by Charles 2026-12-13); models download on first use

[[ "$(uname -s)" == Darwin ]] || { echo "build the Mac app on a Mac" >&2; exit 1; }
# A nix shell sets DEVELOPER_DIR to its own old SDK: use Xcode unless XCODE_DEVELOPER_DIR says otherwise.
export DEVELOPER_DIR="${XCODE_DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
# Xcode's own SDK, whatever a nix shell or other toolchain put in the environment.
unset SDKROOT MACOSX_DEPLOYMENT_TARGET
SDK="$DEVELOPER_DIR/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
SWIFTC="$DEVELOPER_DIR/Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc"
[[ -d "$SDK" && -x "$SWIFTC" ]] || { echo "Swift not found: install Xcode (or set XCODE_DEVELOPER_DIR)" >&2; exit 1; }

VERSION="$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' runner/daemon.py)"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "cannot read VERSION from runner/daemon.py" >&2; exit 1; }

DIST="$PWD/dist"
CACHE="$DIST/cache"
APP="$DIST/Subtitle Studio.app"
DMG="$DIST/Subtitle Studio.dmg"
mkdir -p "$CACHE"

fetch() { # url sha256 -> prints the cached file's path
	local url="$1" sha="$2" f="$CACHE/$(basename "$1")"
	if [[ ! -f "$f" ]] || [[ "$(shasum -a 256 "$f" | cut -d' ' -f1)" != "$sha" ]]; then
		echo "downloading $url" >&2
		curl -fsSL --retry 3 -o "$f.part" "$url"
		mv "$f.part" "$f"
	fi
	[[ "$(shasum -a 256 "$f" | cut -d' ' -f1)" == "$sha" ]] || { echo "checksum mismatch for $url" >&2; rm -f "$f"; exit 1; }
	printf '%s' "$f"
}

PY_TGZ="$(fetch "$PY_URL" "$PY_SHA")"
FFMPEG_ZIP="$(fetch "$FFMPEG_URL" "$FFMPEG_SHA")"
FFPROBE_ZIP="$(fetch "$FFPROBE_URL" "$FFPROBE_SHA")"
DENO_ZIP="$(fetch "$DENO_URL" "$DENO_SHA")"

rm -rf "$APP" "$DMG"
C="$APP/Contents"
R="$C/Resources"
mkdir -p "$C/MacOS" "$R/bin" "$R/app"

# Python, then what the runner imports from PyPI (pinned). certifi gives yt-dlp and urllib a CA bundle.
tar -xzf "$PY_TGZ" -C "$R"   # -> Resources/python
PY="$R/python/bin/python3"
"$PY" -I -m pip install --quiet --no-cache-dir --disable-pip-version-check --no-warn-script-location \
	"yt-dlp[default]==$YTDLP_VER" "opencc-python-reimplemented==$OPENCC_VER" "mlx-whisper==$MLX_WHISPER_VER" certifi
# mlx-whisper lists torch, but only its model converter (torch_whisper.py) uses it: 630 MB the runner never loads.
"$PY" -I -m pip uninstall --quiet -y torch sympy mpmath networkx
"$PY" -I -c "import mlx_whisper, mlx_whisper.transcribe, mlx_whisper.timing, mlx_whisper.audio, huggingface_hub, yt_dlp, opencc"
rm -rf "$R/python/share" "$R/python/lib/python3.13/test" "$R/python/lib/python3.13/idlelib" "$R/python/lib/python3.13/tkinter" "$R/python/lib/tcl"* "$R/python/lib/tk"*

# Tools. pip's console scripts hold this build machine's path, so yt-dlp gets a wrapper of its own.
TMPX="$(mktemp -d)"
trap 'rm -rf "$TMPX"' EXIT
for z in "$FFMPEG_ZIP" "$FFPROBE_ZIP" "$DENO_ZIP"; do ditto -x -k "$z" "$TMPX"; done
install -m 755 "$TMPX/ffmpeg" "$TMPX/ffprobe" "$TMPX/deno" "$R/bin/"
cat > "$R/bin/yt-dlp" <<'SH'
#!/bin/sh
here="$(cd "$(dirname "$0")" && pwd)"
exec "$here/../python/bin/python3" -m yt_dlp "$@"
SH
chmod 755 "$R/bin/yt-dlp"
"$R/bin/ffmpeg" -hide_banner -filters 2>/dev/null | grep -q " ass " || { echo "this ffmpeg has no libass (the burn needs it)" >&2; exit 1; }

# The runner, exactly as the old installer ships it (its build checks every import is bundled).
scripts/build-runner-bundle.sh --out "$TMPX/bundle" --base "$BASE" >/dev/null
tar -xzf "$TMPX/bundle/runner.tar.gz" -C "$R/app"
FONTS="$REPO/youtube/zh_subs/fonts"
if [[ ! -d "$FONTS" ]] || [[ -z "$(ls -A "$FONTS" 2>/dev/null)" ]]; then python3 "$REPO/youtube/zh_subs/fetch_fonts.py"; fi
mkdir -p "$R/app/youtube/zh_subs/fonts"
cp "$FONTS"/* "$R/app/youtube/zh_subs/fonts/"
# Compile once now: the signed bundle must not be written to at run time (PYTHONDONTWRITEBYTECODE).
"$PY" -I -m compileall -q -j 0 "$R/python/lib" "$R/app" >/dev/null || true

# The menu-bar app itself.
"$SWIFTC" -sdk "$SDK" -O -swift-version 5 -target arm64-apple-macos13.0 macapp/main.swift -o "$C/MacOS/SubtitleStudio" 2> >(grep -v "unhandled Platform key" >&2)

sed -e "s|@VERSION@|$VERSION|g" -e "s|@BASE@|$BASE|g" macapp/Info.plist.in > "$C/Info.plist"
plutil -lint "$C/Info.plist" >/dev/null

# Ad-hoc signature (the church has no Apple developer account): every Mach-O inside, then the app.
xattr -cr "$APP"
find "$R" -type f \( -perm -u+x -o -name '*.so' -o -name '*.dylib' \) -print0 |
	while IFS= read -r -d '' f; do
		if file -b "$f" | grep -q "Mach-O"; then codesign --force --sign - --timestamp=none "$f" 2>/dev/null; fi
	done
codesign --force --sign - --timestamp=none "$APP" 2>/dev/null
codesign --verify --strict "$APP"

# The disk image: the app and a link to Applications, to drag onto.
STAGE="$TMPX/dmg"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/Subtitle Studio.app"
ln -s /Applications "$STAGE/Applications"
hdiutil create -quiet -volname "Subtitle Studio" -srcfolder "$STAGE" -fs HFS+ -format UDZO -ov "$DMG"
echo "Subtitle Studio $VERSION: $DMG ($(du -h "$DMG" | cut -f1)), sha256 $(shasum -a 256 "$DMG" | cut -d' ' -f1)"
