"""Settings shared by every environment.

Environment-specific layers (``dev``, ``test``, ``prod``) import this module
and only override what differs. All variable input comes from ``config.env``.
"""

from datetime import timedelta
from pathlib import Path

from django.utils.csp import CSP

from common.logging import build_logging_config, configure_structlog
from config.env import load_env
from config.log_redaction import redact_query_strings

BASE_DIR = Path(__file__).resolve().parents[2]

ENV = load_env()

SECRET_KEY = ENV.secret_key.get_secret_value()
DEBUG = ENV.debug
ALLOWED_HOSTS = list(ENV.allowed_hosts)
CSRF_TRUSTED_ORIGINS = list(ENV.allowed_origins)
# Origins allowed to call cookie-authenticated endpoints (refresh, logout) and,
# from Phase 4, to open WebSocket connections.
LATTICE_ALLOWED_ORIGINS = tuple(ENV.allowed_origins)
# Base URL of the web app, used for links in emails.
LATTICE_FRONTEND_URL = ENV.public_frontend_url
# Refresh-token cookie (apps.accounts.cookies). Only the dev layer may change these.
LATTICE_REFRESH_COOKIE_NAME = "__Host-lattice_rt"
LATTICE_REFRESH_COOKIE_SECURE = True

INSTALLED_APPS = [
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "rest_framework",
    "rest_framework_simplejwt.token_blacklist",
    "drf_spectacular",
    "apps.accounts",
    "apps.workspaces",
    "apps.maps",
    "apps.operations",
    "apps.exports",
    "apps.realtime",
]

# True only in the production settings layer; development-only tooling (such
# as the seed_demo command) refuses to run against production.
LATTICE_IS_PRODUCTION = False

MIDDLEWARE = [
    "common.middleware.RequestContextMiddleware",
    "django.middleware.security.SecurityMiddleware",
    # Before CommonMiddleware, so host-validation 400s get the headers too.
    "django.middleware.csp.ContentSecurityPolicyMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    "common.security.ResponseHeadersMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
]

ROOT_URLCONF = "config.urls"
ASGI_APPLICATION = "config.asgi.application"
APPEND_SLASH = False

TEMPLATES: list[dict[str, object]] = []

# libpq transport defaults: bounded connect, TCP keepalives and a TCP user
# timeout so a dead or blackholed server is detected instead of blocking a
# thread forever. Options from the LATTICE_DATABASE_URL query string (TLS,
# application_name, connect_timeout, ...) are applied on top.
DATABASE_CONNECTION_OPTIONS: dict[str, object] = {
    "connect_timeout": 5,
    "keepalives": 1,
    "keepalives_idle": 30,
    "keepalives_interval": 10,
    "keepalives_count": 3,
    "tcp_user_timeout": 30_000,
    **ENV.database_options(),
}

# psycopg connection pool. Django requires CONN_MAX_AGE = 0 with a pool; every
# request borrows a connection and returns it when the request ends. The pool
# belongs to one process: its size is LATTICE_DB_POOL_* per uvicorn worker and
# per Celery child (docs/operations.md, "Sizing").
DATABASES = {
    "default": {
        **ENV.database_settings(),
        "CONN_MAX_AGE": 0,
        "OPTIONS": {
            **DATABASE_CONNECTION_OPTIONS,
            "pool": ENV.database_pool(),
        },
    },
}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

REDIS_URL = ENV.redis_url.get_secret_value()

# DRF throttle counters and other short-lived values live in Redis.
CACHES = {
    "default": {
        "BACKEND": "django.core.cache.backends.redis.RedisCache",
        "LOCATION": REDIS_URL,
        "KEY_PREFIX": "lattice",
        "OPTIONS": {"socket_connect_timeout": 2, "socket_timeout": 2},
    },
}

# REST bodies are capped at 256 kB (specification 2.3).
DATA_UPLOAD_MAX_MEMORY_SIZE = 256 * 1024

# Domain limits (specification 2.3); read through apps.maps.limits.
LATTICE_LIMITS = {
    "MAX_NODES_PER_MAP": ENV.max_nodes_per_map,
    "MAX_TREE_DEPTH": ENV.max_tree_depth,
    "MAX_LINKS_PER_MAP": ENV.max_links_per_map,
    "MAX_MAPS_PER_WORKSPACE": ENV.max_maps_per_workspace,
    "MAX_NODE_TEXT_LENGTH": ENV.max_node_text_length,
    "MAX_LINK_LABEL_LENGTH": ENV.max_link_label_length,
    "MAX_STYLE_BYTES": ENV.max_style_bytes,
    "MAX_SETTINGS_BYTES": ENV.max_settings_bytes,
}

# lock_timeout and statement_timeout of every bounded transaction
# (common.db.bounded_atomic): accounts, workspaces, maps and operations.
LATTICE_DB_LOCK_TIMEOUT_MS = 2_000
LATTICE_DB_STATEMENT_TIMEOUT_MS = 5_000
# Exports (apps.exports): largest document in bytes, exports in progress per
# user, and how long an unreleased export slot lives.
LATTICE_EXPORT_MAX_BYTES = ENV.max_export_bytes
LATTICE_EXPORT_MAX_CONCURRENT = ENV.max_concurrent_exports
LATTICE_EXPORT_SLOT_TTL_SECONDS = 300
# Committed operations go to the map's channel group (apps.realtime.broadcast).
LATTICE_OPERATION_SINK = "apps.realtime.broadcast.ChannelLayerSink"
# Client-chosen node and link ids (UUIDv7) must have been minted within this
# window around server time: not older than 24 h, not more than 5 min ahead.
LATTICE_OPERATION_ID_MAX_AGE_SECONDS = 86_400
LATTICE_OPERATION_ID_MAX_AHEAD_SECONDS = 300

# ---------------------------------------------------------------- realtime
# Channel layer of the WebSocket consumers (apps.realtime). Messages a slow
# consumer cannot take within ``expiry`` or beyond ``capacity`` are dropped;
# clients recover through the version watermark in hello and pong.
CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels_redis.core.RedisChannelLayer",
        "CONFIG": {
            # A consumer's receive blocks in Redis for up to 5 s (channels_redis
            # brpop_timeout), so the read timeout must stay above it: the client
            # library's 5 s default fails every socket idle for about 5 s.
            "hosts": [{"address": REDIS_URL, "socket_connect_timeout": 2, "socket_timeout": 10}],
            "prefix": "lattice:channels:",
            "capacity": 200,
            "expiry": 30,
        },
    },
}
# Timings and bounds of apps.realtime (specification 4.6); seconds unless noted.
LATTICE_REALTIME = {
    # One-time tickets for the handshake and auth.renew.
    "TICKET_TTL_SECONDS": 30,
    # A socket must renew with auth.renew at least this often (close 4401).
    "RENEW_INTERVAL_SECONDS": 900,
    # A socket that sends nothing (clients ping every 25 s) is closed (1001).
    "IDLE_TIMEOUT_SECONDS": 60,
    # Cached authorization is re-read at least this often.
    "REVALIDATE_INTERVAL_SECONDS": 60,
    # A socket's slot in the per-user count expires unless refreshed (crashed
    # workers); refreshed at every revalidation, so it must exceed that interval.
    "SOCKET_LEASE_SECONDS": 150,
    "MAX_SOCKETS_PER_USER": ENV.max_sockets_per_user,
    # Sustained rate-limit abuse: this many RATE_LIMITED frames (operations
    # and presence) within the window close the socket with 4429.
    "ABUSE_REJECTIONS": 50,
    "ABUSE_WINDOW_SECONDS": 10,
    # Token-bucket refusals (operations, presence) count toward the abuse close
    # only this long into a run of refusals: frames already in flight when the
    # first RATE_LIMITED left, or resent right after a reconnect, do not. A run
    # ends only after this long without refusals (admitted operations in
    # between do not end it).
    "RATE_LIMIT_GRACE_SECONDS": 1,
    # Inbound frames per connection, checked in memory before any Redis or
    # PostgreSQL work: every frame (above operations at 20/s plus presence at
    # 10/s), and control frames (ping, auth.renew; clients ping every 25 s).
    # Refused frames count toward the abuse close.
    "FRAMES_PER_SECOND": 40,
    "FRAME_BURST": 80,
    "CONTROL_FRAMES_PER_SECOND": 1,
    "CONTROL_FRAME_BURST": 5,
}
# Shared token buckets (common.ratelimit, specification 4.6): operations per
# user (REST submissions, undo, redo and WS op.submit alike) and per
# connection; presence updates per connection.
LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND = ENV.rate_limit_operations_per_second
LATTICE_RATE_LIMIT_OPERATIONS_BURST = ENV.rate_limit_operations_burst
LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND = ENV.rate_limit_presence_per_second
LATTICE_RATE_LIMIT_PRESENCE_BURST = ENV.rate_limit_presence_burst
# Presence entries expire this long after their last update or ping.
LATTICE_PRESENCE_TTL_SECONDS = ENV.presence_ttl_seconds

LANGUAGE_CODE = "en"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

# ---------------------------------------------------------------- accounts
AUTH_USER_MODEL = "accounts.User"
PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.Argon2PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
]
AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator",
        "OPTIONS": {"user_attributes": ("email", "display_name")},
    },
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
        "OPTIONS": {"min_length": 12},
    },
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

SIMPLE_JWT = {
    "ACCESS_TOKEN_LIFETIME": timedelta(minutes=15),
    "REFRESH_TOKEN_LIFETIME": timedelta(days=14),
    "ROTATE_REFRESH_TOKENS": True,
    "BLACKLIST_AFTER_ROTATION": True,
    "UPDATE_LAST_LOGIN": False,
    "ALGORITHM": "HS256",
    "SIGNING_KEY": SECRET_KEY,
    "AUTH_HEADER_TYPES": ("Bearer",),
    "USER_ID_FIELD": "id",
    "USER_ID_CLAIM": "user_id",
    "LEEWAY": 0,
}

# ---------------------------------------------------------------- email
MAILERS = {"default": ENV.mailer_settings()}
DEFAULT_FROM_EMAIL = ENV.email_from
SERVER_EMAIL = ENV.email_from

# ---------------------------------------------------------------- celery
CELERY_BROKER_URL = REDIS_URL
CELERY_BROKER_CONNECTION_RETRY_ON_STARTUP = True
CELERY_TASK_IGNORE_RESULT = True
CELERY_TASK_SERIALIZER = "json"
CELERY_ACCEPT_CONTENT = ["json"]
# Acknowledge after the task ran: a worker crash re-delivers instead of losing mail.
CELERY_TASK_ACKS_LATE = True
CELERY_TASK_REJECT_ON_WORKER_LOST = True
CELERY_WORKER_PREFETCH_MULTIPLIER = 1
CELERY_WORKER_HIJACK_ROOT_LOGGER = False
CELERY_TIMEZONE = "UTC"
CELERY_BEAT_SCHEDULE: dict[str, dict[str, object]] = {
    "accounts-cleanup-expired-credentials": {
        "task": "accounts.cleanup_expired_credentials",
        "schedule": 3600.0,
    },
    "workspaces-cleanup-stale-invitations": {
        "task": "workspaces.cleanup_stale_invitations",
        "schedule": 3600.0,
    },
}

# ---------------------------------------------------------------- DRF
REST_FRAMEWORK = {
    "DEFAULT_SCHEMA_CLASS": "drf_spectacular.openapi.AutoSchema",
    "DEFAULT_AUTHENTICATION_CLASSES": ["apps.accounts.authentication.SessionJWTAuthentication"],
    "DEFAULT_PERMISSION_CLASSES": ["rest_framework.permissions.IsAuthenticated"],
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    # DRF's JSON parser with a nesting cap (deep bodies are a 400, not a RecursionError).
    "DEFAULT_PARSER_CLASSES": ["common.parsers.BoundedJSONParser"],
    "DEFAULT_PAGINATION_CLASS": "common.pagination.CursorPagination",
    "PAGE_SIZE": 50,
    "EXCEPTION_HANDLER": "common.exceptions.problem_exception_handler",
    # uvicorn resolves the client address from trusted proxy headers; DRF must
    # not read X-Forwarded-For itself, which any client can forge.
    "NUM_PROXIES": 0,
    "DEFAULT_THROTTLE_RATES": {
        "login_ip": "10/15m",
        "login_email": "5/15m",
        "register": "10/h",
        "verify_resend": "5/h",
        "password_reset_ip": "10/h",
        "password_reset_email": "5/h",
        "token_confirm": "30/h",
        "password_change": "10/h",
        "invitation": "30/h",
        "invitation_accept": "30/h",
        # Map duplication copies up to a whole map in one request.
        "map_duplicate": "30/h",
        # Exports render up to a whole map in memory per request.
        "map_export": "60/10m",
        # Realtime tickets per user: a handshake or an auth.renew each.
        "realtime_ticket": "60/m",
    },
    "TEST_REQUEST_DEFAULT_FORMAT": "json",
}

SPECTACULAR_SETTINGS = {
    "TITLE": "Lattice API",
    "DESCRIPTION": "REST API of the Lattice collaborative mind-map editor.",
    "VERSION": "1.0.0",
    "OAS_VERSION": "3.1.0",
    "SERVE_INCLUDE_SCHEMA": False,
    "SCHEMA_PATH_PREFIX": "/api/v1",
    "COMPONENT_SPLIT_REQUEST": True,
    "ENUM_NAME_OVERRIDES": {
        "Reason": "common.exceptions.Reason",
        "Role": "apps.workspaces.models.Role",
        "InvitationRole": "apps.workspaces.models.InvitationRole",
    },
}

# Headers on everything Django serves (common.security); the edge adds none
# to proxied API responses. JSON loads nothing, so the policy denies everything.
SECURE_CSP = {
    "default-src": [CSP.NONE],
    "base-uri": [CSP.NONE],
    "form-action": [CSP.NONE],
    "frame-ancestors": [CSP.NONE],
}
SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_REFERRER_POLICY = "no-referrer"
SECURE_CROSS_ORIGIN_OPENER_POLICY = "same-origin"
X_FRAME_OPTIONS = "DENY"

LOGGING_CONFIG = "logging.config.dictConfig"
# Query strings (realtime tickets) never reach the uvicorn access and error logs.
LOGGING = redact_query_strings(build_logging_config(ENV.log_level))
configure_structlog()
