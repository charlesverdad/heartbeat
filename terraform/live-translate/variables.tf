variable "azure_subscription_id" {
  description = "Subscription that pays for Azure Speech (the nonprofit-grant subscription)"
  type        = string
}

variable "azure_location" {
  description = "Azure region for the Speech resource; the Worker's AZURE_SPEECH_REGION must match"
  type        = string
  default     = "australiaeast"
}

variable "speech_sku" {
  description = "S0 for services (F0 allows one connection and 5 h/month, fine only for a first test)"
  type        = string
  default     = "S0"
}

variable "cloudflare_account_id" {
  type = string
}

variable "cloudflare_zone_id" {
  type = string
}

variable "hostname" {
  type    = string
  default = "live-translate.heartbeatchurch.com.au"
}

variable "worker_name" {
  description = "Must match app/live-translate/wrangler.jsonc"
  type        = string
  default     = "hb-live-translate"
}

variable "attach_domain" {
  description = "Create the Worker custom domain. Needs the Worker to exist first (deploy once, then flip on)"
  type        = bool
  default     = false
}

variable "access_policy_id" {
  description = "Reusable Access policy for operators (the existing 'Allow heartbeat domain' policy)"
  type        = string
}

variable "openai_deployments" {
  description = "Azure OpenAI deployments for the correction pass (name => model). Capacity is thousands of tokens per minute."
  type = map(object({
    model    = string
    version  = string
    sku      = string
    capacity = number
  }))
  default = {
    "gpt-4.1-mini" = { model = "gpt-4.1-mini", version = "2025-04-14", sku = "Standard", capacity = 50 }
    "gpt-5.4-mini" = { model = "gpt-5.4-mini", version = "2026-03-17", sku = "GlobalStandard", capacity = 250 }
    # Candidates for Subtitle Studio translation (pay per token, no hosting fee); eval 2026-12-11.
    "gpt-6.2-astra" = { model = "gpt-6.2-astra", version = "2026-11-17", sku = "GlobalStandard", capacity = 100 }
    "gpt-6.2-sol"   = { model = "gpt-6.2-sol", version = "2026-11-17", sku = "GlobalStandard", capacity = 100 }
  }
}

variable "monthly_budget" {
  description = "Monthly Azure budget for live translation, in the billing currency. Expected use: about 4 Sundays x 1.5 h x $2.50 = $15."
  type        = number
  default     = 40
}
