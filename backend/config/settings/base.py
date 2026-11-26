"""Settings shared by every environment.

Environment-specific layers (``dev``, ``test``, ``prod``) import this module
and only override what differs. All variable input comes from ``config.env``.
"""

from pathlib import Path

from common.logging import build_logging_config, configure_structlog
from config.env import load_env

BASE_DIR = Path(__file__).resolve().parents[2]

ENV = load_env()

SECRET_KEY = ENV.secret_key.get_secret_value()
DEBUG = ENV.debug
ALLOWED_HOSTS = list(ENV.allowed_hosts)
CSRF_TRUSTED_ORIGINS = list(ENV.allowed_origins)

INSTALLED_APPS = [
    "rest_framework",
    "drf_spectacular",
]

MIDDLEWARE = [
    "common.middleware.RequestContextMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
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

LANGUAGE_CODE = "en"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

REST_FRAMEWORK = {
    "DEFAULT_SCHEMA_CLASS": "drf_spectacular.openapi.AutoSchema",
    "DEFAULT_AUTHENTICATION_CLASSES": [],
    "DEFAULT_PERMISSION_CLASSES": [],
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
    "UNAUTHENTICATED_USER": None,
}

SPECTACULAR_SETTINGS = {
    "TITLE": "Lattice API",
    "DESCRIPTION": "REST API of the Lattice collaborative mind-map editor.",
    "VERSION": "1.0.0",
    "OAS_VERSION": "3.1.0",
    "SERVE_INCLUDE_SCHEMA": False,
    "SCHEMA_PATH_PREFIX": "/api/v1",
}

SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_REFERRER_POLICY = "same-origin"
SECURE_CROSS_ORIGIN_OPENER_POLICY = "same-origin"
X_FRAME_OPTIONS = "DENY"

LOGGING_CONFIG = "logging.config.dictConfig"
LOGGING = build_logging_config(ENV.log_level)
configure_structlog()
