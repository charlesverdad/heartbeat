# Subtitle Studio progress (for the keep-alive / next session)

- [x] Design v1, reviewed by gpt-6-astra (Codex) and GLM-5.4; v2 written (DESIGN.md)
- [ ] 0 Eval harness (provider.py + eval on past reviewed sermons)
- [ ] 1a service.py stage library, stable sentence ids, duration/loudness checks
- [ ] 1b language-agnostic cue builder (fa / zh-Hant / both), outputs byte-identical
- [ ] 1c --style JSON for bilingual_ass.py
- [ ] 1d resolver via provider.py
- [ ] 1e burn A/B + timing benchmark
- [ ] 2 Worker /video (D1, R2, job/edit/runner API, epochs, Access)
- [ ] 3 Runner daemon (lease, stages, preflight, canary, launchd, failure tests)
- [ ] 4 UI — WAIT for the design agent's canvas (claude.ai artifact 4r34L8LJDsekkR9H1xD5Bo, boards Video-*) to finish
- [ ] 5 Delivery via rclone + yt_captions.py with receipts
- [ ] 6 Infra (tofu route/D1/R2/Access) — no prod deploy without the user
- [ ] 7 Acceptance run on a full recording
