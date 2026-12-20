# /video API contract (v1)

All paths are under `/video`.

| Path | Auth | Caller |
|---|---|---|
| `/video/api/*` | Cloudflare Access JWT, plus an `Origin` check on mutations | Pages |
| `/video/api/runner` and `/video/api/runner/*` | `Authorization: Bearer <runner token>` | Runner daemons |

The runner area is the exact path `/video/api/runner` and everything under it. The Worker
answers it with runner auth or 404 and never looks at an Access JWT there (Access is bypassed
for this prefix at the edge, so a JWT proves nothing).

JSON in and out. Errors look like `{error, code}`, with HTTP status 400, 401, 403,
404, 409 (conflict or stale epoch), 413 or 429.

**429 limits** (`POST /api/jobs` and `POST /api/uploads`): `{error, code}` with a plain-words `error`
the page shows as is. `code: 'job_limit'` is more than `MAX_OPEN_JOBS` (3) unfinished jobs (not
`done`, not `failed`), more than `MAX_JOBS_PER_USER_DAY` (10) new jobs by this Access user in the last
24 hours, or more than `MAX_JOBS_PER_DAY` (20) by everyone. `code: 'storage_limit'` is an upload that
would take uploads in progress plus kept uploaded sources past `MAX_STORAGE_GB` (40). Starting an
upload and cancelling it still counts toward the daily limits. These are Worker vars (`wrangler.jsonc`).

## Job states

```
fetching → transcribing → resolving → english* → style* → translating → building
→ check* → rendering → delivering → done
```

- `*` marks a state that waits for a person.
- Any machine state can go to `failed`, which keeps `failed_stage` and `error`.
- `queued` comes before `fetching` until a runner claims the job.

**`runnable`:** the state a runner can claim. A runner claims every machine
state, and the runner, not the Worker, decides which stage function to run for
it. When a person finishes a step, the Worker moves the job to the next machine
state with `lease_until = 0`, so it becomes claimable.

## Page API

| Method | Path | Body or query | Returns |
|---|---|---|---|
| GET | `/api/jobs` | | `{jobs:[summary]}`, newest first, 50 |
| POST | `/api/jobs` | `{source:{kind:'local'\|'drive'\|'youtube', id}, title, date?}` | `{job}` (state `queued`). `local` is a recording the runner listed from its recordings folder (an opaque `local-<32 hex>` id); `drive` a Drive recording it listed; uploads go through `/api/uploads` |
| GET | `/api/jobs/:id` | | `{job, runner_online, runner_low_disk, delivers, video}`. `runner_low_disk` is true when every online runner reports it is under its disk reserve (heavy stages wait). `delivers` is what the online runners report they can deliver to (`"local"`, `"r2"`, `"drive"`; `[]` when none is online); `local_dir` is the folder a runner saves finished videos in, for display (null when none is online). `video` is the newest stored video, `{rev, key, name, size, md5, at, current}`, or null. `activity` is the job's last 50 activity lines, `[{at, stage, text}]` oldest first (the claim, the runner's own lines, "Finished: …" and "Stopped while …"); `runner_seen_at` is when the runner holding the job (or its home runner) was last heard from (ms, or null); `now` is the server's clock, so the page can say "last heard N s ago" whatever the browser's clock says. Every job (here and in `/api/jobs`) carries `overall`, 0..1, how far the WHOLE job is (stage shares in `src/progress.mjs`), and `waiting_on`: `'person'` (an English check, languages and style, or check and send), `'computer'` (a machine stage no runner has taken) or null |
| DELETE | `/api/jobs/:id/video` | | `{deleted, changed}`. Allowed in `done`. Removes the stored videos from R2; the receipts stay, marked `deleted` |
| POST | `/api/jobs/:id/purge` | | `{job}`. **Delete now**: deletes the job's text and R2 files at once (as the 30-day purge does; the title becomes "Deleted"). Only `done` or `failed` jobs: 409 `wrong_state` otherwise, 409 `purged` when already deleted. Access user plus Origin check like every mutation |
| GET | `/api/jobs/:id/sentences` | | `{rev, sentences:[{sid, start, end, kind, text, base, hash, suggest?, edited_by?, tr?:{fa?, zh?}}]}` |
| POST | `/api/jobs/:id/edits` | `{edits:[{sid, field:'en'\|'fa'\|'zh'\|'kind', text, base_hash, en_hash?}]}` | `{rev, applied:[sid], conflicts:[{sid, field, current}]}`. `en_hash` is required for `fa`/`zh` (see below) |
| POST | `/api/jobs/:id/replace` | `{find, replace, remember?:bool}` | `{rev, applied:[sid], count}`. Whole-word, case-insensitive, only in `en` of `kind='speech'` lines |
| PUT | `/api/jobs/:id/notes` | `{notes}` (plain text, at most 1000 characters; empty clears) | `{job}` with `job.data.notes`. Names the AI check should know (speakers, people and places mentioned); read by the names pass and the resolver on their next run. Refused (409) once the job is purged |
| POST | `/api/jobs/:id/span` | `{start, end}` | `{job}`. Allowed only in `english` |
| POST | `/api/jobs/:id/advance` | `{from:'english'\|'style'\|'check', style?, publish_tracks?}` | `{job}`, or 409 if `from` is not the current state |
| POST | `/api/jobs/:id/retry` | | `{job}`. From `failed`, back to `failed_stage`, claimable; a job that failed in `rendering` goes back to `check` instead, so the text can be fixed and sent again |
| POST | `/api/jobs/:id/restyle` | `{style}` | Allowed in `check` or `done`; queues a new render (state `rendering`) without re-translating. From `check` it refuses (409 `untranslated`) while a line lacks a translation, like Send |
| POST | `/api/jobs/:id/publish-tracks` | | Queues the `publish` stage. Allowed in `done` |
| GET/HEAD | `/api/jobs/:id/artifact/*key` | optional `Range` | R2 object, streamed. Only keys under `jobs/:id/`. One byte range is honoured (`a-b`, `a-`, `-N`; 206, `Content-Range`; 416 past the end). A finished video (`out/…`) is sent with `Content-Disposition: attachment; filename="…"` |
| POST | `/api/uploads` | `{name, size, title?, date?}` | `{job_id, part_size, parts}`, an R2 multipart upload; the job is `uploading` |
| PUT | `/api/uploads/:job/:part` | bytes, `Content-Length` | `{n, etag}` |
| POST | `/api/uploads/:job/complete` | `{parts:[{n, etag}]}` | `{job}` (state `fetching`). See Uploads below |
| DELETE | `/api/uploads/:job` | | `{ok}`. Aborts the R2 upload and deletes the job. Allowed only while `uploading` (409 once complete) |
| GET | `/api/recordings` | | `{items:[{kind:'local'\|'drive', id, name, size, duration?, modified}], at, folder}`, the latest listing the runner reported; `folder` is the runner's recordings folder when it is local |
| GET | `/api/words` | | `{words:[{from?, to, added_by, at}]}` |
| GET | `/api/runners` | | `{min_version, max_runners, runners:[{name, version, git_commit, busy_heavy, disk_free_gb, low_disk, last_seen, online, outdated, local_dir, recordings_dir, created_at, created_by}]}`: the keys that are not revoked. `outdated` is a version below `min_version` |
| POST | `/api/runners` | `{name?}` (lowercase letters, digits, dashes, up to 40; default `church-mini`) | 201 `{name, token}`. **The token (`<name>.<secret>`, 32 random bytes) is shown once**; only its SHA-256 is stored. 409 `name_taken` (an active key has that name) or `runner_limit` (5 active keys). Origin-checked |
| DELETE | `/api/runners/:name` | | `{ok}`. Revokes: the key stops working at once. 404 if there is no such active key. Origin-checked |

Static downloads (behind Access, `Cache-Control: no-store`, attachments): `GET /video/runner/install.command`
(the self-contained installer, runner bundle embedded) and `GET /video/runner/runner.tar.gz` (the bundle
alone). Both are built by `scripts/build-runner-bundle.sh`.

`style` is

```json
{
  "layout": "split|stacked|custom",
  "subs": [
    { "lang": "fa|zh", "size": "M|L|XL", "pos": "top|bottom",
      "look": "outline|box", "color": "white|yellow" }
  ]
}
```

It is validated against these enums only, with 1 or 2 subs and no duplicate
language. `langs` is derived from `subs`.

## Runner API

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/runner/heartbeat` | `{version, commit, busy_heavy:bool, disk_free_gb, low_disk:bool, delivers?:['local'\|'r2'\|'drive'], local_dir?, recordings_dir?}` | `{ok, min_version}`. `low_disk` is the runner saying it is under `SUBS_MIN_FREE_GB` (default 30) and takes no heavy stage. Each heartbeat also expires idle jobs and purges old finished jobs (below). `delivers` is the runner's configured delivery targets (`SUBS_DELIVER_TO`); the page shows Drive only while an online runner reports it |
| POST | `/api/runner/claim` | `{heavy_ok:bool}` | `{job, epoch}` or 204 when there is nothing to claim. With `heavy_ok=false`, only `translating` and `delivering` are claimable |
| POST | `/api/runner/jobs/:id/usage` | `{epoch, tokens}` | `{used, budget, remaining}`. Adds `tokens` (LLM input + output, an integer 0 to 10 million) to the job's persistent total in D1, fenced by the epoch (409 `stale_epoch`). `tokens: 0` just reads it. The budget is `JOB_TOKEN_BUDGET` (600,000). The runner reads it when a stage starts, checks `remaining > 0` before every paid call (resolver, each translation batch and retry) and reports each call's tokens; when it is used up the stage fails with a plain error. Retrying a job does not reset it |
| GET | `/api/runner/expired` | | `{ids:[job id]}`: jobs the Worker marked `failed` with `error: 'expired'`, or whose text it purged (`purged_at`), in the last 60 days. The runner deletes those jobs' working folders |
| POST | `/api/runner/jobs/:id/renew` | `{epoch}` | 200, or 409 when the lease is lost (the runner must kill its stage) |
| POST | `/api/runner/jobs/:id/report` | `{epoch, stage, ok, progress?, error?, data?, goto?, activity?}` | `{job}`. `activity` (since runner 0.5.0, optional): one line or up to 5, plain text, 300 characters each; stored in the same fenced batch as the update, so a runner that lost its lease writes none; the job keeps its last 50 and the 30-day purge deletes them. `data.now` is the live line under the page's bar; it is cleared when the stage ends. A report without `progress` and without `ok` leaves the bar where it is. `ok:true` with `stage == state` advances the job. `progress` (0–1) and `data` only update the job (`data` is merged key by key, e.g. `qa`, `usage:{input_tokens, output_tokens}`). `goto` (with `ok:true` only): `stage:'rendering'` + `goto:'check'` (text problems found; `render_rev` becomes null) or `stage:'delivering'` + `goto:'rendering'` (rendered file missing; `render_rev` kept). Anything else is 400 |
| PUT | `/api/runner/jobs/:id/artifact/*key` | bytes, header `X-Epoch` | `{key, size}`. The epoch is stored with the object; an object written at a higher epoch is never overwritten (409 `stale_epoch`) |
| GET/HEAD | `/api/runner/jobs/:id/artifact/*key` | header `X-Epoch` (required) | bytes. Fenced: 409 `stale_epoch` once the lease is lost |
| PUT | `/api/runner/jobs/:id/sentences` | `{epoch, sentences:[…]}` | Replaces sentence rows. Allowed only from `transcribing` and `resolving` (`suggest`) |
| PUT | `/api/runner/jobs/:id/translations` | `{epoch, en_rev, lang, items:[{sid, text}]}` | Stored only for sids whose current `en` revision is ≤ `en_rev` and whose `en` hash matches the one sent in each item |
| GET | `/api/runner/jobs/:id/export` | | `{job, sentences, translations, edits, style}`, everything the build stage needs |
| PUT | `/api/runner/recordings` | `{items:[{id, name, size, modified, duration?}]}` | Replaces the recordings listing. An id `local-<32 hex>` is a local recording (`kind: 'local'`), anything else matching a Drive id is `drive` |
| GET | `/api/runner/self` | | `{name, version, last_seen, now, online, min_version}`: the calling runner's own row (the installer polls it to see "online") |
| POST | `/api/runner/jobs/:id/llm` | `{epoch, messages:[{role:'system'\|'user'\|'assistant', content}], max_completion_tokens?, response_format?:{type:'text'\|'json_object'}}` | Azure-shaped `{choices:[{message:{content}, finish_reason}], usage:{prompt_tokens, completion_tokens}, budget:{used, budget, remaining}}`. See "Translation through the Worker" below |
| POST | `/api/runner/jobs/:id/transcribe` | `{epoch, vocab?:[string]}` | `{segments:[{start, end, text, avg_logprob, no_speech_prob, words:[{w, s, e, p}]}], model, seconds, phrases}`: speech to text of the job's uploaded `audio-32k.m4a` by Azure AI Speech fast transcription (`api-version=2025-10-15`), with the Worker's key (`AZURE_SPEECH_KEY`), locale `AZURE_SPEECH_LOCALE` (en-AU) and the church word list plus `vocab` as a phrase list. Only in `transcribing`/`resolving`, fenced; at most 3 calls a job (429 `asr_limit`); 503 `asr_unconfigured` without a key, 409 `no_audio` before the sound is uploaded. `p` is the phrase's confidence (Azure gives none per word) |
| GET | `/video/runner/SubtitleStudio.dmg` (page side, Access) | | The Mac app from R2 `app/SubtitleStudio.dmg` (`scripts/publish-mac-app.sh`); 404 until published |
| POST | `/api/runner/jobs/:id/delivery` | `{epoch, kind:'local'\|'drive'\|'yt', lang?, key, state:'intent'\|'done', ref?, size?, md5?}` | `{ok, rev}`. A `local` receipt carries the saved file's name (`key`), full path (`ref`), `size` and `md5`.  A Drive `key` (file name) belongs to one job: if another job holds it, 409 `name_taken` and the runner retries with a job-id suffix. The same job may repeat its own intent/done |

### Delivering the video to R2

The default delivery. The finished MP4 is stored in the service's bucket at
`jobs/:id/out/<name>-r<rev>.mp4` (not under `tmp/`, so it never expires) and is downloaded from
the page. All three calls need the job to be in `delivering` and held by the caller at `epoch`
(409 `stale_epoch` or `wrong_stage` otherwise); every statement that writes carries the fence.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/runner/jobs/:id/video` | `{epoch, name, size, md5}` | Starts or resumes the upload for the job's `render_rev`. `name` is `[A-Za-z0-9._-]` (the revision and `.mp4` are added to it), `size` up to 20 GB, `md5` of the whole file. `{key, size, part_size, parts, have:{n: md5}}`, where `have` lists parts already stored; or `{done:true, key, size, md5}` when an identical object is already there. A different `size`/`md5` for the same revision abandons the old pieces. 409 `stale_epoch` if the object was written at a higher epoch |
| PUT | `/api/runner/jobs/:id/video/parts/:n` | bytes; headers `X-Epoch`, `X-Part-MD5`, `Content-Length` | `{n, etag, md5}`. Every part is exactly `part_size` bytes except the last. The Worker computes the MD5 of what arrived; a mismatch is 422 `part_md5` and nothing is stored (send the part again). A part may be sent again |
| POST | `/api/runner/jobs/:id/video/complete` | `{epoch}` | Stitches the parts (409 `missing_parts` lists the gaps), checks the size, writes the receipt and returns `{ok, key, size, md5}`. Repeating it after success is harmless |

R2 drops a multipart upload left open for 7 days. If R2 no longer knows the upload, the part and complete calls clear the stored rows (fenced) and answer `410 upload_gone`; the runner calls `POST .../video` again and sends the file from the start (once; a second 410 fails the stage). `POST .../video` itself abandons an upload row older than 6 days and opens a new one. Opening the upload and writing its `intent` receipt are one transaction, so a lost lease leaves nothing behind. Deleting a finished video marks the receipts `deleted` first and removes only the objects whose receipts that statement changed.

The receipt is a `deliveries` row `(job, 'r2', '', rev)` with `key`, `size`, `md5`; its state is
`intent` while uploading, `done` once complete, and `deleted` after the page removed the file.
It is written only by these calls: the generic `/delivery` call refuses `kind:'r2'`. The whole-file
MD5 is the runner's, recorded with the object; each part's MD5 was verified on arrival, and the
total size is checked at completion.

### Retention (text deleted 30 days after done)

A job that has been `done` or `failed` for more than `JOB_TEXT_DAYS` (30) has its text deleted: sentences,
translations, edit history, suggestions, QA and `data`, the title (becomes "Deleted after 30 days"), the source id and
the error text; every R2 object under `tmp/<id>/` and `jobs/<id>/` goes too. It keeps its id, dates, state, languages,
style, durations, token count and delivery receipts (file name, size, MD5). Job summaries and `job` carry `purged_at`
(ms, null when not purged). The Worker runs this on each runner heartbeat and from an hourly Cron Trigger
(`scheduled()`), at most 5 new jobs a run. The video on the church computer is never touched.

A purged job answers **409** with `code: 'purged'` ("The text of this video was deleted, so it can no longer be
changed.") to `edits`, `replace`, `span`, `advance`, `retry`, `restyle` and `publish-tracks`.

### Idle expiry

A job that is not `done` or `failed` and has not been touched for `JOB_IDLE_DAYS` (14) becomes
`failed` with `error: 'expired'` and no `failed_stage`, so it cannot be retried. The Worker does this
on each runner heartbeat. For an uploaded source it also deletes the R2 object and the upload row, so
the space stops counting against `MAX_STORAGE_GB`. The runner then removes the job's working folder
(`GET /api/runner/expired`, hourly). The page says "left for too long and has been cleared".

## Epoch fencing

- A claim does `epoch = epoch + 1` atomically.
- Every runner write carries an epoch. If it is not equal to `jobs.epoch`, the
  write gets 409.
- A lease is 90 s, and a heartbeat or renew every 30 s keeps it.
- The fence is part of each write statement (`EXISTS (... runner, epoch, state ...)`), not
  only a read before it, so a runner that loses its lease between the two writes nothing.
  Artifact reads (GET/HEAD) need `X-Epoch` too.

## Edits that race with Send

An edit request is one transaction, guarded by the job still being in a state that allows
it (`english`/`check` for English, `check` for translations). If the job has moved on (for
example Send landed first), nothing is written and the answer is 409 `locked`. An English edit
in `check` moves the job to `translating` inside that same transaction. Send refuses with 409
`untranslated` while a line lacks a translation for its current English; it is not gated on
`data.qa.issues`, which can be stale after a translation edit.

A `fa`/`zh` edit must carry `en_hash`, the hash of the English the editor was looking at.
If the sentence's English has changed since, the request is refused with 409 `conflict` and
nothing is written (if the English changes inside the same request, that edit is returned in
`conflicts` instead).

## Uploads

`complete` needs `parts` to be exactly `1..parts` (each once, as returned by `POST /api/uploads`).
After R2 finishes, the object's size must equal the announced `size`; otherwise the object is
deleted, the upload is aborted, the job is deleted and the answer is 400. `complete` is
recoverable: if R2 finished but the job update failed, calling `complete` again (any `parts`)
finds the file and advances the job; a repeat after success returns the job. `DELETE
/api/uploads/:job` gives up on an upload: it aborts the R2 upload, deletes the object, and
deletes the job (an `uploading` job has no work yet).

## Stage affinity

Fetching leaves files on the claiming runner's disk, so claiming `fetching` sets the job's
`home` to that runner. Every other machine stage is claimable only by the home runner, or by
anyone once the home runner's `last_seen` is older than 10 minutes (or when `home` is empty).
`home` is not shown to pages.

### Translation through the Worker

`POST /api/runner/jobs/:id/llm` is the only way a runner reaches the AI service by default (`SUBS_PROVIDER=worker`).
The Worker holds the key (`AZURE_OPENAI_KEY`, a secret) and sets the model (`AZURE_OPENAI_DEPLOYMENT`, default
`gpt-6.2-astra`; endpoint `AZURE_OPENAI_ENDPOINT`).

- Fenced like every job write (409 `stale_epoch`), and only while the job is `resolving` or `translating`
  (409 `wrong_stage`).
- Request whitelist: `epoch`, `messages`, `max_completion_tokens`, `response_format`. Any other field is 400
  `bad_llm_request` (so no `model`, `tools`, `functions`, `stream`). `messages`: 1 to 40, text content only,
  200 KB in total (413 above). `max_completion_tokens`: integer 1 to 16000 (default 16000).
- Budget, reserved before the call: the worst case (UTF-8 bytes of the messages / 2, plus 8 per message, plus
  `max_completion_tokens`) is reserved in one guarded `INSERT` into `llm_reservations`, which fails unless the
  runner still holds the job at this epoch, fewer than 2 calls of the job are in flight (429 `llm_busy`), and
  `tokens_used` + reservations in flight + this reservation fits `JOB_TOKEN_BUDGET` (402 `budget_exceeded`).
  Parallel calls therefore cannot overshoot the budget. After the call the reservation is settled: the usage in
  the upstream response (`prompt_tokens + completion_tokens`; an estimate if it has none) is added to the job's
  `tokens_used` (the total `/usage` reads) and the reservation is released. A timeout, a failed body read or
  unreadable JSON is charged at the full reservation (Azure may still bill it); an upstream error status is not
  charged. A reservation older than 5 minutes (a crashed Worker) is settled at its full cost by the job's next call.
- Charging does not depend on the lease: the epoch fences only the start of a call. If the runner lost the job
  while the call ran, the usage is still charged and the answer is 409 `stale_epoch`.
- Errors: 503 `llm_unconfigured` (no key or endpoint), 429 / 502 / 400 `llm_upstream` with the short message
  `AI service error <status>` (the upstream's text is never returned; a redacted snippet goes to the Worker log),
  503 `llm_upstream` (no answer).

### Local delivery and local recordings

See DESIGN.md "Local output and the installer". The receipt for a saved file is `kind:'local'` on the delivery
endpoint above; the job's `data.delivered.local` holds the full path for the done screen.
