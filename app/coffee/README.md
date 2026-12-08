# Hebrews (He brews): Heartbeat Church coffee

The coffee cart's order book, replacing the paper notebook, plus ordering from your phone. An installable web app on
Cloudflare Pages. The order book lives in the iPad's browser; a small server (Pages Functions + D1) only hands phone
orders to the iPad and tells the phone when its coffee is ready.

| Page | Who | What |
| --- | --- | --- |
| `/` | The iPad at the cart | **Order** view fills the screen: tap a drink, pick options, type a name, **Add to list** (“+ Another” for rounds). The **Barista** switch (top right) slides the to-do list over it: tick each drink as it's made; a finished order drops into **Done today** (with Undo). **Phone orders** on/off lives in that panel, with **Menu** (what's run out, drinks on/off, edit or add drinks) and **History** (by day, CSV export). Also **Order by phone** (the QR poster, printable). |
| `/<cart>` (e.g. `/sydney`; also `/order?at=<cart>`) | Anyone's phone | Reached from a cart's QR poster (plain `/order` picks the cart that's open, or asks). Choose drinks and a name, **Send order**. The page then follows it: Received → Brewing (first drink ticked) → Ready (all ticked). |

Production: https://coffee.heartbeatchurch.com.au · Pages: https://hb-coffee.pages.dev

## At the cart

1. Install on the iPad: open the site in **Safari** › Share › **Add to Home Screen**. It opens full screen, works
   offline, and keeps the iPad awake while open.
2. Barista › **Phone orders**. The first time, the iPad becomes the **coffee cart** for its location: name it
   (“Gold Coast”) and choose a 6-digit barista PIN. The cart belongs to that iPad from then on (it holds a secret
   token); the PIN is only needed to move the cart to a new iPad (“Move it here” on the new one), change the PIN, or
   remove the cart (Barista › *cart name* · Settings). Every location sets up its own iPad the same way. Phone orders
   are only accepted while that switch is on **and** the iPad is open and online; if the iPad sleeps for two
   minutes, phones are told to order at the cart.
3. Put the QR poster out (**Order by phone** › Print, or just turn the iPad around). It links to this cart.
4. Ran out of oat milk, ice, chocolate? Barista › **Menu** › tap it. Every drink and choice that needs it disappears,
   on the iPad and on phones, until it's tapped again. Drinks can be switched off, edited or added there too.

Data: the iPad keeps 6 months of history in the installed app (a home-screen app has its own storage, separate from
Safari, so use the app). The server keeps phone orders for 7 days, hashed IPs only, for rate limiting.

## How it works

- `public/`: the site, no framework. `build.mjs` copies it to `dist/` and stamps `sw.js` with a content hash, so
  each deploy installs as a new offline cache; the iPad shows an **Update** pill when one is ready. `/api` is never cached.
- `public/menu.js`: the default drinks, what can run out (`STOCK`), and `viewMenu` (what can be ordered given what's
  out), shared with the server (`cleanItem` validates phone orders against the cart's menu). `public/menustore.js`
  keeps the iPad's edited menu; `public/menuedit.js` is the Menu sheet.
- `public/store.js`: the order book in `localStorage`, numbered per Sydney day.
- `public/sync.js`: sets the iPad up as a cart (or moves one here), then, while phone orders are on, syncs every 3 s:
  pulls new phone orders into the order book, pushes each phone order's status back (`new` / `making` / `ready` /
  `cancelled` when deleted), and sends the menu whenever it changed.
- `functions/api/[[path]].js`: the API (the endpoint list is at the top of the file). Carts are created by an iPad
  (`POST /api/stations`), which gets a token; the PIN is stored as PBKDF2. Limits: 4 orders per phone (device id) and
  30 per IP per 10 min, 200 per cart per hour; 8 wrong PINs per IP and 10 per cart per 10 min (a cart's own iPad
  never needs its PIN, so guessing can't lock it out); 5 new carts per IP per day, 100 in all. Orders carry an
  idempotency key, so a retry never doubles up. The Pages secret `STATION_PIN` (v3's PIN, keychain
  `heartbeat-coffee-station-pin`) is the church's **setup code**: making a new coffee cart asks for it (wrong guesses are
  limited like PINs). It also salts hashed IPs and device ids; keep it. Carts tidy themselves away: one that never took
  phone orders after two weeks, any cart after 60 days without its iPad syncing.
- `public/mark.js`: the Hebrews mark, the Heartbeat letters rearranged: C is the cup, B its handle, H a sugar cube
  dropping in. `public/icons/` are rendered from the same shapes.
- `migrations/`: D1 schema. `wrangler.jsonc`: bindings (production `coffee`, previews `coffee-preview`).

## Develop

```bash
cd app/coffee
npm ci
npm run dev    # http://localhost:8788 with a local D1 (the service worker is off on localhost)
npm test       # menu, store, sync, CSV
```

## Deploy

Pushes to `main` that touch `app/coffee/` deploy through `.github/workflows/coffee.yml`; pull requests get a preview
(on the preview database). By hand: `app/coffee/deploy.sh [branch]`. Schema changes: add a file to `migrations/` and
run `npx wrangler d1 migrations apply coffee --remote` (and `coffee-preview --remote --env preview`) before deploying.
The Pages project, domain and both databases are in `terraform/coffee`.
