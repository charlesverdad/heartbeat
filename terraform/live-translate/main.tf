# Heartbeat live translation (app/live-translate).
#
# Azure: one Speech resource. The browser never sees its key: the Worker swaps it for
# 10-minute tokens. deploy.sh pipes the key from `tofu output` into `wrangler secret put`.
#
# Cloudflare: the Worker's custom domain and an Access application that guards the
# operator console, the token API and the publisher socket. Viewer pages (/c/<id>, /o/<id>)
# stay public: the channel id is an unguessable UUID, and captions are of a public sermon.

resource "azurerm_resource_group" "live_translate" {
  name     = "rg-live-translate-prod"
  location = var.azure_location

  tags = {
    Project   = "live-translate"
    ManagedBy = "OpenTofu"
  }
}

resource "azurerm_cognitive_account" "speech" {
  name                  = "speech-hb-live-translate"
  location              = azurerm_resource_group.live_translate.location
  resource_group_name   = azurerm_resource_group.live_translate.name
  kind                  = "SpeechServices"
  sku_name              = var.speech_sku
  custom_subdomain_name = "hb-live-translate"

  tags = azurerm_resource_group.live_translate.tags
}

resource "cloudflare_workers_custom_domain" "live_translate" {
  count      = var.attach_domain ? 1 : 0
  account_id = var.cloudflare_account_id
  zone_id    = var.cloudflare_zone_id
  hostname   = var.hostname
  service    = var.worker_name
}

resource "cloudflare_zero_trust_access_application" "operator" {
  account_id                = var.cloudflare_account_id
  name                      = "Live translation operator"
  type                      = "self_hosted"
  session_duration          = "24h"
  app_launcher_visible      = true
  auto_redirect_to_identity = false

  destinations = [
    { type = "public", uri = "${var.hostname}/operator" },
    { type = "public", uri = "${var.hostname}/api" },
    { type = "public", uri = "${var.hostname}/ws/pub" },
  ]

  policies = [
    { id = var.access_policy_id, precedence = 1 },
  ]
}

# LLM correction pass: fixes ASR mishearings of an ESL speaker, Bible wording and pronouns
# ("Ngài" for God) on each settled sentence. Same resource group, pay per token.
resource "azurerm_cognitive_account" "openai" {
  name                  = "oai-hb-live-translate"
  location              = azurerm_resource_group.live_translate.location
  resource_group_name   = azurerm_resource_group.live_translate.name
  kind                  = "OpenAI"
  sku_name              = "S0"
  custom_subdomain_name = "hb-live-translate-oai"

  tags = azurerm_resource_group.live_translate.tags
}

resource "azurerm_cognitive_deployment" "correct" {
  for_each             = var.openai_deployments
  name                 = each.key
  cognitive_account_id = azurerm_cognitive_account.openai.id

  model {
    format  = "OpenAI"
    name    = each.value.model
    version = each.value.version
  }

  sku {
    name     = each.value.sku
    capacity = each.value.capacity
  }
}

# Billing guardrail: a monthly budget on this resource group with emails to the subscription's
# Owners (no address in the repo). Azure budgets alert; they do not stop spending. The hard stop
# is the Worker's daily cap (SPEECH_DAILY_MINUTES, LLM_DAILY_CALLS).
resource "azurerm_consumption_budget_resource_group" "live_translate" {
  name              = "budget-live-translate"
  resource_group_id = azurerm_resource_group.live_translate.id
  amount            = var.monthly_budget
  time_grain        = "Monthly"

  time_period {
    start_date = "2026-12-01T00:00:00Z"
  }

  notification {
    enabled        = true
    operator       = "GreaterThan"
    threshold      = 50
    threshold_type = "Actual"
    contact_roles  = ["Owner"]
  }

  notification {
    enabled        = true
    operator       = "GreaterThan"
    threshold      = 100
    threshold_type = "Actual"
    contact_roles  = ["Owner"]
  }

  notification {
    enabled        = true
    operator       = "GreaterThan"
    threshold      = 100
    threshold_type = "Forecasted"
    contact_roles  = ["Owner"]
  }
}

# Text translation (Azure Translator), for translating the AI-corrected English. Pay per character (S1).
resource "azurerm_cognitive_account" "translator" {
  name                = "translator-hb-live-translate"
  location            = azurerm_resource_group.live_translate.location
  resource_group_name = azurerm_resource_group.live_translate.name
  kind                = "TextTranslation"
  sku_name            = "S1"

  tags = azurerm_resource_group.live_translate.tags
}
