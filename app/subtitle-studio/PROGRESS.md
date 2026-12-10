# Subtitle Studio progress (for the keep-alive / next session)

- [x] Design v1, reviewed by gpt-6-astra (Codex) and GLM-5.4; v2 written (DESIGN.md)
- [ ] 0 Eval harness (provider.py + eval on past reviewed sermons)
- [x] 1a service.py stage library, stable sentence ids, duration/loudness checks
- [x] 1b language-agnostic cue builder (fa / zh-Hant / both), outputs byte-identical
- [x] 1c --style JSON for bilingual_ass.py
- [x] 1d resolver via provider.py
- [ ] 1e burn A/B + timing benchmark
- [x] 2 Worker /video (D1, R2, job/edit/runner API, epochs, Access)
- [x] 3 Runner daemon (lease, stages, preflight, canary, launchd, failure tests)
- [ ] 4 UI — WAIT for the design agent's canvas (claude.ai artifact 4r34L8LJDsekkR9H1xD5Bo, boards Video-*) to finish
- [x] 5 Delivery via rclone + yt_captions.py with receipts
- [ ] 6 Infra (tofu route/D1/R2/Access) — no prod deploy without the user
- [ ] 7 Acceptance run on a full recording

## Notes
- 2026-12-11 local E2E passed (wrangler dev :8795 + daemon, synthetic `say` sermon, upload source,
  Azure gpt-5.4-mini): fetch → ASR → resolver → English edits → fa+zh → QA (sync 100%) → render → deliver
  to a local folder → restyle delivered as -r3. Bugs found and fixed: claim before first heartbeat (426),
  restyle reused the revision (delivery would have been skipped).
- Not yet exercised live: Drive source via rclone copyid, YouTube source, YouTube draft tracks, publish.
