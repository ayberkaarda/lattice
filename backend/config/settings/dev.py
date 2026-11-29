"""Local development settings (compose dev stack and the test-stack backend).

Identical to the base layer except that logs are human-readable when the
process writes to an interactive terminal (containers keep JSON logs) and that
``LATTICE_DEV_INSECURE_COOKIE`` may switch to a non-secure refresh cookie.
"""

import sys

from common.logging import build_logging_config
from config.log_redaction import redact_query_strings
from config.settings.base import *

if sys.stderr.isatty():
    LOGGING = redact_query_strings(build_logging_config(ENV.log_level, renderer="console"))

# Browsers accept Secure (and __Host-) cookies on http://localhost, so this is only
# needed for other plain-http hosts. The separate name never collides with the real cookie.
if ENV.dev_insecure_cookie:
    LATTICE_REFRESH_COOKIE_NAME = "lattice_rt_dev"
    LATTICE_REFRESH_COOKIE_SECURE = False
