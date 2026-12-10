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
| POST | `/api/jobs/:id/edits` | `{edits:[{sid, field:'en'\|'fa'\|'zh'\|'kind', text, base_hash}]}` | `{rev, applied:[sid], conflicts:[{sid, hash, text}]}` |
| POST | `/api/jobs/:id/replace` | `{find, replace, remember?:bool}` | `{rev, applied:[sid], count}`. Whole-word, case-insensitive, only in `en` of `kind='speech'` lines |
| POST | `/api/jobs/:id/span` | `{start, end}` | `{job}`. Allowed only in `english` |
| POST | `/api/jobs/:id/advance` | `{from:'english'\|'style'\|'check', style?, langs?, publish?}` | `{job}`, or 409 if `from` is not the current state |
| POST | `/api/jobs/:id/retry` | | `{job}`. From `failed`, back to `failed_stage`, claimable |
| POST | `/api/jobs/:id/restyle` | `{style}` | Allowed in `check` or `done`; queues a new render (state `rendering`) without re-translating |
| POST | `/api/jobs/:id/publish-tracks` | | Queues the `publish` stage. Allowed in `done` |
| GET | `/api/jobs/:id/artifact/*key` | | R2 object, streamed. Only keys under `jobs/:id/` |
| POST | `/api/uploads` | `{name, size}` | `{job_id, upload_id, part_size}`, an R2 multipart upload |
| PUT | `/api/uploads/:job/:upload/:part` | bytes | `{etag}` |
| POST | `/api/uploads/:job/:upload/complete` | `{parts:[{n, etag}]}` | `{job}` |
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
| POST | `/api/runner/jobs/:id/report` | `{epoch, stage, ok, progress?, error?, data?}` | `{job}`. `ok:true` with `stage == state` advances the job. `progress` (0–1) and `data` only update the job |
| PUT | `/api/runner/jobs/:id/artifact/*key` | bytes, header `X-Epoch` | `{key, size}` |
| GET | `/api/runner/jobs/:id/artifact/*key` | | bytes |
| PUT | `/api/runner/jobs/:id/sentences` | `{epoch, sentences:[…]}` | Replaces sentence rows. Allowed only from `transcribing` and `resolving` (`suggest`) |
| PUT | `/api/runner/jobs/:id/translations` | `{epoch, en_rev, lang, items:[{sid, text}]}` | Stored only for sids whose current `en` revision is ≤ `en_rev` and whose `en` hash matches the one sent in each item |
| GET | `/api/runner/jobs/:id/export` | | `{job, sentences, translations, edits, style}`, everything the build stage needs |
| PUT | `/api/runner/recordings` | `{items:[…]}` | Replaces the recordings listing |
| POST | `/api/runner/jobs/:id/delivery` | `{epoch, kind:'drive'\|'yt', lang?, key, state:'intent'\|'done', ref?}` | The receipt row |

## Epoch fencing

- A claim does `epoch = epoch + 1` atomically.
- Every runner write carries an epoch. If it is not equal to `jobs.epoch`, the
  write gets 409.
- A lease is 90 s, and a heartbeat or renew every 30 s keeps it.
