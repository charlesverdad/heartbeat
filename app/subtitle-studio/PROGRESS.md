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
  provider eval, burn A/B timing, per-job spend cap and job rate limit (usage reported, not capped).
