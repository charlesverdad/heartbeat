output "project_name" {
  description = "Pages project name, for `wrangler pages deploy --project-name`"
  value       = cloudflare_pages_project.coffee.name
}

output "pages_dev_url" {
  description = "The project's *.pages.dev address"
  value       = "https://${cloudflare_pages_project.coffee.subdomain}"
}

output "url" {
  description = "The custom domain, once attached"
  value       = var.attach_domain ? "https://${var.domain_name}" : null
}

output "d1_database_id" {
  description = "Production D1 id (app/coffee/wrangler.jsonc)"
  value       = cloudflare_d1_database.coffee.id
}

output "d1_preview_database_id" {
  description = "Preview D1 id (app/coffee/wrangler.jsonc env.preview)"
  value       = cloudflare_d1_database.coffee_preview.id
}
