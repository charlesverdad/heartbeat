# Live translation redesign

Implements the design boards (home, console ready/live/advanced, phone, Zoom class) on top of the existing logic.
`pipeline.mjs`, `captions.mjs`, `lag.mjs`, `viewer.mjs`, `setup.mjs` and the Worker API are unchanged apart from the
two small items listed under "Worker". Routes are unchanged; `/` is new content.

## What was built, per board

| Board | Where | Notes |
| --- | --- | --- |
| Main (home) | `/` (`home.html`, `home.js`) | Public. Three jobs (Sunday, Zoom class, Recorded video), "read along" church buttons built from the Worker's `ROOMS` (the `test` room is left off), guides footer. Recorded video links to `/video`. `/` used to redirect to `/operator`. |
| Console, ready | `/operator` (`operator.html`, `console-ui.js`, `console.css`) | Checklist: 1 Sound (input, level, "Sounds good" chip), 2 Where captions show (switches), 3 Languages (chips), Today's sermon; preview, phones QR and Zoom camera cards on the right; "All checks look good" next to Start. |
| Console, live | same page, `body.is-live` | "Captions are live", `Live · 24:18` pill, Hide from screens / Stop, On the screens now, add-a-name box, transcript table, How it's going (sound, delay in words, internet, being read in), "sound dropped" alert, pause note. |
| Console, advanced | `/operator#advanced` (⋯ › Advanced settings) | Caption look, Speech recognition, AI correction, Zoom, Pausing and cost, Usage, Links and FreeShow file, Reset everything. In-page view, so a running session is never interrupted. |
| Phone: language | `/c/<room>` first visit | Four big choices (the operator's offer plus English), remembered; the header language button reopens it. |
| Phone: reading | `/c/<room>` | Mark, language button, status pill in the reader's language, `Aa`. Newest at the bottom, "Back to live" when scrolled up, screen stays awake. |
| Phone: display | `Aa` bottom sheet | Text size slider (16-44), English under each line, Dark / Light, Language, Done. |
| Phone: waiting | `/c/<room>` before the sermon | Big mark, "Waiting for the sermon", add-to-home-screen card with a How hint (hidden once installed). Interface text is translated for vi, fa, zh-Hant, en. |
| Zoom: setup | `/operator#zoom` | Three steps (languages with "English too", sound, open the camera window and share it in Zoom). Opening the camera window also presses Start. Own settings (see decisions). |
| Zoom: camera | `/cam/<room>` | The existing page already had everything in the board; added a "Captions on" pill, renamed Settings to "Caption look", and a full-screen button in the hover bar. |

## Old control -> new location

Console (`/operator`)

| Old control | New location |
| --- | --- |
| Room select | Header pill (hidden in the Zoom lens, which uses `online`) |
| Set up / Set up again | ⋯ menu (hidden in the Zoom lens); the guided wizard is unchanged |
| Advanced toggle | Replaced by ⋯ › Advanced settings (a separate view, nothing is hidden by it any more) |
| FreeShow guide link | Header "Guide", ⋯ menu, "How to add it" in step 2 |
| Who is signed in | ⋯ menu footer |
| Connection pill | Header pill, plus "Internet" in How it's going |
| Live / Not live pill | Hero pill (`Live · mm:ss`, Paused, Hidden from screens) |
| Caption anyway | Hero, appears while paused |
| Hide from screens / Start / Stop | Hero |
| Audio input, refresh, level bar, note | Step 1 Sound (level also in How it's going) |
| Passage, Context for the AI, Names and words | Today's sermon card (stays during live); quick "name keeps coming out wrong" box adds to Names |
| Delay / Sentences / Corrected / Watching | How it's going (delay in words) and "The numbers" disclosure (same four values) |
| Reading each language | How it's going, "Being read in" |
| Phones QR, link, copy | Phones card (+ new Download QR); link also in Advanced |
| Zoom camera card, link | Zoom card (shown when Zoom is a destination, and as step 3 in the Zoom lens) |
| Zoom caption link, Clear, note | Advanced › Zoom |
| Two-way, headphones/speakers, note | Advanced › Zoom |
| FreeShow overlay: lines, size, position, background, English | Advanced › Caption look (the preview card links there with "Change look") |
| Overlay preview | "What the projector will show" card |
| Overlay link, Download FreeShow overlay, livestream hint | Advanced › Links and FreeShow file |
| "Also send captions to" buttons | The four switches in step 2 (turn a place back on) |
| Speaker's language | Advanced › Speech recognition |
| Translate into | Step 3 Languages (chips, up to three) |
| AI correction | Advanced › AI correction |
| Sentence breaks, silence ms, longest sentence ms | Advanced › Speech recognition (silence and longest are now shown in seconds, stored in ms as before) |
| Steadier live text, Boost a quiet input | Advanced › Speech recognition |
| Caption even when nobody is watching, Stop after hours / minutes of no speech | Advanced › Pausing and cost |
| Usage today, last session, sessions table, refresh | Advanced › Usage (and ⋯ › Usage and cost); last-session summary after Stop |
| Transcript, download, clear screens | Transcript card (live) |
| Setup wizard | Unchanged (⋯ › Set up) |

Phone (`/c/<room>`): Language select -> language picker plus header button; A- / A+ -> slider and A buttons in the
sheet; EN checkbox -> "English under each line"; status pill kept; "latest" arrow -> "Back to live".

Camera page: unchanged controls (camera, mirror, languages, lines, size, box, English, freeze, redraw, fade, live words,
animation, slides, deck link, window share, pause, full screen, copy link, advanced, shortcuts).

New in Advanced because the overlay already supported them by URL: "Show words while the sentence is still being spoken"
(`interim=0`) and "Fade out after silence" (`hold=`). They also flow into the camera link and the downloaded FreeShow file.

## Omissions (board shows it, backend or client cannot yet)

- Projector "Connected - showing on 1 screen": the room only reports a total of phones plus overlays, so the row says what
  it does instead.
- Names as removable chips: names stay a one-per-line box (plus the quick-add box in live).
- "Download slide" for the QR: replaced with Download QR (an SVG picture).
- Elapsed time in the transcript: rows show the clock time.
- Zoom camera page: the hover toolbar is the existing one (Caption look, Pause camera, Pause slides, Full screen), not
  a restyle of the whole page; the "Show slides" button is the existing Slides row in the panel.
- Recorded video: only linked (`/video`), built elsewhere.

## Worker

- `/` serves `home.html` (with the room list meta) instead of redirecting to `/operator`.
- `interim` is accepted as an option of the downloaded `.fsoverlay`.

## Decisions (decided by Sonnet-5.5)

- Zoom class lives at `/operator#zoom`, not `/zoom`: Cloudflare Access only covers `/operator`, `/api/*`, `/ws/pub/*`, and
  the page needs those. (decided by Sonnet-5.5)
- The Zoom lens keeps separate settings (`lt.settings.zoom`, seeded from the Sunday ones, room `online`, Vietnamese), so
  running a class can never change what Sunday opens with. (decided by Sonnet-5.5)
- Advanced is an in-page view (`#advanced`) rather than a new route, so the running recogniser and sockets stay alive and
  no new Access path is needed. (decided by Sonnet-5.5)
- Language, destination and Today cards stay on the live view; only the Sound and Where cards give way, because the
  input is locked while running and the destinations only decide which cards show. (decided by Sonnet-5.5)
- Existing checkboxes and selects were kept as the real controls (restyled as switches, chips and segmented buttons), so
  every handler in `operator.js` is the same code. (decided by Sonnet-5.5)
- The Stop button is outlined black, not red: red is reserved for live and problems. (decided by Sonnet-5.5)
- Sound alert: 20 s without any signal after sound was heard, while running and not paused. (decided by Sonnet-5.5)
- The phone asks for a language only when none is saved and the link has no `?lang=`; existing phones with a saved
  language go straight to captions. (decided by Sonnet-5.5)
- Phone chrome translated into vi, fa, zh-Hant by Sonnet-5.5 and not reviewed by a native reader; please have someone
  check the wording. (decided by Sonnet-5.5)
