# Hebrews (Heartbeat Church coffee): decisions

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
