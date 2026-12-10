# /video API contract (v1)

All paths are under `/video`.

| Path | Auth | Caller |
|---|---|---|
| `/video/api/*` | Cloudflare Access JWT, plus an `Origin` check on mutations | Pages |
| `/video/api/runner/*` | `Authorization: Bearer <runner token>` | Runner daemons |

JSON in and out. Errors look like `{error, code}`, with HTTP status 400, 401, 403,
404, 409 (conflict or stale epoch), 413 or 429.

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
| POST | `/api/jobs` | `{source:{kind:'drive'\|'upload'\|'youtube', id}, title, date?}` | `{job}` (state `queued`) |
| GET | `/api/jobs/:id` | | `{job, runner_online}` |
| GET | `/api/jobs/:id/sentences` | | `{rev, sentences:[{sid, start, end, kind, text, base, hash, suggest?, edited_by?, tr?:{fa?, zh?}}]}` |
| POST | `/api/jobs/:id/edits` | `{edits:[{sid, field:'en'\|'fa'\|'zh'\|'kind', text, base_hash, en_hash?}]}` | `{rev, applied:[sid], conflicts:[{sid, field, current}]}`. `en_hash` is required for `fa`/`zh` (see below) |
| POST | `/api/jobs/:id/replace` | `{find, replace, remember?:bool}` | `{rev, applied:[sid], count}`. Whole-word, case-insensitive, only in `en` of `kind='speech'` lines |
| POST | `/api/jobs/:id/span` | `{start, end}` | `{job}`. Allowed only in `english` |
| POST | `/api/jobs/:id/advance` | `{from:'english'\|'style'\|'check', style?, langs?, publish?}` | `{job}`, or 409 if `from` is not the current state |
| POST | `/api/jobs/:id/retry` | | `{job}`. From `failed`, back to `failed_stage`, claimable; a job that failed in `rendering` goes back to `check` instead, so the text can be fixed and sent again |
| POST | `/api/jobs/:id/restyle` | `{style}` | Allowed in `check` or `done`; queues a new render (state `rendering`) without re-translating. From `check` it refuses (409 `untranslated`) while a line lacks a translation, like Send |
| POST | `/api/jobs/:id/publish-tracks` | | Queues the `publish` stage. Allowed in `done` |
| GET | `/api/jobs/:id/artifact/*key` | | R2 object, streamed. Only keys under `jobs/:id/` |
| POST | `/api/uploads` | `{name, size, title?, date?}` | `{job_id, part_size, parts}`, an R2 multipart upload; the job is `uploading` |
| PUT | `/api/uploads/:job/:part` | bytes, `Content-Length` | `{n, etag}` |
| POST | `/api/uploads/:job/complete` | `{parts:[{n, etag}]}` | `{job}` (state `fetching`). See Uploads below |
| DELETE | `/api/uploads/:job` | | `{ok}`. Aborts the R2 upload and deletes the job. Allowed only while `uploading` (409 once complete) |
| GET | `/api/recordings` | | `{items:[{id, name, size, duration?, modified}]}`, the latest Drive listing the runner reported |
| GET | `/api/words` | | `{words:[{from?, to, added_by, at}]}` |
| GET | `/api/runners` | | `{runners:[{name, version, last_seen, online}]}` |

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
| POST | `/api/runner/heartbeat` | `{version, commit, busy_heavy:bool, disk_free_gb}` | `{ok, min_version}` |
| POST | `/api/runner/claim` | `{heavy_ok:bool}` | `{job, epoch}` or 204 when there is nothing to claim. With `heavy_ok=false`, only `translating` and `delivering` are claimable |
| POST | `/api/runner/jobs/:id/renew` | `{epoch}` | 200, or 409 when the lease is lost (the runner must kill its stage) |
| POST | `/api/runner/jobs/:id/report` | `{epoch, stage, ok, progress?, error?, data?, goto?}` | `{job}`. `ok:true` with `stage == state` advances the job. `progress` (0–1) and `data` only update the job (`data` is merged key by key, e.g. `qa`, `usage:{input_tokens, output_tokens}`). `goto` (with `ok:true` only): `stage:'rendering'` + `goto:'check'` (text problems found; `render_rev` becomes null) or `stage:'delivering'` + `goto:'rendering'` (rendered file missing; `render_rev` kept). Anything else is 400 |
| PUT | `/api/runner/jobs/:id/artifact/*key` | bytes, header `X-Epoch` | `{key, size}`. The epoch is stored with the object; an object written at a higher epoch is never overwritten (409 `stale_epoch`) |
| GET/HEAD | `/api/runner/jobs/:id/artifact/*key` | header `X-Epoch` (required) | bytes. Fenced: 409 `stale_epoch` once the lease is lost |
| PUT | `/api/runner/jobs/:id/sentences` | `{epoch, sentences:[…]}` | Replaces sentence rows. Allowed only from `transcribing` and `resolving` (`suggest`) |
| PUT | `/api/runner/jobs/:id/translations` | `{epoch, en_rev, lang, items:[{sid, text}]}` | Stored only for sids whose current `en` revision is ≤ `en_rev` and whose `en` hash matches the one sent in each item |
| GET | `/api/runner/jobs/:id/export` | | `{job, sentences, translations, edits, style}`, everything the build stage needs |
| PUT | `/api/runner/recordings` | `{items:[…]}` | Replaces the recordings listing |
| POST | `/api/runner/jobs/:id/delivery` | `{epoch, kind:'drive'\|'yt', lang?, key, state:'intent'\|'done', ref?}` | `{ok, rev}`. A Drive `key` (file name) belongs to one job: if another job holds it, 409 `name_taken` and the runner retries with a job-id suffix. The same job may repeat its own intent/done |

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
