# Hebrews (Heartbeat Church coffee): decisions

## v4 (2026-12-08), after Charles's third round of feedback

Charles asked for (acknowledged): a friendly way for the barista to edit and customise drinks, where running out
of something (ice, oat milk...) removes the options that need it; long black without a milk option; cuter drink art
(eyes, blinking, blush); loading-animation options (Heartbeat logo bouncing into the cup, "loading…") in a Claude
artifact to choose from; a barista PIN created on the iPad, the account tied to that iPad, other devices serving
other locations; work in a worktree.

Decided by Opus 5.5:

1. **"Other devices work as ordering for other locations" = one coffee cart per location, each on its own iPad.**
   (Read as multi-location, not as extra ordering kiosks feeding one barista.) Any iPad can set up a cart: name +
   6-digit PIN. The server gives that iPad a 256-bit token (stored hashed); the cart is that iPad's until it is moved.
   QR posters link to `/order?at=<cart>`; a bare `/order` (old posters) uses the only open cart, or asks which.
2. **The PIN is for ownership, not daily use**: moving the cart to a new iPad (the old iPad's token stops working at
   once), changing the PIN, removing the cart. The iPad runs on its token, so wrong-PIN lockouts (8 per IP, 10 per
   cart per 10 min) never stop the cart taking orders. PINs like 111111 / 123456 are refused. PBKDF2, 100k rounds.
3. **No gate on creating carts** beyond 5 per IP per day and 100 in all: a cart is useless without the iPad that
   holds its token, and anyone could already order. (If abuse shows up: require an org setup code.)
4. **The menu is data the iPad owns and pushes.** `{ drinks, out }` lives in the iPad's localStorage, goes up with
   the next sync when it changes, and the server validates phone orders against it (`viewMenu` + `cleanItem`, shared
   code). Stock that runs out: each milk, each tea, ice, decaf, large cups (take that choice away), chocolate and chai
   (hide drinks "made with" them; mocha and hot chocolate need chocolate, chai latte needs chai). A drink needing
   milk is hidden only when every milk is out.
5. **Menu sheet** (Barista › Menu): stock chips at the top with a plain-English "Hidden: … / Not offered: …" line,
   then the drink list with on/off switches and up/down order. Tap a drink to edit: name, looks (5 cups), colour,
   section, milk (with / optional / none), choices (sizes, strength & decaf, can be iced, choice of tea), made with.
   Custom drinks can be added and deleted; built-ins can be removed and put back; Undo on every destructive change.
6. **New: Iced**, for drinks that allow it (latte, long black, mocha, hot chocolate, chai), as a "Serve: Hot / Extra
   hot / Iced" row. Long black now has no milk.
7. **Order lines carry their drink's label**, so tickets and history still read right after a drink is renamed or
   deleted (old v3 tickets fall back to the built-in names).
8. **Drink faces** (eyes, smile, blush; staggered blinking; a happy ^ ^ hop when picked; happy on the Ready screen),
   plus an iced-glass drawing.
9. **Loading animation: options only, not wired in yet.** Five looping options in a Claude artifact; the app gets
   the one Charles picks.
10. **Migration 0003 drops the v3 single-station tables** (`meta`, `station_trusted`) and deletes the week of v3
   phone orders (a hand-off queue, nothing to keep). The live iPad has to set up its cart once after the update.

## v3 (2026-12-06), after Charles's second round of feedback

Charles asked for (acknowledged): the name **Hebrews** (He brews); the barista view as a slide-over with a quick
switch; a PWA icon made from the Heartbeat letters rearranged into a cup or bean; motion everywhere; white
backgrounds; a server for QR ordering; deploy to coffee.heartbeatchurch.com.au; a PR reviewed by Codex and GLM.

Decided by Opus 5.5:

1. **Icon: a cup, not a bean.** The C is the cup (flat side up), the B its handle, the H a sugar cube falling in.
   The bean read like a pill at small sizes. In the app the cube drops into the cup (header, empty states, phone).
2. **Switch: a segmented Order | Barista control in the header**, always visible; the barista panel slides in under
   the header from the right (66% wide on iPad, full width on narrow screens), with a scrim over the order view.
3. **Server = Pages Functions + D1, for phone orders only.** The iPad stays the source of truth (local-first,
   works offline for counter orders). The phone posts its order; the iPad polls every 3 s while phone orders are
   on, imports new ones, and pushes statuses back. Polling over WebSockets/Durable Objects: simpler, and a 3 s lag
   is fine at a coffee cart.
4. **Phone status = Received / Brewing / Ready**, derived from the iPad's ticks (any drink ticked = brewing, all =
   ready). Deleting a phone order on the iPad tells the phone it was cancelled.
5. **Phone orders are gated**: accepted only while the barista's switch is on and the iPad synced in the last 2
   minutes. No one can order into an empty cart.
6. **Barista PIN** (6 digits after the Codex review; was 4, Pages secret `STATION_PIN`, from the keychain item `heartbeat-coffee-station-pin`)
   protects the station API. Entered once per iPad; a changed PIN switches phone orders off on the iPad and asks
   again. 8 wrong tries per 10 min per IP, 20 across all IPs; past that only IPs that used the right PIN in the
   last week (the iPad) may try, so rotating IPs can neither search the PIN nor lock the barista out.
7. **Abuse limits**: 4 orders per phone (a random device id, hashed) and 30 per IP per 10 min (church Wi-Fi is one IP), 200 per hour overall; names ≤24 chars, ≤8 drinks,
   drinks validated by the same `cleanItem` the iPad uses. Phone orders are deleted after 7 days.
8. **Separate preview database** (`coffee-preview`), so PR previews can't put orders on the real iPad.
9. **The scan-a-code flow was removed** (codec.js, jsQR, camera permission): the server replaces it.
10. **White everywhere**: the bone panels are gone; structure is hairlines and black. Coffee colours stay inside
    the drink drawings; Pulse red is for alerts and the order count badge.
11. **Motion**: sugar-cube drop on the mark, staggered drink grid, spring choice chips, steam on the selected drink,
    the order's name flying to the Barista tab, ticket arrival bounce, tick bursts, finished tickets sliding away,
    a progress line and confetti on the phone when ready, a chime on new phone orders and on ready. All of it off
    under reduced motion.

## Review fixes (Codex, PR #60), decided by Opus 5.5

All seven Codex findings were real and fixed: atomic PIN attempt counting + station-wide budget + 6-digit PIN;
the "open" check moved into the INSERT (no stranded orders when the barista closes mid-request); statuses keep
flowing to phones after phone orders are switched off; idempotency key on phone orders; phones keep polling
(slower) after Ready/Cancelled so an Undo reaches them; updates are batched at 100 and the server refuses (never
truncates) more; per-phone limit keyed on a device id instead of the shared Wi-Fi IP. GLM review could not run:
NanoGPT's weekly quota was exhausted.

## v2 (2026-12-06), after Charles's feedback (1, 5, 6 and 7 superseded by v3)

Charles asked for (acknowledged): a static app with no Workers, history in the browser, everything on one screen
with a to-do list at the side ("replacing a notebook"), an installable PWA, Heartbeat branding from Pulse v2,
and a QR code to order.

Decided by Opus 5.5:

1. **QR ordering works with no server:** the iPad shows a QR to `/order`; the customer builds the order on their
   phone, which then shows an *order code* QR; the barista scans it with the iPad camera and it joins the list.
   A static site has no other way for a phone to reach the iPad.
2. **Cloudflare Pages** (direct upload, GitHub Actions deploy), copied from the Screens site. The v1 Worker
   `coffee` and D1 `coffee` were deleted (both were empty drafts).
3. **One iPad holds the data** (localStorage, 6 months). No sync between devices. CSV export from History.
4. **Status is a checkbox per drink**, not queue/making/ready: a notebook ticks things off. The order is done
   when every drink is.
5. **No PIN or login.** Nothing leaves the iPad, so there's nothing to protect remotely.
6. **Pulse brand:** black on white, bone (#f2efea) panels, Inter Tight with tight display tracking, the Pulse red
   only for attention (orders waiting 8+ minutes, Extra hot). Non-default milk is a black chip so it can't be
   missed. Coffee colours appear only inside the drink drawings.
7. **Sold-out toggles dropped** (v1 had them): the phone can't learn the iPad's stock without a server.
8. **Service worker: cache first**, new versions install in the background and the iPad offers an Update pill;
   it never reloads on its own (that could drop a half-typed order).

## v1 (superseded)

Worker + D1, separate order and barista screens, barista PIN. Replaced the same day.

## v4.1 (2026-12-08)
- While phone orders are on, the iPad shows the QR code in a card pinned bottom-left, in front of both the order and barista views (the barista panel covers only the right two-thirds). Tap it for the big poster. Asked for by Charles. Decided by Opus 5.5.
- New drinks: Matcha Latte (needs matcha, can be iced) and Cold Brew (needs cold brew, milk optional, always cold: no Hot / Extra hot / Iced row; the editor has an "Always cold" switch). Macchiato and Babyccino stay on the list but start switched off. Asked for by Charles; the details by Opus 5.5.
- Existing iPad menus catch up once: new built-in drinks are added after the built-in drink they follow (the barista's order is kept), Macchiato and Babyccino are switched off once, and `menu.known` records what was offered so a drink the barista deletes or switches back on stays that way. Decided by Opus 5.5.
- A cart whose iPad has stopped syncing for 45 s (was 2 min; the iPad syncs every 3 s) shows **offline** on phones: an amber dot and "offline" by the cart name, "The barista is offline, so phone orders are paused", and new phone orders are refused. A phone already waiting on a drink is told the iPad is offline and its order is saved. /api/status and /api/locations return `state: open | offline | closed`; /api/orders/:id returns `cart`. Asked for by Charles. Decided by Opus 5.5.
- New coffee carts need the church's setup code (the existing STATION_PIN secret, which Charles already has in the keychain), so random people can't open carts; moving a cart still needs only its own PIN. Carts never used for phone orders are removed after a day, and any cart after 60 days without its iPad syncing (posters for a cart in use keep working). Asked for by Charles; decided by Opus 5.5.
- A cart's id is its name as a web address, fixed for good: "Sydney" -> coffee.heartbeatchurch.com.au/sydney, so QR posters can be printed once. First come, first served; renaming changes the name, never the address. The iPad keeps its barista PIN (Cart settings › Show), and a lost PIN can be replaced with the church setup code ("Lost the PIN?" under Move it here). Migration 0004 renamed existing carts and kept only the most recently used of carts with the same name. Asked for by Charles; details by Opus 5.5.
- Security review of v4.1 (Codex, cut short by a content filter; then GLM-5.3), fixed by Opus 5.5: global setup-code budget one IP can't exhaust; order limits re-checked inside the insert; unused carts kept two weeks; setup code fails closed when STATION_PIN is missing or malformed; /api POSTs accept JSON only (no cross-site form or no-cors posts); cart ids escaped wherever they land in HTML; the old-cart sweep runs at most every ten minutes. Kept as Charles asked: the barista PIN is stored on the cart's iPad and can be shown in Cart settings (anyone with the iPad unlocked can read it). Not changed: ten wrong PINs pause moving/removing that cart for ten minutes (needs two IPs; the cart keeps taking orders).
