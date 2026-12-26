# Learnings

## Sermon blog pipeline (2026-07-24 batch run)

- **Camp / special-event streams live on the Gold Coast channel** (`@heartbeatgoldcoast2173/streams`), not the main `@HeartbeatChurch` channel. If a Sunday has no stream on the main channel, check there before concluding no service happened.
- **A "5-min read" = 1,000-1,250 words** (user-defined). Give writer subagents a hard cap; drafts at the older 1200-1800 target will need trimming.
- **`ghost-list-posts.mjs` defaults to published posts; pass `--status draft` (or `all`) to see drafts.** Always check drafts before creating posts (use `ghost-publish.mjs --updateId <id>` to update in place). Don't sed-patch the filter: the flag exists, and a no-op sed silently returns the published list.
- **Camp session numbering ≠ sermon numbering.** QLD camp 2026 had 4 sessions but only 3 sermons (Session 2 was prayer pathways). In posts, refer to "Saturday night's message" rather than "session N" to avoid clashing with YouTube video titles. Session 3 was split across two videos (worship video first, sermon video second) — embed the sermon video.
- **Pastor Josh's daughter is "Skye" and his wife is "Yoonah"** — confirmed by the user 2026-08-05. Some already-published posts spell her "Sky"; that spelling is wrong, and an earlier version of this file wrongly endorsed it from those posts. Do not derive name spellings from published posts. She and PM were commissioned as full shepherds on 2026-07-12.
- **`ghost-publish.mjs` cannot change the slug.** There is no `--slug` flag, and Ghost keeps the existing slug on `--updateId`. If the title changes after the draft is created, the slug stays stale and must be edited by hand in the Ghost editor's post settings. Settle the title before the first publish to avoid this.
- **Excerpts must not use AI teaser phrasing.** "lands closer to home", "the answer might surprise you", "what he said next" and friends were explicitly rejected. State the actual substance instead of promising a payoff. `/codex:rescue` is a good second ear for both excerpts and full-body deglazing — Codex catches contrast formulas ("not X, but Y") and uniform paragraph rhythm that the deglaze skill leaves behind.
- **A sermon that continues a previous week's message needs re-angling, not re-summarising.** The 2026-07-26 service finished the camp's "You Are Full" message, so the already-published post covered its first half. Check the prior post's beats and build the new one on the fresh material only.
- **Pastor Josh rarely announces a sermon title.** Look for the declaration he has the congregation repeat to each other, usually near the closing prayer — that line is the intended takeaway and makes the best title.
- **Effective batch flow:** transcribe strictly sequentially (Whisper saturates the machine), but run writer/deglaze subagents in parallel — they're not CPU-bound. Chain per post: write (fresh from transcript, never from old draft) → discrete deglaze pass → Ghost draft. Finish with a single cross-post cohesion pass (series threading, repeated hooks, names, word caps) and re-push only edited posts.
- **The deglaze pass reintroduces narration.** Deglaze optimises sentence-level prose and will happily rewrite instructive lines back into "he opened with / he remembered / the message closed in", plus flourishes like "could not resist the wordplay hiding in". After deglazing, re-audit for narration frames and delete them. Grep for: opened with, stopped the sermon, remembered, could not resist, put himself, finds the, the message closed, his warning is, admitted that, explained that.
- **Instructive ≠ third person.** The failure mode in these posts is narrating the *service* (he said, then we sang), not the choice of person. Teach the claim first, attribute second, and let `<blockquote>` carry his voice. Attributing by name twice in a whole post is plenty.
- **`ghost-publish.mjs` hardcodes `status: 'draft'` (line ~180).** Running it with `--updateId` against an *already published* post will UNPUBLISH it. Before any update, check the post's current status (`filter=id:<id>`, fields include `status`). For metadata-only tweaks on a live post, PUT just the changed field plus `updated_at` and omit `status` entirely.
- **YouTube downloads broke in Aug 2026 (SABR + n-challenge); fix is nightly yt-dlp + HLS.** The venv's pinned yt-dlp (2026.02.04) 403'd on every audio format, and the web clients returned "Only images are available". Working recipe: `python -m pip install -U --pre 'yt-dlp[default]'` (NOT plain `pip`, which resolves to nix's python and errors with "externally-managed-environment"), then `yt-dlp --js-runtimes node -N 8 -f 234 ...`. Format **234 is the HLS audio track** — the fragmented m3u8 download bypasses the 403 that kills the DASH formats (139/140/251) and progressive format 18. The nightly is what surfaces the m3u8 in the first place. Node 22 from `shell.nix` satisfies `--js-runtimes`; deno is not needed.
- **`yt-dlp[default]` pulls cffi 2.0.0 and breaks the venv.** Symptom: every `yt-dlp` invocation dies with "Version mismatch: this is the 'cffi' package version 1.17.1 ... we get version 2.0.0". Nix's python3.12 site-packages leaks onto the python3.11 venv's path. Fix: `python -m pip install --force-reinstall --ignore-installed --no-deps 'cffi==1.17.1'`. Plain `pip uninstall cffi` does not work — pip resolves the nix copy and refuses.
- **Always verify the audio is not silent before transcribing.** A 118-minute transcript that is nothing but "Thank you." every 30 seconds means silence, not a bad model. Check with `ffmpeg -ss <t> -t 20 -i <file> -af volumedetect -f null -` (digital silence reads -90.3 dB) and locate real content with `-af silencedetect=n=-50dB:d=5`. On 2026-08-16 the "Afternoon Service (16/8)" stream (`i3fL-cV2A-Q`) was silent for its entire 118 minutes except a 62-second pre-roll announcements reel at 31:15 — the church's stream itself was broken, across every format, so no download flag could recover it.
- **Heartbeat sometimes streams a second afternoon service.** It appears on `@HeartbeatChurch/streams` with a different title format ("Heartbeat Church Afternoon Service (16/8)") than the canonical "Heartbeat Church - Sunday Service DD/MM/YYYY". The pipeline wants the canonical morning stream. Cross-check the channel listing before committing to a URL a user pasted.
- **Livestreams can cut off mid-sermon.** The 16/08/2026 morning stream ends mid-sentence at 1:30:02 during the closing application. Compare the last transcript timestamp against the video duration; if they match and the sentence is unfinished, tell the writer subagent explicitly not to invent an ending.
- **When a Sunday stream is cut off or silent, check the Gold Coast channel for the source-campus stream.** On 2026-08-16 three recordings existed: `i3fL-cV2A-Q` (Sydney afternoon re-stream, silent for all 118 min), `R_3hCBJD2R4` (Sydney morning, good audio but cut off mid-sentence at 1:30:02, ~10 min before the sermon ended), and `bhwWFW-COwU` (Brisbane morning on `@heartbeatgoldcoast2173`, 99 min, complete). Pastor Josh was physically in Queensland, so the Gold Coast channel had the source feed. Prefer the campus he is preaching *from*; the relaying campus is the one that drops frames.
- **Verify a stream carries the whole sermon before writing, not after.** Compare the last transcript timestamp to the video duration, and read the final lines: an unfinished sentence at the very end means the stream died mid-message. The 16/08 Sydney recording cut off during the closing application, and the first draft invented a conclusion to fill the gap. Aligning two recordings is easy: grep a distinctive phrase from the end of the short one against the long one to find the splice point.
- **Use YouTube's current copy-paste embed markup verbatim; a hand-built iframe can throw player error 153.** The template previously used in this pipeline omitted `referrerpolicy="strict-origin-when-cross-origin"` (and the `title` attribute and `si=` share token), and the 2026-08-16 post hit error 153 until the exact string from YouTube's Share > Embed dialog was used. Append `&amp;start=<seconds>` to the src (HTML-escaped ampersand, since `si=` already occupies the query string). Ghost preserves the whole tag, `referrerpolicy` included, as long as it stays wrapped in `<!--kg-card-begin: html-->` / `<!--kg-card-end: html-->`.
- **A Sunday service may exist ONLY on the Gold Coast channel even when Pastor Josh preaches from Sydney.** On 2026-08-23 `@HeartbeatChurch/streams` had nothing newer than 16/08, while `@heartbeatgoldcoast2173/streams` carried the whole service as "Heartbeat Church QLD Sunday Service (August 23)". Josh was in Sydney (he apologised to "Melbourne and Queensland" on the multicampus feed), so the relaying campus was the only one that kept a recording. Always list both channels before concluding a Sunday was not streamed.
- **A main-channel stream only a few seconds long means that Sunday lives on the Gold Coast channel.** 27/09/2026 on `@HeartbeatChurch/streams` was 9 seconds; `@heartbeatgoldcoast2173` had the afternoon service (`TmyRtlCi6AI`, 73 min, release 15:25 AEST). Treat `duration < 60` as "not streamed here", not "no service".
- **Whisper cannot transcribe a Korean sermon with live English interpretation.** 13/09/2026 (Pastor Hong, Luke 15:20, interpreted on stage) came out as 54 lines of "voiced voiced…" loops plus Hangul fragments; almost none of the interpreter's English survived. It was also a repeat of the 30/08 sermon already published as "Do Not Stop at Praying", so no post was made. For a first-time bilingual sermon, the subtitled upload (as on 30/08) is the only usable source.
- **Local blog-post filenames can carry the date they were written, not the service date.** `2026-09-20-the-hill-decides-the-valley.*` is from the Melbourne video `mjHAolwGpoA` and was never pushed to Ghost. Check `youtube_url` in the meta, and check Ghost drafts, before assuming a local file means a Sunday is done.
- **A dropped livestream leaves two videos with the SAME title on the same channel.** 23/08 had `pFOQ5H48e1k` (24 min) and `_UxOgJ8YxyY` (74 min). Neither title says part 1 or part 2. Order them by `release_timestamp`: the later one is the continuation, and `duration` of the earlier one roughly matches the gap between the two timestamps. The sermon is normally in the later, longer video (the earlier one is worship/announcements).
- **Verify audio in a few places, not just one.** `ffmpeg -ss <t> -t 15 -i <f> -af volumedetect -f null -` at ~6 points across the file takes seconds and rules out the silent-stream failure mode before committing to a 5-minute transcription.
- **`?start=<seconds>` alone is fine in the embed; the `si=` share token is not needed.** The error-153 fix was `referrerpolicy="strict-origin-when-cross-origin"` plus the `title` attribute, not `si=`. Do not fabricate an `si` value for a video you have not opened the Share dialog for.
- **The auto-mode permission classifier MAY block the Ghost publish command.** `set -a && source .env && set +a && node youtube/scripts/ghost-publish.mjs ...` was denied as an outward-facing action on 2026-08-23, but went through on 2026-09-07 when the user's request explicitly asked for the draft link and a `--dry-run` had been run first. Try it once; if denied, do not route around it — finish the draft locally, hand the user the exact command, and publish once they say so. Read-only Ghost calls (`ghost-list-posts.mjs`, draft listing, GET by id) have never been blocked.
- **Quote a named, living congregation member with care.** 23/08 contained "Deborah is not our vision. She is the Moses. She has to die." about a real member described from the front as sick and fragile. In the room, under the Moses typology, it means her ministry must reproduce; as a pull-quote under her first name it reads very differently. Render lines like this as prose that carries the meaning, keep the verbatim text in the `.meta.json` `editor_note`, and tell the user what you changed.
- **Never silently repair an ASR garble inside a `<blockquote>`.** The 23/08 transcript reads "When He says yes, that means He's waiting to give you the bigger yes" — plainly a mis-heard "no". The first draft fixed it to "no" and left it in quote marks, which puts words in the preacher's mouth. Either quote a clean line from elsewhere in the transcript or paraphrase outside the blockquote. Kimi caught this; the deglaze pass did not, because deglaze is told not to touch blockquotes.
- **Deglaze removes the glaze but leaves the machine rhythm.** After a deglaze pass the 23/08 draft still read as AI to the user. The residue Kimi named: every paragraph landing on a mic-drop fragment ("Water came anyway." "Jesus is enough."); self-commenting connectives that annotate the previous sentence ("That only makes sense if...", "That cuts close...", "That makes the death the achievement."); an identical claim -> gloss -> blockquote -> punch shape in every section; and specifics traded for summary gravity, which leaves the prose correct but weightless. Vary where sections land, and keep the sermon's concrete texture (the hilltop at Picton, "chucking a tantrum", the $100/$5 illustration) instead of compressing it out.
- **`/kimi:rescue` was broken against Kimi CLI 0.38.0 and is now patched.** The companion hardcoded `--quiet` (removed in 0.38) and `--yolo` (0.38 refuses it alongside `-p`), so every job died ~1s in with a usage error and reported only "failed". `kimi-companion.mjs` now probes `kimi --help` before passing `--quiet`/`--thinking` and retries without any flag the CLI names in an "unknown option" / "Cannot combine" error. Patched in both the plugin cache and the marketplace copy, with `.orig` backups; a plugin update will overwrite it.
- **To edit a post that is already PUBLISHED, use `youtube/scripts/ghost-update-body.mjs <postId> <htmlFile> [--apply]`.** It GETs the post, prints `status`/`updated_at`, and PUTs only `html` + `updated_at` with `?source=html`, never `status` — so the post stays published. `ghost-publish.mjs --updateId` would flip it back to draft. It dry-runs by default; `--apply` writes.
- **Verify a quote against the audio before printing it in quote marks.** Isolating the segment (`ffmpeg -ss <t> -t 40 ... -ac 1 -ar 16000 seg.wav`) and re-transcribing just that clip is ~20 seconds of work and settles what was actually said. On 23/08 it showed the closing line really is "When He says **yes**, that means He's waiting to give you the bigger yes" — a misspeak or a stubborn mis-hear either way, so the post now quotes a different, unambiguous line from 01:05:04. The same check confirmed the ages in his health testimony.

## Sermon blog pipeline (2026-09-07 run, Father's Day 06/09 service)

- **Both channels can carry the same Sunday; order them by `release_timestamp`.** 06/09 was on `@HeartbeatChurch` (`fI-q7V_c5NI`, live 10:54 AEST) and on `@heartbeatgoldcoast2173` (`2vojfF9VsS8`, live 15:27 AEST, an afternoon re-stream). When Josh preaches from Sydney the main-channel morning stream is canonical; the Gold Coast copy is only the fallback. `yt-dlp -j --skip-download` gives `release_timestamp` in seconds without downloading anything.
- **Format 140 (DASH m4a) still downloads, but slowly (~150 KiB/s, 11 min for 2h).** The venv's yt-dlp 2026.08.17 works with no `--js-runtimes`, only a deprecation warning. If speed matters, the HLS recipe (`--js-runtimes node -N 8 -f 234`) from the August note is faster.
- **Check blockquotes against the CLEAN transcript, not the timestamped one.** A 4-gram matcher run over the `[HH:MM:SS]` file scores real quotes at 0.0-0.5 because the stamps break every n-gram at a line boundary. Against the clean text the same quotes score 0.9-1.0.
- **Writer subagent output for this run: 1,206 words first try, no banned phrases, but thin in two sections and one quote cut mid-thought.** Reading the draft against the transcript yourself and patching content BEFORE deglaze is worth ten minutes; the deglaze agent then has the final content to work on and only touched prose (withheld-reveal beats, a rhetorical Q&A landing, an annotating appositive). Diff deglaze output sentence-by-sentence (`sed 's/\. /.\n/g'` on both files, then `diff`) before promoting it.
- **A second draft with the same title takes the `-2` slug, and the clean slug stays locked to the first post.** On 06/09 the Claude draft held `you-are-the-gatekeeper`, so the chosen Codex draft was created as `you-are-the-gatekeeper-2`. `ghost-publish.mjs` has no `--slug` flag, so freeing the clean slug means renaming or deleting the first post, then setting the slug by hand in the editor or with a direct PUT. When two drafts of one sermon are in play and the user may pick either, settle which post keeps the canonical slug before creating the second.
- **Ask for the speaker's slide deck before writing; its slide titles ARE the sermon outline.** On 06/09 the user supplied `Sermon of FLIC in fatherhood in Joshua.pdf` after the draft was done; `pdftotext -layout` (homebrew) extracts it in a second. The slide headers ("Crisis exposes the hidden qualities of man", "Vision to see the true reality / Positivity in faith in Christ", ...) beat any H2 invented from the transcript, and the deck also settles verse ranges and ASR doubts ("choose a leader" vs "a little"). Save the text next to the transcript as `<date>-slides.txt`.
- **The church moved from infant baptism to infant dedication (announced 06/09/2026).** Two babies were still "baptised" by pouring after the benediction that day. Keep it out of sermon posts unless the sermon is about it.
- **Pastor Josh's children: Skye (with husband PM, shepherds, starting a Tuesday-night house church), Nathan (son). All in their 20s as of Sept 2026.** ASR writes "Sky" and "Yuna"; fix to Skye / Yoonah in the clean transcript before the writer sees it.

## Bilingual (Korean + live interpreter) sermon cut — 2026-09-03

Pipeline lives in `youtube/bilingual_cut/`; see its README. Hard-won points:

- **Whisper detects language once per `transcribe()` call.** Useless for
  consecutive interpretation. Run the encoder + one decode step per VAD
  utterance (`mlx_whisper.decoding.detect_language`) to build a per-turn
  language map, then transcribe each language's regions in its own pass.
- **VAD threshold is the whole ballgame.** `silencedetect` at −32dB covered only
  54% of the audio and silently dropped ~12 minutes of real speech. Measure
  coverage at several thresholds before trusting it; −48dB/0.25s gave 82%.
- **Don't pad clip ends to hide VAD slop.** A 0.45s `pad_end` is exactly what
  makes you hear the interpreter's first syllables. Instead subtract the English
  utterances (widened ~0.35s at the head) out of every kept range. That both
  trims tails and removes English turns that gap-bridging had swallowed whole.
- **Never trust a bleed metric built from the English decode pass.** That pass
  emits segments over Korean audio too, often containing the *same Korean text*.
  Measure against the langid utterances instead — it was 115s, not 893s.
- **Only one MLX process at a time.** Stray processes from earlier retries don't
  error, they just contend for unified memory: 2–3x slowdown and silent kills.
  `pgrep` before launching, and checkpoint long jobs so a kill isn't fatal.
- **Anchor translations to source timestamps, not segment ids.** Re-segmenting
  is routine; positional ids make every existing translation worthless.
- **`+faststart` writes the moov atom last** — a killed render leaves an
  unplayable file, not a truncated one.
- **Splicing an external video**: drop the room-capture span in `sections.json`,
  then concat `before + video + after` in one ffmpeg pass with `split`/`asplit`
  and two `select` filters. Frame-exact, single encode, no intermediate files.
  Match `loudnorm` `input_i` between sources first.

### Correction: diarization, not language ID (same day)

The language-ID approach above is **wrong** for consecutive interpretation, and
the way it failed is worth remembering:

- `detect_language` pads each utterance to a 30s mel window using *surrounding*
  audio. A short English turn inside a Korean stretch therefore scores Korean.
  Roughly half the interpreter survived a cut that measured as clean.
- **The bleed metric was circular.** It counted "audio langid called English"
  inside clips the planner had built by subtracting "audio langid called
  English". It reported 0.00s while whole translated sentences were audible.
  A verification metric must come from a different signal than the one that
  produced the artefact.
- The fix: `pyannote/speaker-diarization-community-1` on MPS, 33x realtime for
  73 minutes. It asks who is speaking, not what language, so the interpreter is
  separated by voice. Identify which cluster is the speaker by Hangul ratio in
  the transcript text, and sanity-check against a span whose language you
  already know (an all-English announcement block: the speaker scored 0s there).
- Diarization is not perfect either - it merged a few short interpreter turns
  into the speaker's. Catch these by decoding each kept clip **in isolation**
  (`pcm[a:b]` alone, so nothing surrounds it) and flagging Latin-script output;
  subtract what you find and re-plan. Two passes took it to 0s.
- That per-clip isolated decode doubles as the clean transcript. The two-pass
  ko/en transcript is unusable for measurement because both passes emit text
  over the same audio.
- Verify the *rendered file*, not the plan: decode random windows of the output.

Env note: whisperx/pyannote live in `~/Documents/shepherds school` (nix + .pip).
`torchaudio` has no working backend there - read 16k PCM wav with `wave` +
numpy. Pass the HF token via `HF_TOKEN=$(tr -d '\n' < ~/.cache/huggingface/token)`.

### Local editor UI (web) — gotchas worth keeping

- **Use `localhost`, not `127.0.0.1`.** The Chrome extension cannot inject into
  the raw-IP origin, so screenshots fail with "script injection timed out".
- **A background Chrome tab throttles media preload**: `<video>` fires `stalled`
  and never issues a network request at all. Symptom looks like a broken range
  server; the server log showing *zero* requests is the tell. Focus the window.
  Synthetic clicks/keys also don't land in an unfocused window.
- **Pin canvas heights in CSS.** Setting `canvas.height` from `clientHeight`
  without a fixed CSS height re-lays the element out taller every frame until
  the page hangs — no console error, just "page busy".
- **Never stream an open-ended range in full.** Chrome opens video with
  `bytes=0-`; writing 565MB into a socket it stops reading blocks the thread.
  Cap open-ended 206s (4MB) and let the client ask for the next window. Send
  `Cache-Control: no-store` — an aborted giant response poisons the cache and
  Chrome then replays it forever without re-requesting.
- **Seeking before `loadedmetadata` throws**, and the throw aborts the rest of
  the caller — here it silently killed clip selection. Guard every seek.
- **Add an in-page self-test** (`?selftest=1`) that drives the real handlers and
  reports to the server console. It verified all 14 interactions when no
  synthetic input could reach the page.
- Two Claude sessions editing one directory corrupts it: a patch of one matched
  a line in the other's file and injected a call with no definition.

### v4: midpoint cuts (2026-09-09)

- pyannote's turn for the main speaker runs **~0.6s past his last sound** (median),
  while the interpreter's turn starts only ~0.15s before their first sound. So the
  diarized gap (median 0.35s) understates the acoustic silence (median 1.31s), and
  "cut at the midpoint of the diarized gap" lands safely inside real silence with
  ~0.75s after the phrase. Measure this before choosing a guard — the bars lie
  asymmetrically.
- When re-planning with `--exclude-verified`, pass **every** verify file. Renaming
  the first-pass results to `verify_pass1.json` silently dropped the 6 leak spans
  it held, and they came straight back in v4 pass 1. Now `--verified a,b,c`.
- The editor prefers `cutplan_edited.json` over `cutplan.json`; when swapping the
  baseline, move the user's edits aside by name (`cutplan_edited_v3.json`) — never
  delete them.

### v5: keeping a verbatim tail, and the OOM at the splice join (2026-09-09)

- `10_splice.py`'s single-pass `concat=n=3` **gets SIGKILLed by macOS jetsam** on a
  long insert. concat cannot emit segment 2 until segment 1 drains, so the whole
  inserted stream is buffered as raw frames: 140s of 720p30 is ~5.8 GB. It died
  twice at exactly `time=00:22:30`, right at the join. `10b_splice_parts.py`
  encodes the three pieces separately with identical parameters and joins them
  with the concat demuxer (`-c copy`); memory stays flat and the join is still
  frame-exact. Prefer it for any insert longer than a few seconds.
- A backgrounded `nohup ffmpeg ... &` inside a short-lived shell gets killed when
  the harness reaps that task. Make the long-running command **be** the background
  task (`run_in_background: true` on the ffmpeg/python call itself).
- `--insert-src` partitions clips by `src_end <= insert_src`. If the speaker's
  "let's watch the video" line survives the cut, the split point must sit **after**
  that clip, or the insert plays before its own introduction. Check for clips
  inside the `drop` span before rendering — one clip overlapping it is the tell.
- To keep a span verbatim in the audio but subtitle only one speaker, mark the
  section `mode: "all"` **and** make sure `segments.json` holds no segments for
  the other voices in that span. `05_render.py` adds every English segment that
  falls inside an `"all"` section to the English track, so an unfiltered
  `segments.json` will re-introduce the interpreter and the song lyrics.
- Hand-edited clip boundaries orphan translations: an anchor overlapping <50% of a
  re-cut segment leaves it untranslated. Re-check coverage after every editor save
  (24 body fragments were silent after the v5 edits).
- `11_subs_splice.py` lays two independently-timed cue lists together and leaves a
  few stranded fragments and overlaps. `12_subs_tidy.py` folds short ASCII tails
  back (working on a dual cue's **last line**, since the first lines are Korean),
  drops cues that are bare punctuation, and clamps what is left.

### Re-transcribing the rendered cut beats re-timing from source (2026-09-10)

- Subtitles built from source-time segments inherit the *source* segmentation. After
  hand-editing clip boundaries, an anchor that overlaps its re-cut segment by under
  50% drops out entirely: 24 body fragments went silent that way. Decoding the
  **finished file** (`20_retranscribe.py`) puts word-level timings on the output
  timeline, so nothing drifts and every gap is explicit.
- Carry the existing English across rather than re-translating: match each anchor's
  source span to the new ASR words, and the anchor inherits an exact output span.
  269 of 278 anchors re-timed this way; only 8 real gaps needed new prose.
- Measure the result on the cue windows, not on the timestamps: decode each cue's
  own span and compare to the cue text. Median match went 0.86 -> 1.00. A
  global "how far did cues move" metric said median 0.00s and hid everything —
  the errors were per-cue (p10/p90 of ±0.5s), not a fixed offset.
- An energy-onset detector is a poor alignment metric for continuous speech: it
  needs ~200ms of silence before each onset, so it matched under half the cues
  and could not separate good timing from bad. Don't report it as evidence.
- Whisper's language forcing matters per region. Forcing `ko` over a span where the
  congregation reads Scripture **in English** yields "3, 1, 2, 3 이 말씀은"; the same
  span forced to `en` gives the verse cleanly. Decode ambiguous spans both ways.
- Splitting a long cue strands short tails ("this.", "son?") in cues of their own.
  Split at 76 chars rather than 84 so a piece wraps to two lines, then fold any
  sliver under 0.65s back — including past terminal punctuation when the gap is
  under 60ms, which only ever happens mid-split.
- Two anchors can claim overlapping ASR words and land on the same instant; laying
  both out squashes the first to an unreadable 0.35s. Merge cues starting within
  0.35s of each other instead.

### Dubbing: candidate scan (2026-09-10)

- IndexTTS-2 is out on this machine: bilibili Model Use License and CUDA-only.
- Chatterbox (Resemble AI) fits: MIT, MPS support, zero-shot cloning from ~5s,
  `exaggeration`/`cfg_weight` for emotion. Scan found no network calls, no install
  scripts, no setup.py hooks, and `weights_only=True` on the model loads.
- Two things to know before installing it: `resemble-perth` is pulled from a git
  **branch** (`@master`), not a pinned commit, and `gradio` is a hard dependency
  you do not need for batch synthesis. Install into a throwaway venv.
- Every Chatterbox output carries Resemble's Perth neural watermark. Disclosed,
  and worth keeping for a cloned-voice deliverable.

### Dubbing proof of concept: results (2026-09-10)

- Chatterbox on MPS clones cross-lingually: a **Korean** reference produced fluent
  **English** in the same voice. Cosine similarity on Chatterbox's own voice
  encoder was 0.859 against the reference, versus 0.912 and 0.808 for two other
  real recordings of the same speaker and 0.696 for a genuinely different speaker.
  Treat the number as indicative, not proof: the encoder that scores it is the one
  that conditioned the generation, so the baselines are what make it meaningful.
- English runs *shorter* than the Korean it replaces: median spoken/slot ratio
  0.79 over 19 lines, so most lines need stretching, not squeezing, and a 1.35x
  squeeze ceiling was hit only once. Time-fitting per line with `atempo` (chained
  in 0.5-2.0 stages) kept every line inside its slot.
- Group cues into whole sentences before synthesis. Reading-sized cues make the
  TTS stop mid-clause and the prosody falls apart.
- Two environment traps: nix's `PYTHONPATH` leaks into a uv venv and breaks cffi
  (`env -u PYTHONPATH -u PYTHONHOME`), and `resemble-perth` needs `pkg_resources`,
  so `setuptools<81` — with setuptools 84 the watermarker silently becomes `None`
  and Chatterbox dies with `'NoneType' object is not callable`.
- `exec cmd | grep | tail` does not do what it looks like: the process vanished with
  an empty log. Run the command plainly and redirect to a file. Also, `tail -N` in a
  background pipeline buffers everything until exit, so there is no live progress.

## Chinese subtitles for English sermons (2026-09-17)

Goal: a zh-Hans subtitle track on a published sermon within 2-3 hours, for
broadcast to a Chinese-speaking location watching a YouTube link on a screen.

**Do not burn subtitles in.** It seems obvious for a room (nothing to enable,
you control the size) but it is the wrong call: burning in requires re-uploading,
and YouTube's transcode for a ~45 min video reaches 720p only after roughly 1-3
hours. That is the entire budget. Burned-in text also looks worst at the low
resolutions YouTube serves first. A caption track needs no transcode at all and
renders crisply at any resolution.

**The "someone has to press CC" objection is solvable.** An embed URL with
`cc_load_policy=1&cc_lang_pref=zh-Hans` forces captions on. Both parameters are
current. This removes the only real advantage burn-in had.

**YouTube already auto-translates into zh-Hans**, so there is a free baseline to
beat. It is beatable: its English ASR keeps filler ("um"/"uh": 68 vs Whisper's 2),
has a third of the commas, and 84% of its cues end mid-sentence versus Whisper's
45%. Machine translation is then fed sentence fragments. Note YouTube throttles
auto-translated tracks (HTTP 429 on repeat fetches) -- fine for a viewer, not
scriptable.

**Whisper is far cheaper than assumed**: mlx-whisper large-v3-turbo did 69.8 min
of audio in 107s, i.e. **39x realtime**. Do not estimate this from memory; an
earlier guess of 8 minutes was 4x too pessimistic and led to the wrong
architecture.

**Translate sentences, never cues.** Same lesson as the Korean bilingual cut.
English/Chinese word order differs too much for fragment translation. Re-cut the
ASR into sentences using word timestamps, translate those, then split the Chinese
across the English sentence's span.

**Detecting sung worship: use rate and length, not repetition.** A repetition
test flags a preacher's deliberate rhetorical repetition as lyrics (it flagged
"It's not the ground that is holy..." as song). Measured separation on a real
sermon: sung ~1.18 words/sec over ~13.4s; speech ~2.94 words/sec over ~3.6s.
Require slow AND long AND adjacent to another such line.

**Whisper hallucinates on silence** exactly as the transcribe skill warns:
"Thank you." repeated 12x on a ~30s cycle after the service ended. Detect by
identical short text in *adjacent* sentences; scattered "Right?" through a sermon
is real speech, not hallucination.

**CJK subtitles need their own wrapper**: 16 full-width chars/line, 2 lines,
break after Chinese punctuation, never start a line with closing punctuation,
~9 chars/sec reading speed. Sub-second cues cannot simply be stretched (there may
be no silence to borrow) -- merge them into a neighbour instead.

Code: `youtube/zh_subs/` (README there). Trial output for 2026-08-09:
`youtube/work/S-A7wyAHLxk/`.

## Subtitle review editor + local media playback (2026-09-19)

**Python's `http.server` has no Range support.** `SimpleHTTPRequestHandler` ignores
the `Range` header and returns 200 with the whole file, so an HTML5 `<video>`/`<audio>`
served from it cannot seek. `make_editor.py` carries a `RangeHandler` that adds 206
responses, `Accept-Ranges`, suffix ranges and 416. Also set
`protocol_version = "HTTP/1.1"` and use `ThreadingTCPServer`, or streaming media
blocks every other request on the page.

**Chrome will not load media in a hidden tab.** `visibilityState === "hidden"` means a
`<video>`/`<audio>` element never issues its network request at all: `readyState` stays
0, `networkState` stays 2 (LOADING), and **no error fires**. `fetch()` to the same URL
works fine in the same tab, which makes it look like a media/codec bug. Any browser
automation running in a backgrounded window cannot verify media playback, full stop —
diagnose with `document.visibilityState` before chasing codecs.

**`-f "bestvideo[ext=mp4]"` also matches VP9-in-MP4.** yt-dlp now offers VP9 with
`ext=mp4` (format 605), which Safari will not play. Pin `vcodec^=avc1` when the output
is for a browser you don't control.

**Progressive format 18 is the one SABR blocks.** It is tempting because it is already
muxed, but it 403s; DASH video+audio works. See [[ytdlp_sabr_hls_workaround]].

**For a review tool, download audio and prefetch it to a blob.** 32k mono AAC of a
110-minute service is 29 MB (vs 282 MB for 360p video). Small enough to `fetch()` once
and `URL.createObjectURL()`, after which every seek is a local demux with zero network —
faster than both YouTube and a range-served file. Pass `-movflags +faststart` or the
browser must fetch the file's tail before it can report a duration.

**Don't cut to the sermon span to save bytes.** A cut that isn't frame-accurate shifts
every timestamp; making it frame-accurate (`--force-keyframes-at-cuts`) costs a full
re-encode of the span. Download the whole stream and keep the offset at 0.

**Translation provenance matters.** When a human corrects the English, the Chinese under
it is stale. `build_srt.py`'s `load_translations` returns which batch file each string
came from, so a re-translation (`zh_retrans.json`) can be told apart from the stale
string it replaces. Without that the "needs re-translating" warning fires forever.

## Subtitle timing invariants and how they break (2026-09-19)

**Enforce a timing invariant in a pass that runs last and wants nothing else.**
`build_srt.py` checked for overlapping cues in the middle of `build()`, and then two
later passes — minimum-display extension and sliver merging — both moved cue ends past
the point that had just been validated. Every one of those passes has a readability
motive for making a cue longer; only a final pass with no competing motive can hold the
line. A randomised search over plausible sentence timings found a real overlap in
**4084 of 20000** runs against code that looked correct and passed a fixed example set.

Related: never write `max(<readability floor>, <hard ceiling>)`. That lets the floor win.
A cue that ends up too short is a smaller problem than two cues on screen at once.

**Fuzz timing code; example-based tests will not find this.** The failing shapes were
sentences 60–150 ms apart, which is ordinary fast speech (the sentence splitter only
needs a 60 ms gap) but is nowhere near what anyone writes into a fixture by hand.
Twenty lines of randomised span generation found in seconds what hand-written cases
missed entirely.

**`-ss` with `-copyts` seeks the *absolute* source position.** `-copyts` preserves the
seek target as the frame's PTS instead of rebasing to zero — it does not make `-ss`
relative to anything. So a preview that seeks an uncut video with `-copyts` must be
handed a subtitle track on full-video time. Give it the track already re-based onto a
cut and libass draws whatever sentence sits at that number in the cut, over a frame from
somewhere else entirely — misaligned by exactly `--start`, silently, in the one tool
whose whole job is letting a human eyeball the result. `bake()` does not use `-copyts`,
rebases to zero, and is correct with the re-based track.

To check alignment claims like this, render a synthetic video with `drawtext` showing
`%{pts:hms}` and an SRT whose text names its own timestamp. The frame then states which
second it came from and which cue was drawn on it; one look settles it.

**A hand-rolled HTTP response must frame its body.** The 416 branch in `make_editor.py`
sent no `Content-Length`. Under HTTP/1.1 keep-alive that means "read until the server
closes", and the server does not close, so the next range request on that socket has
ambiguous framing. `BaseHTTPRequestHandler.send_error()` gets this right (it sets
`Connection: close` and a real length) — anything written by hand alongside it has to
do the same. Browsers do request past EOF while buffering, so this was reachable just by
scrubbing near the end.

**`sys.exit(0 if f() == 0 else 0)` is not a conditional.** Both arms were `0`, so
`apply_edits.py` could not tell a caller that lines were still queued for re-translation.

**`/codex:review` and `/kimi:review` cannot be invoked by an agent.** Both set
`disable-model-invocation: true`, as do `status`, `result`, `cancel` and
`adversarial-review`; only `rescue` and `setup` are open. On an unattended run the
review step in CLAUDE.md silently does not happen unless you substitute
`feature-dev:code-reviewer` and say so.

## Burning Chinese subtitles into a broadcast that already has captions (2026-09-20)

Melbourne 09/08 service, `mjHAolwGpoA`. First end-to-end run through review, edits
and burn-in. Most of what follows was found by rendering a frame and looking at it,
after asserting something different.

### Latin text inside Chinese lines

**`cues_for` stripped every space in the line.** Right for Chinese, which does not use
spaces and picks up stray ones from the translator — and it welded names together, so a
man who introduces himself as Joshua Choi appeared as `我叫JoshuaChoi。`. Whitespace still
goes, except between two Latin word characters.

**Then the same bug in the other axis.** When no punctuation break fits, `wrap()` picks
the break by width alone, which is fine for Chinese and cuts Latin words in half:
`Practi / cing the Way`, `Na / than Choi`, `Kevin Ki / m`. Both fixes are one idea —
Chinese breaks anywhere, Latin does not.

The test for this has to be per word, not per adjacent character pair. `Kevin / Kim`
breaks at a space that `.strip()` then eats, so the two lines end `n` and begin `K` and
look identical to a mid-word cut. Assert instead that every Latin word in the source
survives whole on some line.

### libass geometry, measured rather than assumed

**PlayResY is 288 whatever the source height.** So `FontSize` and `MarginV` are
fractions of frame height — size 22 is 7.6% of it — and a size chosen on a 720p preview
renders identically on the 1080p master. Measured by rendering the same style twice: on
a 720p source `MarginV 38` put the box 91px up and `MarginV 10` put it 21px up, and the
28-unit difference is exactly 70px = 28 × 720/288. Assuming the script resolution was
the video height made every margin wrong by 3.75×.

**`Alignment` is read in legacy SSA numbering**, where 4 is "toptitle" and 8 is
"midtitle". ASS-style `Alignment=8` therefore renders middle-**left**, not top-centre,
because 8 carries no horizontal bit. Top-centre is 6.

### The church burns its own English captions into the broadcast

Two different overlays, and they constrain placement more than size does:

- the spoken caption sits at **84.0%–87.4% of frame height**, bottom-anchored, so a
  two-line English caption grows upward and its bottom edge stays put;
- scripture slides fill the **left half** and reach down to ~92%.

**There is no room beneath the English caption.** It leaves 36 script units of clear
space and a two-line Chinese cue needs about 51 even at size 22. The real options are
above it, over it, or top of frame — and "below" should not be offered.

**A `BorderStyle=3` box cannot mask anything.** It is only as wide as its own text, so
Chinese laid over a longer English line leaves the ends of that line poking out either
side. Covering the English needs the band painted edge to edge first (`drawbox`), which
is what `--mask-english` does.

### Choosing a style

Put the frames behind buttons, not down a page. Two points of font size is invisible
side by side and obvious when the frames swap in place. Pick the sample moments for
**what is already on screen** — clean shot, spoken caption, scripture slide — not for
what is being said; the right answer differs between them. `preview_styles.py` renders
the placement × border × size cross product for this.

### Reviewer edits

The reviewer's corrections doubled as proper-noun confirmation, which is worth more than
asking: Yoonah, Narae, Pios/Pius, Gold Coast (ASR "Cocos"), and "my wife" in place of a
mis-heard name. Ask for the review before asking about the names.

**Most corrected lines are mid-sentence fragments**, so check the seams, not the lines.
`…超过你` / `所能想象。` only works as a join. One pair said "influenced" twice across the
seam and read fine line by line.

**Where the reviewer leaves an ASR error uncorrected and context contradicts it, flag
it rather than silently follow the corrected English.** Two survived this run:
`who's gonna live` (parallel with "who's come to church" makes it *leave*) and `a home
that you will never have` (the sense is plainly *never lose*).

### Getting a big file to someone

**`yt-dlp -F`'s FILESIZE column is a peak-bitrate estimate and can be wildly high.** It
predicted 1.65 GiB for the 720p track of this stream; the file came down at 346 MB. A
service stream sits on static wide shots and compresses far below its quoted bitrate, so
do not refuse a resolution on that column's say-so.

**Uploading to Drive or GCS does not route around an uplink bottleneck.** When the
tailnet path is already `direct` (check `tailscale status`), the bytes leave the machine
at full uplink speed; pushing them to Google sends them up that same pipe first and adds
a second download. The only lever is file size.

**CRF is quality-targeted, so its output size varies with content.** CRF 20 at 1080p
produced 1.04 GB for 64.6 minutes. When a size has been quoted to someone, target the
bitrate instead: `-b:v 700k -maxrate 1200k` landed 428 MB against a 420 MB estimate.
Re-encode from the finished bake rather than re-rendering subtitles.

## Delivering Traditional when the translation was done in Simplified (2026-09-21)

**Know who the reader is before writing down why.** The subtitle work exists for
**one viewer on the Gold Coast**. The first sermon subtitled was the Melbourne
service, and I wrote "the Melbourne congregation reads Traditional" into four
files — the campus in the video is not the audience for the subtitles, and a
single reader is not a congregation. It changes what you can generalise: one
person's preference is not a campus policy, and the next request may come from
someone who reads something else.

The viewer praised the Simplified translation and asked for Traditional.
**That first half decides the method.** Convert the script, do not re-translate:
the wording is the thing that worked, one glossary stays authoritative, and the
whole back catalogue converts without anyone re-reading it.

**OpenCC config choice is not cosmetic.** `s2tw` changes characters only.
`s2twp` also swaps vocabulary to Taiwan terms — 軟件 to 軟體, 信息 to 資訊 — which
is precisely the reviewed wording. Reaching for the "more localised" config would
have quietly undone the approved text.

**Simplified merged characters, so conversion is not a lookup**: 发 is both 發 and
髮, 干 is 乾 and 幹, 后 is 后 and 後, 只 is 只 and 隻, 面 is 面 and 麵. OpenCC
resolves these by phrase and gets them right. The one it misses is **里** (里 the
distance unit vs 裡 inside): a 裡 whose preceding word is absent from the phrase
table stays 里, so `教會里面` converts wrong while `心裡面` converts right.

**Report the narrow thing, not everything.** Flagging all nine merged characters
produced 73 hits on one sermon, every one correct — noise that teaches you to skip
the report. Narrowed to 里 it produced eight, all `公里`, all correct and checkable
in three seconds. A report nobody reads is worse than no report.

**Variant is visible.** Taiwan writes 裡, Hong Kong 裏, and it appeared 76 times in
one sermon. Defaulting is fine; assuming silently is not — ask which the receiving
campus wants.

**A derived artifact has to be regenerated after every rebuild.** The zh-Hant track
comes from the zh-Hans one, so re-running `apply_edits`/`build_srt` without
re-running the conversion silently ships the pre-edit wording.

## Subtitling a produced course instead of a service stream (2026-09-21)

Eight Practicing the Way sessions, 218 minutes, English SRT + Traditional SRT +
burn-in each. The pipeline was built for Heartbeat's own service streams and
mostly transferred; what follows is where the assumptions did not.

**`prepare.py` is YouTube-only.** It fetches with yt-dlp and there is no local-file
path. For files already on disk, extract the 16 kHz mono WAV with ffmpeg and write
`meta.json` by hand with `offset: 0` — a produced video has no worship set to skip
past, so there is no sermon start to find. Everything downstream only reads the
workdir, so it does not care where the WAV came from.

**The song detector is a liability on material with no singing.** It fires on
`wps < 2.0` over `> 8s` in runs, which is sung worship — and is also exactly what a
quotation read slowly over a music bed looks like. On session 05 it swallowed five
lines of ordinary teaching, which would have been 84 seconds with no subtitle at
all. Added `--no-song` to `filter_song.py`. The hallucination detector stays on and
earned its place: session 06 had ten "Thank you." loops, and checking the
neighbouring indices confirmed the stretches really were silent (the loops were
*consecutive* sentences with nothing between them, 940s–1008s).

**Fourteen parallel translators will not agree with each other.** Within a batch a
term is consistent; across a course it is not. Dallas Willard came back as 魏乐德
from three agents and 达拉斯·威拉德 from a fourth — in the *same session*. One agent
dropped a name entirely (Tozer), leaving "called it…" with no subject. Wrote
`check_consistency.py`, which surveys watched terms across every batch and reports
each rendering with the sessions it appeared in. Pin recurring proper nouns in the
glossary *before* fanning out; a name with no settled Chinese form should stay in
Latin script, because a plausible transliteration the reader has never seen is
worse than the English — they cannot look it up.

**Check what the consistency report flags before "fixing" it.** Of five flagged
terms, three were correct: lowercase "practicing the way of Jesus" is the ordinary
verb and not the course title; "apprentice in the family trade" is the ordinary
verb and not the course's 学徒; and "whoever wants to be my disciple" is CUV wording
(若有人要跟从我), where Scripture outranks the glossary by the brief's own rule.

**The 里 survivor rate depends entirely on the subject matter.** On one sermon all
eight were 公里 and correct. On this course seven of nine were wrong, every one the
locative after a noun the course says constantly — 教會里, 指南里. Added a narrow
post-conversion fix table to `to_traditional.py` keyed on those nouns, which leaves
transliterated names alone (拉里 for Larry, 諾里奇 for Norwich both survived
correctly). Fix it in the converter, not the output: the Hant track is derived and
regenerating it discards any hand edit.

**An English track needs its own shaper, not the CJK one.** `latin.py` mirrors
`cjk.py`'s API so `build_srt.py`'s timing machinery — the overlap ceiling, the
minimum-display pass, the sliver merge — is reused by pointing its module-global at
the other module (`build_srt.cjk = latin`). Two bugs this surfaced, both invisible
until measured:

- `_merge_slivers` joined two cues' text with no separator. Correct for Chinese,
  and it glues English words together ("onyour", "doeslook"). Now goes through a
  `join()` hook that each shaper defines.
- Splitting a long sentence by *target position* rather than by width degenerates
  badly at high n: a 348-character sentence became 35 cues, most 0.2s holding one
  or two letters. Greedy width packing cannot do that.

Measure the output rather than reading it. 3080 cues across eight tracks, checked
for over-wide lines, >2-line cues, sub-0.55s cues, glued words, reading speed and
overlaps — and then check the checker, because two of the eight "defects" were the
QA script's own bugs (a CamelCase book title, and a trailing newline on the final
cue that split into a phantom third line).

**`fc-list` decides which fonts exist, not the Mac.** PingFang TC is installed and
fontconfig matches *zero* of it, so libass cannot use it — and naming a font libass
cannot find draws empty boxes rather than erroring. `Heiti TC` is the Traditional
sans that is actually visible; `Songti TC` is the serif. Verify by rendering a frame
and looking at it.

**Choose burn-in style against the frames, not the defaults.** This course cuts
between talking heads on pale plaster, cream motion-graphic cards, and letterboxed
B-roll. White text vanishes on the cream cards, which forces a backing and rules
out an outline. The sermon defaults (size 22, margin 38, 62% box) are tuned for a
bright stage wash and read as a slab here; size 17 / margin 18 / `--back &H78000000`
sits back into the picture. Added `--back` to `bake_subs.py`. Full notes in
`youtube/ptw-course/TYPOGRAPHY.md`.

**A `nohup`'d job inside a backgrounded Bash tool call does outlive the wrapper.**
The task reported "completed" with three sessions unbaked, and the encode was still
running — `pgrep` showed it. An mp4 mid-encode has no moov atom yet, so `ffprobe`
calling it invalid means "still writing", not "corrupt". Poll for the artifacts, not
for the task status.

## Google Drive access (2026-09-22)

**Use rclone, not a Drive MCP, to move files to and from Drive.** Remote `gdrive:`
(full `drive` scope, rclone's own OAuth app) is set up; `rclone` is in `shell.nix`.
The config at `~/.config/rclone/rclone.conf` is encrypted; `.envrc` sets
`RCLONE_PASSWORD_COMMAND` to read keychain item `heartbeat-rclone-config`, so no
prompt. Agents whose shell skips direnv (Claude Code's Bash tool) run
`direnv exec . rclone ...` from the repo root. Google's official Drive MCP
(`drivemcp.googleapis.com`) was a dead end for this: it needs your own OAuth client,
consent screen and scopes in a Cloud project (none of which Terraform can create),
and it passes file bytes as inline base64 through the model's context, so large
files can't go through it at all. The OAuth consent screen is per project: a client
made in the BookStack project shows "bookstack" on Google's sign-in page.

**Run `test_pipeline.py` as a script, never under pytest.** Its `check()` harness
records a failure and carries on, so pytest reports "17 passed" — one per function
— while a check inside one of them is failing. The script reported 113 passed,
1 failed on the same code. Then mutate the fix back out and confirm the new test
fails: the join test caught `'onyour mark'`, the exact string seen in the wild.

**rclone's built-in Google app has a shared per-minute request quota.** Uploading
4.2 GB of course videos with the defaults (64M chunks, 4 transfers) hit
`403 Quota exceeded ... Requests per minute` on rclone's project, and one 267 MB
file failed all three attempts, re-sending ~15 GB and stretching a 6-minute ETA to
2.5 hours. Rerunning with `--drive-chunk-size 256M --tpslimit 1 --retries 10
--low-level-retries 30` uploaded it in 30 seconds. Use those flags for large
uploads, and finish with `rclone check <src> <dst> --one-way --checksum`.

## Delivering to the Sydney media team (2026-10-04)

- **Deliver to HBC Media › Translated Sermons with rclone.** No Drive MCP and no Google Cloud tokens are needed; the steps are in `sermon-chinese-subtitles` step 9. List the folder first: the file was already there, uploaded by hand from the tailnet link, and `rclone check --checksum` proved it identical.
- **Taildrop cannot send to `syd-media-mac-mini`.** It is owned by `media.sydney@`, and `tailscale file cp` fails with "peer is owned by a different user". The tailnet fallback is `tailscale serve --bg 8777` in front of `make_editor.py --serve`, then handing over `https://<this-host>.<tailnet>.ts.net/<file>`. The path ran over DERP(syd), not direct.
- **They chose the full CRF master (579 MB) over the 377 MB re-encode.** Offer both sizes rather than assuming small. The source stream was only ~0.7 Mbps, so nothing bigger than the master adds quality.
- **filter_song.py misfired on a slow-spoken story.** All 9 "song" lines were speech (a golf anecdote and the Greek exegesis). Read them before batching.
- **Names stay in Latin script** (John Mark Comer, Moody Bible Commentary). The user asked for this explicitly after seeing 約翰·馬克·科默.

## Logo motion + media kit (2026-10-04)

- **Render motion graphics as a pure function of time.** `brand/logo-motion` drives SVG via `frame(scene, state, t)` and captures each frame with puppeteer-core (system Chrome) piped to ffmpeg. The same code plays live in `brand/report.html`, so preview and MP4 never drift. 96 MP4s (16 anims × 3 aspects × 2 backgrounds) render in ~8 min and weigh ~100 KB each.
- **Review motion with contact sheets, not videos.** `npm run motion -- --sheet` tiles 12 frames per animation into one PNG; `--at <t>` gives one full-size still. This caught a clip that moved with its content, a 0.5-unit sliver leaking from a mask, and a zoom that sat on a white frame too long.
- **SVG ids are document-global.** Several live stages on one page all resolved `url(#clip)` to the first stage's clip. Prefix ids per scene (`scene.uid()`).
- **Clip in the parent's space when the content moves.** A `clip-path` on a transformed group moves with the group, so put the clip on a wrapper.
- **Hand-copying SVG path data corrupts it** (stray zeros got inserted: `13.630-14.2`). Generate constants from the source file with a script.

### Merch mockups (brand/mockups)
- Don't ask an image model to draw the logo: Gemini (agy) and Canva both redraw the letters. Generate blank products with AI, then warp the real SVG on with a canvas triangle mesh (homography quad or cylinder) and shade it by the photo's luminance.
- White ink on dark fabric: use only ~18% of the photo's luminance variation, or the weave turns the print speckled. Dark ink on light surfaces can take the full variation.
- Mesh triangles leave hairline seams on large solid fills; grow each triangle ~1.2px radially and draw the mesh twice.
- NanoGPT images: call `POST /v1/images/generations` directly with `qwen-image` (subscription-covered). The NanoGPT MCP image tool refuses ("subscription-only billing").
- agy headless needs `--sandbox --dangerously-skip-permissions` to save an image; run it in a scratch dir. Canva's generate-image via MCP returns only a 200px preview.

### Countdown animations (brand/logo-motion/src/anims-v3.js)
- Draw clock digits in fixed-width cells (one <text> per character), not one text run: no reliance on the font's tabular figures, and each digit can animate its own tick.
- Count with n = ceil(COUNT - t) and phase = n - (COUNT - t); phase is the time since the display changed, which drives the tick animation and the once-a-second beat.
- A 5-minute countdown is ~9,150 frames per variant (about 6 minutes to render), so countdowns set `aspects: ['16x9']` and render.mjs respects it unless --aspects is passed. Check them with `--at` stills at the start, the last ten seconds and the landing, not contact sheets.

### Heartbeat Screens site (brand/screens, 2026-10-08)
- **Single-file offline pages without a bundler:** write shared code as classic IIFEs on `globalThis.HB` (no import/export) and have `build.mjs` inline `<link>`/`<script>`/font `url()` into each page. The same files load in node tests via `await import()` then `globalThis.HB`.
- **Fullscreen can be refused** ("not granted": unfocused or automated windows, frames without permission). Catch the promise and tell the operator the OS shortcut (fn F or ⌃⌘F on Mac, F11 on Windows).
- **Top-aligning small caps to big digits:** with line-height 1, measure each glyph's ink top via canvas `measureText` (actualBoundingBoxAscent vs fontBoundingBox) and offset the smaller text; Inter Tight 700 digits sit 0.137em down, capitals 0.128em.
- **Claude-in-Chrome screenshots time out on pages with a constant rAF loop** even though JS execution works; inspect over CDP (puppeteer `createCDPSession`, `Performance.getMetrics` after `Performance.enable` on each page, `accessibility.snapshot`) instead.
- **Agents porting animation maths drift** (NanoGPT used phase fractions instead of seconds, screen px instead of logo units). Check every port against the original formulas and screenshot several frames per style.
- **Parallel agents in one worktree:** give each its own files, forbid shared edits and commits, make check scripts page-filterable without deleting others' output, and have the orchestrator commit.
- **Cloudflare deploys:** Terraform runs through `bin/tf` (OpenTofu), which reads `CLOUDFLARE_API_TOKEN` from Key Vault `kv-terraform-terraform`/`tf-cloudflare-api-token`. Charles has two Cloudflare logins, and only the token under charles@heartbeatchurch.com.au sees the Heartbeat Church account (`d26a8771…`). "Authentication error [10000]" on a Pages call means the wrong login or a missing *Account › Cloudflare Pages › Edit*, not a bad ID.
- **Pages from GitHub Actions needs a stored token.** Cloudflare has no GitHub OIDC federation, so the workflow uses a Pages-only `CLOUDFLARE_PAGES_TOKEN` secret. A direct-upload Pages project can't be switched to Git integration later; that would mean replacing the project.

## Translating a designed PDF (PTW course guide → zh-TW, 2026-10-10)

The pipeline lives in `youtube/ptw-course/pdf-translate/`, which is kept local and not committed because it holds the course text, (`tools/` plus `BRIEF.md`, the translations and the patches). It uses PyMuPDF.

- **How it works:**
  1. Segment the spans into paragraph units.
  2. Redact only the English text: images and drawings are set to NONE, text to REMOVE.
  3. Set the Chinese with `insert_htmlbox`.
  4. Measure each unit on a scratch page first. Widen it if it collides; shrink the font to no less than 0.85 as a last resort.
- **Fonts:** Noto CJK OTF (CFF) breaks `subset_fonts()`: you get an 838 MB file and "Reserved charstring" errors. Subset with fontTools and convert to TTF first; the result is about 18 MB.
- **Link underlines** are separate vector lines. Remove them in their own redaction pass with `LINE_ART_REMOVE_IF_TOUCHED`.
- **Rotated tabs:** shrink the redaction rect horizontally, not vertically, or letters survive.
- **Soft wraps:** a line that ends in a space, starts lowercase, or holds a link continues the paragraph. Require the same font family to merge lines, or a verse gets merged with its reference.
- **Terms come from the official TW edition** 《天國好習慣》 (校園書房, 2026). It differs from our subtitle glossary: 生活守則 vs 生活準則, and 靈命塑造 vs 屬靈塑造.
- **BibleProject's official zh-Hant name is 聖經工程**, not 聖經計畫.
- **Book titles in lists:** use the Chinese title only, 《中文》，Author 著. Adding the English title too makes lines wrap into the next bullet.
- **CUV text** comes from the FHL `qb.php` API (version=unv). It returns 403 without a User-Agent header.

## Sermon subtitles, 2026-10-11 delivery

- **`rclone link` on a Drive file turns on "anyone with the link can view".** It is a sharing change, not a lookup. To hand over a link without changing sharing, take the file ID from `rclone lsjson` and write `https://drive.google.com/open?id=<ID>`.
- **`apply_edits.py` rewrites `overrides_zh.json`** and rebuilds the English from `sentences_marked.json`. Any manual overrides made before it runs are lost, so re-apply them afterwards.
- **The cut runs to the end of Josh's closing prayer**, which often plays over the last song. Check that `filter_song.py` didn't tag the prayer as music.
- **When `make_editor.py --fetch` gets 403s**, build the review copy from the local `audio.m4a` with ffmpeg (32k mono, `+faststart`) instead of fetching it again.

## Sermon subtitles, 2026-10-18 (Brisbane, YclhNKdXLks)

- **A just-published stream can download truncated without any error.** The first `prepare.py` pull came down at 30 KB/s and stopped at 11.5 of 91 min, and still exited 0. Always compare `stream` minutes against the yt-dlp `duration`; a re-pull ~an hour later ran at full speed.
- **Pastor Josh preaches the monthly Brisbane service in person.** He opened with ~3 min on the Brisbane campus plan before his opening prayer; the cut started there (right after the reading), not at the "message" proper.
- **Subagents sometimes merge a one-word fragment into the previous line and leave it empty** (`myself.` → empty zh, flagged "merged"). `check_batches.py` catches it; split the Chinese across the seam by hand instead of re-running the batch.

## hb-pulse (v1) on vm1 and the pulse-v2 move
- SSH direct: `ssh -i ~/.ssh/heartbeat_vm_access_key vmadmin@20.58.140.44` (IP in manifests/hb-pulse/RUNBOOK.md); the vm1 tunnel hostname may be down.
- v1 never persisted uploads: `UPLOAD_DIR` is unset, so files went to `/app/data/uploads` inside the container, not the `/data/hb-pulse/uploads` mount. Each redeploy loses them; the 6 March–April images are gone.
- Full backup: `HOST=vmadmin@20.58.140.44 SSH_KEY=~/.ssh/heartbeat_vm_access_key manifests/hb-pulse/backup-vm.sh` (pg_restore isn't on the Mac; the final check needs the hb-pulse nix shell).
- A transient DNS failure (`EAI_AGAIN pulse-db`) crashes the v1 app; Docker restarts it, and Cloudflare shows 530 meanwhile.
- pulse-v2 deploys from a prebuilt bundle with our own `manifests/pulse-v2/wrangler.jsonc` (pulse-v2 docs/deploy.md §10). wrangler refuses a first deploy whose `secrets.required` are unset unless they come via `--secrets-file`. Pipe them to `--secrets-file /dev/stdin`: `<(...)` fails with EBADF because the wrangler binary re-launches node.
- `tofu apply -target=...` does not store outputs that depend on nothing (e.g. `"https://${var.hostname}"`), so scripts must not rely on them after a targeted first apply.
- Workers custom domains need the Worker to exist, and fail if a DNS record already holds the name.
- Content moves into prod D1 as SQL (`backups/pulse-v2-content/`: `build_content.py` writes a spec, then `hb-content-sql.ts`, run from a pulse-v2 checkout at the deployed tag, writes idempotent `nod_hb_*` rows). Take `wrangler d1 time-travel info pulse` first.
- pulse-v2's `htmlToDoc` (scripts/heartbeat/convert.ts) unwraps site-relative links (it treats them as v1-internal) and turns every callout into a note. Parse authored HTML straight into the editor schema instead.
- The v2 wiki path is the slugs from the space down: `/wiki/<space>/<collection>/<page>`. Relative `/wiki/...` links are allowed in page content and open in the same tab.

## zh-Hant subtitles, guest speaker (2026-10-25, Julie Kim, `pL8YRgUKNSE`)

- **Not every sermon is Pastor Josh.** Guest Sundays: the cut starts at the introducer's line right after "This is the word of God" (grep the throwaway base ASR for it). The user asked to run to the end of the stream; the Sydney stream ended mid-benediction.
- **`filter_song.py` misses closing worship that Whisper splits into short lines** ("Jesus be the name." x10 read as speech) and silent-prayer "Thank you." hallucinations. Hand-mark them by index after reading every line after the sermon.
- **`bake_subs.py --preview` writes an HTML page with an embedded JPEG whatever `--out` says.** Pull the base64 image out to view it.
- **Low placement (`--align 2 --margin 4 --size 18 --border box`) is clean on the Sydney stream**, which has no burned English captions.
- **`tailscale funnel --bg 8777` works publicly, but `curl` from this Mac to its own ts.net name fails TLS (resolves to 100.x).** Test with `--resolve host:443:<public ip from dig @1.1.1.1>`.
- **direnv may block `.envrc` after an edit.** For rclone, run it inside `nix-shell` with `RCLONE_PASSWORD_COMMAND` exported by hand instead of approving the file on the user's behalf. Link a Drive file as `https://drive.google.com/file/d/<lsjson ID>/view`; `rclone link` changes sharing.

## Pastor Josh quote catalogue (2026-10-30)

- `youtube/josh-quotes/` contains the catalogue. It is gitignored and kept local (like `youtube/transcripts/`), because this repo is public:
  - `mining/batch*.jsonl` is the raw output of the Sonnet miners. `mining/BRIEF.md` is their brief.
  - `build_catalog.py` builds `catalog.json`.
  - `render_catalog.py` writes `CATALOG.md`, and its hand-picked highlights live in `PICKS`.
  - `cut_clips.py` writes the 720p clips to `clips/`, which is gitignored.
- **Don't trust miners' timestamps.** `build_catalog.py` finds each quote's opening words in the transcript and takes
  the `[HH:MM:SS]` marker at or before them. Untimed transcripts are mapped through a `-timed` re-transcription.
  - Check alignment by transcribing the clip with whisper-base. 77–95% quote coverage means it's aligned.
- **Our CLI transcriber doesn't force English.** Whisper guesses the language from the opening music, so whole services
  can come out as Portuguese or Welsh gibberish (02-08, 03-29).
  - Re-run them with `language="en"` and `condition_on_previous_text=False`.
  - `-retx` files are the fixed copies.
- **YouTube gives these livestreams no auto-captions**, so captions can't supply timestamps. Re-transcribe instead.
- **Blog meta `youtube_url` is sometimes the wrong upload for that date** (02-08, 08-16, 09-27). Check the transcript's
  last marker against `yt-dlp --print duration` before trusting it.
- **Some transcripts aren't Pastor Josh at all.** 05-24, 05-17, 06-28, 09-27 and 10-25 are shepherd or guest Sundays.

## Farsi + zh-Hant bilingual subtitles (2026-10-25)

- **Compare subtitle sizes by measuring glyphs on rendered frames, never by the Fontsize number.** libass Fontsize is the font's line height, so Noto CJK at 64 came out ~20% *smaller* than the old Hiragino size-18 burn. I told the user the opposite before measuring.
- **Farsi in libass needs `Encoding -1` plus a U+200F prefix**, or punctuation lands on the wrong end and Latin-initial lines run left to right.
- **cjk.split_text is wrong for single-line cues:** with one comma it yields one long piece plus one-character slivers. `build_bilingual.zh_split` balances by width.
- **Splitting by share of text keeps Farsi and Chinese pieces only roughly aligned** (the Farsi can be half a clause ahead). Each viewer reads one line, so this is acceptable, but don't promise word-level alignment.
- **Sync can be checked without listening:** Whisper base on the audio under a cue, scored against the cue's English (`qa_bilingual.py --sync`). The first run had a median of 100%.
- **Slides whose text reaches ~85% of frame height collide with the stacked Farsi line** (Numbers 6 slide). Report it; the layout is the user's call.
- **Monitor's maximum timeout is 30 min**, which is why a `chime receive --watch` listener "times out". Re-arm it; it isn't a chime bug.

## Korean subtitles on a produced video (2026-11-03, `2026 HB Church Intro (CoC)`)

- **Check a produced video for burned captions and on-screen text before choosing a style.** The house style (big, hard outline) suits sermon streams. Here the user wanted the Korean to match the built-in captions: Noto Serif CJK KR Medium, size 50, margin 44, outline 0.6, shadow 1, blur 1.5, alpha A0, on a 1080-line script.
- **Whisper drops scripture read softly over music.** Lowering thresholds didn't recover all of it. Read on-screen verses and captions from a frame strip (`crop` + `tile` + `drawtext`), which also corrects ASR errors. With `-ss` before `-i`, `%{pts}` labels restart at 0.
- **Korean terms and scripture:** 가정교회 (house church), 목자 (shepherd), 목회자 (generic "pastors"; 목사 stays a title), 개역개정 for verses.
- **In nix-shell, `sed` is GNU, so `sed -i ''` fails.** The chained command carried on and burned stale settings. Assert an edit landed before a long render.
- **The one-off scripts live in `youtube/work/hb-intro-coc/` (gitignored).** `fetch_fonts.py` doesn't fetch the KR fonts yet.
- **To sync with burned captions, read them off the frames instead of the ASR.** Apple Vision OCR over a caption-band crop of every frame gave frame-accurate on/off times (`swiftc` needs `env -i` and `-sdk /Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk`, because nix's `DEVELOPER_DIR` breaks it). Saved to `youtube/work/hb-intro-coc/english_caption_timings.json`. Write one target-language line per caption, shifting words between neighbours so each line reads naturally.

## Split Chinese + Farsi burn on a captioned video (2026-11-03)

**Compare subtitle sizes by rendered glyphs per font.** Noto Naskh Arabic at 88 balances Noto Serif CJK TC at 56; the numbers aren't comparable across fonts.

**Keep each language to one line.** Double lines covered faces. Shrink long verses with a per-line `\\fs` rather than wrapping, and check with a script that no cue has `\\N`.

**The top of the frame is the hardest background for Farsi.** The user rejected heavier weights and chose medium weight, outline 0.8, shadow 1.5, because it blends with the video's own English.

**bible.com serves NMV verse by verse through WebFetch.** Its passage view truncates and Bible Gateway's NMV page has no verse text. WebFetch quotes are capped at 125 characters, so ask for the remainder of long verses, and get a human to compare against a printed copy.

## Nemotron 3.5 ASR Streaming 0.6B vs Whisper turbo (2026-11-03)

**Corrected sermon transcripts favour Whisper.** Reviewers fix about 40 lines per sermon and leave the rest as Whisper wrote it, so plain WER against them says little. Also score the lines they changed, and use a reference not derived from Whisper, such as the intro video's own captions.

**`huggingface_hub` from `mlx-audio==0.6.4` can crash while downloading** (`process() takes no keyword arguments` in `httpx2`). Fetch the files with curl, check them against the API's sha256 values, and load the local folder.


## Sermon backfill (2026-11-11, 01/11 + 08/11)

- **Finding gaps:** `ghost-list-posts.mjs --tag sermons --status all --limit 80` and walk the Sundays. Posts before April 2026 are NOT tagged `sermons` (they exist untagged), so a tagged listing makes Jan-Mar look missing. "Backfill" means the recent run of missing Sundays only, not old gaps.
- **Per-campus streams now carry the campus in the title** ("Heartbeat Church Sydney - Sunday Service 1/11/2026", "...Gold Coast...", "...Brisbane..."). That is not a sign of a shepherd Sunday: on 01/11 and 08/11 every stream was the same Pastor Josh sermon. Grep each transcript for "I'm preaching" / the passage before planning more posts.
- **Pastor Josh may preach the same sermon twice in person** (Brisbane morning, Gold Coast afternoon on 08/11: "I already preached the message in Brisbane"). One post.
- **A campus's own upload can be too short to hold the relayed sermon.** The 08/11 Brisbane upload (84 min) started 20 min before the Sydney relay, so the sermon would end at ~113 min. Embed the complete relay instead.
- **17/05 on the main channel is a replay of the 12/04 Melbourne sermon** (already posted as "Well Done for Surviving One More Day"). No post needed.
- **`yt-dlp -j` hit "Sign in to confirm you're not a bot" but the following download of the same video worked**; just retry metadata with `--print`.
- **The main transcriber CLI has no language flag.** For these runs, call `mlx_whisper.transcribe(..., language="en", condition_on_previous_text=False)` directly.

## PTW course: Korean + zh-Hant burn, session 06 (2026-11-13)

- **The PTW zh tracks can drop spoken Bible quotes.** Session 05's ASR lost the quote after
  "He writes," (181.9-199.5s) and "Jesus said," (700.3-710.6s): the gap audio is -25 dB speech.
  Check: re-transcribe the full file with whisper turbo + `word_timestamps=True`,
  `condition_on_previous_text=False`, and list words outside every speech sentence span
  (±0.6s). For session 06 only "Thank you." hallucinations remained, so it was clean.
- **Silent course cards need translations too.** PTW's Personal Reflection card holds the
  questions on screen for ~5 min with no voice. `ptw-course/ko/ko_zh_ass.py --cards` renders
  them as a KO|ZH panel in the card's empty lower band, plus inline terracotta (#B06A5A)
  translations under cream title cards. Card start and end times: run a 16x9 mean-colour pass
  at fps=4 (cream ≈ 224,219,212; terracotta has r-b > 40). ffmpeg's `scene` detection misses
  these cross-dissolves.
- `build_bilingual.load()` globs `<lang>_*.json`, so input files named `ko_in_*.json` get read
  as outputs and crash. Keep translator inputs out of `batches/`.
- Drive: PTW course videos live in their own course folder (session-NN-*/ subfolders; ID in
  agent memory), not HBC Media › Translated Sermons.

## ASR clean-up before review (2026-11-15)

Decided by Opus 5.5, for Charles's request to "only correct a few" lines:
- **Whisper's word confidence finds only about half of what reviewers fix.** On mjHAolwGpoA, p<0.4 flagged 18 of Charles's 38 corrections. "Harpete Church", "John Mark Homer" and "No man is in Ireland" came out at p≈0.97.
- **So a Fable agent reads the WHOLE transcript** (`ASR_RESOLVER_BRIEF.md`). Scored blind against those 38: it made the substantive fix on about 30. It missed 6, mostly punctuation and grammar, which the brief says to leave. It also fixed about 25 real errors the reviewer had missed ("accept your call", "Rambo", 1 Tim 4:7 "irreverent"). Unusual name spellings (Narae, Pios) still need a human. Cost: about 100k tokens and 2 minutes for a 60-minute sermon.
- A second hearing of suspect spans (`asr_suspects.py`, large-v3 + turbo with a vocabulary prompt) takes about 6 minutes per sermon and gives the resolver evidence beyond context.
- Fixes land **before translation**, so the translators work from the clean English and only the reviewer's own edits need re-translating.
- Editor: on a phone it shows English only. "Send to Claude" POSTs to the server, guarded by the `?k=` token because the page sits on a public funnel. `#check` opens the doubts filter directly.
- chrome-devtools MCP could not connect. For a phone-width check, serve a page that iframes the editor at 390px and screenshot it with headless Chrome. `--window-size=390` alone overflows (min window width).
- **First live run (GrJrEeRagdg, Sydney, Romans 12):** Fable fixed 26 lines and gave options on 27. Charles sent back 11 edits, all names. Save those names to `asr_vocab.txt`.
- **Find the sermon span in ONE turbo run over the whole service.** Mark sentences outside it `kind: outside` and keep the offset at 0. That saves a second transcription, and the burn still cuts with `--start/--end`.
- **Charles switched to Farsi on top (`--layout split`) on 2026-11-15**, and asked for subtitles that are slower and longer. Measured glyph widths: ZH 90 ≈ 62 px/char, FA 94 ≈ 22 px/char. Build with `--zh-max 26 --fa-max 70 --linger 0.8` (QA takes the same max flags). That gave 905 → 766 cues, a median of 2.9 → 3.8 s, and half as many sub-1.5 s flashes.
- **OpenCC s2tw turns 教你系统 into 教你係統,** because it reads 你係 as Cantonese "you are". Grep the cues for 係統 before burning.
- **The sandbox blocks curl to this Mac's own funnel.** Test it with `dangerouslyDisableSandbox` and `--resolve` to the public IP.

## Farsi + zh-Hant burn, 2026-11-01 (YoAGy5khXD4)

- **The 1080p H.264 source is only about 0.74 Mbps, whatever `yt-dlp -F` says.** Format 137 lists 5019k, but that is a peak estimate; the real file was 594 MB for 107 min. VP9 1080p (248) is about the same size and a little sharper by crop comparison. Without `--js-runtimes node`, YouTube offers fewer formats. When the burn looks soft, crop the source and the burn at the same frame before blaming the encode: CRF 20/veryfast was visually transparent against this source.
- **`yt-dlp -f 248` from a post-live stream writes unindexed WebM fragments** (duration N/A, "unknown-length element" spam). Remux with `ffmpeg -fflags +genpts -i x.webm -c copy x.mkv`, then mux in the audio with `-map 0:v -map 1:a -c copy`.
- **A post-live stream's listed duration can exceed the media.** The listing said 6433 s, but every download was 6415.7 s, ending mid-benediction. Re-downloading doesn't recover the difference.
- **Pause the review editor's English only, and translate in parallel.** The editor keeps edits in localStorage, so rebuilding `editor_zh.html` once translations land is safe. `apply_edits.py` only queues zh; translate the same queue into Farsi as `fa_retrans.json`. `build_bilingual.load` sorts `*_retrans.json` after `*_N.json`, so the retranslations win.
- **The split layout (FA at the top, ZH at the bottom) allows two lines per language.** One-line cues measured a median of 2.9 s on screen, with 29% under 2 s, which is too fast. `pair_cues.py` regroups whole sentences into two-line cues: 759 cues, median 4.7 s. It re-splits from the whole sentence at punctuation, else after a particle (的/了/是…), and never next to a digit. Re-pairing the old one-line pieces keeps their mid-word cuts ("很容 / 易").
- **`bilingual_ass.py` now takes `--crf` and `--preset`.**
- **Never cancel a Drive upload of a good burn to make room for a better one.** On a 15-minute deadline, nothing was on Drive because v2's upload had been stopped twice. The uplink does ~50 Mbps (850 MB in about 3 min).

## Pre-recorded sermon from Drive, 2026-11-22 (Bowral, Romans 12:17-21)

- **A Drive source works like a YouTube one.** `rclone backend copyid gdrive: <fileId> <dir>/`, extract the audio to `<ID>.audio.m4a`, then `prepare.py --start 0`. The 4K file was 4.3 GB; downscale it once to `<ID>.source1080.mp4` (lanczos, CRF 16) for QA and the burn. The Drive file name ("PTW8") was not the sermon's topic. Let the resolver tell you what the sermon is.
- **The review link fails on a phone running Tailscale when macOS "Block all incoming connections" is on.** The public funnel still works, because Funnel traffic arrives over tailscaled's outbound tunnel. Direct tailnet (100.x) connections are refused, though, and a phone with Tailscale on resolves the ts.net name to 100.x. Fix: switch Tailscale off on the phone, or untick block-all (System Settings › Network › Firewall › Options). Test the funnel with `curl --resolve host:443:<ip from dig @1.1.1.1>`, never through the 100.x name.
- **`nix-shell` can hang indefinitely**, e.g. when another session holds the nix daemon. Workaround: venv python plus `ffmpeg-full` straight from `/nix/store/*-ffmpeg-full-*/bin` (it has libass).

## Live translation (app/live-translate), 2026-12-08

- **Port 8790 is Claude's hook server.** Never run dev servers there. Kill only `lsof -sTCP:LISTEN` pids. `dev.sh` uses 8794.
- **The rtk hook rewrites `curl`/`grep` and can report "FAILED".** Use `rtk proxy <cmd>` or a `node -e "fetch(...)"` one-liner. sed here is GNU (nix), so don't pass BSD's `sed -i ''`.
- **`bin/tf` runs only from inside the tf dir** (`../../bin/tf -f prod plan`). Its argparse swallows `-force` (it reads it as `-f orce`). For a stale state lock from your own interrupted plan, run `tofu force-unlock -force <ID>` directly.
- **No `.dev.vars`.** `dev.sh` puts `tofu output` values into `env -i … CLOUDFLARE_INCLUDE_PROCESS_ENV=true wrangler dev`; `env -i` because that flag exposes the whole environment. The Cloudflare token is in the keychain (`heartbeat-cloudflare-api-token`), not in the worktree's direnv.
- **`public/` is served from `dist/`.** Run `node build.mjs` after every page edit, or the browser keeps the old page. The build only rewrites `src/vocab.json` when it changed (a rewrite restarts `wrangler dev` and drops every socket).
- **Fake microphone:** Chrome/Electron `--use-fake-device-for-media-stream --use-file-for-fake-audio-capture=x.wav --disable-features=AudioServiceOutOfProcess,AudioServiceSandbox` (macOS). FreeShow takes the same switches, plus `FS_MOCK_STORE_PATH` for a throwaway store.
- **FreeShow over CDP:** target indices shift; check `innerWidth` (main ≈1915, output 480). The output window can't be screenshotted. Opening FreeShow's media "All" view shows ~/Pictures; don't. `window.api.send('MAIN',{channel:'IMPORT_FILES',data:{id:'freeshow_overlay',paths:[…]}})` tests an import without the native file dialog.
- **`.fsoverlay` is plain JSON** `{ "overlay": { id, name, color, category, items:[{type:'web', style, web:{src, noNavigation, zoom}}] } }`.
- **Azure Speech:** Semantic and Default segmentation still produce 40 s / 100+ word segments, so split them (LLM `parts`, or at sentence ends). Use `ProfanityOption.Raw`, or "hell" is masked. `closeRecognizer()` must retire the old recognizer's events (bump the session counter) *before* the new one captures its id, or every result is ignored.
- **A browser page parked in the back/forward cache keeps its WebSocket open.** Viewer pages close on `pagehide` so viewer counts are honest.
- **Speech caps:** reserve a token's span per session up front and refund the unused part. Gap-between-tokens accounting undercounts short or concurrent sessions and leaks across midnight (found by both Codex and GLM).

### Live translation: first live night (2026-12-08)
- A quiet desk aux fails silently: the level bar moves, Azure returns no words and no error. Chrome AGC fixes it, so it is on by default.
- The room DO keeps only 40 cues. To review a night, use GET /api/lines (Access) plus the console's download; start `record-room`-style capture early.
- `test/bench/replay.mjs` replays a night's logged lines through prompt × model variants; it found gpt-4.1-mini "fixes" nonsense by inventing plausible words ("Star Wars" → "the cross"). Require sound-alike fixes.
- A "drop" answer must be guarded in code (≤15 words): merged fragments put real speech in the same unit, and the model dropped a whole prayer once.
- The repo is public: names of congregants (memorials, prayer requests) go in the console's notes / extra words, never in code, prompts, tests or commit messages.
## PTW course: Korean soft subs, session 07 (2026-11-20)

- Fast path for a Korean-only soft-sub track: split `sentences_marked.json` into 2 batches, give 2 Sonnet agents `ko/TRANSLATION_BRIEF_ko.md` (about 1 min each), run `ptw-course/ko/build_ko_srt.py`, then `ffmpeg -c copy -c:s mov_text -metadata:s:s:0 language=kor`. The whole job takes about 5 minutes.
- Sonnet quotes 개역개정 from memory with small slips (John 15:5 clause order). Spot-check flagged scripture ids.

## Sermon blog backfill (2026-11-26, 15/11 + 22/11)

- **If the Farsi/zh subtitle pipeline already ran for a Sunday, skip Whisper.** `youtube/work/<video_id or date-prerec>/sentences_edited.json` holds human-reviewed English ASR (`sentences[].start/text`, plus `sermon_span` when cut from a full stream). Export it to `youtube/transcripts/` and write from that; it's cleaner than a fresh transcription.
- **Pre-recorded sermons played into the stream: find the offset by audio cross-correlation.** Download the stream audio (HLS `-f 234`), decode both to 2 kHz mono f32 with ffmpeg, FFT-correlate a 40 s slice of the prerec against the stream; the peak is unambiguous (22/11: prerec t=0 at 2469 s). Script pattern lives in this session's scratchpad `xcorr.py`, about 15 lines of numpy.
- **Inside nix-shell, `sed -i ''` is GNU sed and fails.** Use `perl -pi -e` for in-place edits.

## Shepherd Sunday 29/11/2026 (Sydney + Gold Coast, Mark 8:27-38)

- **The per-campus stream titles now include the date, so finding a Sunday is a single `list-channel` per channel.** Sydney `NRmrNsxXC9g` (Charles), Gold Coast `trzdsW-TSoQ` (Jessie Kim). Both preached on the same passage from different verses (v29 / v32-34), so each Codex spec named the sibling's angle as off-limits and both posts came out distinct.
- **Shepherd testimonies are full of names of private people** (friends, babies in videos, someone who was healed). The spec listed them as LEAVE OUT and Codex obeyed. Write that list before dispatching.
- **A small scratch script calling `mlx_whisper.transcribe(language="en", condition_on_previous_text=False)` on HLS `-f 234` audio** took about 10 minutes for both services back to back. Drop empty lines before reading, because Whisper emits hundreds of blank segments over music.

## Hebrews coffee app (app/coffee, 2026-12-06)
- **Pages + Functions + D1 for a small tool:** `functions/` next to `dist/` plus a `wrangler.jsonc` with `pages_build_output_dir` gives `/api` on the same Pages project; `env.preview` in that file binds a separate D1 for branch previews. D1s and the domain live in `terraform/coffee`; `pages secret put --env production|preview` for secrets. The cloudflare v5 provider shows perpetual in-place drift on `cloudflare_d1_database` (file_size, num_tables, version): harmless.
- **Secrets straight from the keychain:** generate into the keychain (`security add-generic-password -w "$(python3 -c ...)"`) and pipe `security find-generic-password -w` into `wrangler pages secret put`; nothing on disk or in context (`app/coffee/set-pin.sh`).
- **Local-first + sync:** keep the iPad's localStorage as the source of truth; the server is only a hand-off queue with a monotonic `seq` cursor. A sync loop must *wait* for an in-flight request, not skip: skipping dropped the final "close" message when the barista switched phone orders off (caught by a unit test with a fake fetch).
- **Rate limits by hashed IP bite local e2e:** every test "phone" is localhost, so the 5th test order gets a 429. Clear local D1 (`wrangler d1 execute coffee --local --command "DELETE FROM orders"`) between runs.
- **Puppeteer with two pages:** interactions on the background tab hang or stall timers; `bringToFront()` before driving each page.
- **A slide-over panel must not cover the view switch:** put it under the header (`top: var(--bar-h)`, measured with a ResizeObserver).
- **Service worker precache on Pages:** cache the clean URLs (`/`, `/order`); Pages 308s `*.html`. Never cache `/api/`.
- **Flex row in a grid cell overflowing:** an `<input>`'s intrinsic width sets the grid item's min-content; give the input `flex: 1 1 0; width: 0` and the grid `minmax(0, 1fr)`.
- **chrome-devtools MCP may never connect;** puppeteer-core in the scratchpad driving system Chrome is a quick fallback.
- **D1 race-free gates:** put the condition in the write (`INSERT ... SELECT ... WHERE (SELECT value FROM meta ...) = '1'`, then check `meta.changes`), and count rate-limit attempts by inserting first and counting in the same `batch` (transactional). A read-then-write check let Codex land 16 guesses past an 8-try limit.
- **zsh doesn't word-split `$VAR`:** `curl $P` with `P='-H x: y'` sends one bogus argument. Quote headers inline.
- **Keychain secret into a header without printing it:** `security find-generic-password -s NAME -w | sed 's/^/x-header: /' | curl -H @- URL`.

### Hebrews v4 (2026-12-08)
- D1 races: read-then-write across separate statements is racy under parallel requests. Put the guard in the write itself (`INSERT ... SELECT ... WHERE (SELECT COUNT(*) ...) < ?`, `UPDATE ... WHERE token_hash = ?`, `menu IS ?`) and check `meta.changes`.
- A migration that drops tables the deployed code uses must be applied and deployed back to back; check `orders` for unfinished rows first.
- chrome-devtools `evaluate_script` filePath must be inside the repo (scratchpad is refused); render SVG frames to canvas → PNG data URLs → ffmpeg for a GIF.
- NanoGPT's API key only covers subscription models; image models are refused. Canva `generate-image` works for style references.

## bin/tf wrapper gotchas (2026-12-09)
- `bin/tf -f prod force-unlock -force <id>`: argparse reads `-force` as `-f orce`, so the flag is lost and the unlock silently fails. Run `tofu force-unlock -force <id>` directly (backend already initialised).
- `bin/tf ... import` does not add `-var-file`: pass `-var-file=prod.tfvars` yourself.
- An apply interrupted mid-create leaves both a stale state lock and a real Azure resource: unlock, then `import` it instead of re-applying.
- Live translation: one AI call (fix + translate) beat both two-step variants on the 2026-12-08 prayer night; Azure Translator ignores the church register (Catholic spellings, "bạn" for God).

## Browser pages with frames (2026-12-09)
- A transparent iframe turns opaque white if the parent page's `color-scheme` differs from the framed page's. Put `color-scheme: dark` on a panel, not on `:root`.
- Google Slides `/embed` (link-shared deck) can be framed. `#slide=N` works on load, but changing the hash later does nothing, and the frame can't be steered from outside. For your own controls, preload neighbouring slides in hidden frames and swap.
- Secrets: `env NAME=value cmd` puts the value in `ps` output. Export the variable instead, and store keychain items by piping to `security -i` on stdin. Don't check for a leak with `grep "$key"`: the key is then in grep's own argv.

## Live translation: two-way Zoom + loader (2026-12-09)
- Azure JS SDK 1.53: `AutoDetectSourceLanguageConfig.fromLanguages([...])` with `mode = LanguageIdMode.Continuous` + `TranslationRecognizer.FromConfig(cfg, auto, audio)` gives per-sentence language; don't set `speechRecognitionLanguage`; the SDK switches to the v2 endpoint itself. Read it with `AutoDetectSourceLanguageResult.fromResult(result).language`. Works with a token config.
- Zoom's own audio output never contains the local presenter: two-way needs mic + shared window mixed (one `AudioContext` → `MediaStreamDestination`). Call `getDisplayMedia` before `getUserMedia` so the Start click still counts as a gesture.
- E2E test without real audio: patch `navigator.mediaDevices.getUserMedia/getDisplayMedia` in the page to return `MediaStreamDestination` streams playing Azure-TTS WAVs, and intercept `fetch('/api/zoom')`. chrome-devtools `evaluate_script` can't read files outside the workspace: drop the injector into `dist/` (gitignored) and `fetch`+eval it.
- Killing only the 8794 listener leaves wrangler's parent and a second workerd holding the local SQLite: the next `dev.sh` dies with SQLITE_BUSY. Kill every process under `app/live-translate/node_modules` for this worktree.
- Durable Object schema change: `try { ALTER TABLE ... ADD COLUMN } catch {}` in the constructor is idempotent and rollback-safe when the old code names its columns.
- GLM adversarial review needs `--max-turns 32` for a ~20 KB branch diff (the default 15 ran out before reporting).

## Live translation: first real Zoom class + caption motion (2026-12-10)

- **Logged lines live in the Budget DO** (`/api/lines?session=…&room=…`, behind Access). Read them through a browser that has an Access session; nothing to do with which computer ran the console. Session list: `/api/usage`.
- **"End carried" is not data loss**: the AI moves an unfinished tail into the next line (outcome `corrected, end carried`). Check the next line before calling a truncation a bug.
- **Translations are re-made per interim**, and fa/zh reorder words, so with a fast speaker every visible line rewrites. Slide-up + paced redraws (`pace`, default 700 ms) calmed it; freezing scrolled-up lines is opt-in (`freeze=1`).
- **WAAPI across frequent re-renders**: re-create the animation each render with `delay: start - now` so it continues; measure the carried offset with `new DOMMatrix(getComputedStyle(el).transform).m42`. Leaving elements must not take layout space (one negative margin on the first), or the box grows.
- **Glossaries for the Worker come from `youtube/zh_subs/glossary_*.json`** (build.mjs writes the gitignored `src/glossary.json`); edit those.
- **Without headphones the microphone already hears the Zoom meeting**: two-way's default is mic-only; the mic + Zoom-window mix is only for headphones (else every line twice).
- chrome-devtools `filePath` must be inside the primary working dir; save there and move the file to the scratchpad straight away (logs contain congregants' words; never commit them).

## Subtitle Studio service (2026-12-11, `app/subtitle-studio`)
- Split planes: Worker at `/video*` on the live-translate host (route beats the custom domain) holds
  state; a home Mac "runner" polls over HTTPS and does every download/ASR/burn/Drive/YouTube step.
  Cloud can't fetch YouTube (bot-blocked IPs) and the Worker holds no Google tokens.
- Local E2E recipe: `wrangler d1 migrations apply --local`, `wrangler dev --port 8795 --var DEV_NO_ACCESS:1`,
  insert a runner row with sha256 of a dev token, run `runner/daemon.py` with `SUBS_DEV_TOKEN=dev.<token>`
  and `SUBS_DELIVER_TO=<local dir>`, `SUBS_YOUTUBE_TRACKS=0`. Test video: `say` + ffmpeg testsrc2.
  Never point a test at real `gdrive:`.
- D1: a state check followed by writes is a race. Put the guard inside each statement
  (`AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND state IN …/epoch=?)`) and group them in `db.batch`
  (one transaction); 0 changes → 409. Both reviewers reproduced the read-then-write version.
- Claim must carry the runner version: the first claim can beat the first heartbeat (426 on startup).
- A restyle must be a new revision, or idempotent delivery skips it as "already delivered".
- Runner disk sweep must only touch delivered jobs; don't delete the uploaded source from R2 at
  fetch time — it is the only other copy. Keep re-creatable media under R2 `tmp/` (lifecycle prefix
  rules can't match a mid-key segment).
- Worktree isolation refuses compound shell lines containing git/heredocs: run git commands alone.
- Delivery defaults to R2 (`SUBS_DELIVER_TO=r2`; Drive is opt-in via an rclone path): the runner has no R2
  credentials, so it uploads through the Worker (`/video`, parts, `complete`). R2 can't list multipart parts and
  its ETag is not MD5, so accepted parts and their MD5s are kept in D1 (`video_parts`) and each part's MD5 is
  verified in the Worker (`crypto.subtle.digest('MD5')` works in workerd; fakes.mjs teaches Node's WebCrypto it).
  Buffer a part in memory to hash it: a tee'd stream has no length, and R2 `uploadPart` needs one.
- Security review (2026-12-11): put admission limits in the creating `INSERT ... WHERE (SELECT COUNT(*) ...) < ?` so two
  requests cannot both pass; count a separate `job_starts` table so start-then-cancel still counts. LLM spend is guarded in
  `provider.py` (`before_call`/`after_call`), the runner's `stages.guard` wires it to the Worker's per-job D1 total.
  `security -i` exits 0 on a failed command: read stderr. Pass keychain secrets as `-X <hex>` on stdin. A CalledProcessError
  str() contains the whole argv: never log or report it raw (`runner/redact.py`).
- Local-output change (2026-12-11, Charles: no Drive/R2 by default, video stays on the Mac mini): the runner's AI key
  is gone (translation via the Worker `/llm`, key = Wrangler secret `AZURE_OPENAI_KEY`, `deploy.sh --secret`). The
  `WorkerProvider` is `server_metered`: the Worker already charged the usage, so `stages.guard` must not charge again.
  A Terminal `curl` has no Access cookie, so the installer embeds its bundle (base64 after `__ARCHIVE__`) rather than
  fetching it; `curl -H @-` and `security -i` keep the key out of argv. A downloaded `.command` loses +x and is
  quarantined: document right-click > Open and `bash ~/Downloads/install.command`. Never put `EOF` lines inside a
  `python3 - <<'EOF'` heredoc that edits a file containing `EOF` (the shell runs the rest). Local E2E needs a fake
  `mlx_whisper` on PYTHONPATH (canned words) and a fake chat server on 127.0.0.1 (the Worker allows an http loopback
  endpoint only); the recording must be older than 60 s (the runner skips files still being written).
- Security review 2 (2026-12-11): reserve the worst-case LLM spend in one guarded INSERT before the paid call (`llm_reservations`), settle after, charge by job id not epoch. The fake D1 now serialises `batch()` (one connection, concurrent batches collided). Open files with a pinned dir fd + O_NOFOLLOW/O_EXCL and fstat-compare dev/ino with what was validated; any symlink in the recordings folder is refused. `python3 -` heredocs in a compound `cd && ...` line are refused by the worktree guard: write the script to the scratchpad and run it alone.
- Retention (2026-12-12): a done/failed job's text and R2 files are purged 30 days after done (`src/retention.mjs`, `JOB_TEXT_DAYS`), by the heartbeat and an hourly Cron Trigger (route + crons coexist). Claim the job in one guarded UPDATE first, delete text, then R2 (list by prefix, tmp/<id>/ and jobs/<id>/); `purge_pending` lets a cut-short purge finish. A Worker `scheduled()` reads the real clock: tests must stub Date.now. APFS is case-insensitive: do not assert on both cases of a hex dir name in runner tests.

## Subtitle Studio 0.6 (2026-12-13)
- Code that imports cloudflare:workers (a Workflow class) must live in its own file re-exported from a separate wrangler entry (src/entry.mjs); node tests import worker.mjs and cannot resolve cloudflare:workers.
- Write server stages as plain functions over a step object with do(name, [opts], fn); the Workflow passes its step, tests pass an inline one. Return only plain JSON from steps (1 MiB cap).
- opencc-js s2tw is not byte-identical to opencc-python-reimplemented (older dictionaries): ~0.4% of lines differ by one newer-OpenCC character (象/像, 周/週).
- python3 -c with JS template literals inside double quotes: the shell expands ${id} to empty and the replace silently misses. Write patch scripts to files and assert every replacement count.
## Memorial sermon, 2026-12-06 (Sydney, rQ-vYOK5-CQ, John 11)

- **Charles widened the cut to "from when Pastor Josh goes up all the way to the end"**: 30:18 (his announcements, incl. funeral updates) through the benediction, not just the preaching.
- **Split layout headroom check:** Josh's head tops out at 17-25% of frame height in close-ups, scripture slides start at 28-31%; only announcement slides put titles in the top 15%. Farsi-on-top stays the right call.
- **`make_editor.py --fetch` re-downloads audio from YouTube even when `<ID>.audio.m4a` exists.** Build `<ID>.review.m4a` locally first (32k mono, +faststart) and it skips the fetch.
- **rclone to the shared drive can loop on chunk retries silently.** With `--drive-chunk-size 256M` and no logging it pushed ~26 GB in 47 min without finishing a 959 MB file. `--drive-chunk-size 64M --retries 3 --stats 20s -v --log-file` finished in 9 min (2.7 GiB on the wire). Always run uploads with a log; check `nettop -P -J bytes_out` if one seems slow.
- Resolver + one human pass: Charles changed only one line (worship leader "Herron", now in asr_vocab.txt).

## Farsi + zh-Hant burn, 2026-12-13 (Sydney, T2gyxvhC2T4, John 10)

- **`prepare.py` can die with "Sign in to confirm you're not a bot" while `yt-dlp --js-runtimes node -N 8 -f 140` works.** Download `<ID>.audio.m4a` by hand, then run `prepare.py --start 0 --keep-audio`; it reuses the file.
- **Video for the burn:** `-f 'bv[height=1080][vcodec^=avc1]'` (about 500 MB for 105 min), then mux with the m4a (`-c copy`) into `<ID>.source1080.mp4`. Delete the video-only copy afterwards; the disk had only 5 GB free by the end.
- **Two translator agents, two batches each, per language** (zh first, then fa) stays within the 2-agent limit and took about 5 min per pair. Agents that run side by side can't see each other's term choices: reconcile key terms afterwards (价值感 vs 价值, موضوع سال vs شعار سال).
- **Slides confirm names.** The contact sheets showed "Christine Nguyen" and "Clontarf Beach" on screen; check slides before asking the reviewer.
- With the resolver pass, Charles changed 3 of 787 lines (Yohan, Jenny, one garbled joke). Cut was again "Josh takes the stage" (36:27) through the benediction.
- **The silent rclone chunk loop is a Drive API quota.** With `-v` the log showed nothing for 25 min (3.4 GiB sent for 871 MB), then `403 Quota exceeded ... Requests per minute`; attempt 2 succeeded in 6 min. Leave it running; it finishes.

## Josh quote catalogue (2026-12-23 extension)

- **Quote IDs come from the order of the `mining/batch*.jsonl` files, which are sorted as text.** A file called `batch10.jsonl` sorts between batch1 and batch2 and renumbers every quote after it. Name new files `batch9b`, `batch9c` and so on, or zero-pad. Diff the IDs against the previous `catalog.json` after every rebuild.
- **A sermon can repeat its opening words** (a rhetorical question asked twice, 8 Nov at 01:05 and 01:16). `build_catalog.py` now breaks a tie between equally good starts by how well the quote's closing words match.
- **A garden pre-record has no stream timestamps.** Shift its markers by the offset found with audio cross-correlation (+2469 s on 22 Nov) into a `-stream-timed.txt` file, so catalogue links open at the right moment.

## Year-in-review video pipeline (2026-12-23, youtube/year-in-review/)

- **Read Google Photos zips in place.** The disk had about 6 GB free against 11 GB of zips. `tools/contact_sheets.py` streams one zip member at a time (extract to a temp file, thumbnail, delete), and `extract_media.py` pulls out only the files a timeline references.
- **Google Photos exports drop GPS from most photos, but phone videos keep it.** The Churchmates zip still had GPS on 366 of 435 items. Merrylands is at -33.8266, 150.981.
- **Visual triage of 675 items:** one Sonnet agent reading labelled 6×5 contact sheets into tags.jsonl took about 3.5 minutes. Spot-check its picks with `tools/refsheet.py` before trusting them: it mislabelled a camp prayer station as Practicing the Way.
- **Voice-over lines:** `fetch_vo.py` downloads a short audio slice per line, aligns it with Whisper word timestamps, and trims to `first`…`last` phrases. Use `last_occ: "first"` when the closing phrase repeats ("full life in Christ"). The saved word timings drive the on-screen captions.
- **QA the mix by transcribing it.** Lines Whisper can't hear under a sung chorus were also hard for people to hear. A -12 dB duck was not enough under Goodness of God's full chorus; use -15 dB plus `music_auto` dips under the last lines.
- **The renderer is PIL frames piped to ffmpeg, one cached segment per shot, run in parallel.** A full 5-minute 1080p render took about 50 s on 7 workers.
- **`sed -i ''` fails inside the nix-shell (GNU sed).** Use Python for in-place edits there.
- **Face/people focus for camera moves:** `youtube/year-in-review/tools/focus.swift` uses Apple Vision and handles 135 photos in about 1 s. Build it outside the nix SDK with `env -u SDKROOT -u DEVELOPER_DIR -u NIX_CFLAGS_COMPILE -u NIX_LDFLAGS PATH=/usr/bin:/bin /usr/bin/swiftc -O -sdk "$(xcrun --show-sdk-path)" focus.swift`; inside the nix-shell, swiftc picks up nix's macOS 11 SDK and fails. Ignore faces smaller than 0.25% of the frame: a single stray face at the edge of a group photo otherwise pulls the camera there.
- **Put a quiet moment inside the song's own bridge:** measure the track's loudness in 5 s steps, then set the music offset so the segment's first shot lands just after the band drops out. This avoids switching songs.
- **On-camera cut-ins from our streams:** VO clips store `src = vid@start`. To sync, download the same range with `yt-dlp --force-keyframes-at-cuts --download-sections "*start-end"`, then check by cross-correlating the clip's audio against the VO wav (ours came within 0.05 s). Streams top out at 720p, and some moments show a slide with Pastor Josh only picture-in-picture, so check a frame first.
- **Phone videos from a zip:** `youtube/year-in-review/tools/extract_clips.py` streams each one out and re-encodes it. At CRF 20, 1080p, the mezzanines still averaged about 30 MB; trim them to the moments actually used once the edit settles.
- **rclone uploads can hang silently** (`--tpslimit 1` with 256M chunks sat for 90 minutes). Run them with `--log-file` and `--stats` so a stall shows up.
- **Public Google Photos shared albums without a browser:** `curl -sL -A Mozilla/5.0 <share link>` returns HTML whose largest `AF_initDataCallback` data array is the item list (key, base url, w, h, capture ms, added ms; videos carry a `76647426` dict). Download photos with `<url>=d`, videos with `<url>=m37`; a thumbnail is `<url>=w400-h400`. `=m37` sometimes returns 0 bytes: retry. Diff by media key to find new items. An album can hold far more than an earlier zip export of it, so list the album itself before saying media isn't there.
- **Review copies:** `render.py --debug-ids` burns the 0-based shot # and media refs and caches to `build/seg_dbg`. Reviewers quote the # back; map with `TL["shots"][n]`, not 1-based enumeration.
- **Segment cache keys include `STYLE_VERSION`:** bump it whenever drawing code changes (captions, titles), or old segments come back.
- **Quiet words under music:** duck music with look-ahead (0.4 s before each VO span), and lift a soft word with `tools/vo_lift.py` (ramped gain). Check with RMS per 100 ms; a word still 9 dB under its neighbours gets lost. Noise just before a cut can be heard as a word ("that"), so mute it with a negative lift.
- **Hand-corrected captions:** align corrected text to Whisper tokens by token count per cue (`captions_edit.py` prints MISMATCH); far more robust than fuzzy matching.
- **Tracked text:** don't add tracking after the last glyph, or titles sit off-centre; crop text layers to their ink box.
- **SendUserFile caps at 30 MiB:** a 7-minute 1280-wide phone copy fits at ~460k video + 96k AAC.
- **4K camera clip, faces too small:** cut a crop/scale push-in from the card original with ffmpeg time expressions (`crop=w='iw/Z':...` with smoothstep in t). HEVC seeking can make the first frame magenta: seek ~1 s earlier and `trim`.
- **4K from the same timeline:** `render.py --4k` sets a scale S=2; every pixel constant goes through `px()` (fonts, blurs, pads, gaps, upscale thresholds) and segments cache to `build/seg_x2`. Check a few shots side by side against HD before the full run. A 7-minute 4K render is about 1.1 GB.
- **Quiet room-mic voice next to studio lines:** `tools/vo_clean.py` (noise-floor Wiener filter, then EQ matched to reference lines, then loudnorm) lowers the hiss that levelling brings up. It doesn't remove room echo. It keeps the cut's exact length, so it's a drop-in swap.
- **Lip sync on a sound-on clip:** a `cue(vo, offset)` delays the audio by `offset` against the clip start. Start the clip `offset` seconds earlier than the VO's source time, or a speaker on camera will be visibly out of sync.
- **Photo drops from a shared Drive folder:** `rclone --drive-root-folder-id <id> copy gdrive: <dir>`; convert HEIC with `sips -s format jpeg`; the EXIF date is in ifd 0x8769, tag 36867.
- **Wide photos in a 3-up grid get side-cropped:** pass `pad=[ref]` so the whole photo shows on a blurred background.
- **rtk rewrites `find` and `sed -i`:** use `/usr/bin/find … -delete` and Python replacements instead.
