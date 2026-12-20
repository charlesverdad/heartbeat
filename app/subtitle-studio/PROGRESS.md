# Subtitle Studio progress (for the keep-alive / next session)

- [x] Design v1, reviewed by gpt-6-astra (Codex) and GLM-5.4; v2 written (DESIGN.md)
- [~] 0 Eval (youtube/zh_subs/eval_provider.py; outputs kept out of the repo). 240 lines/lang from two past
      sermons vs shipped subtitles (Claude Opus + human touch-ups); blind A/B judged by gpt-6-astra:
      fa: shipped better 140, gpt-5.4-mini better 44, tie 56 · zh: shipped 134, model 47, tie 59.
      Meaning slips or worse: model ~15% of lines (wrong meaning ~4%) vs shipped ~5-7% (~0%).
      gpt-4.1-mini unusable for fa (garbled, empty windows). Cost gpt-5.4-mini ≈ $0.07 / 240 lines / lang.
      Found + fixed a line-shift failure (en_head check, 3b19dc1). Verdict (Opus 5.5): gpt-5.4-mini is
      draft quality — fine to ship only through the human check; try a stronger model (Claude, or a full
      gpt-5.x Azure deployment) before calling the default settled.
      2026-12-11 eval3 (same 240 lines; Charles OK'd new deployments, f4dc3f3): Codex judge (shipped / model / tie)
      fa astra 29/70/141, sol 62/62/116 · zh astra 23/105/112, sol 37/82/121. Second judge GLM-5.2 (partial
      coverage) still favours shipped in every cell (fa astra 103/28/69, zh astra 76/65/49). Wrong meaning:
      astra ~1% fa, 0% zh (Codex). Cost per 600-line sermon, both langs: astra ≈ $3.40 (list price unconfirmed,
      maybe half), sol ≈ $1.00, 5.4-mini ≈ $0.36. DECIDED (Opus 5.5): default gpt-6.2-astra, sol as cheap
      fallback; human check stays. Codex shares astra's family, so its astra numbers may flatter it.
- [x] 1a service.py stage library, stable sentence ids, duration/loudness checks
- [x] 1b language-agnostic cue builder (fa / zh-Hant / both), outputs byte-identical
- [x] 1c --style JSON for bilingual_ass.py
- [x] 1d resolver via provider.py
- [x] 1e burn A/B: 5 min of a real 1080p sermon (162 fa+zh cues), SSIM against an x264 crf 10 reference:
      x264 crf18 medium 22 s / 63 MB / 0.9982 · VideoToolbox 8 Mb/s 34 s / 117 MB / 0.9975 ·
      VideoToolbox q65 19 s / 85 MB / 0.9960 → x264 stays; a 100-min sermon burns in ~7.5 min
- [x] 2 Worker /video (D1, R2, job/edit/runner API, epochs, Access)
- [x] 3 Runner daemon (lease, stages, preflight, canary, launchd, failure tests)
- [x] 4 UI (public/video, vanilla JS modules, no build; details below)
- [x] 5 Delivery via rclone + yt_captions.py with receipts
- [~] 6 Infra written and `tofu validate`d (terraform/subtitle-studio, deploy.sh); NOT applied — no prod apply/deploy without the user
- [ ] 7 Acceptance run on a full recording

## Notes
- 2026-12-11 local E2E passed (wrangler dev :8795 + daemon, synthetic `say` sermon, upload source,
  Azure gpt-5.4-mini): fetch → ASR → resolver → English edits → fa+zh → QA (sync 100%) → render → deliver
  to a local folder → restyle delivered as -r3. Bugs found and fixed: claim before first heartbeat (426),
  restyle reused the revision (delivery would have been skipped).
- Not yet exercised live: Drive source via rclone copyid, YouTube source, YouTube draft tracks, publish.
- 2026-12-11 code reviews (GLM-5.4 adversarial, gpt-6-astra): no P0; ~15 P1/P2 fixed in 8cb88b9
  (atomic edit/Send, epoch fence in every write, fenced artifact reads, upload validation/abort,
  Drive name ownership, stage affinity, render-QA → check, sweep only delivered jobs, stale-stage
  kill, MD5 delivery, straddling sentences kept). Re-ran the local E2E on the new contract: pass,
  usage reported; wiped the runner's job folder then restyled → re-fetched from R2, re-burned, delivered -r1.
- Still open: UI (design canvas unchanged since version 1796910819-eea3; Video-Deliver board not drawn),
  provider eval, burn A/B timing. (The per-job spend cap and job rate limit are done: see Security review.)

## R2 delivery (2026-12-11, Sonnet-5.5)
The user finds giving the runner Drive access too sensitive, so the burned MP4 now goes to the service's own R2
bucket and the done page offers "Download video" behind the Access sign-in. Drive is an opt-in.
- Runner: `SUBS_DELIVER_TO` defaults to `r2` (upload through the Worker with the runner token; no R2 credentials);
  an rclone path is the Drive opt-in; `r2,<path>` does both. Runner VERSION 0.2.0 (MIN_RUNNER_VERSION 0.2.0 in
  wrangler.jsonc: take effect at the next deploy; update the runner first). Heartbeat reports `delivers`.
- Worker: `src/delivery.mjs`. `POST /video` (start/resume), `PUT /video/parts/:n` (32 MiB, per-part MD5 checked),
  `POST /video/complete`; key `jobs/:id/out/<name>-r<rev>.mp4`; receipt in `deliveries` (kind `r2`, size, md5).
  Migration `0003_r2_delivery.sql`: deliveries.size/md5, runners.delivers, video_uploads, video_parts.
  Page: `GET /jobs/:id` adds `delivers` and `video`; `DELETE /jobs/:id/video`; artifact serves a/b, a-, -N ranges
  (416 past the end) and `Content-Disposition: attachment` for `out/`. Terraform: one extra lifecycle rule aborting
  stale multiparts under `jobs/` (validated, NOT applied).
- UI: Check and send shows "Download from this page" (default) and Google Drive (on only if an online runner reports
  it; not a switch); done screen has Download video, size, Delete video.
- Decisions D1-D3 in DESIGN.md (decided by Sonnet-5.5): R2 default; keep until deleted; 32 MiB buffered parts.
- Tests: Worker `test/delivery.test.mjs` (10), runner `R2Delivery` (10). Local E2E against real workerd
  (wrangler dev :8795, 80 MB synthetic file, 3 parts): crash after part 1, resume sent only parts 2-3, download MD5
  equal, ranges 206/416 ok. The page itself was not clicked through (the JS passes `node --check`).
- Not done: a real runner run (render then deliver) end to end with the default; it needs the model key. The
  deployed runner's plist still says the Drive path until someone edits it.

## Step 4: UI (2026-12-11, built by Sonnet-5.5 from boards Video-Pick/English/Look/Deliver)
Files: `public/video/` index.html, style.css, main.js (hash router, step bar, polling), pick.js, upload.js, video.js
(progress + sermon span), english.js, look.js (style editor, reused for restyle), send.js, player.js, api.js, ui.js.
Fonts and logo are copied from live-translate (the Worker is separate, so assets must live here). No CDN, no inline
scripts, no inline style attributes (CSSOM only), so a strict CSP would work; the Worker sets none today.
- Pick: Drive newest / another / upload (multipart, progress, cancel = DELETE) / YouTube link; runner on/off; recent jobs
  list with Continue. Span picker + Play at each end (audio-32k.m4a, 15 s) shows when the job reaches `english`.
- English: click-to-edit with base_hash, conflicts shown inline, Needs a look (resolver `suggest`/`words`/`options`),
  "Change it everywhere" (diff of the suggestion, or Find + replace row) via /replace with remember, play a line,
  No subtitle / Add subtitle (kind), checked-to bar.
- Languages and style: fa/zh toggles, size/where/behind/colour, presets, live CSS preview over frames/NN.jpg.
- Check and send: timeline, worth-a-second-look table from data.qa + sentences (fa/zh inline edit with en_hash),
  every-line toggle, test clip + contact sheets, destinations, Send; progress; done (Drive path, tracks, publish, restyle).
Decided by Sonnet-5.5:
- No "Our watch page" option (DESIGN S4). Drive is always on (shown checked, locked). The YouTube tracks row is
  information, not a choice: the runner uploads draft tracks whenever source_kind is youtube and ignores
  `data.publish_tracks`, so a checkbox would lie. If a per-job opt-out is wanted, the runner should read it.
- "Save as house style", "Keep as it is" (dismissed suggestions), the fixed-everywhere list and "checked to" are kept
  in localStorage (per browser); no API exists.
- .srt is built in the browser from sentences + translations (one cue per line, times relative to the sermon start);
  the runner stores no .srt artifact and the Worker serves none.
- Times in steps 2 and 4 are relative to the sermon start (match the burned video); step 1 uses recording time.
- Step 2 is the default for an `english` job once the span was confirmed in this browser; otherwise step 1.
- API.md said `publish?`; the Worker reads `publish_tracks`. Docs fixed, not code.
Omitted vs boards (no backend): "Ready by about" estimate, emailed links, changing the Drive folder, Church word /
Bible verse reasons in the check table (only QA reasons and Unsure), a real video player at the span ends (only
frames + audio exist), Vazirmatn/Noto Sans TC webfonts in the preview (system stack instead).
The Drive "link" is a path (runner reports `gdrive:folder/file`), shown with a Copy button.
Verified locally (wrangler dev :8795, seeded D1/R2 in a scratch dir): all screens at 1440 and 820 wide, upload,
edit conflict, replace, publish, retry display. Not exercised: a real runner end to end with this UI.

## Security review fixes (2026-12-11, Sonnet-5.5; reviews by GLM-5.2 and gpt-6-astra)
Fixed before the first production deploy; details and the limit table are in DESIGN.md "Security review".
- Worker: job and storage limits in the creating INSERT (`src/limits.mjs`), per-job token budget
  (`jobs.tokens_used`, `POST /runner/jobs/:id/usage`), idle expiry on heartbeat, runner root routing,
  JWKS refresh coalescing and throttling, DEV_NO_ACCESS guard. Migration `0005_limits.sql` (apply
  before deploying the Worker; it is additive). Worker vars in `wrangler.jsonc`.
- Runner VERSION 0.3.0, MIN_RUNNER_VERSION 0.3.0 (new `/usage` and `/expired` endpoints, `low_disk` in the
  heartbeat): update and restart the runner first, then deploy. Disk reserve, YouTube bounds, 4 h source cap, expired-folder
  cleanup, token guard, `runner/redact.py`, keychain writes on stdin.
- UI: 429 `job_limit` / `storage_limit` messages, "low on disk" notes, "expired" card.
- Tests: Worker `test/limits.test.mjs`, runner tests in `runner/test_runner.py`, `youtube/zh_subs/test_pipeline.py`.
- To store the YouTube OAuth client from now on: `python3 youtube/captions/yt_captions.py store-client <client_secret.json>`.
- After deploy, check by hand: `curl -i https://live-translate.heartbeatchurch.com.au/video/api/runner` (expect 401
  "runner token", not an Access page) and a page route without credentials.

## Local output, runner keys and the installer (2026-12-11, Sonnet-5.5; decisions by Charles)

Charles decided: no Drive and no R2 by default, the finished video stays on the church Mac mini, recordings
come from a local folder, and everything the Mac mini needs is downloadable from the website.

Done (runner 0.4.0, `MIN_RUNNER_VERSION` 0.4.0):
- [x] Local delivery (`local:<folder>`, default `~/Movies/Subtitled Sermons`): temp name, MD5, atomic link,
      suffix on collision, `kind:'local'` receipt (path, size, md5). R2 and rclone are opt-ins.
- [x] Local recordings folder (`SUBS_RECORDINGS`), listed by opaque id with size, mtime, duration; path-safe;
      job source kind `local`. Pages: "Saved on the church computer", the local folder as the default
      destination on step 4, "recordings on the church computer" on step 1.
- [x] Translation through the Worker (`/llm`, `WorkerProvider`, Worker-side whitelist, caps and budget);
      the Mac mini holds no AI key. `deploy.sh --secret` sets `AZURE_OPENAI_KEY` from `tofu output -raw openai_key`.
- [x] Runner keys on the website (`#/setup`, `POST/DELETE /api/runners`, 5 active, hashed, shown once).
- [x] `install.command` (self-contained, bundle embedded, sha256 checked) and `scripts/build-runner-bundle.sh`
      (run by `deploy.sh`; output git-ignored). `--dry-run`, `--uninstall`, `--replace-key`.
- [x] Fixes from the GLM check of f7a1432: `expireIdle` survives R2 failures; upload parts bump `updated_at`.
- [x] Tests: Worker 89 (node), runner 80 (python), pipeline 308 (python). Local E2E (below) passed.

Local E2E (2026-12-11, `wrangler dev --port 8795`, scratch persist dir, fake AI upstream on 127.0.0.1:8796,
a stand-in `mlx_whisper`, `say` + ffmpeg test video): created a key on the website, ran the real daemon with it,
the recording was listed from the local folder, the job went through every stage (translation through the Worker,
3 upstream calls, 450 tokens charged once each by the Worker), the burned video was saved in the output folder
with no temp file left, the Worker held a `local` receipt (path, size, md5 matching the file), and revoking the
key stopped the runner. No paid calls.

Security review of f7a1432..fb6b984 (gpt-6-astra, GLM-5.2), fixed 2026-12-11 (DESIGN.md "Security review of the
local-output change"): LLM budget reserved before the call (migration 0007, 2 in flight, expiry 5 min) and
charged regardless of the epoch; symlink-safe delivery and recording import (pinned dir fd, O_NOFOLLOW/O_EXCL,
random temp name, inode check); `--base` validated and quoted; install/uninstall refuse folders that overlap the
runner's own folders; upstream error text no longer returned. Tests: Worker 98 (node), runner 89, pipeline 308.
Apply `0007` with the deploy (`wrangler d1 migrations apply`).

## Retention (2026-12-12, Sonnet-5.5; decided by Charles: text deleted 30 days after done)

Built on branch `subtitle-studio-retention` (DESIGN.md "Retention"): `src/retention.mjs`, migration `0008_retention.sql`
(`purged_at`, `purge_pending`), `JOB_TEXT_DAYS=30`, hourly Cron Trigger plus the heartbeat run the purge, `POST /api/jobs/:id/purge`
("Delete now"), a 409 `purged` guard on every change, the runner's expired list includes purged jobs, pages show "Text deleted
after 30 days", terraform `tmp/` lifecycle 90 to 30 days (validated and formatted, NOT applied). Not deployed.
Deploy steps: `tofu apply` in `terraform/subtitle-studio` (lifecycle rule), then `deploy.sh` (applies `0008`, registers the cron).
Tests: Worker 111 (node), runner 90, pipeline 308.

Still to do (for people, after deploy):
- [ ] `deploy.sh --secret` once (sets the Worker's AI key), then deploy.
- [ ] On the Mac mini: make a key on `/video/#/setup`, download and run the installer (steps on that page).
- [ ] Confirm macOS permissions for the Movies folder on first run (an Allow prompt).
- [ ] Remove the old `launchd.plist` / `add-runner.sh` path from any developer Mac that had it.

## Live progress and activity (2026-12-13, Opus-5.5)

Charles: "i want to see logs. right now i just see a bar moving saying it's getting the video but i have no idea if it actually works."

- [x] Runner 0.5.0 (`runner/activity.py`): every stage tells the job page what it is doing. Steps ("Asking YouTube about the video",
      "Saved as …") become list lines at once; rolling status ("Downloading the picture: 45% of 1.2 GB, at 8 MB/s, about 2 min left")
      moves the bar and the live line every 4 s and is kept as a list line at most every 30 s. Measured progress: yt-dlp
      (`--progress-template`), uploaded-video download bytes, local copy bytes, Whisper (mlx's own tqdm), translation parts, the
      burn (ffmpeg `-progress`), R2 parts. Steps with no measure of their own get a "still at it" line every 20-60 s.
      yt-dlp failures now say why in plain words (`yt_reason`: bot check, 403, private, unavailable, too many requests).
- [x] Worker: `report` takes `activity` (fenced in the same batch, last 50 kept, migration `0009_job_activity.sql`); the claim
      adds "The church computer (name) started …", done/failed add "Finished: …"/"Stopped while …"; `GET /api/jobs/:id`
      returns `activity`, `runner_seen_at` and `now`; the 30-day purge deletes the lines. Backward compatible: 0.4.0 runners still
      work (MIN_RUNNER_VERSION unchanged).
- [x] Pages: the percentage and live line under the bar, "Last heard from the church computer N s ago" (red after 2 min), and an
      open-by-default "What the church computer is doing" list (newest first) on the three progress screens.
- [x] Tests: Worker 122 (node; 6 new), runner 100 (10 new), pipeline 308. Checked in a browser against a local Worker.
Deploy: `deploy.sh` (applies `0009`). Runners update by downloading again.

## One bar for the whole job (2026-12-13, Opus-5.5; asked for by Charles)

- [x] `src/progress.mjs` `STAGE_WEIGHTS` (the only copy): fetching 33, transcribing 20, resolving 7, translating 12, building 6,
      rendering 19, delivering 3. The Worker adds `overall` and `waiting_on` to every job; the pages show "37% of the whole job ·
      Downloading the video: 1.0 of 1.2 GB, at 7.9 MB/s, about 20 s left", and say "Waiting for you" / "Waiting for the church
      computer to pick this up" instead of a moving bar. DESIGN.md "Progress".
- [x] The runner keeps `status.json` per job (title, stage, overall, live line) and the daemon writes `runner-status.json` every
      2 s and pauses on SIGUSR1 / resumes on SIGUSR2, for the menu-bar app.

## Subtitle Studio.app and Azure transcription (2026-12-13, Opus-5.5; Whisper default decided by Charles)

Charles: "i prefer a single dmg package that has everything we need. transcription can also be via azure api if needed" and
"background service can be installed too, but make it visible, like adding a toolbar icon in the top bar."

- [x] `POST /api/runner/jobs/:id/transcribe`: Azure fast transcription through the Worker (the Mac holds no key). Uses the
      existing `speech-hb-live-translate` resource (terraform/live-translate; no new terraform). `AZURE_SPEECH_REGION`
      australiaeast in wrangler.jsonc; key via `deploy.sh --secret`. The runner's default (`SUBS_ASR=azure`); `install.command`
      sets `SUBS_ASR=local` so the old install keeps Whisper. Without Whisper the suspects pass marks unsure words but cannot
      listen again (no `alts`).
- [x] `macapp/main.swift` + `scripts/build-mac-app.sh` -> `dist/Subtitle Studio.dmg` (232 MB): menu-bar app (LSUIElement) that
      runs the bundled runner as its child (stops with it, even after a crash: `SUBS_PARENT_PID`), with status and the
      whole-job %, Show log…, website, Recordings folder…, Finished videos folder…, Set runner key… (`security -i` on stdin),
      Start at login (SMAppService), Pause/Resume, Quit. Bundles python-build-standalone 3.13.18, yt-dlp 2026.12.12, deno 2.9.9,
      ffmpeg/ffprobe 9.1 (static arm64, libass), fonts. Ad-hoc signed.
- [x] Setup page: the .dmg download and its steps; `install.command` folded under "The old way".
- [x] `scripts/publish-mac-app.sh` uploads the .dmg to R2 `app/` (not run).
- [x] Tests: Worker 134, runner 107, pipeline 308. Built the .dmg locally; the app launched (no key, so no runner) and was
      stopped; the bundled runner ran with a fake key against an unreachable site, wrote its status file, paused and stopped.
- [ ] Not yet tried: a real Azure transcription (needs `deploy.sh --secret`), Start at login with an ad-hoc signature, a real
      job end to end from the app.

Deploy (Charles's OK): `deploy.sh --secret` (sets AZURE_SPEECH_KEY), then `scripts/build-mac-app.sh && scripts/publish-mac-app.sh`.

### Changes from Charles (2026-12-13)

- [x] Whisper on the Mac is the app's default again (menu › Transcription; Azure stays an option). mlx-whisper 0.4.3 is
      bundled; the models download on first use into the app's folder with % on the job page. The runner without
      `SUBS_ASR` uses Whisper when it is installed. .dmg now 432 MB (torch removed: unused at run time); rebuilt, launched,
      stopped.
- [x] Production bug: resolving failed on a 503 timeout (whole sermon in one AI call). Now 120-line parts with context,
      one retry, and a failed part is skipped with an activity line; the job goes on. Translation calls 200 -> 80 lines.
- [x] The .dmg is published to R2 in 200 MB parts and served as one file.

### 0.5.2: go back, do a step again, the stage cache (2026-12-13, Opus-5.5; asked for by Charles)

- [x] Go back to the English check, languages and style, or the translation check from any later state, failed
      included (`POST /jobs/:id/back`). Edits kept; only lines whose English changes are translated again; the render
      and delivery are invalidated; a running stage is fenced (epoch) and stopped.
- [x] Do again: download the video, write the English (keep my edits where the lines match), translate (untouched
      lines / all lines), burn (`POST /jobs/:id/redo`). The panel "Go back, or do a step again" under every job
      screen says what each keeps and redoes.
- [x] Stage cache on the church computer (`runner/stagecache.py`, DESIGN.md "0.5.2"): source, audio, frames, ASR,
      second listen and renders keyed by their inputs, reused by default, bypassed only by a redo. Jobs from
      0.5.0/0.5.1 adopt their existing files. Mac menu: "Cached jobs: … — Clear…".
- [x] Tests: Worker 159, runner 122.

### 0.5.1: after the first install at church (2026-12-13, Opus-5.5; asked for by Charles)

- [x] A revoked runner holds nothing: revoking frees its leases, and home affinity treats a revoked home as gone at once
      (no ten-minute wait).
- [x] The job page says why a machine stage waits (`wait` on `GET /api/jobs/:id`, `waitReason` in `src/progress.mjs`):
      the home computer has the files / has gone quiet or been removed, another takes over by HH:MM / none is on.
      An expired lease no longer shows as "working".
- [x] Mac app: the default folders are made on first run; a chosen folder that disappears shows "The … folder is
      missing" with a "Choose the … folder…" item, and the runner stops until it is back (then starts by itself).
- [x] Progress bar: a soft light wave on the filled part only while the computer is at it; off for person waits and
      idle, and under prefers-reduced-motion. The menu-bar app shows text and %, no bar, so nothing to animate there.
- [x] Idle polling 15 s -> 10 s per slot (one indexed claim query each). "Check for work now" in the menu (SIGHUP) and
      Resume wake both slots at once.
- [x] `MAC_APP_PREFIX` moved out of the Worker entry into `src/macapp.mjs`: local `wrangler dev` refused to start on an
      exported string. A test now checks the entry exports only functions.
- [x] AI calls stream (DESIGN.md "Streamed AI calls"): idle timeout instead of 110 s total; NDJSON progress to the
      runner ("AI checking part 2 of 3: writing (1,240 tokens so far)"); resolver kind → reasoning_effort low;
      resolver parts 120 -> 250 lines. **Deploy check:** the Worker now calls Azure's v1 API; try one resolve on
      production before relying on it (set AZURE_OPENAI_API_VERSION to a dated version to fall back).
- [x] The AI check decides (DESIGN.md "The AI check decides"): sure fixes applied and audited as by AI (Undo);
      "Needs a look" only for unsure, meaning-changing lines; "Fixed by AI" and "All unsure words" filters.
- [x] "Run the AI check again" on the English check page (sends the job back to resolving; a person's lines stay).
- [x] While the computer works: the Relay loader (copied from live-translate) beside the stage heading, and
      "While you wait: choose the languages and how the subtitles look" (PUT /jobs/:id/choices).
- [x] Tests: Worker 150, runner 114, pipeline 320. Earlier rounds: Worker 134, runner 110, pipeline 313.

## Urgent fixes from job 418bd5c8 (2026-12-13, Opus-5.5)

- [x] Change it everywhere: names only, never pre-checked, preview + "Change all n", Undo (also for older replaces), word list Remove on the setup page. Worker tests.
- [x] A line with no translation no longer fails the job; it waits on the translation check for a person to type it.
- [x] Translation in parallel: ~200-line parts, 4 in flight; 854 lines x 2 languages 13.2 min -> 2.7 min in the fake-upstream test.

## The step bar is the way back; "Start and end" is its own step (2026-12-20, Opus-5.5; asked for by Charles)

Charles: "a lot of steps are impossible to go back to … video download has to be done if i want to re-trim the start/end".
On job 3d61fd8b the delivered video was cut 1:15:29-1:44:18 (the runner's guess) and the only way found to re-trim was
"Download the video again", which also re-ran Whisper and the AI check.
- [x] Five steps: Video · Start and end · Check the English · Languages and style · Check and send. Every step up to
      the job's own is a link. A step it has moved past opens `past.js`: what going back keeps (the rewind panel's words)
      and one "Go back" button; nothing changes until it is pressed.
- [x] `POST /jobs/:id/back {to:'trim'}`: the job returns to the English check's state with `data.span_open`; the page
      opens the start/end picker, "Next" on the English is refused until the span is set again (setSpan clears it).
      Nothing is downloaded or heard again (the whole recording is written out); lines that come into the sermon are
      translated when the person goes on. Decided by Opus-5.5: re-trim still passes through the English check (new
      lines there need a look) rather than jumping straight to translating.
- [x] Step 1 after the fetch shows what was fetched, the current span, "Change the start and end", and "Download it
      again" (behind a confirm). "Our best guess" shows only while the span is still the guess.
- [x] Tests: flow +2 (Worker 215 with `--test-concurrency=1`; the parallel run's failures were a missing `npm ci`).
      Clicked through locally on a copy of job 3d61 (done → back to start and end → 38:50 → English check, 553 lines).

## Names pass (2026-12-20, decided by Sonnet-5.5; not acknowledged by Charles yet)

Cause of a production job leaving many names wrong: parts were checked alone, the brief looked at `**` lines
only, nothing said who was speaking, effort was low. Built:
- [x] `names()` (provider.py, ai.mjs): one call over the WHOLE transcript -> `{names:[{right, heard[], always, why}]}`,
      with the job title and `job.data.notes` as "## This service". Call kind `names` (medium effort, src/llm.mjs KINDS).
- [x] Every resolver part gets "Names in this sermon"; `always:true` forms are replaced deterministically (whole word,
      possessive, multi-word, case-aware) on lines the person has not locked, as ordinary `fix` rows (Undo works).
      A failed names call is skipped with an activity line, never the job. Worker thin mode has the same (engine.mjs `names` step).
- [x] Name-only fixes may exceed FIX_MAX_CHANGED_WORDS (`name_only_change` / `nameOnlyChange`); other rewrites keep the cap.
- [x] `PUT /api/jobs/:id/notes {notes}` (<= 1000 chars, refused once purged); `public/video/notes.js` `notesBox(ctx)`, not mounted yet.
- [x] Brief: "Names" section. Tests: py 330, runner 141, node 220, all green.
- Eval (replay of a real 614-line job, speech lines after the sermon starts, raw Whisper text in, no `**` marks, model
  gpt-6.2-astra, 1 run each; remaining mishearings, lower is better): raw 27; old resolve 24; names pass v1 16; v2 (per-variant
  `always`) 9. By name (speaker A, speaker B, church, campus, name C, pair, name D): raw 13/3/3/1/2/1/4,
  old 13/3/0/1/2/1/4, v2 1/2/0/0/2/1/3. The model is cautious with `always`; v2 asks it to split each
  name into a safe entry and a doubtful entry. Left over: "Justin"/"Johnson" for a speaker, and name C and D variants.
- Found in the eval and fixed: a heard form with a possessive ("Zorbow's") dropped the 's; stems are used now.
- Not done: raising the resolver's own effort; mounting notesBox.

## Mac app: see each video and pause it (2026-12-20, Sonnet-5.5)

Decided by Sonnet-5.5. The menu now lists every video being worked on: title, the step in plain words with the % of the whole job, the live line, a "What it's doing" submenu (last 5 lines), "Pause this video" and "Open in the browser". Videos paused from the Mac are listed as "Resume <title>" for 24 h. The whole-runner button is now "Pause the church computer (all videos)".
- Control channel: the app leaves an empty `pause-<job id>` / `resume-<job id>` file in `SUBS_CONTROL` (app: `~/Library/Application Support/Subtitle Studio/control`; default `<workdir>/control`). `status_loop` reads and deletes them every 2 s (names must match exactly 32 hex digits). No sockets. Pause: report "Paused on the church computer", `POST /runner/jobs/<id>/pause`, then kill the stage group at once (the stage's loop returns without a crash report). A refused pause (job not in a machine stage) stops nothing. Resume calls the API and wakes both slots.
- `runner-status.json`: each job has `id, title, stage, overall, now, lines` (`lines` = last 5 activity lines, also kept by `activity.py` in the stage's `status.json`); new `paused_jobs: [{id, title}]` (in memory: lost if the runner restarts).
- Runner VERSION 0.6.1; MIN_RUNNER_VERSION untouched. The menu still refreshes on open only.
- Tests: 145 pass (`python3 runner/test_runner.py`). `macapp/main.swift` compiles with Xcode's swiftc as the build script does; the full `build-mac-app.sh` bundle was not run, and the app was not run against production.
