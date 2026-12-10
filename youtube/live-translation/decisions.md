# Live translation: decisions and assumptions

Format: decision. *Decided by*, then *Acknowledged by Charles*: ☐ until he
confirms.

## Requirements as stated by Charles (2026-12-08)

- Vietnamese is for an **in-room** audience and needs the lowest possible latency.
- Farsi and Traditional Chinese are for **another service watched via YouTube**,
  which can tolerate delay. They will run together.
- The Mac mini (base M-series) is the **main FreeShow machine driving 3 outputs**.
  Local transcription on it may be too heavy.
- Azure (nonprofit) is preferred. Google is acceptable inside its free quota.

## Decisions

| # | Decision | By | Ack |
|---|---|---|---|
| D1 | Two lanes, fast (vi) and slow (fa + zh-Hant), on one shared capture, hub and cue contract | Opus 5.5 | ☐ |
| D2 | Fast-lane default: Azure Speech Translation (one session, en→vi, interim + final), phrase list from `asr_vocab.txt` | Opus 5.5 | ☐ |
| D3 | No local ASR or LLM on the FreeShow Mac mini. **No new machine** (Charles, 2026-12-08). If Whisper is clearly more accurate, use hosted Whisper (Groq) with a rolling window | Opus 5.5 / Charles | ☑ (no new machine) |
| D4 | ~~No LLM correction on the fast lane's critical path.~~ Superseded by D18 after the FreeShow test showed broken pronouns and Bible readings | Opus 5.5 | ☐ |
| D5 | Slow lane: Azure STT finals → LLM correction + translation with glossary, rolling context and the FreeShow scripture slide. zh via Simplified + OpenCC `s2tw` | Opus 5.5 | ☐ |
| D6 | Captions reach FreeShow through a **Website item** pointing at our overlay page. No fork change, no rebase needed for this | Opus 5.5 | ☐ |
| D7 | Hub on Cloudflare (Worker + Durable Object, SSE), reusing the Sept `live-subtitles` cue contract. Includes a LAN fallback for the FreeShow overlay | Opus 5.5 | ☐ |
| D8 | Vietnamese goes to phones (QR code) and optionally a side screen or stage display, **not** the main congregation screens by default | Opus 5.5 | ☐ |
| D9 | Google is out except as a bake-off reference: STT v2 has no free tier, Chirp 3 ignores phrase boosts, Media Translation is shut down | Opus 5.5 | ☐ |
| D10 | Run the Phase 0 offline bake-off against reviewed sermons before writing production code | Opus 5.5 | ☐ |
| D11 | caption.ninja is only a zero-code baseline trial, not production: no vocab biasing, API key in the URL, public relay | Opus 5.5 | ☐ |
| D12 | Scope: en→vi first; add fa/zh-Hant later. Hypothesis: Azure's single-pass Speech Translation is accurate enough, to be tested in Phase 0 | Charles | ☑ |
| D13 | Hosted on Cloudflare: Worker + Durable Object (hibernating WebSockets), no long-lived Worker requests. The browser talks to Azure directly with 10-minute tokens, so no Azure key is on any machine and no .dmg is needed | Opus 5.5 (Charles asked for Cloudflare + Access) | ☑ |
| D14 | Access guards /operator, /api, /ws/pub with the existing reusable "Allow heartbeat domain" policy; viewer pages are public (captions of a public sermon) | Opus 5.5 | ☐ |
| D15 | Azure profanity filter set to Raw: sermons use "hell"/"damn" theologically, and masking showed up as "***" in the FreeShow test | Opus 5.5 | ☐ |
| D16 | Audio input is chosen on the operator page and remembered by id and by name; aux interfaces and webcam microphones are both just audio inputs to Chrome | Charles asked; Opus 5.5 implemented | ☑ |
| D17 | Fixed, durable room names (`ROOMS` var: sydney, gold-coast, melbourne, test) instead of random channel UUIDs, so the FreeShow overlay link and phone QR never change. `/<room>` is the short phone link | Charles asked (the UUID had to be re-set weekly); Opus 5.5 | ☐ |
| D18 | LLM correction pass on each settled sentence: Azure OpenAI **gpt-4.1-mini** (regional Standard, Australia East), with the last 2 sentences, today's passage and the church vocabulary as context. ~0.8–1 s median; the Azure text stays on screen as the live line while it waits, and is used as-is after 2.5 s + 30 ms/word. A/B vs gpt-5.4-mini: same fixes on pronouns and Bible text, 4.1-mini faster; each got one mishearing the other missed. Deployment is a var | Opus 5.5 (Charles: "an LLM might help") | ☐ |
| D19 | Long Azure segments (up to 105 words seen) are split into caption-sized parts: by the LLM (parts of 12–25 words, each translated), or at sentence ends when correction is off. Semantic segmentation is the default | Opus 5.5 | ☐ |
| D20 | Cost guardrails: operator stops itself after 3 h or 20 min without speech; the Worker refuses Azure tokens past 240 min per Sydney day and LLM calls past 2000 per day; no LLM call for fewer than 3 words; an Azure monthly budget of $40 on the resource group emails subscription Owners at 50%, 100% and forecast 100% | Charles asked; Opus 5.5 chose the numbers | ☐ |
| D21 | Session usage (audio time, tokens issued, AI calls, prompt/completion tokens, cost at Azure list prices) is stored in the Budget Durable Object's SQLite and shown on the operator page; the page also reports on close (sendBeacon) | Charles asked; Opus 5.5 | ☐ |
| D22 | Overlay flows YouTube-style: left-aligned, greedy line wrap, finished lines never reflow, new words pop in one by one (off with `pop=0` or reduced-motion) | Charles asked | ☑ |
| D23 | Branding follows Pulse v2 (Inter Tight, black/warm neutrals, one red accent, Heartbeat lockup/mark); captions use the system font stack for full Vietnamese/Persian/Chinese coverage | Charles asked; Opus 5.5 | ☐ |
| D24 | Local dev never writes keys to disk: `dev.sh` passes them from `tofu output` into a clean `env -i` environment for wrangler (`CLOUDFLARE_INCLUDE_PROCESS_ENV`). Production keys live only in wrangler secrets | Charles (no plaintext secrets) | ☑ |
| D25 | Translation pauses itself (Azure recognizer closed, no speech or AI spend) after 45 s with no phone page or FreeShow overlay connected to the room, and resumes when one connects. Start on an empty room waits. "Caption anyway" forces it on for the run; a setting forces it always (e.g. for a transcript). The operator's own preview frame does not count | Charles asked; Opus 5.5 chose the 45 s grace | ☐ |
| D26 | FreeShow setup is an importable overlay file: `/freeshow/<room>.fsoverlay` (plain JSON, Import → More options → Overlay) with one full-slide Website item. Generated per request so the host and overlay options are right | Charles asked | ☐ |
| D27 | Automatic gain (Chrome AGC) is **on by default** ("Boost a quiet input"; `?agc=0/1` overrides). 2026-12-08 Sydney: the desk aux was so quiet that the level bar moved but Azure returned no words and no error | Opus 5.5 | ☐ |
| D28 | Correction prompt **v3** on **gpt-5.4-mini** (was gpt-4.1-mini), chosen on a replay of 2026-12-08's lines (`test/bench`): 4 sentences of context, operator **notes** box, fixes only by sound-alike, `{"drop": true}` for unrecoverable audio ("Star Wars" in a prayer), Ngài only for God, "Jesus Christ" = "Chúa Giê-xu Christ". Median AI time 0.8 s vs 0.7 s | Opus 5.5 | ☐ |
| D29 | Fragments (under 4 words or no closing punctuation) are held up to 4 s (at most 3 times) and joined onto the next sentence before the AI, so "Who" and "Yes, vodka." are never corrected or shown alone | Opus 5.5 | ☐ |
| D30 | Every line sent for correction is logged in the Budget DO (`lines`: raw Azure English and translation, AI English and translation, outcome); read with `GET /api/lines` (Access). Hidden lines are never sent, so never stored. Local exports live in `youtube/live-translation/sessions/` (gitignored: they name people) | Opus 5.5 | ☐ |
| D31 | The live correction prompt carries Heartbeat's offline translation rules (`youtube/zh_subs/TRANSLATION_BRIEF*.md`, `ASR_RESOLVER_BRIEF.md`): "Pastor" only for Pastor Josh, shepherds are lay leaders, binding glossary, Scripture in each language's Bible, no filler; Farsi Christian (not Islamic) vocabulary and **NMV** (was wrongly the Old Version live); Chinese in Traditional with CUV. The glossaries (`glossary_{vi,fa,zh}.json`) are bundled at build time, one source for live and offline | Opus 5.5 | ☐ |
| D32 | New `glossary_vi.json` (BTTHĐ 2010 book names and spellings; shepherd role = trưởng nhóm). **Draft: needs a Vietnamese church reader**, incl. whether BTTHĐ's "Đức Chúa Jêsus" or the current "Chúa Giê-xu" is right for this congregation | Opus 5.5 | ☐ |
| D33 | gpt-5.4-mini capacity 50k → 250k tokens/min: the glossary makes each call ~2–3k tokens (81% cached), and the bench hit the 50k limit 71 times; a throttled correction falls back to Azure's raw text | Opus 5.5 | ☐ |
| D34 | Console has two boxes on the main panel: **Context for the AI** (the occasion) and **Names and words** (moved out of Settings). Both go to the AI with every correction (names first, ahead of the built-in list); names also feed the speech phrase list at Start | Opus 5.5 | ☐ |
| D35 | Zoom: a new input "Another app or tab" uses Chrome's share picker (`getDisplayMedia`, system/window/tab audio; Chrome 141+ on macOS 14.2+ for window/system audio), and Zoom's third-party caption API puts the translation inside the meeting for every participant, phones included. The Worker relays (`/api/zoom`, Access; only `https://*.zoom.us/closedcaption`), since Zoom sends no CORS headers. A pasted Zoom link counts as an audience, so it never pauses. New room `online`. Streaming the speaker video with burned-in subtitles to phones was not built: Zoom's own captions cover phone viewers | Opus 5.5 | ☐ |
| D36 | Segmentation: pause-based (300 ms silence) is the default instead of Semantic, and saved Semantic settings are moved over once. While the speaker keeps going, a corrected line's unfinished last part is carried and joined to the next result; screens show only the latest ~28 words of the live line. On 3 min of the Lazarus sermon: live line p90 76 → 28 words, line settles p90 24 → 12 s, captions p50 13 → 10 words | Opus 5.5 | ☐ |
| D37 | Two-step correction (AI fixes English, then a second AI call translates) was benched and rejected: not more accurate on the 2026-12-08 prayer night (it guessed "Star Wars" → "the cross") and 3.7× slower (2.8 s). Fix-then-Azure-Translator also rejected (1.3 s): Catholic spellings ("Chúa Giêsu", "người theo đạo Thiên Chúa"), casual "bạn" for God, "Chúa ơi" for "Lord God", never "Đức Chúa Trời"; it cannot follow the church rules or glossary. The Translator resource (S1, pay per character, nothing when idle) stays in terraform for later tests | Opus 5.5 | ☐ |
| D38 | Zoom viewers get burned-in captions from the /cam/<room> page shared as a window, not a virtual camera (a Mac virtual camera needs a signed system extension, i.e. OBS-class software). Slides: a Google Slides link is framed (/embed) or any window is captured (PowerPoint, Keynote); the slides sit above a caption band, the camera is a draggable, resizable corner picture, mirrored by default. Zoom's own caption feed stays as an alternative; its extra delay is Zoom's buffering (ours is ~0.4 s) | Opus 5.5 | ☐ |
| D39 | Dev keys never on a command line: dev.sh reads them from the environment (repo .envrc → keychain items heartbeat-live-translate-*). After a process listing exposed the old command line on 2026-12-09, the Speech, OpenAI and Translator Key1s were regenerated with no outage (Worker moved to Key2 first, then to the new Key1); Key2 is the untouched spare | Opus 5.5 | ☐ |
| D40 | The console offers up to three languages (was two) and translates only those a connected viewer is reading; Zoom's language always counts, and everything counts while any viewer hasn't reported a language, with "always" on, or after "Start anyway". A newly read language starts within seconds; an unread one drops after 45 s. Phones list exactly the offered languages | Opus 5.5 | ☐ |
| D41 | Console setup: Phones and Projector start ticked; finishing without Zoom clears the saved Zoom link; a Zoom-only setup still shows the caption look options (they style the camera page) | Sonnet, Opus 5.5 | ☐ |
| D42 | Camera page caption box: drag/resize, position saved per computer; up to two stacked languages (`lang2`), English line only under the last | Opus 5.5 | ☐ |
| D43 | Two-way Zoom (opt-in tick, off by default): mic + shared Zoom window mixed into one recogniser (one Azure stream, not two); continuous language ID between `source` (English) and the first language (zh spoken = zh-CN); each line carries `src`; Zoom gets the other language; camera page gets `lang2=en&others=1` so each box shows only the other side; phones unchanged (a reader sees the original when it was spoken in their language); AI correction only on English lines (prompt is English-source); custom speech model not used in two-way (English-only) | Opus 5.5 | ☐ |

## Assumptions (to verify)

- A1: A spare mixer output carrying **speech only** can reach the mini over a USB
  audio interface.
- A2: The audience in the room has phones and mobile data or church Wi-Fi.
- A3: "Taiwanese" means written Traditional Chinese (zh-TW), not spoken Hokkien.
- A4: The slow lane's speaker and service are fed from a location where we can
  capture audio too. It may be a different campus or service from the Vietnamese
  one.
- A5: The nonprofit grant is attached to an MCA subscription that can create
  Speech, Translator and Azure OpenAI resources in Australia East.
- A6: All latency numbers in design.md are estimates until Phase 0.

## Open questions for Charles

1. Where do the Vietnamese listeners want to read: phones, a side screen, or the
   main screen?
2. Is there a spare aux or matrix output on the desk for a speech-only feed?
3. Is the Farsi/zh service the September scenario (remote campuses watching the
   YouTube stream), or a different one?
4. Mac mini RAM (16 or 24 GB)? This only matters if local models come back into
   scope.
5. Do we know a Vietnamese reader who could do a 30-minute blind comparison of
   translations in Phase 0?
| D44 | Camera page "pause the camera feed" read as: **Pause camera** (button in the card and beside Settings, key P) releases the webcam (light off); full screen shows the Heartbeat lockup, with slides the small picture goes; not remembered across reloads. Also **Pause slides** for a shared window: holds the last frame like Zoom's Pause Share (not offered for a Google Slides deck) | Opus 5.5 | ☐ |
| D45 | Console Zoom section leads with the camera page (card, primary *Open camera with captions*, copyable link) and moves above the caption-look section; Zoom's own caption token becomes an optional sub-part. Overlay link row hidden unless Projector or Livestream is chosen. Destinations left out in setup can be added back from an *Also send captions to* section (saved to the setup) | Opus 5.5 | ☐ |
| D46 | Caption overlay (FreeShow + camera page): unfinished text redraws at most every 700 ms (`pace`, 0 = every change; settled sentences and the first change after a quiet spell show at once), so bursts of changes land together; when lines move up they slide up (~0.3 s, carries across interim updates; off with pop=0 / reduced motion). Unfinished-sentence lines keep improving by default (old behaviour, per Charles's follow-up); `freeze=1` (camera page tickbox *Freeze lines*) freezes them once they scroll up, the new version carrying on after the frozen words (matched on the last 2–3 words nearby, else same word count) | Opus 5.5 | ☐ |
| D47 | After the 2026-12-10 baptism class review: glossary `heaven` note (after death: fa بهشت not آسمان, zh 天堂, vi thiên đàng; verses follow the Bible); zh prompt says 祂 always for God/Jesus even when English says "he". Camera page settings card gets a Timing row (Redraw pace 0/0.4/0.7/1/1.5 s, Fade after, Live words, Animation) so overlay link options don't need hand-editing | Opus 5.5 | ☐ |
| D48 | Minimal settings: console and camera page each get an **Advanced** switch (remembered per computer). Console hides Zoom's own captions + two-way (shown anyway while in use), caption position/background, per-language counts, speech settings, usage. Camera card hides mirror, box, freeze, timing, long how-to, reset position. Phone page left as is (already minimal). Two-way gets "presenter hears Zoom through": **Speakers** (default; mic only, it hears the meeting through the speakers, as at the 2026-12-10 baptism class) or Headphones (mic + Zoom window mix) | Opus 5.5 | ☐ |
