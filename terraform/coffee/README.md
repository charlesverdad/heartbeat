# terraform/coffee

Cloudflare hosting for **Hebrews**, the Heartbeat coffee app (`app/coffee`): an installable web app on Pages, with Pages Functions and D1 for phone orders.

| Resource | What |
|---|---|
| `cloudflare_pages_project.coffee` | Pages project `hb-coffee`, production branch `main`, direct upload |
| `cloudflare_pages_domain.coffee` | `coffee.heartbeatchurch.com.au` on the project; only when `attach_domain = true` |
| `cloudflare_dns_record.coffee` | Proxied CNAME `coffee` → the project's `*.pages.dev`; only when `attach_domain = true` |
| `cloudflare_d1_database.coffee` | Phone orders (production). `prevent_destroy`. Id goes in `app/coffee/wrangler.jsonc` |
| `cloudflare_d1_database.coffee_preview` | Phone orders for pull-request previews (`env.preview` in wrangler.jsonc) |

Migrations and the `STATION_PIN` secret are applied with wrangler (see `app/coffee/README.md`). Plans always show the
two databases "updated in-place" (file_size, num_tables, version are computed): a provider quirk, harmless.

The site is uploaded by `.github/workflows/coffee.yml` on pushes to `main` (pull requests get preview URLs), or by
hand with `app/coffee/deploy.sh`. Cloudflare provider v5.

```bash
cd terraform/coffee
../../bin/tf -f prod init
../../bin/tf -f prod plan
../../bin/tf -f prod apply
```

State: `coffee/prod.tfstate` in the shared Azure backend.
