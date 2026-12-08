# Heartbeat Coffee (app/coffee): a static, installable web app on Cloudflare Pages.
#
# No server: orders and history live in the browser (localStorage) on the iPad.
# This stack owns the Pages project and, once attach_domain is on, its custom domain and DNS record.
# The site itself is uploaded by .github/workflows/coffee.yml (or app/coffee/deploy.sh by hand)
# with `wrangler pages deploy`, so the project is "direct upload" (no `source` block).

resource "cloudflare_pages_project" "coffee" {
  account_id        = var.cloudflare_account_id
  name              = var.project_name
  production_branch = var.production_branch
}

resource "cloudflare_pages_domain" "coffee" {
  count        = var.attach_domain ? 1 : 0
  account_id   = var.cloudflare_account_id
  project_name = cloudflare_pages_project.coffee.name
  name         = var.domain_name
}

resource "cloudflare_dns_record" "coffee" {
  count   = var.attach_domain ? 1 : 0
  zone_id = var.cloudflare_zone_id
  name    = var.domain_name
  content = cloudflare_pages_project.coffee.subdomain
  type    = "CNAME"
  proxied = true
  ttl     = 1
  comment = "Terraform (terraform/coffee) - Heartbeat Coffee on Cloudflare Pages"
}

# Phone orders hand-off (app/coffee/functions). Production and pull-request previews get separate databases,
# so a preview can never write into the live order list. Bound in app/coffee/wrangler.jsonc.
resource "cloudflare_d1_database" "coffee" {
  account_id            = var.cloudflare_account_id
  name                  = "coffee"
  primary_location_hint = "oc"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_d1_database" "coffee_preview" {
  account_id            = var.cloudflare_account_id
  name                  = "coffee-preview"
  primary_location_hint = "oc"
}
