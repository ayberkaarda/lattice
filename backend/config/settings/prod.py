"""Production settings: HTTPS only, hardened cookies, strict validation."""

from config.env import require_production_safe
from config.settings.base import *

require_production_safe(ENV)

DEBUG = False
LATTICE_IS_PRODUCTION = True

# TLS terminates at the edge proxy, which sets X-Forwarded-Proto. uvicorn
# (--proxy-headers, --forwarded-allow-ips <edge address>) applies it to the
# request scheme only for connections from the edge. SECURE_PROXY_SSL_HEADER
# stays unset on purpose: Django would read the raw header from any peer, so a
# client reaching the backend directly could claim HTTPS.
SECURE_SSL_REDIRECT = True
# Probes reach the container over plain HTTP inside the private network.
SECURE_REDIRECT_EXEMPT = [r"^healthz$", r"^readyz$"]
SECURE_HSTS_SECONDS = 63_072_000
SECURE_HSTS_INCLUDE_SUBDOMAINS = True
# No preload by default: submitting a domain to the browser preload lists is a
# deliberate, hard-to-undo commitment for every subdomain, made by the operator.
SECURE_HSTS_PRELOAD = False
# Django's deploy check asks for preload (security.W021); this is the one check we
# silence, for the reason above.
SILENCED_SYSTEM_CHECKS = ["security.W021"]

SESSION_COOKIE_SECURE = True
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_SECURE = True
CSRF_COOKIE_SAMESITE = "Strict"

# Always the host-only secure refresh cookie in production.
LATTICE_REFRESH_COOKIE_NAME = "__Host-lattice_rt"
LATTICE_REFRESH_COOKIE_SECURE = True
