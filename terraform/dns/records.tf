# Standalone DNS records for heartbeatchurch.com.au.
#
# Records that belong to a service with its own Terraform stack (the VM, the
# Ghost container app, BookStack, Pulse, ...) live alongside that service.
# This file is for records pointing at things we do not manage ourselves, so
# every record names an owner in its comment - they are usually the only person
# who knows whether it is still needed.

# ipt.heartbeatchurch.com.au -> Lovable hosting.
# Must stay DNS-only: Lovable terminates TLS itself and proxying breaks
# its domain verification.
resource "cloudflare_record" "ipt" {
  zone_id = var.cloudflare_zone_id
  name    = "ipt"
  content = "185.158.133.1"
  type    = "A"
  proxied = false
  ttl     = 1
  comment = "Terraform - Lovable site - owner: Kevin Kim (GC)"
}

# Domain ownership verification for the Lovable site above.
resource "cloudflare_record" "ipt_lovable_verify" {
  zone_id = var.cloudflare_zone_id
  name    = "_lovable.ipt"
  content = "lovable_verify=cbb952e51ebcb3f1bec1055d56005695990ac4898525dd64de8b12eb9dee720a"
  type    = "TXT"
  ttl     = 1
  comment = "Terraform - Lovable verification - owner: Kevin Kim (GC)"
}

# DMARC for the whole domain, including Google Workspace mail and Resend's mail.heartbeatchurch.com.au (Pulse).
# Monitoring only (p=none): nothing is rejected. Tighten to quarantine once SPF and DKIM pass for every sender.
# No rua yet: add one when there is a mailbox to receive the reports.
resource "cloudflare_record" "dmarc" {
  zone_id = var.cloudflare_zone_id
  name    = "_dmarc"
  content = "v=DMARC1; p=none"
  type    = "TXT"
  ttl     = 1
  comment = "Terraform - DMARC (monitoring only) - owner: Charles"
}

# Domain ownership verification for the church's Apple Business account.
# Apple looks for this TXT record on the apex; it sits beside the other apex TXT records.
resource "cloudflare_record" "apple_business_verify" {
  zone_id = var.cloudflare_zone_id
  name    = "@"
  content = "apple-domain-verification=pF30dGoFMi7dOWof"
  type    = "TXT"
  ttl     = 1
  comment = "Terraform - Apple Business domain verification - owner: Charles"
}
