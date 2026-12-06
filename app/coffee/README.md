# Hebrews (He brews): Heartbeat Church coffee

The coffee cart's order book, replacing the paper notebook, plus ordering from your phone. An installable web app on
Cloudflare Pages. The order book lives in the iPad's browser; a small server (Pages Functions + D1) only hands phone
orders to the iPad and tells the phone when its coffee is ready.

| Page | Who | What |
| --- | --- | --- |
| `/` | The iPad at the cart | **Order** view fills the screen: tap a drink, pick options, type a name, **Add to list** (“+ Another” for rounds). The **Barista** switch (top right) slides the to-do list over it: tick each drink as it's made; a finished order drops into **Done today** (with Undo). **Phone orders** on/off lives in that panel. Also **Order by phone** (the QR poster, printable) and **History** (by day, CSV export). |
| `/order` | Anyone's phone | Reached from the QR poster. Choose drinks and a name, **Send order**. The page then follows it: Received → Brewing (first drink ticked) → Ready (all ticked). |

Production: https://coffee.heartbeatchurch.com.au · Pages: https://hb-coffee.pages.dev

## At the cart

1. Install on the iPad: open the site in **Safari** › Share › **Add to Home Screen**. It opens full screen, works
   offline, and keeps the iPad awake while open.
2. Barista › **Phone orders** on. The first time, it asks for the barista PIN (below). Phone orders are only accepted
   while that switch is on **and** the iPad is open and online; if the iPad sleeps for two minutes, phones are told
   to order at the cart.
3. Put the QR poster out (**Order by phone** › Print, or just turn the iPad around).

The PIN lives in the macOS keychain of whoever deploys:

```bash
security find-generic-password -s heartbeat-coffee-station-pin -w        # show it
# change it (then enter the new one on the iPad):
security add-generic-password -U -a hebrews -s heartbeat-coffee-station-pin -w "$(python3 -c 'import secrets;print(f"{secrets.randbelow(1000000):06d}")')"
app/coffee/set-pin.sh
```

Data: the iPad keeps 6 months of history in the installed app (a home-screen app has its own storage, separate from
Safari, so use the app). The server keeps phone orders for 7 days, hashed IPs only, for rate limiting.

## How it works

- `public/`: the site, no framework. `build.mjs` copies it to `dist/` and stamps `sw.js` with a content hash, so
  each deploy installs as a new offline cache; the iPad shows an **Update** pill when one is ready. `/api` is never cached.
- `public/menu.js`: drinks and options, shared with the server (`cleanItem` validates phone orders).
- `public/store.js`: the order book in `localStorage`, numbered per Sydney day.
- `public/sync.js`: while phone orders are on, the iPad syncs every 3 s: pulls new phone orders into the order book,
  pushes each phone order's status back (`new` / `making` / `ready` / `cancelled` when deleted).
- `functions/api/[[path]].js`: the API. Phone: `GET /api/status`, `POST /api/orders`, `GET /api/orders/:id`.
  iPad (header `x-station-pin`): `POST /api/station/check`, `POST /api/station/sync`. Limits: 4 orders per phone
  (device id) and 30 per IP per 10 min, 200 per hour overall; 8 wrong PINs per IP and 20 across all IPs per 10 min,
  after which only the paired iPad's IP may still try. Orders carry an idempotency key, so a retry never doubles up.
- `public/mark.js`: the Hebrews mark, the Heartbeat letters rearranged: C is the cup, B its handle, H a sugar cube
  dropping in. `public/icons/` are rendered from the same shapes.
- `migrations/`: D1 schema. `wrangler.jsonc`: bindings (production `coffee`, previews `coffee-preview`).

## Develop

```bash
cd app/coffee
npm ci
npm run dev    # http://localhost:8788 with a local D1 and PIN 1234 (the service worker is off on localhost)
npm test       # store, sync, CSV
```

## Deploy

Pushes to `main` that touch `app/coffee/` deploy through `.github/workflows/coffee.yml`; pull requests get a preview
(on the preview database). By hand: `app/coffee/deploy.sh [branch]`. Schema changes: add a file to `migrations/` and
run `npx wrangler d1 migrations apply coffee --remote` (and `coffee-preview --remote --env preview`) before deploying.
The Pages project, domain and both databases are in `terraform/coffee`.
