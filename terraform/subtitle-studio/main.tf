# Subtitle Studio (app/subtitle-studio): the "Recorded video" part of the live-translation site.
#
# The Worker itself and its /video* route are deployed by wrangler (deploy.sh). This holds what
# outlives a deploy: the D1 database (reviewed transcripts and translations, kept for good), the
# R2 bucket (editor audio, frames, previews, cues), and the Access applications.
#
# Access: everything under /video needs a team login, except the runner API, which runners
# reach with their own per-runner bearer token (checked by the Worker against D1).

resource "cloudflare_d1_database" "studio" {
  account_id            = var.cloudflare_account_id
  name                  = "hb-subtitle-studio"
  primary_location_hint = "oc"

  # Reviewed English and translations live here: a delivered sermon must be re-burnable later.
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket" "media" {
  account_id = var.cloudflare_account_id
  name       = "hb-subtitle-studio"
  location   = "oc"

  lifecycle {
    prevent_destroy = true
  }
}

# Only the bulky, re-creatable files expire: the Worker keeps them under tmp/<job>/ (editor
# audio, frames, previews, QA sheets, and an uploaded source the runner failed to delete).
# Cues, transcripts and anything under jobs/ stay (the Worker's retention purge deletes them with the job's text, 30 days after it is done).
resource "cloudflare_r2_bucket_lifecycle" "media" {
  account_id  = var.cloudflare_account_id
  bucket_name = cloudflare_r2_bucket.media.name
  rules = [
    {
      id         = "expire-tmp-after-30-days"
      enabled    = true
      conditions = { prefix = "tmp/" }
      delete_objects_transition = {
        condition = { type = "Age", max_age = 30 * 24 * 3600 }
      }
      abort_multipart_uploads_transition = {
        condition = { type = "Age", max_age = 7 * 24 * 3600 }
      }
    },
    # Finished videos live at jobs/<id>/out/ and are kept until a person deletes them. Only the
    # leftovers of a half-sent upload (an abandoned multipart) are cleaned up; no object expires.
    {
      id         = "abort-stale-uploads-under-jobs"
      enabled    = true
      conditions = { prefix = "jobs/" }
      abort_multipart_uploads_transition = {
        condition = { type = "Age", max_age = 7 * 24 * 3600 }
      }
    },
  ]
}

resource "cloudflare_zero_trust_access_application" "studio" {
  account_id                = var.cloudflare_account_id
  name                      = "Recorded video subtitles"
  type                      = "self_hosted"
  session_duration          = "24h"
  app_launcher_visible      = true
  auto_redirect_to_identity = false

  destinations = [
    { type = "public", uri = "${var.hostname}/video" },
  ]

  policies = [
    { id = var.access_policy_id, precedence = 1 },
  ]
}

# The more specific path wins in Access, so runners skip the login here.
resource "cloudflare_zero_trust_access_policy" "runner_bypass" {
  account_id = var.cloudflare_account_id
  name       = "Subtitle runners (token checked by the Worker)"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

resource "cloudflare_zero_trust_access_application" "runner_api" {
  account_id           = var.cloudflare_account_id
  name                 = "Recorded video subtitles: runner API"
  type                 = "self_hosted"
  app_launcher_visible = false

  destinations = [
    { type = "public", uri = "${var.hostname}/video/api/runner" },
  ]

  policies = [
    { id = cloudflare_zero_trust_access_policy.runner_bypass.id, precedence = 1 },
  ]
}
