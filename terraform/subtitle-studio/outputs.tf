output "d1_database_id" {
  description = "D1 id for app/subtitle-studio/wrangler.jsonc (deploy.sh fills it in)"
  value       = cloudflare_d1_database.studio.id
}

output "access_aud" {
  description = "Audience tag the Worker checks (ACCESS_AUD)"
  value       = cloudflare_zero_trust_access_application.studio.aud
}
