variable "cloudflare_account_id" {
  type = string
}

variable "hostname" {
  description = "The live-translation host; Subtitle Studio is its /video path"
  type        = string
  default     = "live-translate.heartbeatchurch.com.au"
}

variable "access_policy_id" {
  description = "Reusable Access policy for the team (the existing 'Allow heartbeat domain' policy)"
  type        = string
}
