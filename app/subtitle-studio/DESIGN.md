# Recorded video subtitles ("Subtitle Studio"): design

The `/sermon-farsi-subtitles` skill as a service. A team member picks a streamed
service, checks the English, and chooses up to two languages and a style. They
get back a burned video to download from the page (and, if the church computer is
set up for it, a copy in Google Drive) and, optionally, caption tracks on the
YouTube video, usually within one to two hours. It uses the same Python
pipeline, briefs and glossaries as the skill.

- **Version:** v2 (2026-12-11), by Opus 5.5, revised after adversarial reviews
  by **gpt-6-astra (Codex)** and **GLM-5.4**. "Review changes" at the end lists
  what changed and why.
- **UI:** follows the "Live translation redesign" canvas, boards *Recorded
  video 1–3*. Board 4, "Check and send", is not drawn yet; this doc specifies its
  behaviour.

## Goals

| Need | How it is met |
|---|---|
| Good translation | The skill's briefs, glossaries and Bible-version rules, sent batch by batch to a strong LLM, with context carried across batch seams. The default model is picked by an eval against past sermons that a person reviewed. |
| Fixing mis-heard English | Screen 2. Audio plays beside each line, suspect words are marked, and the ASR resolver has already proposed fixes. "Change it everywhere" applies a fix across the sermon. Lines the song filter dropped can be brought back. Fixed names go into the church word list. |
| Ready in 1–2 h | Machine time is ~35 min in the best case and ~75 min in the worst (table below). Within a 2-hour target that leaves 45–85 min for a person to check. |
| Download, Drive or YouTube | A burned MP4 stored in the service's R2 bucket and downloaded from the page behind the Access sign-in (the default, see D1 below). Optionally a copy in HBC Media › Translated Sermons on Drive, and one caption track per language on the YouTube video, uploaded as **drafts** and published only on request. |
| Up to two languages | v1 offers Farsi, Traditional Chinese, or both. More languages need a brief and a language-agnostic cue builder (build step 1b). |
| Style customisation | Screen 3: per-language size, position, outline or box, and colour, plus presets ("House style" split, "Both at the bottom", "Your own"). A live preview over a real frame, a rendered 20-second test clip, and restyling without re-translating. |

## Where the video comes from

> **Update 2026-12-11, decided by Charles:** there is **no Google Drive and no R2 delivery by default**.
> The runner lives on the church's media Mac mini. Recordings are picked up from a **folder on that
> computer** (or uploaded in the browser, or a YouTube link), and the finished video **stays on that
> computer** in a local folder. Everything the Mac mini needs is **downloadable from the website**
> (the installer). See "Local output and the installer" below. Drive and R2 below are still there as
> opt-ins; read "Drive" in this section as "the recordings folder".

YouTube decides by IP address first. From datacenter IPs (Cloudflare, AWS, Fly)
yt-dlp gets "Sign in to confirm you're not a bot". Cookies don't reliably help,
and PO tokens are now bound to each video, so a cloud download needs a
residential proxy plus a cookie farm. Both are fragile and against YouTube's
terms. A Worker also can't run ffmpeg, Whisper or a 30-minute burn.

**The answer: don't download from YouTube on the main path.**

1. **Primary: the stream recording on Drive.** The streaming computer's recording
   (the master, sharper than YouTube's copy) lands in a Drive folder. Screen 1
   shows the newest one first. Nothing comes from YouTube.
   ☐ To confirm with the media team: that the recording is uploaded, and to which
   folder. Until it is, someone drags it in, or uses option 2.
2. **Upload a file.** For example the MP4 from YouTube Studio's own download
   button, which works for any video on our channel. It goes straight from the
   browser to R2 in multipart pieces.
3. **A YouTube link, best effort.** The runner fetches it from the church
   network with yt-dlp, as the skill does today. It can still break, through a
   client change, a bot check or a stale yt-dlp. A daily canary reports
   "YouTube is refusing this runner" before Sunday, not during it.

All three are handled by a **runner**: a Python daemon on an always-on Mac (the
church Mac mini, or the user's Mac until then). It polls the Worker over HTTPS
and needs no inbound port. It runs the pipeline with mlx-whisper and ffmpeg, and
does the Google delivery with the tools that already work: **rclone** for Drive
and **`yt_captions.py`** for YouTube, already authorised and tested. The Worker
holds **no Google tokens**.

This is the user's model (2026-12-11): **local compute does the heavy work, and
the website is only the UI.** The local machine downloads, transcribes, burns
and delivers; the website shows progress and takes the human decisions. Burning
in the browser with ffmpeg.wasm was considered and rejected: a 40-minute 1080p
burn runs single-threaded in a tab, takes hours, and stops if the tab closes.

**Later:** the same runner image could run in Cloudflare Containers (custom
instance, 20 GB disk) for Drive and upload jobs, with cloud ASR. Nothing in the
protocol assumes a Mac.

Rejected:
- Proxy plus cookies in the cloud: breaks the terms and is a moving target.
- Browser download: YouTube media has no CORS headers.
- The YouTube API: it has no download.

## Architecture

```
team browser ──Access──► live-translate.heartbeatchurch.com.au
                          ├─ /…          live-translate Worker (unchanged)
                          └─ /video/*    video Worker  (route on the same host, deployed separately)
                                ├─ D1: jobs, sentences, edits, revisions, deliveries, runners, word list
                                ├─ R2: audio-32k.m4a, frames/, asr.json, sentences.json,
                                │      translations/, cues/, qa/, previews/
                                └─ /video/api/runner/*  (runner token, not Access)
runner (Mac, launchd, own venv, no nix-shell) ──poll──► /video/api/runner
   fetch → probe → ASR → sentences → song filter → suspects + resolver
   → [human: English] → translate → build cues → QA (text + contact sheets + sync)
   → [human: check and send] → burn → rclone to Drive → yt_captions drafts
```

- **Same site, separate Worker.** The redesign puts *Recorded video* on the same
  home page as Sunday and Zoom, so it shares the host and its Access app. As its
  own Worker it deploys without touching live captions. That matters because
  live deploys are paused on service days.
- **The pipeline stays Python.** The runner imports `youtube/zh_subs/*`, so the
  skill and the service run the same code under the same tests. The Worker holds
  state and serves pages; it never runs pipeline logic.
- **The church word list.** It is a D1 table, seeded from `asr_vocab.txt` and the
  glossaries. Screen 2 adds to it, and a "Remember" choice is stored with each
  correction. The ASR prompt and the resolver read it. Live captions take it at
  their next build (`vocab-extra.txt`), through an export the runner commits
  as a PR, never to main directly.

## The job, screen by screen

| State | Who | What happens |
|---|---|---|
| `fetching` | runner | Fetches the source, then **verifies it**: duration from ffprobe against what Drive or YouTube reports, and a loudness check so a silent stream fails here. Uploads `audio-32k.m4a` and 12 frames. |
| `transcribing` | runner | `asr.py` over the **whole recording**, so the sermon's ends can be picked afterwards, with the word list as its prompt. Then `sentences.py` and `filter_song.py`. A first guess at the sermon span: the longest stretch of speech after the first song block. |
| `resolving` | runner | `asr_suspects.py` (re-hears unsure windows), then the **resolver** from `ASR_RESOLVER_BRIEF.md` through the LLM provider. Suggestions are stored per line, never applied silently. |
| `english` | person | Screens 1–2: confirm the sermon start and end (play each end), then check lines, "Needs a look" first. One click accepts a suggestion; "change it everywhere" fixes all matches; song-dropped lines can be restored. **Every edit autosaves to D1.** "Next" locks the English revision. |
| `style` | person | Screen 3: languages and style. "Translate" starts translation. The style can change later without re-translating. |
| `translating` | runner | Batches of about 200 sentences, two per language in parallel, with context at each seam. `check_batches.py` runs after each batch; missing ids are retried. |
| `building` | runner | `build_bilingual.py` (s2tw for zh-Hant), then `qa_bilingual.py`: text checks, **contact sheets**, and a Whisper **sync** spot-check. Failures block. |
| `check` | person | Screen 4: the contact sheets to **look at** (the skill's rule: code can't see a collision with burned English, a camera inset or a tofu box), QA warnings with jump links, a 20-second test clip, and a per-language line editor. Edit a translation: kept word for word. Edit the English: that line is re-translated in both languages. × removes it. "Send" fixes the revision being delivered. |
| `rendering` | runner | `bilingual_ass.py --style job-style.json` on the start–end cut, with x264 crf 18 medium (the skill's settings). The A/B (2026-12-11) settled it: VideoToolbox was no faster and lower quality. |
| `delivering` | runner | Per `SUBS_DELIVER_TO`: upload the MP4 to R2 through the Worker (multipart, per-part MD5, resumable), and/or rclone copy to Drive with an MD5 comparison. Caption tracks go up through `yt_captions.py` as drafts, updated in place if a track exists. |
| `done` | | A **Download video** button with the file name and size (and a **Delete video** button), the Drive path if Drive was used, and track ids. "Publish tracks" is a separate explicit action. |

Any machine state can fail. **Retry** resumes from that stage. Human states wait
without a deadline. The job page shows "waiting for you since 1:05" and an
optional email reminder (Resend) after 30 min.

### Time budget, 2-hour service, 40-minute sermon

| Step | Best | Worst | Note |
|---|---|---|---|
| Fetch | 2 min (Drive) | 15 min (YouTube) | 11 min measured for YouTube audio |
| ASR, whole recording | 4 min | 20 min | 5–10× realtime with heavy singing |
| Suspects + resolver | 5 min | 10 min | about 6 min of re-hearing per hour of sermon |
| Translate, 2 languages | 5 min | 15 min | retries, throttling |
| Build + QA | 2 min | 5 min | |
| Burn 40 min at 1080p | 3 min | 10 min | measured: 5 min of a real 1080p sermon with its fa+zh subtitles burned in 22 s on an M-series Mac (x264 crf 18 medium); worst case allows a slower Mac |
| Drive upload, ~1.2 GB | 3 min | 15 min | depends on the church upstream |
| **Machine total** | **~31 min** | **~105 min** | |

The worst case misses one hour and only just makes two. Build step 1 replaces
these numbers with measurements from the real Mac and network. "Uploaded" and
"plays in Drive" are reported separately, because Drive takes a few minutes to
process a large video.

## Data that must not be lost

- **Revisions:**
  - English edits and translation edits are D1 rows: `(job, sentence_id,
    field, text, base_hash, rev, author, at)`.
  - `sentence_id` is stable, assigned when transcribing and never renumbered.
  - `base_hash` is the hash of the text the person was editing. An edit whose
    base no longer matches is refused with a conflict, never applied to another
    line.
  - The server assigns `rev`; browser clocks are never used.
  - Translation results carry the English revision they came from. A stale
    result is discarded.
  - A delivery records the exact revision it rendered.
- **Retention:**
  - The source video stays on the runner (an uploaded source is also in R2
    under `tmp/` until fetched). The rendered MP4 stays on the runner until
    delivery is checked, then the disk sweep may take it (it keeps 30 GB free).
  - The finished MP4 is also kept in R2 at `jobs/<id>/out/<name>-r<rev>.mp4`
    until a person deletes it from the done screen (D1 below). No lifecycle
    rule expires it; one rule aborts half-sent multipart uploads under `jobs/`
    after 7 days.
  - **Superseded by "Retention" below (2026-12-12):** transcripts, edits and translations are no
    longer kept for good. They are deleted 30 days after the job is done, and the `tmp/` lifecycle rule is
    30 days, not 90.
- **Delivery receipts:**
  - Before an external call, the runner writes a `delivery` row
    (`intent → done`).
  - Drive: the target name is decided from the revision (`…-fa-zhHant-1080p.mp4`,
    or `-r<rev>` when one is already there), and a retry compares MD5 before
    copying again.
  - R2: one receipt per revision (`deliveries`, kind `r2`, with size and MD5).
    The upload is a multipart upload whose accepted parts are recorded in D1
    (R2 cannot list them), so a runner that restarts resumes with the missing
    parts. Each part carries its MD5 and the Worker verifies it before storing
    it; completion checks the total size. Start, every part and completion carry
    the epoch, and the fence is inside the SQL. The key includes the revision, so
    a restyle never overwrites an earlier file.
  - YouTube: `yt_captions.py` already lists and updates in place, never inserting
    a duplicate.
  - Quota (about 20 inserts a day) is checked before sending.

## Runner protocol

- **Claim:** `UPDATE jobs SET runner=?, epoch=epoch+1, lease_until=now+90s
  WHERE id=? AND (lease_until < now OR runner=?) RETURNING epoch`. It is atomic,
  and the runner keeps the returned epoch.
- **Writes carry the epoch:** every stage report and artifact write includes it,
  and the Worker rejects a write with an old epoch. A runner that loses its lease
  (on renew it gets 409) kills its stage process.
- **One heavy stage at a time per runner** (ASR, resolver re-hearing, burn).
  Translation, which is network-bound, may overlap with them.
- **Versions:** each runner reports its git commit and pipeline version. The
  Worker refuses jobs to runners older than the job's minimum.
- **Credentials:** one token per runner, stored as a hash in D1, revocable, and
  allowed to touch only jobs it has claimed. The token is in the runner's
  keychain and read by the daemon, never in argv or `.env`.
- **Health:**
  - a heartbeat every 30 s, which drives "Runner online" on the home page;
  - a preflight at start (ffmpeg, fonts, yt-dlp version, disk, keychain items);
  - the daily canary (fetch 10 s of a known public video).
- **Environment:** a dedicated venv with yt-dlp pinned, upgraded in a staged
  step that runs the canary first. There is no `nix-shell` on the daemon path,
  because it can hang. A launchd plist with KeepAlive.

## Retention (2026-12-12; decided by Charles)

Captions can come from a private meeting, and old captions were seen lingering, so nothing is kept
longer than it needs to be. Decided by Charles: **a finished job's text is deleted 30 days after it is done.**

| What | How long | Where it is enforced |
|---|---|---|
| Live-translation room (what phones and the projector show) | 3 hours, and 10 minutes after Stop | live-translate `retention.mjs`, Durable Object alarms |
| Live-translation session log (operator only) | 7 days | same |
| Subtitle Studio job text (sentences, translations, edit history, suggestions, QA, title, source id, error text) | 30 days after the job is `done` or `failed` | `src/retention.mjs`, `JOB_TEXT_DAYS` |
| Subtitle Studio R2 objects of the job (`tmp/<id>/`, `jobs/<id>/`: audio, frames, previews, QA, source, an R2-delivered video) | with the text; `tmp/` also has a 30-day lifecycle rule as a backstop | purge, terraform `expire-tmp-after-30-days` |
| The finished video on the church computer | kept: it is the deliverable | the runner never deletes it |

How the purge works (decided by Sonnet-5.5, details):

- **When.** A job whose `state` is `done` or `failed` and whose `updated_at` (the moment it finished) is older than
  `JOB_TEXT_DAYS` (Worker var, 30). An expired job (idle 14 days, then failed) therefore loses its text 30 days
  after it expired. Unfinished jobs are never purged: idle expiry handles them.
- **Where it runs.** On every runner heartbeat (next to idle expiry) and from an hourly Cron Trigger
  (`wrangler.jsonc` `triggers.crons`, `scheduled()` in `worker.mjs`), so it also runs while no runner is online.
  A Worker may have both a route and crons; `wrangler deploy` registers both. Each run purges at most 5 new jobs; the rest
  wait for the next run. Each job is its own try/catch, so one failure does not stop the batch (the lesson of `expireIdle`).
- **Order, privacy first.** (1) One guarded `UPDATE` claims the job: it only matches a finished job that is not yet
  purged, so two sweeps (or a sweep and "Delete now") cannot both purge it, and a job restyled meanwhile is skipped.
  It sets `purged_at`, `purge_pending = 1`, replaces the title and clears the source id, the `data` blob and the error text.
  (2) The text tables are deleted in one batch. (3) The R2 objects under `tmp/<id>/` and `jobs/<id>/` are listed and
  deleted, open multipart uploads are aborted, the upload bookkeeping rows go, and `purge_pending` is cleared. If step 3
  fails, the text is already gone and `purge_pending` stays 1: the next sweep finishes it.
- **Kept (non-sensitive metadata):** id, service date, creation and finish times, state, `failed_stage`, languages, the
  style JSON (fonts, sizes, positions), duration and span, revision numbers, token count, who started it, the source kind,
  and every delivery receipt's kind, size, MD5 and state (the R2 receipt is marked `deleted`). The receipt's name and path
  (`deliveries.key`, `ref`) are scrubbed to `deleted-<job id>` and `deleted`, since a path can carry a meeting's name (the
  key stays unique per job because Drive receipts have a unique index on it).
- **Title:** replaced by "Deleted after 30 days" (or "Deleted" after "Delete now"). The title is the most likely
  place for a private meeting's name, and nothing on a purged job needs it. The saved video's name is built by the runner
  from the service date and languages (`Heartbeat-<date>-sermon-<langs>-1080p.mp4`), not from the title. The file on the
  Mac mini keeps its name because it is the deliverable; the website forgets it. Decided by Sonnet-5.5.
- **Word list kept on purpose.** "Change it everywhere" with Remember stores only `(from, to, added_by, at)` in the shared
  `words` table: church vocabulary (names, terms) meant to persist across jobs. It holds words, not sentences, is not per
  job, and is not purged. Nothing else per job lives outside the purged tables.
- **Heartbeat.** Idle expiry stays awaited on the heartbeat (one cheap UPDATE); the purge runs in `ctx.waitUntil`, so it
  never adds to the heartbeat's latency. The cron handler awaits both.
- **Refused afterwards:** a purged job answers 409 `purged` to edits, replace, span, advance, retry, restyle and publish
  tracks (also guarded inside each SQL statement). The pages show "Text deleted after 30 days" and nothing to do.
- **Runner.** `GET /api/runner/expired` also lists jobs purged in the last 60 days. The runner deletes their working
  folders (`cleanup_expired`, 32-lower-hex path check, never a symlink, never a folder a stage is running in). The video
  it delivered is in the delivery folder, not the working folder, so it stays.
- **People.** The done screen says "The text is deleted 30 days after the video is made; the video on the church
  computer stays." and offers **Delete now** (confirm first) on done and failed jobs, which purges at once.

## Security and privacy

- **Pages:** everything under `/video` is behind Access. The JWT check is
  live-translate's fail-closed `access.mjs` (copied, not imported across Workers).
  Mutations check `Origin`.
- **Nothing is public by default:**
  - The stored video is served only through `/video/api/jobs/:id/artifact/…`,
    behind Access, as an attachment. There is no public or signed URL. The runner
    has no R2 credentials: it uploads through the Worker with its bearer token.
  - Drive output (opt-in) goes to the church's shared drive.
  - YouTube tracks are drafts.
  - There is no public watch page in v1: YouTube's player terms forbid drawing
    over the embedded player, and anything else is an outside page.
  - A later "captions under the player" page would be opt-in per job.
- **Input validation:**
  - YouTube ids against `^[A-Za-z0-9_-]{11}$`.
  - Drive ids from the folder listing the runner reports.
  - Uploads capped at 8 GB.
  - No arbitrary URLs, so the runner can't be pointed at the home network.
- **Escaping:**
  - Transcript text is escaped in HTML and in ASS (`{`, `}`, `\`).
  - Style values are enumerated or clamped before they reach `bilingual_ass.py`.
  - Subprocess calls use argument lists only.
- **Cost and resources:** limits, all decided by Opus 5.5 (see "Security review" below and the
  Decisions list): a per-job LLM token budget kept in D1, job-count limits at the Worker, an R2
  storage cap, a runner disk reserve, download bounds and idle expiry.

## Translation provider

The runner calls the LLM through `provider.py`, with `claude` and `azure`
backends. The briefs and glossaries are sent word for word, and the system
prompt is cached.

The skill rule "no translation API" assumed the session's own model would
translate. A service has no session, so it uses the same family of model through
the API.

**Build step 0** picks the default:
1. Re-translate two past sermons that a person reviewed.
2. Score against the reviewed lines: the glossary-term hit rate, an LLM judge,
   and a **held-out set of Bible quotations** checked against NMV / CUV.
3. The first native-speaker spot-check is part of the first real job, not
   assumed.

**Cost**, for two languages and a 40-minute sermon (~6k words): about 25k input
and 25k output tokens per language, plus retries, so **≈ $1–3 on a top model**.
Logged per job.

## Build plan

0. **Eval:** the provider eval (above) on past sermons. It picks the model and
   prices it.
1. **Pipeline as a library:**
   - (a) `zh_subs/service.py`: stage functions with explicit paths, stable
     sentence ids, duration and loudness checks.
   - (b) a language-agnostic cue builder and edit application (1 or 2 languages
     from `{fa, zh-Hant}`), keeping the current outputs byte-identical.
   - (c) `--style` JSON for `bilingual_ass.py`, validated.
   - (d) the resolver through `provider.py`.
   - (e) a measured burn A/B (x264 against VideoToolbox) and the timing benchmark
     on a full recording.

   All of this is tested in `test_pipeline.py`.
2. **Worker `/video`:**
   - D1 schema and migrations;
   - the job, edit and revision APIs with conflict handling;
   - the runner API (claim, renew, epoch, report, artifact put/get through R2);
   - Access;
   - tests under `vitest-pool-workers` or Miniflare.
3. **Runner daemon:**
   - poll, lease and stage runner;
   - preflight, canary, disk sweep, launchd;
   - failure-injection tests: kill mid-stage, a stale-epoch write, a lost
     acknowledgement after delivery.
4. **UI**, from the redesign boards:
   - Screen 1 (which service), 2 (check the English), 3 (languages and style),
     and 4 (check and send), which I design to match;
   - the job list on the home card.
5. **Delivery:** rclone plus `yt_captions.py` with receipts.
6. **Infra:** tofu for the `/video*` route, the D1 and R2 resources, and the
   Access policy path. The deploy script follows live-translate's and
   **respects service-day deploy pauses**.
7. **Acceptance:** one full 2-hour recording end to end, including a runner
   restart mid-ASR and a network drop during upload. It is not a 3-minute clip.

**Needs the user**, which unattended work stops short of:
- an Anthropic key in the keychain (`heartbeat-subtitles-anthropic-key`), if
  Claude is to be eval'd or used;
- which Mac runs the runner;
- the media team's Drive folder for recordings;
- the first real job and its native read;
- prod deploy timing.

## Decisions (by Opus 5.5 unless noted; ☐ = awaiting the user)

- ☐ **S1:** The main input is the stream recording on Drive or an upload.
  YouTube links are best effort, through a residential runner. Cloud download is
  rejected.
- ☐ **S2:** The Python pipeline is the single implementation. The Worker holds
  state and pages and has no Google tokens. Delivery uses rclone and
  `yt_captions.py` on the runner.
- ☐ **S3:** No speculative translation. Translation starts when the English is
  locked; later English edits re-translate only the edited lines.
- ☐ **S4:** "Inside YouTube" means native caption tracks, uploaded as drafts.
  There is no overlay watch page, because YouTube's terms forbid it.
- ☐ **S5:** The translation model is chosen by eval. Eval 2026-12-11 picked Azure
  gpt-6.2-astra (decided by Opus 5.5); gpt-6.2-sol is the cheaper fallback. See PROGRESS step 0.
- ☐ **S6:** `/video/*` is a separate Worker on the live-translate host, in
  `app/subtitle-studio`.
- ☐ **S7:** v1 languages are Farsi and Traditional Chinese, one or both.
- ☐ **S8:** Nothing is public by default; publishing is a separate, explicit
  step.
- **D5 (2026-12-11, decided by Charles; supersedes D1's R2 default):** no Drive and no R2 by default.
  The finished video is saved on the church computer in a local folder (default
  `~/Movies/Subtitled Sermons`); recordings are picked up from a local folder. R2 and rclone/Drive
  remain opt-ins in `SUBS_DELIVER_TO`.
- **D6 (decided by Sonnet-5.5): translation goes through the Worker**, so the Mac mini holds no AI key.
  `POST /api/runner/jobs/:id/llm`; the Worker holds `AZURE_OPENAI_KEY` (a secret set by `deploy.sh --secret`)
  and fixes the model. Its token budget is the authority; the runner's check is a pre-check.
- **D7 (decided by Sonnet-5.5): the installer is one self-contained file** with the runner bundle appended
  as base64 (see below), not a second authenticated download.
- **D8 (decided by Sonnet-5.5): runner keys are made on the website**, at most 5 active, name chosen by the
  person; the old `scripts/add-runner.sh` stays for developers.
- **D9 (decided by Sonnet-5.5): recordings are chosen by an opaque id** (`local-` + 32 hex of a hash of
  the file name), never a path. The Worker only passes ids the runner listed, and the runner resolves an id
  back to a file by listing its own folder.
- **D1 (2026-12-11, decided by Sonnet-5.5; supersedes the Drive default in S2):**
  R2 is the default delivery target and Drive is opt-in. The user finds giving the
  runner Drive access too sensitive; with R2 the runner needs no Google
  credentials for delivery (YouTube tracks and Drive *sources* are separate and
  stay optional). `SUBS_DELIVER_TO` is `r2` by default, an rclone path for Drive,
  or `r2,<rclone path>` for both. The runner reports its targets in its heartbeat,
  and the page shows Drive as a destination only while an online runner has it
  configured. The rows are information, not switches: a per-job toggle would
  claim a choice the runner's setup, not the page, makes.
- **D2 (decided by Sonnet-5.5): retention of the stored video is "until deleted".**
  The page has a Delete video button on done jobs (the receipt stays, marked
  `deleted`). Cost is small (about 2 GB per sermon, roughly US$0.03 a month, no
  egress fees) against the harm of a link that has silently expired, so there is
  no automatic expiry. If the bucket grows, an age-based sweep can be added later
  as a deliberate step.
- **D3 (decided by Sonnet-5.5): parts are 32 MiB and buffered in the Worker**, so the
  Worker can check each part's MD5 with one digest call (streaming a hash while
  also feeding R2 needs a tee and a fixed-length stream) and stay well under the
  128 MB memory limit. A 3 GB video is 96 requests.
- **D4 (2026-12-11, decided by Opus 5.5): cost and resource limits before the first deploy.**
  At most 3 unfinished jobs at once, 10 new jobs per Access user per day and 20 per day overall;
  a persistent 600k-token budget per job; 40 GB of R2 for uploads in progress plus kept sources;
  a 30 GB free-disk reserve below which the runner takes no heavy stage; YouTube downloads capped at
  12G, 4 h and 2 h wall-clock; sources over 4 h refused; unfinished jobs idle 14 days expire. Each is
  a Worker var or runner environment setting, listed under "Security review" below. Chosen for a small
  church team: a normal week (one or two sermons) sits far inside every limit, and a runaway script or
  a phished account stops within minutes of spend and a few GB of disk. Not acknowledged by the user yet.

## Review changes (v1 → v2)

| Finding | From | Change |
|---|---|---|
| The overlay on the YouTube iframe breaks YouTube's terms | Codex P0 | The watch page is dropped; native draft tracks are used (S4) |
| Speculative translation races with review | Codex P0 | Dropped; revisions and hashes; stale results discarded (S3) |
| Outputs go public before review | Codex P0, GLM F1 | Private by default; explicit publish (S8) |
| Retrying delivery duplicates outputs | Codex P1, GLM F2 | Receipts, intent rows, update in place |
| Edits live in localStorage, keyed by index | GLM F3 | D1 revisions, stable ids, base hash |
| The 90-day lifecycle deletes reviewed work (the 90 days is now 30, and the Worker purges whole jobs: see Retention) | Codex P0, GLM F3 | Only the media expires |
| The timing table is best case only | Codex P1, GLM F4 | Best/worst table; measure in step 1e |
| The ASR resolver was dropped | GLM F5 | `resolving` stage added |
| Song-filter lines can't be restored | GLM F6 | Un-drop on Screen 2 |
| Languages offered that the pipeline can't build | GLM F7 | v1 is fa and zh-Hant (S7); step 1b |
| The home runner is fragile too; there is a better input | Codex P1, GLM F8/F9 | Drive master first; canary, pinned venv, no nix-shell |
| A lease without epochs | Codex P1, GLM F10 | Atomic claim and epoch fencing |
| Google OAuth in the Worker | GLM F11 | rclone and `yt_captions.py` on the runner |
| A shared runner token; version skew | GLM F12/F14 | A token per runner; minimum version |
| VideoToolbox quality unknown | GLM F15 | A/B done: x264 stays (see the timing table) |
| QA dropped contact sheets and sync | Codex P1 | Screen 4 shows sheets; sync check kept |
| Disk, one heavy stage, waits forever | GLM F16 | Sweep, one heavy stage, reminders |

## Security review (2026-12-11)

Before the first production deploy the branch was reviewed adversarially by GLM-5.2 (nano
`adversarial-review`) and gpt-6-astra (Codex). Neither found a login bypass, path traversal, XSS,
command injection or SSRF; both found cost and resource gaps the design had promised but not built.
Findings and fixes (fixed by Sonnet 5.5; limits chosen by Opus 5.5):

| # | Finding | Found by | Fix |
|---|---|---|---|
| 1 | No job-creation limit, no per-job LLM spend cap (High / P2) | GLM-5.2 F1, gpt-6-astra P2 | `src/limits.mjs`: at most 3 unfinished jobs, 10 new jobs per Access user per day, 20 per day overall, enforced in the `INSERT` that creates the job (counting and inserting cannot be split by a second request); 429 `job_limit`. Per-job token budget 600k in `jobs.tokens_used` (D1), `POST /runner/jobs/:id/usage`; the runner's provider checks it before every paid call and charges after. R2 uploads in progress plus kept sources capped at 40 GB: 429 `storage_limit` |
| 2 | Runner disk exhaustion: unbounded YouTube download, no duration cap, claims work at any free space, unfinished jobs never cleaned (P1) | gpt-6-astra P1 | Runner takes no heavy stage under 30 GB free (heartbeat `low_disk`; the page says so). yt-dlp: probe length first, `--max-filesize 12G`, `--match-filter duration<=14400`, a size watcher, a 2 h wall-clock timeout (own process group). `service.verify_source` refuses recordings over 4 h. Idle unfinished jobs expire after 14 days (`error: 'expired'`) and the runner deletes their folders |
| 3 | YouTube OAuth credentials in argv, logs and job errors (P2) | gpt-6-astra P2 | `yt_captions.kc_set` writes through `security -i` on stdin (hex, so no quoting), never argv; no other `security ... -w <secret>` write exists in the service code (a test scans for it); the documented store step is now `yt_captions.py store-client`. `runner/redact.py`: subprocess errors are reduced to "<tool> failed (exit N)", other text is stripped of argv, bearer/API/OAuth/JWT shapes and long opaque tokens; tracebacks are redacted before logging; only a short safe message goes to the Worker |
| 4 | `/video/api/runner` (no trailing slash) fell into JWT verification, so a forged JWT with unknown `kid`s made the Worker fetch and import JWKS each time (P2) | gpt-6-astra P2 | The runner area is the exact path and everything under it: runner auth or 404. `access.mjs` shares one in-flight JWKS refresh and refreshes at most once per 60 s; in between an unknown `kid` is a 401 with no fetch |
| 5 | `DEV_NO_ACCESS=1` bypasses all sign-in with no guard (Low) | GLM-5.2 F2 | With `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` set it is a 500 (and logged), not a bypass; `deploy.sh` refuses a `wrangler.jsonc` that mentions it |

Not changed, by design: every Access user can see and change every job (a shared team workspace,
noted by gpt-6-astra, not a defect); live Cloudflare header normalisation and deployed Access policy
enforcement were not testable and stay a post-deploy check (`curl` the runner root and a page route
without credentials).

### Limits (decided by Opus 5.5)

Each is a Worker var in `wrangler.jsonc` (or a runner environment setting) with the default shown.

| Limit | Default | Where |
|---|---|---|
| Unfinished jobs (not `done`/`failed`, uploads in progress included) at once | 3 | `MAX_OPEN_JOBS` |
| New jobs per Access user, rolling 24 h | 10 | `MAX_JOBS_PER_USER_DAY` |
| New jobs overall, rolling 24 h | 20 | `MAX_JOBS_PER_DAY` |
| LLM tokens (input + output, every call incl. retries) per job | 600,000 | `JOB_TOKEN_BUDGET` |
| R2: uploads in progress + kept uploaded sources | 40 GB | `MAX_STORAGE_GB` |
| Unfinished job idle before it expires | 14 days | `JOB_IDLE_DAYS` |
| Finished job's text and R2 files kept after it is done or failed | 30 days | `JOB_TEXT_DAYS` (see Retention) |
| Runner free-disk reserve for heavy stages | 30 GB | runner `SUBS_MIN_FREE_GB` |
| YouTube download size / wall-clock | 12G / 2 h | runner `SUBS_YT_MAX_FILESIZE`, `SUBS_YT_TIMEOUT_S` |
| Source (any kind) and YouTube duration | 4 h | runner `SUBS_MAX_SOURCE_HOURS` |

Consequences worth knowing: there is no "cancel" for a started job, so someone who abandons three
jobs at the English check blocks new ones until they finish or expire after 14 days (the 429
message says so). A job that hits its token budget fails with a plain message; retrying fails
the same way until an admin raises `JOB_TOKEN_BUDGET`. A 5-hour sermon rendered for one language
pair is far inside 600k tokens; the budget is a runaway guard, not a quota.


## Local output and the installer (2026-12-11)

**Decided by Charles:** the finished video stays on the church computer; recordings come from a local
folder; the website offers everything the Mac mini needs. Details below were decided by Sonnet-5.5.

### Local delivery

- `SUBS_DELIVER_TO` defaults to `local:~/Movies/Subtitled Sermons` (created if missing). `r2` and an
  rclone path are opt-ins; they can be combined with commas.
- Written to a dot-named temporary file in the output folder, checked against its MD5, then linked into
  place (`os.link`, which fails instead of overwriting), so a half-written file never has the final name
  and an existing file is never replaced. A name collision gets `-2`, `-3`, ...; the same bytes already
  there count as the same delivery. Free space is checked first.
- A receipt goes to the Worker with the existing delivery mechanism: `kind: 'local'`, `key` = file name,
  `ref` = full path, plus `size` and `md5` (stored on the `deliveries` row). The done screen shows "Saved
  on the church computer" with the folder and file name from the job's `delivered.local`.
- The heartbeat reports `delivers: ['local', ...]`, `local_dir` and `recordings_dir`, so step 4 shows the
  local folder as the default destination, and R2/Drive rows only when the runner reports them.

### Local recordings

- `SUBS_RECORDINGS` is a local folder (absolute or `~`) or an rclone path. For a local folder the runner
  lists video files (`mp4 mov mkv m4v`, newest first, 100 at most) with size, modified time and duration
  (ffprobe, cached by name/size/mtime), every 60 s. Files touched in the last minute are not offered (still
  recording). The listing carries ids and names, never paths.
- Path safety: only files directly inside the folder; dot files, sub-folders and symlinks that resolve
  outside the folder are ignored; a recording is looked up by id in a fresh listing (a hash, never a path
  from the network); the job id must be 32 hex before it becomes a folder name; the file is hard-linked (or
  copied) into the job folder.
- Job source kind `local`; the Worker accepts only ids the runner listed and keeps `local-…` ids and Drive
  ids apart.

### Translation through the Worker

- `POST /api/runner/jobs/:id/llm` (runner auth, fenced by job, runner and epoch; only in `resolving` and
  `translating`). Whitelist: `messages` (1 to 40; roles system/user/assistant; text only; 200 KB in total),
  `max_completion_tokens` (1 to 16000), `response_format` (`text` or `json_object`). Anything else
  (`model`, `tools`, `stream`, ...) is a 400, not ignored. The Worker adds the deployment (`AZURE_OPENAI_DEPLOYMENT`,
  default `gpt-6.2-astra`) and its key, forwards, and charges the response's `usage` to `jobs.tokens_used`, the
  same total `/usage` reads. A job at or over budget gets 402 `budget_exceeded` before any upstream call.
- **The budget is a soft cap** (accepted with the GLM check of f7a1432): calls in flight when the last
  tokens are charged (two batches at a time, plus the resolver) can carry the total a little past
  `JOB_TOKEN_BUDGET`; the next call is refused. The overshoot is bounded by the calls running at once, not
  unbounded, and the Worker's count is the authority (the runner's own check is only a pre-check).
- `SUBS_PROVIDER=worker` (the runner default) uses `WorkerProvider` in `youtube/zh_subs/provider.py`;
  `azure` and `claude` stay for local use. The Worker's reply is in Azure's shape plus a `budget` object, so
  the runner does not charge a second time.
- Endpoint: `AZURE_OPENAI_ENDPOINT` must be https (an `http` loopback address is allowed only so tests can
  use a fake upstream; the deployed Worker cannot reach anybody's loopback).

### Runner keys from the website

`#/setup` ("Set up the church computer"). `POST /api/runners` makes `<name>.<secret>`, 32 random bytes as
base64url, shown once in the response; only the SHA-256 of the secret is stored (`runners.token_hash`), the
same thing `runnerAuth` verifies for keys made by `add-runner.sh`. At most 5 active keys, enforced in the
`INSERT` (two requests cannot both take the last slot); a revoked key's name can be reused. `DELETE
/api/runners/:name` revokes at once (the row stays). Mutations are Access user plus Origin check; the runner
area never takes them.

### The installer

- `scripts/build-runner-bundle.sh` (run by `deploy.sh`) builds `runner.tar.gz` and `install.command` into
  `public/video/runner/` (git-ignored). The bundle is the runner plus the `youtube/zh_subs` modules it imports
  (the build fails if an import is missing), `requirements.txt` and `VERSION`.
- **Bundle download, chosen: embedded.** The installer is one file with the tarball appended as base64 after an
  `__ARCHIVE__` line and its SHA-256 written in the script. Why: Access protects `/video/runner/*` and a
  Terminal `curl` has no Access cookie, so a second download would need either a bypass path or a credential
  typed before the key exists. Embedded needs neither; the person downloads one file in their signed-in
  browser. `runner.tar.gz` is also served (behind Access) for developers. The alternative, a bundle path
  under the runner bypass authorised by the key, was rejected: it widens the unauthenticated surface and ties
  installing to having the key first.
- `install.command` (bash 3.2 compatible; macOS opens it in Terminal on double-click, or `bash install.command`):
  checks Apple silicon and macOS 13+; finds Homebrew or offers to install it (asks y/N); installs
  `python@3.12 ffmpeg yt-dlp deno` after asking (deno is added by Sonnet-5.5: yt-dlp needs a JavaScript runtime
  for YouTube); venv `~/.heartbeat-subtitles/venv` and `pip install -r requirements.txt` (mlx-whisper,
  opencc); unpacks into `~/.heartbeat-subtitles/repo` (the same layout as the repository, so the runner's
  paths need no change); fetches the fonts; pre-fetches the three Whisper models with visible progress; asks
  for the key with `read -s` and saves it with `security -i` on stdin (service
  `heartbeat-subtitle-runner`, account = runner name: what the runner already reads); asks the recordings and
  output folders (defaults `~/Movies` and `~/Movies/Subtitled Sermons`); writes
  `~/Library/LaunchAgents/au.com.heartbeatchurch.subtitles-runner.plist` (settings only; `SUBS_PROVIDER=worker`,
  `SUBS_YOUTUBE_TRACKS=0`; run under `caffeinate -i` so the Mac does not idle-sleep); `launchctl bootstrap
  gui/$UID`; polls `GET /api/runner/self` with the key (curl header from stdin) until the runner is online with
  this version.
- Re-running updates in place and keeps the key and folders (`~/.heartbeat-subtitles/settings`, not secret)
  unless `--replace-key`. `--uninstall` removes the agent, optionally the key, the install and the job
  folders, never videos or recordings. `--dry-run` changes nothing (tested in a temp HOME).
- Gatekeeper: a downloaded `.command` is quarantined; right-click, Open, Open (once). A download also loses
  the executable bit, so the page gives `bash ~/Downloads/install.command` as the fallback. Both are on the
  setup page and in the script header.
- The page flags runners older than `MIN_RUNNER_VERSION` ("Download the installer again to update"). The
  minimum is 0.4.0 (the protocol gained `/llm`, local delivery and `local` sources).

### Security notes for this change

- New page endpoints (`POST/DELETE /api/runners`) are behind Access with the Origin check. New runner
  endpoints (`/llm`, `/self`) take the runner token only. The installer files are served behind Access as
  `no-store` attachments with `nosniff`.
- No secret in argv, files or logs: the key goes through `read -s`, `security -i` stdin and `curl -H @-`;
  the plist has none; the Worker's AI key is a Wrangler secret piped from `tofu output -raw` without echo;
  the runner holds no AI key at all.
- Worker-side whitelisting and caps on the LLM request; upstream errors are reduced to `AI service error <status>`
  (the upstream text goes only to a redacted server log), never the request or the key.
- From the GLM check of f7a1432: `expireIdle` now survives an R2 failure per job (the D1 rows are always
  removed), and every uploaded part bumps `jobs.updated_at`, so a long upload is not expired mid-way.

### Security review of the local-output change (2026-12-11, f7a1432..fb6b984)

Reviewed by gpt-6-astra (Codex) and GLM-5.2 (nano; verdict approve, four lows that overlap Codex's). Fixed by
Sonnet 5.5 (migration `0007_llm_reservations.sql`; the runner protocol is unchanged, so no version bump).

| # | Finding | Found by | Fix |
|---|---|---|---|
| 6 | Parallel `/llm` calls all pass the budget check, then each charges afterwards: the budget is a suggestion (P1) | gpt-6-astra P1, GLM-5.2 | `src/llm.mjs`, `store.mjs` `reserveLlm`/`settleLlm`: the worst case is reserved in one guarded `INSERT` into `llm_reservations` (fence, at most 2 in flight, `tokens_used` + reserved + this <= budget) before Azure is called, then settled with real usage. Timeout / body-read / parse failure charge the full reservation. A reservation older than 5 minutes is settled at full cost by the next call, so a crashed Worker leaks nothing |
| 7 | A runner that lost its epoch during a call was not charged (the charge was fenced) (P1) | gpt-6-astra P1 | The epoch fences only the start of a call (in the reservation `INSERT`). Settling is keyed by job and reservation id, unfenced: the call is always charged, and the stale runner still gets 409 |
| 8 | Delivery's temp file `.name.md5prefix.partial` was predictable and opened with plain `open`, so a pre-planted symlink was written through (P2) | gpt-6-astra P2 | `runner/localfiles.py deliver`: the folder is pinned with an fd (`O_NOFOLLOW`), the temp file is created `O_CREAT|O_EXCL|O_NOFOLLOW` with a random suffix, read back by fd, and hard-linked into place without following links (rename only where hard links are unavailable). Existing names are inspected with `lstat`; a symlink is never reused |
| 9 | Recording import: validated by path, then opened/linked by path (TOCTOU), and a symlink inside the folder was allowed (P2) | gpt-6-astra P2 | `import_recording` opens the recording `O_NOFOLLOW` relative to a pinned folder fd, `fstat`s it and requires the validated device and inode, and a hard link is verified the same way; the copy reads from the open fd. Every symlink in the recordings folder is refused (listing and import) |
| 10 | `--base` was pasted into the installer through `sed` and a double-quoted literal (P2) | gpt-6-astra P2 | `scripts/build-runner-bundle.sh` accepts only `https://host[:port][/path]` (letters, digits, `. _ - /`, no `..`) or `http://127.0.0.1` / `http://localhost`; it is written as a single-quoted, escaped literal. Test: malicious values exit 2 |
| 11 | Uninstall `rm -rf`s the install and work folders, which could hold the recordings or finished videos (P2) | gpt-6-astra P2 | `install.command`: install refuses recordings/output folders that are, hold, or sit inside `~/.heartbeat-subtitles` or the work folder (realpath compared, so links count). Uninstall deletes only those two known folders and refuses any that equals or contains the configured recordings or output folder. Tested with `--dry-run` in a temp HOME |
| 12 | Upstream error text echoed to the runner and the pages (unconfirmed) | gpt-6-astra | The response is `AI service error <status>`; a redacted snippet (key removed, long tokens masked, 300 chars) goes to the Worker log |

Not changed: hard links are still used for local recordings (no copy of a multi-GB file); they are made
without following links and checked against the opened file's inode. The 5-minute reservation expiry is longer
than the 110-second upstream timeout, so a live call is never swept. A near-budget call can be refused
although its real usage would have fitted, because the worst case is reserved; raise `JOB_TOKEN_BUDGET` if that bites.

## Progress (2026-12-13; decided by Opus-5.5, asked for by Charles)

Charles saw only a moving bar ("getting the video") and could not tell whether anything worked. Now:

**One bar for the whole job, never a moving one.** `src/progress.mjs` holds the only copy of the stage shares
(`STAGE_WEIGHTS`); the Worker computes `overall` (0..1) into every job it returns (`publicJob`, the job list), and the
pages, the runner (from its report replies) and the menu-bar app all show that number. The shares are the usual
time each stage takes for a 90-minute service on the Mac mini:

| Stage | Share | Bar when the stage ends |
|---|---|---|
| fetching (download, checks, sound, stills) | 33% | 33%: "after the video is downloaded, about a third" |
| transcribing | 20% | 53% |
| resolving | 7% | 60% |
| English check, languages and style (a person) | none | stands at 60% |
| translating | 12% | 72% |
| building (sample pictures, test clip, timing) | 6% | 78% |
| check and send (a person) | none | stands at 78% |
| rendering (the burn) | 19% | 97% |
| delivering | 3% | 100% |

Within a stage the share fills from the runner's measured `progress` for that stage: bytes for downloads and copies
(yt-dlp `--progress-template`, the upload download, the local copy; within fetching the copy is 0-85%, the checks,
sound and stills 85-99%), minutes of sound heard for Whisper (mlx's own tqdm), lines for translation, minutes burned for
the render (ffmpeg `-progress`), parts for the R2 upload. A failed job stands where its stage started. A stage that
waits on a person has no share: the page says "Waiting for you" instead of a moving bar, and a machine stage no
runner holds says "Waiting for the church computer to pick this up" (`waiting_on`).

**Under the bar:** "37% of the whole job · Downloading the video: 1.0 of 1.2 GB, at 7.9 MB/s, about 20 s left"
(`data.now`, sent by the runner at most every 4 s, cleared when the stage ends), and "Last heard from the church
computer 12 s ago" (red after 2 minutes: asleep, off or offline).

**What the church computer is doing:** an expandable list (open by default) of the job's last 50 lines: the Worker's
own ("started …", "Finished: …", "Stopped while …") and the runner's steps (table `job_activity`, migration 0009; written
in the same fenced batch as the report; deleted by the 30-day purge, because a line can carry a file name or title).
A rolling status becomes a list line at most every 30 s, so a long download does not push the steps out.

If the shares turn out wrong for real services, change `STAGE_WEIGHTS` only (its test checks they add up to 100).

## The Mac app (2026-12-13; decided by Opus-5.5, pending Charles's acknowledgement)

Charles wanted one .dmg with everything in it, nothing installed into the system, and a visible menu-bar icon instead of a
hidden service. The church has no Apple developer account.

- **Shape.** A small native Swift menu-bar app (`macapp/main.swift`, LSUIElement: no Dock icon) that owns the runner: it starts
  `runner/daemon.py` with the bundled Python as its child, restarts it if it stops (at most 5 times in 10 minutes), stops it
  on Quit, and the runner stops by itself if the app dies (`SUBS_PARENT_PID`). It holds an idle-sleep assertion while the
  runner runs (the old installer used `caffeinate -i`). No launchd plist: Start at login is `SMAppService.mainApp`, which shows in
  System Settings › General › Login Items.
- **Why not SwiftUI/Electron/py2app.** AppKit's NSStatusItem needs no Xcode project and builds with `swiftc` in one step;
  Electron would add 200 MB; py2app would tie the UI to the runner's Python.
- **What is inside** (`Contents/Resources`): python-build-standalone CPython 3.13.18 (relocatable; 3.13 rather than 3.15 so
  every wheel exists), yt-dlp[default] 2026.12.12 and opencc (pinned), deno 2.9.9 (yt-dlp's YouTube JavaScript), static
  arm64 ffmpeg/ffprobe 9.1 from martin-riedl.de (with libass; the build refuses one without), the runner bundle exactly as
  `install.command` ships it, and the burn fonts. Every download is pinned by SHA-256. Python is byte-compiled at build time
  and `PYTHONDONTWRITEBYTECODE=1` at run time, because a signed bundle must not change.
- **Signing.** Ad hoc (`codesign -s -`), every Mach-O then the app. First open: System Settings › Privacy & Security › Open
  Anyway. A Developer ID and notarisation would remove that step if the church ever gets an account.
- **The key** never touches argv or a file: "Set runner key…" pipes `add-generic-password` into `/usr/bin/security -i` (as
  install.command does), so the runner's `security find-generic-password` reads it without a prompt. The runner's name (not
  secret) is kept in the app's preferences.
- **Status.** The runner writes `~/Library/Application Support/Subtitle Studio/runner-status.json` every 2 s (online, paused,
  problem, and per job: title, stage, the website's whole-job `overall`, the live line). The menu shows it; the icon shows the
  % while a job runs. Show log… tails `~/Library/Logs/Subtitle Studio/runner.log` (rotated at 5 MB).
- **Speech to text: Whisper on this Mac, by default (decided by Charles, 2026-12-13).** The app bundles mlx-whisper
  0.4.3 (and mlx, numba, scipy) but not the models: on first use the runner downloads
  `mlx-community/whisper-large-v3-turbo` (transcribing) and `whisper-large-v3-mlx` (the second listen) into
  `~/Library/Application Support/Subtitle Studio/models` (`HF_HOME`), with "Downloading the speech model …: 0.8 of 1.6 GB
  (50%), first time only" on the job page and in the log. Whisper's per-word confidence and the second listen to unsure
  lines stay. torch, which mlx-whisper lists but only its model converter uses, is removed from the bundle (630 MB).
- **Azure, as an option** (menu › Transcription › Azure). `POST /api/runner/jobs/:id/transcribe` sends the 32 kbps sound
  already in R2 to Azure AI Speech fast transcription with the Worker's key and the church word list as a phrase list;
  the answer becomes asr.py's segments. At most 3 calls a job. Trade-off: a confidence per phrase, not per word, so fewer
  pointers for the English check. Unverified until the first real run: fast transcription in australiaeast, and how long a
  90-minute file takes (the Worker waits up to 15 minutes). (Opus-5.5 had first made Azure the default; Charles changed it.)
- **Download.** 432 MB is over the Worker's 25 MiB asset limit and wrangler's ~300 MB upload limit, so the .dmg lives in
  R2 in 200 MB parts (`app/SubtitleStudio.dmg.part000`…, no lifecycle rule) and `/video/runner/SubtitleStudio.dmg` streams
  them back as one file behind Access. `scripts/publish-mac-app.sh` uploads them.

## The resolver in parts (2026-12-13, production failure; fixed by Opus-5.5)

A live job failed at resolving: "worker returned HTTP 503: the AI service did not answer in time". The resolver sent the
whole sermon in one `/llm` call (up to 16,000 tokens out), which outran the Worker's 110 s upstream limit. Now:
`provider.resolve` asks about 120 speech lines a call, with 6 lines either side as context only, one call at a time, each
retried once on 429/5xx. Resolving is only suggestions, so a part that still fails is skipped with a plain line in the
activity list ("AI suggestions skipped for part 3 of 8: the AI service timed out") and the suspects stand; a used-up budget
stops the suggestions, never the job. Cost: the model no longer sees the whole sermon at once ("a name spelled right on
line 300 fixes it on line 12" now only works within a part and through the known-names list). Translation calls went from
200 to 80 lines for the same limit (they must succeed, so they keep three tries). The runner's `/llm` timeout (180 s) is
above the Worker's 110 s.

## 0.5.1 (2026-12-13)

### The AI check decides (principle decided by Charles 2026-12-13; thresholds by Opus-5.5)

Charles: "make the AI figure out more of the words and only give it to me if it really makes sense, and if the
meaning changes drastically". 0.5.0 flagged every Whisper low-confidence line (180+ on one sermon); by hand,
with the resolver brief, about 30 need a person.

- Every suspect line (and the rest of the sermon, as context) goes to the AI in parts of 250 lines. The brief
  (`youtube/zh_subs/ASR_RESOLVER_BRIEF.md`) asks for a `decision` per marked line: keep / fix / ask, with
  `confidence` and `meaning_changes`.
- The runner enforces the rule whatever the model says (`provider.decide`, constants in `provider.py`):
  - **fix** is applied only when `confidence` is in `FIX_CONFIDENCE` (`high`) and it rewrites at most
    `FIX_MAX_CHANGED_WORDS` (6) words;
  - **ask** ("Needs a look") only when `meaning_changes` is true (names, numbers, verses, negations, claims;
    `ASK_NEEDS_MEANING_CHANGE`) and the model is not sure, or a sure fix is too big to apply silently;
  - anything else is a **note** (shown under "All unsure words") or **keep**.
  - A part the AI could not answer leaves its suspects **unchecked**, which still need a look (as in 0.5.0).
- Applied fixes go the way of a person's edit (`store.putSuggestions`, fixes): only over the text the runner saw
  (base hash), the original stays in `base`, the edits audit names `AI`, and Undo is an ordinary edit back.
  Translation reads the fixed English like any other.
- The page: "Needs a look (n)" is only ask/unchecked; "Fixed by AI (n)" (with Undo) and "All unsure words (n)"
  are secondary filters. Send's "Unsure" note counts only what still needs a person; nothing gates on (a)/(b).
- Jobs made before 0.5.1 have no decisions: every suggestion still needs a look. "Run the AI check again"
  (English check only: `POST /jobs/:id/recheck`) sends the job back to resolving; lines a person changed are
  left alone (the runner skips lines whose text is no longer their base), open suggestions are replaced.

### Names pass (2026-12-20)

Before the per-part resolver, one call reads the whole transcript with the job title and the person's notes
(`job.data.notes`, `PUT /jobs/:id/notes`) and lists the names and every way they were misheard. The list goes
into every part's prompt; `always:true` variants are also replaced by code (whole words, possessives, case) as
ordinary AI fixes, and such name-only fixes are exempt from the changed-words cap. A failed names call is
skipped, never the job. See PROGRESS.md for the eval.

### Streamed AI calls

The Worker asks Azure (v1 API: `/openai/v1/chat/completions`, the deployment as `model`; a dated
`AZURE_OPENAI_API_VERSION`, if set, uses the old per-deployment URL) for a stream with
`stream_options.include_usage`. A call ends after 60 s without bytes once words flow (180 s before the first word: a
reasoning model is silent while it thinks) and after 10 min in all. Usage comes from the last chunk; a stream that
stops before the end, times out, or whose runner hangs up is charged the full reservation (the reservation TTL is
now 12 min, longer than any call). A runner that asks for `application/x-ndjson` gets `{"progress":{"tokens":n}}`
lines (at least every 10 s) and then `{"done":…}` or `{"error":…}`; an older runner gets one JSON reply. The runner
names a call kind (`resolve` | `translate`); the Worker maps it to fixed upstream values (`resolve` →
`reasoning_effort: low`), never a value from the runner.

## 0.5.2: going back, doing a step again, the stage cache (2026-12-13; asked for by Charles, decided by Opus-5.5)

**Going back** (`POST /jobs/:id/back {to: english|style|check}`, `src/rewind.mjs`). From any later state (style,
translating, building, check, rendering, delivering, publishing, done, or failed after one of them) a person can go
back to the English check, languages and style, or the translation check. One UPDATE, guarded by the state and
epoch the page saw, clears the runner, ends the lease and bumps the epoch: a running stage's next renew or write is
refused and the runner stops it. Nothing a person made is deleted. What depends on the step is invalidated:
`render_rev` is cleared and `rev` goes up (so the next render is a new delivery; the old video stays where it was
sent). Translations are keyed by `en_hash`, so going back to the English re-translates only the lines whose English
then changes. The page gets `job.rewind = {back, redo}` (`src/steps.mjs`) and offers only those.

**Doing a step again** (`POST /jobs/:id/redo {what, keep_edits?, lines?}`). Same move, plus `data.redo[stage]`, which
tells the runner to bypass that stage's cache; the Worker clears it when the stage finishes.
- `download`: fetching again (video, sound, stills). English, translations and edits stay; `data.return_to` brings
  the job back to the person step it was at when fetching finishes.
- `english`: a new Whisper pass, then the AI check. It replaces the English. With `keep_edits` a person's edit goes
  back on the new line with the same sid when that line starts within 3 s (`KEEP_EDIT_SECONDS`); the AI's own fixes
  are not kept (it runs again). `PUT sentences` answers `{count, kept, lost}` and the activity log says it.
- `translate`: `lines: untouched` deletes the machine translations only; `all` deletes a person's too (their wording
  stays in the edits audit).
- `burn`: rendering at a new revision with the same text and look; the render cache is bypassed.

**The stage cache** (`runner/stagecache.py`). Each job folder keeps its stage outputs with `cache.json`:
`{group: {key, files, at}}`, the key a hash of the inputs. Groups and keys: source (kind, id; `gen` = which
download), audio and frames (source key, gen), asr (engine, model, word list), suspects (the English file's sha,
models), renders (`{key: file}`, key = cues, style, span, source gen). A key that no longer matches drops that group
and every group made from it (source -> audio, frames -> asr -> suspects). The English the website holds is
`data.asr_sha`: a copy here that differs (another computer wrote the English again) is replaced from the Worker
artifact. A folder from before 0.5.2 has no `cache.json`; its files are adopted, so an older job going back never
downloads or transcribes again. Another computer has no cache and falls back to the Worker artifacts and the source,
as before. The folders go with the 30-day purge / expired list (as before), under disk pressure (the sweep, finished
jobs only), or from the Mac app's menu "Cached jobs: 3.2 GB — Clear…" (the runner clears every job folder no stage
is running in; its status file carries `cache: {bytes, jobs}`, measured once a minute).



## Change it everywhere, safely (0.5.2; decided by Opus-5.5 after job 418bd5c8)

On job 418bd5c8 five one-line AI suggestions ("can"→"can't", "are"→"aren't", "to"→"through", "love"→"life", "shepherd"→"sheep") were applied to 386 lines and put on the shared word list, because "Change it everywhere" and "remember" were both checked by default.

- **Offered only for names.** `public/video/commonwords.js` (shared by the page and the Worker) has 2,664 common words taken from 130 of our own transcripts (common across sermons, mostly lower case) plus the function words. The fix panel offers "Also look at the other n places" only when the word is name-like (a rare word, or the same word capitalised) and is found at most 15 times. It is never pre-checked.
- **A preview, then the count.** `POST /jobs/:id/replace {preview:true}` returns the count and three lines before/after. The person presses "Change all n", which sends `confirm: n`. The Worker refuses a different count (409 `confirm_count`), so a page cached from before 0.5.2 changes nothing.
- **The word list takes names only.** `remember` defaults off, is offered only for name-like pairs, and the Worker answers 400 `common_word` for anything else. The setup page lists the word list (who, when) with Remove (`DELETE /words/:id`).
- **Undo.** Each replace writes an `op` id on its edits rows and a `replaces` row (migration 0010). Replaces from before 0.5.2 are found as English edits by one person at one instant (more than one line, no op). Undo puts each line back to its text before the op, only if nobody edited it since; the others are listed for a person. It runs in the English check or the translation check (a restored line is re-translated, the "go back" rules); elsewhere it says "go back to the English check first".

## Translation: no failed jobs over a gap, and faster (0.5.2)

- **A line the model will not translate** ("Right?" on job 418bd5c8): the missing lines are asked for again one by one with an explicit instruction (`ONE_LINE` in `zh_subs/provider.py`; more than 10 missing → the part again). Still missing: the stage finishes, reports `untranslated`, and the translation check shows "No Chinese translation yet — please type one". The person types it (an edit with `base_hash: ''`); Send stays blocked until every line has one.
- **Speed.** Parts of about 200 lines, split evenly so the 4 slots run in whole rounds; languages and parts run together in one pool of 4 (the Worker's per-job cap, `LLM_MAX_INFLIGHT`, is 4; budget reservations unchanged). Reasoning effort per call kind: translate medium, resolve low. Measured with a fake upstream timed like production (10 s + 0.3 s a line): 854 lines × 2 languages took 13.2 min before (80-line parts one after another) and 2.7 min now. Reaching 2 min needs 6 in flight or a faster model.


## 0.6: a thin runner, the thinking online (plan; decided by Charles 2026-12-13, details by Opus-5.5)

Charles: "I don't want to keep updating the dmg. It should just do manual labour like downloading video and transcribing. Other logic stays online." And: "I prefer the suggestions you give me in the translation skill, where there are already choices."

**What the church computer still does (labour).** These are generic *tasks*, each with inputs and outputs that are artifacts in R2:
- `fetch`: download the source, check it, extract the audio and frames.
- `transcribe`: Whisper, or Azure through the Worker. Output: `asr_en.json`.
- `listen_again`: re-hear the time spans the server names with the second-listen models. Output: `asr_alts.json`.
- `burn`: ffmpeg with the `.ass` file the server wrote. Output: the finished video.
- `deliver`: save the video locally or upload it.

The local cache stays, keyed by task and inputs. A new kind of thinking never needs a new runner. A new kind of labour does, and is rare.

**What moves to the Worker.**
- Sentences and the span guess.
- Choosing the suspects, from the word probabilities in `asr_en.json`.
- The AI check (resolve) with its keep/fix/ask rules.
- Translation: chunks, parallel calls, retries one by one, `opencc-js` s2tw plus the 裡 fix-up. A parity test against Python s2tw runs on our corpus.
- Building the cues, QA, and the ASS file (a port of `bilingual_ass`).
- Using the word list.

Each port is checked against the Python on the same fixtures, generated from `youtube/zh_subs`.

**How long server work runs: Cloudflare Workflows** (decided by Opus-5.5; limits read 2026-12-13):
- Wall time per step is unlimited. CPU time is 30 s per step by default, up to 5 min, and waiting on a fetch costs no CPU.
- Steps retry on their own (default 5 times, exponential backoff, 10-minute timeout per attempt).
- A step's output can be up to 1 MiB, and an instance can make 10,000 subrequests.
- Steps can run side by side (`Promise.all` of `step.do`), which keeps the 4 calls in flight.
- Queues + a Durable Object would mean writing the retries and state ourselves, and a consumer only gets 15 min of wall time.

How it is wired:
- The Workflow class (`src/flow.mjs`) is thin. Each step calls a plain function in `src/server/*.mjs` with the job id and epoch. Those functions are what the tests run, with no Workflow involved.
- The server holds the lease (`runner = 'server'`) and fences its writes by epoch, like a runner. A go back or cancel bumps the epoch, so the instance's next write fails and it stops.
- The hourly cron restarts a server stage whose lease ran out (an instance lost or errored).

The server writes the stage's progress and activity lines.

**Runner protocol.**
- `claim` returns `{task: {kind, inputs: {name: r2key|url}, params, outputs: [names]}}`. The runner fetches the inputs, does the labour, uploads the outputs, and reports. Stage names and states stay as they are. The Worker maps each runner state to a task kind.
- A runner older than 0.6 still claims stages as before until `min_version` is raised. Both paths are tested.

**The runner updates itself.**
- The app bundles Python, ffmpeg, the Swift shell, and a *payload* of runner code.
- The Worker serves `GET /api/runner/payload` with `{version, sha256, url}`, which comes from `RUNNER_PAYLOAD` in R2.
- Between tasks, the daemon downloads the payload, checks its sha256, unpacks it into `payload/<version>`, and re-executes itself.
- A bad payload (one whose self-test fails) falls back to the bundled one.
- The .dmg changes only for the shell, Python, or ffmpeg.

**Choices for "Needs a look"** (the format of the sermon-*-subtitles skills and `ASR_RESOLVER_BRIEF.md`):
- Each item shows the line with the previous and next line, 2–3 complete candidate lines as buttons A/B/C, a one-line reason, and "Keep as it is". Typing is the fallback.
- The resolver and the translation check ask the model for `options` (full lines) and `reason`.
- Translation "needs a look" items are QA flags and lines with no translation. They get options from the model the same way, asked on demand when the person opens the item, so a translation that needs no look costs nothing.

**Slices.** Each slice has its own tests and commit:
1. Ports plus parity tests.
2. The server engine plus the Workflow.
3. Task protocol in the runner and the Worker.
4. Payload self-update.
5. The choices UI and prompts.
6. Docs and the PR.

### 0.6 as built (decided by Opus-5.5, 2026-12-13; for Charles to acknowledge)

- **A switch, not two protocols at once.** `THIN_RUNNER` ("0" by default) moves the thinking to the Worker. It is turned on together with `MIN_RUNNER_VERSION` 0.6.0. With it off, everything works as it does in 0.5.2, and the tests cover both modes.
- **Phases instead of new states.** The pages and the progress bar keep their stages. `resolving` and `building` each have two holders, recorded in `data.phase` (`store.PHASES`):
  - `resolving`: the church computer listens again (`listen`), then the Worker asks the AI (`think`).
  - `building`: the Worker builds the cues, the QA and the `.ass` (`think`), then the church computer makes the test pictures (`preview`).
  - When a holder reports done on the first phase, the stage passes to the other holder.
  - "Run the AI check again" starts at `think`, because the second listen is kept from the first time. Going back clears the phase.
- **The server is a holder like any runner.** It holds the job as `runner = 'server'` with a new epoch and a 20-minute lease that it renews at every step. All its writes go through the same fenced store functions. `kick()` claims server work after any write request and from the hourly cron. The cron also restarts a stage whose Workflow instance died, which it detects by the lease running out.
- **Who builds what.**
  - The sentences are built from `asr_en.json` when the runner reports transcribing done. The Worker also keeps `sentences.json`, with the word probabilities, for the second listen.
  - The render `.ass` is written, after the text check, when a runner claims the burn. If the check finds problems, the job goes back to the check screen.
- **s2tw.** The JS uses opencc-js 1.4.2, which is OpenCC 1.1's dictionaries. It differs from the Python runner's `opencc-python-reimplemented` on 0.37% of 17,214 corpus lines. Every difference is a single newer-OpenCC character choice: 象/像, 周/週, 里/裡, 髮/發, 託/托, 只/隻, 黴/霉 and 伙/夥. It also fixes a Python mistake (不斷髮生). The parity test allows exactly these pairs.
- **Translation choices are asked for on demand.** `POST /jobs/:id/options` is fenced by the job still being in the check state at the same revision. Each answer is kept in R2 keyed by (line, language, English hash, translation hash), so opening the same item again costs nothing.
- **Runner payload.** The runner code is published as `runner-payload/<version>.tar.gz` plus `manifest.json` in R2, using the two commands that `runner/make_payload.py` prints. To release runner code, bump `daemon.VERSION`, build, and publish. Runners take the new code between tasks.
