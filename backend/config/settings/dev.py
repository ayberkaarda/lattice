"""Local development settings (compose dev stack and the test-stack backend).

Identical to the base layer except that logs are human-readable when the
process writes to an interactive terminal; containers keep JSON logs.
"""

import sys

from common.logging import build_logging_config
from config.settings.base import *

if sys.stderr.isatty():
    LOGGING = build_logging_config(ENV.log_level, renderer="console")
