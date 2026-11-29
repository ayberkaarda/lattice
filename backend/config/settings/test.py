"""Settings for the pytest suite and static analysis.

Defaults point at the isolated test stack (compose.test.yaml); any variable
already set in the environment wins.
"""

import os

os.environ.setdefault("LATTICE_SECRET_KEY", "insecure-test-only-secret-key-not-used-anywhere-else")
os.environ.setdefault("LATTICE_DEBUG", "false")
os.environ.setdefault("LATTICE_ALLOWED_HOSTS", "testserver,localhost,127.0.0.1")
os.environ.setdefault("LATTICE_ALLOWED_ORIGINS", "http://localhost:4200")
os.environ.setdefault(
    "LATTICE_DATABASE_URL",
    "postgresql://lattice:lattice-test-password@127.0.0.1:55432/lattice",
)
os.environ.setdefault("LATTICE_REDIS_URL", "redis://127.0.0.1:56379/0")
os.environ.setdefault("LATTICE_LOG_LEVEL", "WARNING")

# The defaults above must exist before the base layer reads the environment.
from config.settings.base import *

# A pool keeps connections open, which blocks pytest-django from dropping the
# test database at teardown. Tests use plain per-request connections instead.
DATABASES = {"default": {**DATABASES["default"], "OPTIONS": DATABASE_CONNECTION_OPTIONS}}

# Messages are collected in django.core.mail.outbox.
MAILERS = {"default": {"BACKEND": "django.core.mail.backends.locmem.EmailBackend"}}

# Committed operations are discarded unless a test installs a sink: only the
# realtime tests need the channel layer (they select
# apps.realtime.broadcast.ChannelLayerSink themselves).
LATTICE_OPERATION_SINK = "apps.operations.broadcast.DiscardingSink"

# Tasks run inline when published (no broker); failures propagate to the test.
CELERY_TASK_ALWAYS_EAGER = True
CELERY_TASK_EAGER_PROPAGATES = True
