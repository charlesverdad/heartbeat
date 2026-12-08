# Live Sermon Translation: Design

Status: **proposal, 2026-12-08**. **Scope now: en→vi only** (fa/zh-Hant later; §6 kept for reference). Drafted by Opus 5.5. Nothing in it is
built or benchmarked yet. Decisions and assumptions are listed in
[decisions.md](decisions.md); each says who decided it and is waiting for
Charles to acknowledge it.

Related: [../live-subtitles/design.md](../live-subtitles/design.md) (Sept 2026).
That design covers remote campuses watching YouTube with captions synced to the
player. It is reused here as the slow lane.

---

## 1. Summary

There are two products with opposite priorities, so they get two lanes on one
shared backbone.

| | **Fast lane: Vietnamese, in the room** | **Slow lane: Farsi + Traditional Chinese, YouTube** |
|---|---|---|
| Audience | Hears the pastor live and reads at the same moment | Watches a stream that is already 5–30 s behind |
| What matters | Lag behind the speaker | Accuracy and terminology; lag is mostly hidden |
| Budget | Aim for about 2 s, at most about 3 s, after the clause ends | 5–15 s is fine if it stays inside the stream delay |
| LLM correction | **Not on the critical path.** Bias the recogniser instead | **Yes.** Correct and translate with glossary and rolling context |
| Languages | 1 (vi) | 2 at once (fa, zh-Hant), each failing independently |

**Recommendation:**

1. **Fast lane: Azure Speech Translation.** Audio is streamed from the Mac mini
   and one session returns English plus Vietnamese, with interim results,
   at **$2.50 per audio hour**. Recognition is biased with a phrase list from
   `asr_vocab.txt`, and later with a **Custom Speech model trained on our own
   reviewed sermon transcripts**.
2. **No local transcription on the FreeShow Mac mini for now.** It already
   drives 3 outputs, and the only local model accurate enough on Pastor Josh
   (Whisper large-v3-turbo) is also the heaviest. The small streaming models
   that are cheap enough to run were 3× worse on our own eval (§5).
3. **Slow lane:** Azure STT finals feed an LLM pass. It corrects names and terms
   with the glossary and the scripture on screen, then translates into fa and
   zh-Hant.
4. **One caption hub and two kinds of display:** a phone page opened from a QR
   code (choose a language), and a FreeShow **Website item** overlay on any
   output, stage screen or NDI.
5. **Bake-off before building:** replay recorded sermons in real time through
   each candidate and score them against our human-reviewed transcripts (§9,
   Phase 0). The vendor choice above is the default, not a conclusion.

Expected running cost is **under about US$40 a month**, inside the US$2,000 a
year nonprofit Azure grant (§8).

---

## 2. Constraints that shaped this

- **The Mac mini (base, Apple M-series) is the FreeShow machine and drives 3
  outputs.** Any sustained GPU load risks dropped frames on the projectors,
  and that is the one failure we can't accept. Caption work on this box must be
  light (audio capture plus networking) and must never block FreeShow.
- **Pastor Josh is an ESL speaker (Korean).** Proper nouns, Korean names and
  run-on sentences are where recognition fails. The offline pipeline already
  shows this. `zh_subs/asr_vocab.txt` and the ASR resolver exist because of it.
- **Being in the room means nothing hides the lag.** The September design could
  spend the YouTube delay; the Vietnamese lane cannot.
- **Translation has a floor that no model removes.** You can't translate a clause
  into Vietnamese until you know how the English clause ends. For a speaker with
  long, loosely joined sentences, segmentation decides most of the lag the
  audience feels, more than model speed does.
- **Nonprofit Azure is preferred.** The grant is still US$2,000 a year in 2026,
  with no rollover, and covers "Azure services published by Microsoft".
  Google is acceptable only inside its free quota.

---

## 3. Architecture

```text
 mixer aux / spare out (program speech, not room mic)
        │  USB audio interface
        ▼
 ┌─ Mac mini (FreeShow, 3 outputs) ────────────────────────────────┐
 │  caption-agent (small process, low priority, CPU only)          │
 │   • capture 16 kHz mono, sample-clock timestamps, level meter   │
 │   • Azure Speech SDK session(s) ──────────────┐                 │
 │   • reads FreeShow API: current slide/verse   │ (context)       │
 │   • posts cues to hub (outbox, idempotent)    │                 │
 │  FreeShow ◄── Website item: http://hub/overlay?lang=vi          │
 └───────────────────────────────────────────────┼─────────────────┘
                                                 ▼
                              Azure Speech Translation (en → vi)  ← fast lane
                              Azure STT finals ─► LLM correct+translate (fa, zh-Hant) ← slow lane
                                                 │
                                                 ▼
                    caption hub (Cloudflare Worker + Durable Object, SSE)
                     ├─► phones: /live (QR code), choose a language, interim + final
                     ├─► FreeShow overlay page (transparent, styled per output)
                     └─► YouTube-synced receiver (Sept design) for the slow lane
```

### 3.1 Audio

- Take a **dedicated program-speech feed** (spare aux or matrix out), not a room
  mic and not the full mix with the band. Music and congregation singing make
  recognisers produce garbage and burn billable audio.
- A cheap USB interface on the mini. The caption-agent is the only reader. Run it
  with `nice` / background QoS.
- **Gate billing on speech.** Open the Azure session when the operator presses
  "Captions on" (or when FreeShow moves to the sermon slide). Don't stream the
  whole 2 h service unless announcements need it.

### 3.2 caption-agent (runs on the mini)

- Swift or Python. CPU only, **no local models**. The expected footprint is a
  few % CPU and under 200 MB, to be confirmed in Phase 1 by measuring while
  FreeShow plays video to 3 outputs.
- Holds the Azure Speech SDK session(s), reconnects with backoff, and keeps a
  bounded outbox to the hub so a network drop never builds an unbounded backlog.
- Reads **FreeShow context** over its API (WebSocket :5505 / REST :5506): the
  current scripture slide and sermon title. These go into the slow-lane LLM
  prompt, so a garbled verse can be matched to what is on screen.
- Small operator UI (menu-bar app or a page on the hub): on/off, language status,
  audio meter, lag readout, "freeze" (stop sending text, e.g. during a sensitive
  testimony).

### 3.3 Caption hub

- Cloudflare Worker + Durable Object, one object per service session. The church
  already runs Pulse and the coffee app on Cloudflare. Phones on 4G reach it
  without church Wi-Fi, and the Sydney edge adds roughly 50–150 ms (to measure).
- **Publish:** an authenticated HTTPS POST from the agent. **Subscribe:** a
  snapshot plus SSE with `Last-Event-ID`.
  - This reuses the September contract (cue IDs, revisions, per-language status)
    with one addition: **interim cues** are not stored, and finals replace them.
- Keeps the full transcript of the session (needed for the slow lane's DVR, and a
  free by-product for the sermon blog and subtitle pipeline).
- **LAN fallback:** if the internet drops, the agent serves the same overlay page
  locally so the FreeShow overlay keeps working. Phones lose captions in that case.

### 3.4 Displays

- **Phones** (`/live`): language picker, large text, dark theme, auto-scroll, and
  a "jump to now" control.
  - Interim text is shown dimmed and becomes solid when final.
  - Farsi uses RTL and bidi isolation, and the page sets `lang` correctly for fonts.
  - Join by QR code on the welcome slide.
- **FreeShow:** add a **Website item** pointing at `hub/overlay?lang=vi&style=lowerthird`
  on an overlay. It can go on the output for a dedicated screen, the stage
  display, or an NDI feed.
  - This is the route upstream FreeShow endorses for external caption services
    (issues #3227 and #4009).
  - Your fork's Website-item work (keep pages loaded, show the live page in every
    placement) is what makes it reliable.
  - **No FreeShow code change is needed.**
- Keep Vietnamese off the main congregation screens by default (the decision is in
  decisions.md). Mixed-language text on the main screens distracts everyone else.
  Phones, or a side screen near the Vietnamese seating, are better.

---

## 4. Fast lane (Vietnamese) in detail

### 4.1 Pipeline

Azure Speech **TranslationRecognizer**: source `en-US` (to compare with `en-AU`
in Phase 0), target `vi`, phrase list loaded from `asr_vocab.txt` plus a church
glossary.

**Unverified:** Microsoft's phrase-list page lists real-time STT, fast
transcription and Voice Live, but **not speech translation**. Custom Speech models
*are* documented for speech translation. Check phrase-list support on the
translation recognizer in Phase 0. If it is missing, either use Custom Speech or
the split variant (STT with phrase list → Translator).

- `recognizing` events carry an **interim** English hypothesis plus an interim
  Vietnamese translation. These go to the hub as `interim`.
- `recognized` events carry the **final** segment plus its translation. They go to
  the hub as an immutable cue.
- Segmentation knobs to tune in Phase 0:
  - the segmentation silence timeout (start around 300–500 ms; the default is longer)
  - the maximum segment length, so a 40-second run-on sentence is still cut
  - the semantic segmentation strategy, if the SDK version offers it

  The exact property names must be checked against the SDK release we pin.

### 4.2 Latency budget (estimates, to be measured in Phase 0)

| Stage | Interim text | Final text |
|---|---|---|
| Speech → recogniser hypothesis | ~0.3–0.8 s behind the word | — |
| End of clause → segment final | — | silence timeout (~0.3–0.5 s) + ~0.3 s |
| Translation | inside the same session (interims are re-translated) | inside the session |
| Agent → hub → phone or overlay | ~0.1–0.2 s | ~0.1–0.2 s |
| **Audience sees** | **~1 s behind speech, but the wording changes** | **~0.7–1.2 s after the clause ends** |

The figure the audience actually feels is **"clause end + about 1 s"** for stable
Vietnamese. Interims bring it down to about 1 s behind speech, but they flicker:
Vietnamese word order rewrites the line as the English clause grows.

**Display policy** (an A/B test with real Vietnamese viewers in Phase 1):

- **(a) finals only**: steady, with lag equal to clause length;
- **(b) finals + dimmed interim line**: the default for phones;
- **(c) "stable prefix" interims**: show only interim words unchanged for
  2 consecutive updates.

Use (a) or (c) on FreeShow screens, where flicker is more distracting.

### 4.3 Accuracy levers, in order of cost

1. **Phrase list** (free, runtime): names (Yoonah, Skye, Wonki, Jason Lim…),
   Heartbeat, Woolies, EMP, Bible books, series titles. It is generated from
   `asr_vocab.txt` and `glossary.json`.
2. **Translator custom dictionary or glossary** for target terms. Examples: keep
   names untranslated, and fix renderings of church words such as shepherd and
   EMP. These need a Vietnamese reviewer's approved list.
3. **Custom Speech trained on our own data.**
   - We already hold many hours of sermon audio whose transcripts a human
     reviewed. That is exactly the training set Custom Speech wants, for this
     exact accent.
   - Cost: about US$10 per training hour, then US$1.20/h in use plus about
     US$0.054/h endpoint hosting. Deploy the endpoint for Sundays only, or accept
     about US$39/month always-on.
   - This is the main way to beat the accent problem without putting an LLM on
     the critical path.
4. **LLM correction in the fast lane:** *off by default.* It adds about 0.5–1.5 s
   per segment and could only rewrite text people are already reading.
   Reconsider only if Phase 0 shows systematic errors that levers 1–3 can't fix.
   Even then, run it as a "late correction" that edits the *previous* line, never
   the one being read.

### 4.4 Split variant (a fallback if the single session falls short)

Azure STT (+ Custom Speech) → our own clause segmenter → Azure Translator, with
its LLM mode or a gpt-5-mini call per clause.

- **Gains:** our own segmentation (cut at commas or conjunctions in long
  sentences), a choice of translator, and glossary prompts.
- **Costs:** about 0.2–1.0 s more per clause, and more code.

Choose it if the Vietnamese reviewer prefers LLM translations clearly enough to
justify the extra lag.

---

## 5. Why not local transcription (for now)

| Option | Accuracy on our sermons | Load on the FreeShow mini | Verdict |
|---|---|---|---|
| Whisper large-v3-turbo, streaming (WhisperLiveKit / LocalAgreement) | **Best measured: 3.6% WER** (intro video, Nov eval) | Heavy: streaming re-decodes overlapping windows continuously on the GPU, next to FreeShow's 3 outputs | Too risky on this box. Good on a **dedicated second machine** |
| Nemotron / Parakeet-class 0.6B streaming (sherpa-onnx, parakeet-mlx) | **9–11% WER** on our eval, matched the reviewer on 9 of 104 fixes | Light (~40 ms compute per 320 ms chunk on M4 Max) | Cheap but about 3× worse. No vocab biasing |
| FreeShow's built-in STT (upstream 1.6.6, Nemotron via sherpa-onnx) | Same class as above | Already inside FreeShow | Transcript only feeds the operator panel and scripture detection, not outputs |
| Kyutai STT, Moonshine v2, Apple SpeechAnalyzer | Untested on our audio | Light to medium | Possible Phase 0 entrants. No custom-vocab support |
| Local LLM correction (Qwen3/Gemma 4–12B MLX) | Fine for English fixes, weak for fa/vi translation | Competes for the same GPU | No |

### 5.1 Whisper as an API (no new machine: decided 2026-12-08)

A second machine is ruled out. Whisper large-v3-turbo (our best measured model)
is available hosted, but only as **request/response on audio clips, not as a
stream**:
[Groq](https://console.groq.com/docs/model/whisper-large-v3-turbo) charges
US$0.04 per audio hour with a 10 s minimum per request
([pricing](https://groq.com/pricing)). OpenAI and Azure OpenAI also host Whisper.

To use it live, the agent sends a **rolling window**: the last ~10 s of audio,
every ~1 s. It commits words once two consecutive results agree (LocalAgreement,
as in whisper-streaming), then translates the committed clause with Azure
Translator (2M chars/month free).

- **Cost:** about 3,600 requests/h × the 10 s minimum ≈ 10 billed hours per hour
  ≈ US$0.40/h. Negligible.
- **Lag:** about 1 s step + network to Groq's servers + one more step to agree +
  translation ≈ **2.5–3.5 s behind speech** for stable text. That is about 1–2 s
  worse than Azure's native streaming.
- **Accuracy:** the best we have measured on Josh. Prompting supports names through
  `prompt`, which is weaker than Azure's phrase list.
- **Risks:** rate limits and request bursts, one more vendor, and no nonprofit
  credit.
- Do **not** cut the audio into independent 2 s clips: the Sept spike showed this
  breaks words.

So locally, the accurate model is too heavy and the light ones are worse than our
bar. A cloud recogniser with a phrase list and Custom Speech trained on Josh is
the better bet. **Phase 0 checks this claim.** If Azure (even with Custom Speech) loses clearly to
Whisper turbo on our reviewed set, the fallback is **Whisper via API with a
rolling window** (§5.1) feeding Azure Translator. This trades about 1–2 s more lag
for accuracy. A second machine is ruled out.

---

## 6. Slow lane (Farsi + Traditional Chinese over YouTube)

- **ASR:** Azure STT (same model, phrase list and Custom Speech), with finals only.
  It can share audio capture with the fast lane. If both run in the same service,
  use one STT session and let the fast lane's translation session carry vi.
  Phase 0 decides whether that is one session or two.
- **Correction and translation:** one LLM call per finalized chunk of about
  1–3 sentences.
  - Each call carries the glossary, the last 3–5 chunks as context, the current
    FreeShow scripture slide, and the reviewed per-language briefs
    (`zh_subs/TRANSLATION_BRIEF.md`, `TRANSLATION_BRIEF_fa.md`).
  - Structured output: corrected English, fa, and zh text.
  - Model: Azure OpenAI gpt-5-mini class on the grant. Check that the
    sponsorship subscription accepts it.
  - Cost is cents per service. A latency of 1–3 s is fine here.
- **Traditional Chinese:** follow the existing rule: translate in Simplified,
  convert with **OpenCC `s2tw`** (never `s2twp`).
  - "Taiwanese" means written zh-Hant (TW) here, not spoken Hokkien.
  - The TW vs HK variant is still unconfirmed with the viewer.
- **Each language fails on its own:** a Farsi timeout never holds Chinese back.
  This is the per-language status from the September contract.
- **Quality bar:** the memory notes say GLM/nano translations of messy sermon ASR
  are draft-quality, especially Farsi. Compare models on real chunks with a native
  reviewer before going live. Farsi needs one most.
- **Display:** the September design's YouTube-synced receiver, below the player,
  calibrated per receiver. It is unchanged; this design only supplies its cues.
  A simpler interim option is the phone page, which lags by about 5–10 s. People
  watching a stream that is 10–20 s behind won't notice.

---

## 7. FreeShow: what to change, and what to leave

- **Upstream has no new translation feature.** The fork is on 1.6.6-beta.4 and
  upstream on 1.6.8-beta.8 (2026-12-04); none of the releases in between add
  captions or translation.
  - The **Captions item** is a wrapper around caption.ninja. Recognition happens
    in a Chrome tab (Google's cloud), and translation happens in each overlay:
    free Bergamot has **no Vietnamese or Chinese**, so you need a Google key.
    Its translate dropdown has only 18 languages, with no vi, fa or zh-TW.
  - The built-in AI STT is local Nemotron and feeds only scripture detection.
- **This design needs no change to the fork.** Use the Website item.
- **Optional quick trial (Plan Z, zero code):** caption.ninja in Chrome on any
  laptop, with an overlay URL with `&translate=vi&googlekey=…` added as a FreeShow
  Website item.
  - Worth one rehearsal as a baseline: it costs nothing and shows how Chrome's
    recogniser handles Josh with no vocabulary.
  - Not for production: no vocabulary biasing, the API key sits in the URL, and it
    depends on a public relay.
- **Possible later upstream contribution:** a native "Live captions" source in the
  Captions item that subscribes to an SSE URL. Only worth it if the Website item
  proves fiddly.
- Rebasing the fork to 1.6.8 is a separate, unrelated task.

---

## 8. Cost (Azure retail prices, checked 2026-12-08)

| Item | Usage | Monthly |
|---|---|---|
| Speech Translation, en→vi (≤2 targets included) | 5 services × ~1 h of captioned speech | 5 h → **US$12.50** (or US$0 inside the 5 h F0 tier, but F0 is a single connection and not for production) |
| STT for the slow lane | 5 × 1–2 h | US$5–10 |
| LLM correction and translation (fa + zh) | ~25k tokens in, ~150k out per service | < US$2 |
| Custom Speech | training once (~US$10/h of training data) + US$1.20/h usage + endpoint for Sundays only | ~US$5–10 (US$39 if always on) |
| Cloudflare hub | Workers + DO free/paid tier | ~US$0–5 |
| **Total** | | **≈ US$25–40/mo**, or about 15–25% of the US$2,000/yr grant |

Google: STT v2 (Chirp 3) has no free tier and Chirp 3 ignores phrase boosts. Media
Translation was shut down in 2024. Google Translate's 500k chars/month free tier
covers one language (about 450k chars/month), but not three. **Azure wins on
cost, on the free-tier situation, and on doing speech plus translation in one
stream.**

---

## 9. Plan

### Phase 0: bake-off (offline, about 1–2 evenings, no church hardware needed)

Build `youtube/live-translation/bench/`. It replays reviewed sermon WAVs **in real
time** into each candidate's streaming API and logs every interim and final with
wall-clock timestamps.

- **Reference sets:**
  - 3 human-reviewed sermons plus the intro captions from the Nemotron eval
    (`youtube/work/nemotron-eval`).
  - `2026-11-29-sydney-sermon-clean.txt`.
- **ASR candidates:**
  - Azure (en-US, en-AU) ± phrase list
  - Google Chirp 3 (as a reference)
  - Deepgram Nova-3 + keyterms (as a reference, US$200 credit)
  - local Whisper turbo (the accuracy ceiling)
- **Metrics:**
  - WER and **name/term recall**, scored on the `asr_vocab` entities
  - **emission lag**: audio time of a word → time first shown, interim and final
  - **flicker**: how often interim text is rewritten
  - segment length distribution
- **Translation:** 60 Vietnamese segments, with a blind side-by-side for a
  Vietnamese reader:
  - Speech Translation's built-in output
  - Azure Translator NMT + dictionary
  - Translator LLM mode
  - gpt-5-mini with the glossary
- **Gate:** pick the ASR and translator, and the segmentation settings.

### Phase 1: fast-lane MVP (Vietnamese)

- caption-agent, the hub, the phone page and the FreeShow overlay page.
- **Rehearse on the real mini with FreeShow driving all 3 outputs with video.**
  Record agent CPU, FreeShow frame drops and end-to-end lag. Pull the network
  cable mid-test, and kill the agent mid-test: FreeShow must not notice either.
- A/B the display policy with 2–3 Vietnamese congregants, then go live.

### Phase 2: Custom Speech

Train on the reviewed transcripts and audio, then re-run the Phase 0 harness.
Keep it only if it measurably lowers WER or improves name recall.

### Phase 3: slow lane (fa + zh-Hant)

LLM correction and translation, per-language status, native review, and the
YouTube-synced receiver from the September design.

### Go-live criteria for Vietnamese (proposed)

- 0 FreeShow frame drops attributable to the agent across a full-service rehearsal.
- p95 final lag ≤ 1.5 s after the end of a segment. Median interim lag ≤ 1.5 s
  behind speech.
- A Vietnamese reviewer finds no critical errors on names, negation, or
  scripture references in a 15-minute sample.
- The operator can turn captions on and off and freeze them without touching
  FreeShow.

---

## 10. Risks and open questions

- **Run-on sentences:** if Josh rarely pauses, segments get long and final lag
  grows. Mitigations: a max-segment-length cap, or the split variant's own
  clause segmenter.
- **Interim translations may confuse readers:** that's why the A/B test exists.
- **Azure F0 is one concurrent connection and not for production:** use S0 from
  the first rehearsal.
- **Whether the nonprofit grant is attached to the right subscription.** Grants
  apply only to MCA subscriptions in 2026, and some renewals failed to attach.
  Check before Phase 1.
- **Privacy:** sermon audio goes to Azure, Australia East region. Prayer times or
  testimonies may be sensitive: captions run only when turned on, with a freeze
  control. Don't publish phone-page transcripts beyond the service without a
  decision.
- **Open questions for Charles:** see the list at the end of decisions.md.
