"""Settings shared by every environment.

Environment-specific layers (``dev``, ``test``, ``prod``) import this module
and only override what differs. All variable input comes from ``config.env``.
"""

from datetime import timedelta
from pathlib import Path

from django.utils.csp import CSP

from common.logging import build_logging_config, configure_structlog
from config.env import load_env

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
]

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
# request borrows a connection and returns it when the request ends.
DATABASES = {
    "default": {
        **ENV.database_settings(),
        "CONN_MAX_AGE": 0,
        "OPTIONS": {
            **DATABASE_CONNECTION_OPTIONS,
            "pool": {"min_size": 1, "max_size": 10, "timeout": 5},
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
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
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
LOGGING = build_logging_config(ENV.log_level)
configure_structlog()
