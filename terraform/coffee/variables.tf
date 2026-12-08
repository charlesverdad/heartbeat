variable "cloudflare_account_id" {
  description = "Cloudflare account that owns the Pages project"
  type        = string
}

variable "cloudflare_zone_id" {
  description = "Zone for the custom domain (heartbeatchurch.com.au)"
  type        = string
}

variable "project_name" {
  description = "Pages project name (also the *.pages.dev subdomain when it is free)"
  type        = string
  default     = "hb-coffee"
}

variable "domain_name" {
  description = "Custom domain the app is served on"
  type        = string
  default     = "coffee.heartbeatchurch.com.au"
}

variable "production_branch" {
  description = "Deploys from this branch go to production; any other branch is a preview"
  type        = string
  default     = "main"
}

variable "attach_domain" {
  description = "Attach the custom domain. Off while the app is a draft on pages.dev"
  type        = bool
  default     = false
}
