# Subtitle Studio runner

The local computer that does the heavy work for the website's "Recorded video" pages:
fetching the recording, Whisper, the second listen, translation, QA, burning, and
delivery to Drive and YouTube. It polls the website over HTTPS, so it needs no open
port. It can sit on any always-on Mac with Apple silicon and a home or office internet
line (YouTube refuses cloud IPs; a home line works).

## One-time setup (on the runner Mac)

1. **A dedicated Python venv, not nix-shell**, because nix-shell can hang a daemon:

   ```bash
   python3 -m venv ~/.heartbeat-subtitles-venv
   ~/.heartbeat-subtitles-venv/bin/pip install mlx-whisper opencc-python-reimplemented \
       google-api-python-client google-auth-oauthlib yt-dlp
   ```

   Pin yt-dlp, and upgrade it only after the canary (below) is green on the new version.

2. **Tools:** `brew install ffmpeg rclone`, plus `deno` for yt-dlp's JavaScript challenge.
   Then `python3 youtube/zh_subs/fetch_fonts.py` for the burn fonts.

3. **Google:**
   - rclone's `gdrive:` remote, already set up as in `.claude/LEARNINGS.md` › Google Drive.
   - For YouTube tracks, `python youtube/captions/yt_captions.py auth` (see
     `/sermon-youtube-captions`).
   - The website itself holds no Google tokens.

4. **Register the runner.** This puts its token in this Mac's keychain and only a hash in D1:

   ```bash
   app/subtitle-studio/scripts/add-runner.sh church-mini
   ```

5. **Translation key**, typed into the keychain and never into a file. Pipe it from tofu:

   ```bash
   (cd terraform/live-translate && tofu output -raw openai_key) | {
     IFS= read -r k
     printf 'add-generic-password -U -s heartbeat-subtitles-azure-openai-key -a runner -w %s\n' "$k" | security -i
   }
   ```

   `read` and `printf` are shell builtins, so the key is never in any process's argv.

   For Claude instead, store `heartbeat-subtitles-anthropic-key` the same way and set
   `SUBS_PROVIDER=claude`.

6. **Start at login:** copy `launchd.plist` to
   `~/Library/LaunchAgents/au.com.heartbeatchurch.subtitle-runner.plist`. Fix its paths, then:

   ```bash
   launchctl load -w ~/Library/LaunchAgents/au.com.heartbeatchurch.subtitle-runner.plist
   ```

   Also turn off sleep while on power (System Settings › Energy).

## Configuration (environment, not secret)

| Variable | Default | |
|---|---|---|
| `SUBS_WORKDIR` | `~/Library/Application Support/heartbeat-subtitles` | Job folders. The sweep keeps 30 GB free |
| `SUBS_RECORDINGS` | unset | rclone path of the stream-recordings folder; listed on screen 1 |
| `SUBS_DRIVE_REMOTE` | `gdrive:` | Remote used to fetch a Drive file by id |
| `SUBS_DELIVER_TO` | `gdrive:HBC Media/Translated Sermons` | Where finished videos go |
| `SUBS_YOUTUBE_TRACKS` | `1` | Upload draft caption tracks when the source is a YouTube video |
| `SUBS_PROVIDER` | `azure` | `azure` or `claude` |
| `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT` | | From `terraform/live-translate` outputs |
| `SUBS_CANARY_VIDEO` | unset | A public YouTube id fetched daily; a failure logs `CANARY` |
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
  its receipts and the remote file size before copying again.
- **Logs:** `<workdir>/<job>/<stage>.log`, plus the daemon's stdout (launchd sends
  it to `~/Library/Logs/heartbeat-subtitle-runner.log`).

## Testing locally

```bash
cd app/subtitle-studio
npx wrangler d1 migrations apply hb-subtitle-studio --local
npx wrangler dev --port 8795 --var DEV_NO_ACCESS:1     # never set DEV_NO_ACCESS in production
# register a dev runner with a throwaway token in the local D1, then:
SUBS_DEV_TOKEN=dev.<token> SUBS_DELIVER_TO=/tmp/out python3 runner/daemon.py --base http://localhost:8795 --name dev
python3 runner/test_runner.py
```

Never point a local test at the real `gdrive:` folders: set `SUBS_DELIVER_TO` to a
local path.
