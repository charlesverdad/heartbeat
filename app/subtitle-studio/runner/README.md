# Subtitle Studio runner

The local computer that does the heavy work for the website's "Recorded video" pages:
fetching the recording, Whisper, the second listen, translation, QA, burning, and saving the
finished video. It polls the website over HTTPS, so it needs no open port. It runs on the church's
media Mac mini (any always-on Apple silicon Mac on a home or office internet line; YouTube refuses cloud IPs).

By default **nothing goes to Google**: recordings are picked up from a folder on this computer (or uploaded
in the browser, or a YouTube link), the finished video **stays in a folder on this computer**, and **this
computer holds no AI key**: translation goes through the website.

## Normal setup: the installer (on the Mac mini)

1. On the website, open **Set up the church computer** (`/video/#/setup`) and choose **Create a runner key**.
   Copy the key: it is shown once.
2. On the Mac mini, download the installer from the same page and double-click `install.command`.
   macOS may say it is from the internet: right-click it, choose **Open**, then **Open** again (once). If it
   says "permission denied", open Terminal and run `bash ~/Downloads/install.command`.
3. It checks the Mac, offers to install Homebrew if missing, installs `python@3.12 ffmpeg yt-dlp deno`
   (asking first), makes `~/.heartbeat-subtitles/venv`, installs mlx-whisper, unpacks the runner, fetches the
   subtitle fonts and the speech models (a few GB, once), asks for the key (typed silently, saved in the login
   keychain through `security -i`, never in a file), asks for the recordings folder (default `~/Movies`) and the
   finished-videos folder (default `~/Movies/Subtitled Sermons`), starts the runner at login and waits for it to
   show online.
4. If macOS asks whether the runner may access your Movies folder, choose **Allow**.

Run the installer again at any time to update (it keeps the key and folders); `--replace-key` asks for a new
key; `--uninstall` removes it (never videos or recordings); `--dry-run` shows what would happen.
The setup page marks a runner older than the minimum version as out of date ("Download the installer
again"). Everything is inside the one downloaded file (the runner bundle is appended and checked against a
SHA-256), so nothing else is downloaded from the website. Logs: `~/Library/Logs/heartbeat-subtitle-runner.log`.

To build the installer yourself: `app/subtitle-studio/scripts/build-runner-bundle.sh` (`deploy.sh` does it).

## Manual setup (developers)

1. **A dedicated Python venv, not nix-shell**, because nix-shell can hang a daemon:

   ```bash
   python3 -m venv ~/.heartbeat-subtitles/venv
   ~/.heartbeat-subtitles/venv/bin/pip install -r app/subtitle-studio/runner/requirements.txt
   ```

2. **Tools:** `brew install ffmpeg yt-dlp deno` (plus `rclone` only for Drive). Then
   `python3 youtube/zh_subs/fetch_fonts.py` for the burn fonts.

3. **A key** from the setup page, stored in the keychain without argv:

   ```bash
   printf 'add-generic-password -U -s heartbeat-subtitle-runner -a church-mini -w %s\n' "<name>.<secret>" | security -i
   ```

   (or `scripts/add-runner.sh <name>`, which registers a runner straight in D1 and the keychain).
   The service name is `heartbeat-subtitle-runner`, the account is the runner name.

4. **Optional Google:** an rclone `gdrive:` remote for a Drive recordings folder or the opt-in Drive copy
   (`.claude/LEARNINGS.md` > Google Drive); `python youtube/captions/yt_captions.py auth` for YouTube tracks.

5. **Start at login:** copy `launchd.plist` to `~/Library/LaunchAgents/`, fix its paths, `launchctl bootstrap gui/$UID <file>`.
   Turn off sleep while on power (or run it under `caffeinate -i`, as the installer does).

For local AI use instead of the Worker, set `SUBS_PROVIDER=azure` (key `heartbeat-subtitles-azure-openai-key`
in the keychain, `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`) or `claude`
(`heartbeat-subtitles-anthropic-key`).

## Configuration (environment, not secret)

| Variable | Default | |
|---|---|---|
| `SUBS_WORKDIR` | `~/Library/Application Support/heartbeat-subtitles` | Job folders. The sweep keeps 30 GB free |
| `SUBS_RECORDINGS` | unset | Where recordings are picked up: a folder on this computer (`~/Movies`, listed on screen 1: video files directly inside it, newest first) or an rclone path of a Drive folder |
| `SUBS_DRIVE_REMOTE` | `gdrive:` | Remote used to fetch a Drive file by id |
| `SUBS_DELIVER_TO` | `local:~/Movies/Subtitled Sermons` | Where finished videos go, comma separated: `local:<folder>` (default; saved atomically, name collisions get `-2`), `r2` (opt-in: also upload to the website, a download link on the done page), an rclone path such as `gdrive:HBC Media/Translated Sermons` (opt-in Drive copy). At most one local folder and one rclone path |
| `SUBS_YOUTUBE_TRACKS` | `1` (the installer sets `0`) | Upload draft caption tracks when the source is a YouTube video (needs `yt_captions.py auth`) |
| `SUBS_PROVIDER` | `worker` | `worker` (the website translates; no key here), `azure` or `claude` (local keys) |
| `SUBS_CANARY_VIDEO` | unset | A public YouTube id fetched daily; a failure logs `CANARY` |
| `SUBS_MIN_FREE_GB` | `30` | Free-disk reserve: below it the runner takes no heavy stage (and the page says the church computer is low on disk) |
| `SUBS_MAX_SOURCE_HOURS` | `4` | Longest recording accepted, for any source |
| `SUBS_YT_MAX_FILESIZE` | `12G` | yt-dlp `--max-filesize` for YouTube sources |
| `SUBS_YT_TIMEOUT_S` | `7200` | Wall-clock limit for one YouTube download |
| `SUBS_SYNC_CHECK` | `1` | Whisper spot-check that cues line up with speech |

## How it behaves

- **Two slots.** One runs a heavy stage at a time (fetch, Whisper, build, burn); the
  other runs translation and delivery. That keeps the GPU to one job, as the skill
  requires.
- **Each stage is a child process.** The daemon renews the job's 90-second lease
  every 30 seconds. If the lease is lost, for example because the Mac slept and
  another runner took the job, the child is killed. The website would refuse its
  writes anyway, because of the epoch.
- **Stages can be re-run.** Outputs that already exist are skipped. Delivery checks
  its receipts, and compares MD5 before copying to Drive again.
- **Local delivery** copies the MP4 to a dot-named temporary file in the output folder, checks its MD5, and
  links it into place without overwriting anything. The Worker gets a receipt (path, size, MD5).
- **R2 delivery** (opt-in) sends the MP4 in 32 MiB parts, each with its MD5 (the Worker verifies it).
  If the runner restarts mid-upload it asks the Worker which parts it already holds and
  sends only the rest. The video is kept on the website until someone deletes it on the
  done page.
- The runner reports what it delivers to (and its folders) in its heartbeat; the page shows
  R2 and Drive as destinations only when they are configured here.
- **Logs:** `<workdir>/<job>/<stage>.log`, plus the daemon's stdout (launchd sends
  it to `~/Library/Logs/heartbeat-subtitle-runner.log`).

## Testing locally

```bash
cd app/subtitle-studio
npx wrangler d1 migrations apply hb-subtitle-studio --local
npx wrangler dev --port 8795 --var DEV_NO_ACCESS:1     # never set DEV_NO_ACCESS in production
# make a key: curl -X POST -H 'Origin: http://localhost:8795' -H 'content-type: application/json' \
#   -d '{"name":"dev"}' http://localhost:8795/video/api/runners     (the token is in the answer)
SUBS_DEV_TOKEN=dev.<token> SUBS_DELIVER_TO=local:/tmp/out SUBS_RECORDINGS=/tmp/rec \
  python3 runner/daemon.py --base http://localhost:8795 --name dev
python3 runner/test_runner.py
```

For translation without paid calls, give `wrangler dev` `--var AZURE_OPENAI_KEY:x --var AZURE_OPENAI_ENDPOINT:http://127.0.0.1:<port>/`
(a loopback http endpoint is allowed for this) and run a fake chat-completions server there. Never point a
local test at the real `gdrive:` folders.
