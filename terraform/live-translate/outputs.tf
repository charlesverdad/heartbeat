output "speech_region" {
  value = azurerm_cognitive_account.speech.location
}

output "speech_key" {
  description = "Pipe into wrangler, never print: tofu output -raw speech_key | wrangler secret put AZURE_SPEECH_KEY"
  value       = azurerm_cognitive_account.speech.primary_access_key
  sensitive   = true
}

output "access_aud" {
  description = "Audience tag the Worker checks (ACCESS_AUD)"
  value       = cloudflare_zero_trust_access_application.operator.aud
}

output "url" {
  value = "https://${var.hostname}"
}

output "openai_endpoint" {
  value = azurerm_cognitive_account.openai.endpoint
}

output "openai_key" {
  description = "Pipe into wrangler, never print: tofu output -raw openai_key | wrangler secret put AZURE_OPENAI_KEY"
  value       = azurerm_cognitive_account.openai.primary_access_key
  sensitive   = true
}

output "translator_key" {
  description = "Pipe, never print: tofu output -raw translator_key"
  value       = azurerm_cognitive_account.translator.primary_access_key
  sensitive   = true
}

output "translator_region" {
  value = azurerm_cognitive_account.translator.location
}
