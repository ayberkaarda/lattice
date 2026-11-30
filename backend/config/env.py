"""Environment configuration, validated once at startup.

Every runtime setting that differs between environments comes from a
``LATTICE_*`` environment variable (or a ``.env`` file at the repository root
for local development). Invalid or missing values stop the process before
Django finishes loading, with a message that names the variables but never
echoes their values.
"""

from __future__ import annotations

from email.utils import parseaddr
from pathlib import Path
from typing import TYPE_CHECKING, Annotated, Literal
from urllib.parse import parse_qsl, unquote, urlsplit

from django.core.exceptions import ImproperlyConfigured
from pydantic import AnyUrl, Field, SecretStr, ValidationError, ValidationInfo, field_validator
from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ENV_FILE = REPO_ROOT / ".env"

LogLevel = Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]
CommaList = Annotated[tuple[str, ...], NoDecode]

POSTGRES_SCHEMES = frozenset({"postgres", "postgresql"})
REDIS_SCHEMES = frozenset({"redis", "rediss"})
PRODUCTION_SECRET_MIN_LENGTH = 50


def _one_of(*choices: str) -> Callable[[str, str], None]:
    def check(name: str, value: str) -> None:
        if value not in choices:
            msg = f"{name} must be one of {', '.join(choices)}"
            raise ValueError(msg)

    return check


def _positive_int(name: str, value: str) -> None:
    if not value.isdigit() or int(value) <= 0:
        msg = f"{name} must be a positive integer"
        raise ValueError(msg)


def _non_empty(name: str, value: str) -> None:
    if not value:
        msg = f"{name} must not be empty"
        raise ValueError(msg)


# libpq connection parameters accepted in the query string of LATTICE_DATABASE_URL.
# Anything else is rejected so no option is ever silently dropped.
DATABASE_URL_OPTIONS: Mapping[str, Callable[[str, str], None]] = {
    "sslmode": _one_of("disable", "allow", "prefer", "require", "verify-ca", "verify-full"),
    "sslrootcert": _non_empty,
    "sslcert": _non_empty,
    "sslkey": _non_empty,
    "sslcrl": _non_empty,
    "application_name": _non_empty,
    "connect_timeout": _positive_int,
    "target_session_attrs": _one_of(
        "any", "read-write", "read-only", "primary", "standby", "prefer-standby"
    ),
}

# redis-py URL options accepted in LATTICE_REDIS_URL; all of them need rediss://.
# The database number goes in the path. Timeouts and retries are set in code.
REDIS_URL_TLS_OPTIONS: Mapping[str, Callable[[str, str], None]] = {
    "ssl_cert_reqs": _one_of("none", "optional", "required"),
    "ssl_ca_certs": _non_empty,
    "ssl_check_hostname": _one_of("true", "false"),
}


def parse_url_options(
    query: str, allowed: Mapping[str, Callable[[str, str], None]]
) -> dict[str, str]:
    """Parse and validate URL query options; messages name options, never values."""
    options: dict[str, str] = {}
    for name, value in parse_qsl(query, keep_blank_values=True):
        if name not in allowed:
            # The unknown name itself is not echoed: it is part of the secret URL.
            msg = f"unsupported connection option (allowed: {', '.join(allowed) or 'none'})"
            raise ValueError(msg)
        if name in options:
            msg = f"repeats connection option {name!r}"
            raise ValueError(msg)
        allowed[name](name, value)
        options[name] = value
    return options


INSECURE_SECRET_PREFIXES = ("django-insecure", "insecure")

# LATTICE_EMAIL_URL schemes -> (use_tls, use_ssl, default port). "console:" prints
# messages to stdout and is meant for local development only.
EMAIL_SMTP_SCHEMES: Mapping[str, tuple[bool, bool, int]] = {
    "smtp": (False, False, 25),
    "smtp+starttls": (True, False, 587),
    "smtps": (False, True, 465),
}
EMAIL_CONSOLE_URL = "console:"
EMAIL_TIMEOUT_SECONDS = 10


def _validate_origin(value: str) -> None:
    parts = urlsplit(value)
    if parts.scheme not in {"http", "https"} or not parts.netloc or parts.path:
        msg = "each origin must look like scheme://host[:port] without a path"
        raise ValueError(msg)


class EnvSettings(BaseSettings):
    """Typed view of the ``LATTICE_*`` environment variables."""

    model_config = SettingsConfigDict(
        env_prefix="LATTICE_",
        env_file_encoding="utf-8",
        extra="ignore",
        frozen=True,
    )

    secret_key: SecretStr = Field(min_length=32)
    debug: bool = False
    allowed_hosts: CommaList = Field(min_length=1)
    allowed_origins: CommaList = ()
    database_url: SecretStr
    redis_url: SecretStr
    log_level: LogLevel = "INFO"
    # Outgoing mail: console: | smtp://[user:password@]host[:port] | smtp+starttls://... | smtps://...
    email_url: SecretStr = SecretStr(EMAIL_CONSOLE_URL)
    email_from: str = "Lattice <no-reply@localhost>"
    # Base URL of the web app used in links sent by email; defaults to the first allowed origin.
    frontend_url: str | None = None
    # Development over plain http:// only: use a separate refresh cookie without Secure.
    dev_insecure_cookie: bool = False

    # Domain limits (specification 2.3), enforced identically on REST and realtime.
    max_nodes_per_map: int = Field(default=10_000, ge=1, le=1_000_000)
    # Levels of a tree, the root included.
    max_tree_depth: int = Field(default=256, ge=2, le=4_096)
    max_links_per_map: int = Field(default=20_000, ge=0, le=2_000_000)
    max_maps_per_workspace: int = Field(default=1_000, ge=1, le=1_000_000)
    # Content limits may only lower the fixed contract ceilings of the operation
    # schemas (apps.operations.schemas; a test keeps the numbers in sync).
    max_node_text_length: int = Field(default=2_000, ge=1, le=2_000)
    max_link_label_length: int = Field(default=200, ge=1, le=200)
    # Serialized JSON size in bytes (UTF-8) after a merge.
    max_style_bytes: int = Field(default=4_096, ge=2, le=4_096)
    max_settings_bytes: int = Field(default=8_192, ge=2, le=8_192)
    # Exports: largest Markdown/JSON document in bytes, exports in progress per user.
    max_export_bytes: int = Field(default=64 * 1024 * 1024, ge=1024 * 1024, le=1024**3)
    max_concurrent_exports: int = Field(default=2, ge=1, le=20)
    # Realtime: open WebSocket connections per user (close code 4429 beyond it).
    max_sockets_per_user: int = Field(default=10, ge=1, le=1_000)
    # Token buckets shared by REST and realtime (refill per second, capacity).
    rate_limit_operations_per_second: float = Field(default=20.0, gt=0, le=10_000)
    rate_limit_operations_burst: int = Field(default=50, ge=1, le=100_000)
    rate_limit_presence_per_second: float = Field(default=10.0, gt=0, le=10_000)
    rate_limit_presence_burst: int = Field(default=10, ge=1, le=100_000)
    # Presence entries without an update or ping expire after this many seconds.
    presence_ttl_seconds: float = Field(default=30.0, gt=0, le=3_600)

    # psycopg connection pool of ONE process. Every uvicorn worker and every
    # Celery child has its own pool, so the database must accept the sum of
    # all max sizes (docs/operations.md, "Sizing"). Timeout: seconds a request
    # waits for a free connection before it fails.
    db_pool_min_size: int = Field(default=1, ge=0, le=100)
    db_pool_max_size: int = Field(default=10, ge=1, le=100)
    db_pool_timeout: float = Field(default=5.0, gt=0, le=60)

    @field_validator("db_pool_max_size")
    @classmethod
    def _validate_pool_bounds(cls, value: int, info: ValidationInfo) -> int:
        minimum = info.data.get("db_pool_min_size")
        if isinstance(minimum, int) and value < minimum:
            msg = "must not be below LATTICE_DB_POOL_MIN_SIZE"
            raise ValueError(msg)
        return value

    @field_validator("allowed_hosts", "allowed_origins", mode="before")
    @classmethod
    def _split_comma_list(cls, value: object) -> object:
        if isinstance(value, str):
            return tuple(item.strip() for item in value.split(",") if item.strip())
        return value

    @field_validator("allowed_origins")
    @classmethod
    def _validate_origins(cls, value: tuple[str, ...]) -> tuple[str, ...]:
        for origin in value:
            _validate_origin(origin)
        return value

    @field_validator("frontend_url")
    @classmethod
    def _validate_frontend_url(cls, value: str | None) -> str | None:
        if value is not None:
            _validate_origin(value)
        return value

    @field_validator("email_from")
    @classmethod
    def _validate_email_from(cls, value: str) -> str:
        _, address = parseaddr(value)
        if "@" not in address or any(char in value for char in "\r\n"):
            msg = "must be an address such as 'Lattice <no-reply@example.com>'"
            raise ValueError(msg)
        return value

    @field_validator("email_url")
    @classmethod
    def _validate_email_url(cls, value: SecretStr) -> SecretStr:
        raw = value.get_secret_value()
        if raw == EMAIL_CONSOLE_URL:
            return value
        parts = urlsplit(raw)
        if parts.scheme not in EMAIL_SMTP_SCHEMES or not parts.hostname:
            msg = "must be console: or smtp://, smtp+starttls://, smtps:// with a host"
            raise ValueError(msg)
        if parts.path.strip("/") or parts.query or parts.fragment:
            msg = "must not contain a path, query or fragment"
            raise ValueError(msg)
        try:
            _ = parts.port
        except ValueError:
            msg = "port must be a number"
            raise ValueError(msg) from None
        return value

    @property
    def public_frontend_url(self) -> str:
        """Base URL of the web app for links in emails."""
        if self.frontend_url is not None:
            return self.frontend_url
        return self.allowed_origins[0] if self.allowed_origins else "http://localhost:4200"

    def mailer_settings(self) -> dict[str, object]:
        """Return the Django ``MAILERS['default']`` entry for ``email_url``."""
        raw = self.email_url.get_secret_value()
        if raw == EMAIL_CONSOLE_URL:
            return {"BACKEND": "django.core.mail.backends.console.EmailBackend"}
        parts = urlsplit(raw)
        use_tls, use_ssl, default_port = EMAIL_SMTP_SCHEMES[parts.scheme]
        return {
            "BACKEND": "django.core.mail.backends.smtp.EmailBackend",
            "OPTIONS": {
                "host": parts.hostname or "",
                "port": parts.port or default_port,
                "username": unquote(parts.username or ""),
                "password": unquote(parts.password or ""),
                "use_tls": use_tls,
                "use_ssl": use_ssl,
                "timeout": EMAIL_TIMEOUT_SECONDS,
            },
        }

    @field_validator("database_url")
    @classmethod
    def _validate_database_url(cls, value: SecretStr) -> SecretStr:
        url = AnyUrl(value.get_secret_value())
        if url.scheme not in POSTGRES_SCHEMES or not url.host or not (url.path or "").strip("/"):
            msg = "must be postgresql://user:password@host:port/database"
            raise ValueError(msg)
        parse_url_options(urlsplit(value.get_secret_value()).query, DATABASE_URL_OPTIONS)
        return value

    @field_validator("redis_url")
    @classmethod
    def _validate_redis_url(cls, value: SecretStr) -> SecretStr:
        url = AnyUrl(value.get_secret_value())
        if url.scheme not in REDIS_SCHEMES or not url.host:
            msg = "must be redis://host:port/db or rediss://host:port/db"
            raise ValueError(msg)
        parts = urlsplit(value.get_secret_value())
        database = parts.path.strip("/")
        if database and not database.isdigit():
            msg = "database must be a non-negative integer in the URL path"
            raise ValueError(msg)
        options = parse_url_options(parts.query, REDIS_URL_TLS_OPTIONS)
        if options and parts.scheme != "rediss":
            msg = "TLS options require rediss://"
            raise ValueError(msg)
        return value

    def database_settings(self) -> dict[str, object]:
        """Return the Django ``DATABASES['default']`` entry for ``database_url``."""
        parts = urlsplit(self.database_url.get_secret_value())
        return {
            "ENGINE": "django.db.backends.postgresql",
            "NAME": unquote(parts.path.lstrip("/")),
            "USER": unquote(parts.username or ""),
            "PASSWORD": unquote(parts.password or ""),
            "HOST": parts.hostname or "",
            "PORT": str(parts.port or 5432),
        }

    def database_pool(self) -> dict[str, int | float]:
        """Return the psycopg pool options of ``DATABASES['default']['OPTIONS']``."""
        return {
            "min_size": self.db_pool_min_size,
            "max_size": self.db_pool_max_size,
            "timeout": self.db_pool_timeout,
        }

    def database_options(self) -> dict[str, str]:
        """Return the libpq options from the ``database_url`` query string."""
        query = urlsplit(self.database_url.get_secret_value()).query
        return parse_url_options(query, DATABASE_URL_OPTIONS)


def format_validation_error(error: ValidationError) -> str:
    """Describe a validation error by variable name and reason, never by value."""
    lines = []
    for item in error.errors(include_input=False, include_url=False):
        field = ".".join(str(part) for part in item["loc"]) or "?"
        lines.append(f"  LATTICE_{field.upper()}: {item['msg']}")
    return "Invalid environment configuration:\n" + "\n".join(lines)


def load_env(env_file: Path | None = DEFAULT_ENV_FILE) -> EnvSettings:
    """Load and validate the environment, raising ``ImproperlyConfigured`` on failure.

    Real environment variables take precedence over ``env_file``; a missing
    file is ignored, so containers rely on the environment alone.
    """
    try:
        return EnvSettings(_env_file=env_file)
    except ValidationError as error:
        raise ImproperlyConfigured(format_validation_error(error)) from None


def require_production_safe(env: EnvSettings) -> None:
    """Reject settings that must never reach production."""
    problems = []
    if env.debug:
        problems.append("LATTICE_DEBUG must be false")
    secret = env.secret_key.get_secret_value()
    if len(secret) < PRODUCTION_SECRET_MIN_LENGTH or secret.startswith(INSECURE_SECRET_PREFIXES):
        problems.append(
            f"LATTICE_SECRET_KEY must be at least {PRODUCTION_SECRET_MIN_LENGTH} random characters"
        )
    if "*" in env.allowed_hosts:
        problems.append("LATTICE_ALLOWED_HOSTS must not contain '*'")
    if any(origin.startswith("http://") for origin in env.allowed_origins):
        problems.append("LATTICE_ALLOWED_ORIGINS must use https")
    if env.dev_insecure_cookie:
        problems.append("LATTICE_DEV_INSECURE_COOKIE must be false")
    if env.email_url.get_secret_value() == EMAIL_CONSOLE_URL:
        problems.append("LATTICE_EMAIL_URL must be an smtp://, smtp+starttls:// or smtps:// URL")
    if not env.public_frontend_url.startswith("https://"):
        problems.append("LATTICE_FRONTEND_URL (or the first allowed origin) must use https")
    if problems:
        raise ImproperlyConfigured("Unsafe production configuration:\n  " + "\n  ".join(problems))
