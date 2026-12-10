# Subtitle Studio: design

A web service that turns a sermon video (a YouTube link, a Google Drive file or an
upload) into reviewed subtitles in up to two languages. It delivers them as a
burned video in Google Drive, as a YouTube watch page with our own caption
layout, or as caption tracks on the YouTube video itself. It is the
`/sermon-farsi-subtitles` skill turned into a service: the same Python pipeline,
briefs and glossaries, with the steps a person did in the terminal moved to web
pages.

Status: draft v1, Opus 5.5, 2026-12-11. Reviews: GLM-5.4 and gpt-6-astra (Codex);
their findings are folded in under "Review changes" at the end.

## Goals and limits

| Need | How it is met |
|---|---|
| Good translation | The skill's briefs, glossaries and Bible-version rules, sent to a strong LLM one sentence-batch at a time with context across the batch seam. The model is chosen by an eval against past human-reviewed sermons (step 0). |
| Fixing mis-heard English | An editor page: the audio plays beside the English; suspect words are highlighted; find-and-replace across the sermon; edits re-translate only the touched sentences. |
| Ready in 1–2 hours | 2-hour video: fetch 5 min, ASR 4 min, translation ~5 min (batches in parallel), human check (the only open-ended step), burn 15–25 min with hardware encoding, Drive upload 5 min. |
| Drive or YouTube output | Drive: burned MP4. YouTube: a watch page (YouTube player + our overlay) needing no download or re-upload, plus optional real caption tracks. |
| Up to two languages | The cue model is already bilingual (`build_bilingual.py`). One language is the same path with one line. |
| Style customisation | A style form with live preview over real frames from the video, plus a 20-second rendered preview clip before the full burn. Presets: "House split" (FA top / ZH bottom), "Stacked", "Single". |

**Not in v1:** accounts for other churches, billing, and languages that have no
brief yet. The data model has an `org` column so these can come later.

## The download problem, and the answer

YouTube checks the IP address before anything else. From datacenter IPs (Cloudflare,
AWS, Fly, and others) yt-dlp gets "Sign in to confirm you're not a bot". Cookies
alone often fail there, and PO tokens are now per video. The usual workarounds are
a residential proxy or a farm of signed-in cookies. Both are fragile, cost money,
and break YouTube's terms. Workers also cannot run ffmpeg, Whisper or a 30-minute
burn.

**Answer: split the control plane from the media plane.**

- **Control plane, Cloudflare (always on, short requests):** the web UI, jobs (D1),
  small files (R2), the editor, sign-in (Cloudflare Access), OAuth to
  Google/YouTube, and delivery calls.
- **Media plane, one or more "runners":** a small Python daemon on a Mac with a
  home or office internet line (the user's Mac now, a church Mac mini later).
  It polls the Worker over HTTPS and needs no inbound port. It runs yt-dlp,
  mlx-whisper, the pipeline scripts, ffmpeg with VideoToolbox, and the Drive
  upload. A residential IP makes YouTube work as it does today. Apple silicon
  makes ASR about 40× realtime and the burn several times realtime.
- **Inputs that don't need YouTube** (Drive file, direct upload) work the same way.
  The runner fetches the Drive file through a short-lived URL the Worker signs.
  A browser upload goes to R2 in multipart pieces, and the runner pulls it from
  there. This keeps a later **cloud runner** possible: the same image on
  Cloudflare Containers (custom instance, ≤20 GB disk) handling non-YouTube jobs,
  with cloud ASR. It is not built in v1.

When no runner is online, the UI says so: jobs queue and show "waiting for a
runner".

Rejected:
- Residential proxy plus cookies in a container: a moving target, it breaks
  YouTube's terms, and an outage would land on a Sunday.
- Browser-side download: YouTube media has no CORS.
- Owner download through the YouTube API: the API has no download.

## Architecture

```
browser ──Access──► Worker (subtitle-studio)
                     ├─ D1: jobs, stages, edits, styles, runners
                     ├─ R2: audio.m4a (editor playback), frames/, words.json,
                     │      sentences.json, batches/, cues.json, previews/
                     ├─ OAuth: Google Drive + YouTube (tokens in D1, encrypted with a Worker secret)
                     └─ /watch/<job>: public watch page (YouTube iframe + overlay)
runner (Mac, launchd) ──HTTPS poll, bearer token──► Worker /api/runner/*
   yt-dlp → ffmpeg → asr.py → sentences/filter → [suspects] → translate → build_bilingual
   → qa_bilingual (text) → bilingual_ass.py burn → Drive resumable PUT
```

**Who does what.** Python code stays Python. The runner imports
`youtube/zh_subs/*` as a library, so the skill and the service share one pipeline
and one test suite. The Worker never runs pipeline logic. It stores state, serves
pages, and makes delivery calls that need OAuth (YouTube `captions.insert`, Drive
folder lookup, creating a Drive resumable-upload session whose URL is handed to the
runner). The runner therefore never holds a Google token.

**Translation runs on the runner** through a provider interface:
- `claude`: an Anthropic key from the runner's keychain.
- `azure`: the Azure OpenAI deployment already in `terraform/live-translate`; a
  stronger model can be added with tofu.

The eval picks the default. The briefs say "no translation API" because the skill
uses the session's own model. A service has no session, so it uses the same model
family through the API, given the briefs word for word.

## Job lifecycle

```
queued → fetching → transcribing → needs_review (English) → translating
      → needs_review (translation, optional) → building → previewing (optional)
      → rendering → delivering → done        (any → failed, with retry from that stage)
```

1. **New job** (form): source (YouTube URL / Drive link / upload), title, date,
   languages (1–2 of fa, zh-Hant, zh-Hans, vi, ko), sermon start/end, outputs
   (Drive MP4, watch page, YouTube tracks), style preset, and "skip English review
   after N minutes" (default: off, so it waits). Start and end are filled in after
   ASR: the page shows the transcript and the user clicks the first and last lines.
   The skill's rule applies: start when the pastor takes the stage after the
   reading, end after the closing prayer.
2. **fetching**: the runner downloads audio first (small, fast), uploads
   `audio.m4a` (32k mono for the editor) and 12 frames to R2, then fetches the
   1080p video in the background for the burn.
3. **transcribing**: `asr.py` with the custom vocabulary (`asr_vocab.txt` plus
   per-job extra words), then `sentences.py` and `filter_song.py`.
   `asr_suspects.py` marks likely mis-hearings (names, glossary near-misses,
   low-confidence words).
4. **English review (editor)**: the English column is editable, audio plays from
   R2, suspects are underlined. There is find-and-replace with a preview count,
   for example "Wongi → Wonki" in all 14 places, and one click makes a replacement
   a permanent vocabulary entry. Sentences can be deleted (×). Translation
   **starts speculatively as soon as ASR ends**. Pressing "English is good" only
   re-translates the sentences edited since then, which is the existing
   `apply_edits.py` precedence. This keeps a human check from costing the whole
   translation time.
5. **translating**: batches of about 200 sentences, two or three in parallel per
   language, context carried across the seam, `check_batches.py` after each,
   retries on missing ids.
6. **Translation review (optional)**: the same editor, adding the target columns.
   A Chinese edit is kept word for word. An English edit re-queues the line. ×
   drops the line. This is the existing editor model, ported to the web page.
7. **building**: `build_bilingual.py`, then `to_traditional.py` (s2tw) for
   zh-Hant, then `qa_bilingual.py` text checks. Failures block. Warnings are shown
   with a jump link.
8. **previewing**: style preview, below.
9. **rendering**: `bilingual_ass.py` with `h264_videotoolbox` (a new `--encoder`
   flag; libx264 stays the default for the skill), cut to start and end.
10. **delivering**: a Drive resumable upload into the chosen folder (default
    HBC Media › Translated Sermons), named `Heartbeat-<date>-sermon-<langs>-1080p.mp4`.
    An existing name gets `-v2`, never an overwrite (house rule). YouTube caption
    tracks are created as **drafts** (`isDraft=true`) unless the user ticks
    "publish". The watch page goes live when the cues are built.

Every stage writes its output to R2 before reporting done, so a crashed or
restarted runner resumes at the last finished stage. A runner claims a job with a
lease that it renews every 30 s. A lease that is not renewed lets another runner
take the job.

## Output: YouTube

**Watch page** (`/watch/<id>`, public, no sign-in):
- It shows the YouTube IFrame player with our caption overlay drawn over it,
  synced through `getCurrentTime()` on requestAnimationFrame.
- It uses the same style options as the burn, rendered by CSS. Fonts are
  Vazirmatn and Noto Sans TC from R2, so it looks the same on phones.
- Two languages show at once, which YouTube's own player cannot do.
- Nothing is downloaded or re-encoded, so it is ready minutes after translation.
- The viewer can switch either language off.
- It needs no YouTube permission at all.
- Fullscreen uses a fullscreen container, not the iframe's own button, so the
  overlay stays.

**Caption tracks** (optional, needs the channel's OAuth):
- One track per language, using the `captions.insert` logic from `yt_captions.py`
  ported to the Worker.
- The YouTube player shows one track at a time and ignores our style, so this is
  for discoverability, not for the house look.
- A combined two-language track in `srv3`, with positions, is a later experiment.
  The API documents only a generic upload, so it needs testing first.

## Style customisation

A style is JSON stored per job and saveable as a named preset:
- per language: font, size (px at 1080p), colour, outline width and colour,
  shadow, box (on/off, opacity), and position (top / bottom / above-other), with a
  margin.
- layout: `split` or `stacked`.
- max line width: % of frame width.

The same JSON drives `bilingual_ass.py`, which grows `--style style.json` mapped
to the ASS styles, and the CSS overlay.

The **preview** draws the CSS overlay on the 12 frames in the browser, instantly,
using the widest and fastest cues from QA. **"Render test clip"** asks the runner
for a 20-second burn of the widest cue for the exact libass result, because CSS and
libass size fonts differently. The README documents this gap.

## Security and privacy

- **Pages:** Access covers everything except `/watch/*` and the runner API.
- **Runner API:** a bearer token, kept in the runner's keychain and as a Worker
  secret.
- **OAuth tokens:** in D1, AES-GCM with a key from a Worker secret.
- **Secrets on the runner:** in the keychain only (house rule), read by the daemon.
  Never in argv or .env.
- **Watch pages:** they publish the sermon's subtitles, which are public anyway
  because the sermon is public. Each id is unguessable (128-bit).
- **Congregants' words:** transcripts are of public sermons. R2 objects older than
  90 days are deleted by a lifecycle rule. Nothing is committed to the repo.

## Cost per 2-hour sermon (estimate)

| Item | Cost |
|---|---|
| ASR | Local, $0 |
| Translation, two languages | ~25k English words → ~35k input tokens per language plus the briefs (cached) → **≈ $1–4** with a top model |
| Cloudflare | Within the existing plan |
| Drive | Free |

## Build plan

0. **Eval harness:** re-translate two past sermons that have human-reviewed edits
   with each candidate model. Score the result against the reviewed lines with an
   LLM judge plus a glossary-term check. This picks the default provider and model.
1. **Pipeline library:** a `zh_subs/service.py` facade (stage functions with
   explicit paths), the `--encoder` and `--style` flags, and translation through
   the provider interface. It is covered by the existing `test_pipeline.py` plus
   new tests.
2. **Worker:** D1 schema, the job and runner APIs, R2 artifact proxy, and Access
   check. `wrangler dev` tests use Miniflare.
3. **Runner daemon:** poll/lease, the stage runner, upload and download, and a
   launchd plist. An integration test runs it against `wrangler dev` with a
   3-minute clip.
4. **UI:** the new-job form, job page with progress, editor (from
   `editor_template.html`), style page, and watch page.
5. **Delivery:** Google OAuth (Drive and YouTube), a resumable Drive session, and
   caption tracks as drafts.
6. **Infrastructure:** tofu for the domain, Access app, R2 bucket and lifecycle,
   and D1. The deploy script follows live-translate's.

What needs the user, which unattended work stops short of:
- creating the Google OAuth client and consenting with the channel account;
- an Anthropic API key in the keychain, if Claude wins the eval;
- choosing which Mac is the runner;
- the first real-job check.

## Decisions (decided by Opus 5.5 unless noted; ☐ = awaiting the user's OK)

- ☐ S1: a home runner for media rather than cloud download through a proxy.
- ☐ S2: the Python pipeline stays the single implementation; the Worker holds
  state and does delivery.
- ☐ S3: translation starts speculatively at the end of ASR; review only
  re-translates edits.
- ☐ S4: the watch page (YouTube + overlay) is the primary "inside YouTube"
  output; native tracks are secondary, created as drafts.
- ☐ S5: the translation model is chosen by an eval, not assumed.
- ☐ S6: a new app at `app/subtitle-studio`, domain `subs.heartbeatchurch.com.au`.
