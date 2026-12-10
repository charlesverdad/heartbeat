# Subtitle Studio progress (for the keep-alive / next session)

- [x] Design v1, reviewed by gpt-6-astra (Codex) and GLM-5.4; v2 written (DESIGN.md)
- [~] 0 Eval (youtube/zh_subs/eval_provider.py; outputs kept out of the repo). 240 lines/lang from two past
      sermons vs shipped subtitles (Claude Opus + human touch-ups); blind A/B judged by gpt-6-astra:
      fa: shipped better 140, gpt-5.4-mini better 44, tie 56 · zh: shipped 134, model 47, tie 59.
      Meaning slips or worse: model ~15% of lines (wrong meaning ~4%) vs shipped ~5-7% (~0%).
      gpt-4.1-mini unusable for fa (garbled, empty windows). Cost gpt-5.4-mini ≈ $0.07 / 240 lines / lang.
      Found + fixed a line-shift failure (en_head check, 3b19dc1). Verdict (Opus 5.5): gpt-5.4-mini is
      draft quality — fine to ship only through the human check; try a stronger model (Claude, or a full
      gpt-5.x Azure deployment) before calling the default settled. Needs: Anthropic key, or OK to add a deployment.
- [x] 1a service.py stage library, stable sentence ids, duration/loudness checks
- [x] 1b language-agnostic cue builder (fa / zh-Hant / both), outputs byte-identical
- [x] 1c --style JSON for bilingual_ass.py
- [x] 1d resolver via provider.py
- [x] 1e burn A/B: 5 min of a real 1080p sermon (162 fa+zh cues), SSIM against an x264 crf 10 reference:
      x264 crf18 medium 22 s / 63 MB / 0.9982 · VideoToolbox 8 Mb/s 34 s / 117 MB / 0.9975 ·
      VideoToolbox q65 19 s / 85 MB / 0.9960 → x264 stays; a 100-min sermon burns in ~7.5 min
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
