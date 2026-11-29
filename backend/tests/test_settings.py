import importlib
import sys
from typing import TYPE_CHECKING

import pytest
from django.conf import settings
from django.core.handlers.asgi import ASGIHandler

from config.env import EnvSettings
from config.settings import base

if TYPE_CHECKING:
    from types import ModuleType

PRODUCTION_ENV = EnvSettings.model_validate(
    {
        "secret_key": "p" * 64,
        "allowed_hosts": "api.example.com",
        "allowed_origins": "https://app.example.com",
        "database_url": "postgresql://lattice:pw@db:5432/lattice",
        "redis_url": "redis://redis:6379/0",
        "email_url": "smtp+starttls://smtp.example.com",
    }
)


def _fresh_import(name: str) -> ModuleType:
    sys.modules.pop(name, None)
    return importlib.import_module(name)


@pytest.fixture(autouse=True)
def _restore_settings_modules(monkeypatch: pytest.MonkeyPatch) -> None:
    """Let each test re-import settings layers without leaking them into the next test."""
    for name in ("config.settings.base", "config.settings.dev", "config.settings.prod"):
        if name in sys.modules:
            monkeypatch.setitem(sys.modules, name, sys.modules[name])


def test_base_uses_psycopg_pool() -> None:
    options = base.DATABASES["default"]["OPTIONS"]

    assert isinstance(options, dict)
    assert options["pool"] == {"min_size": 1, "max_size": 10, "timeout": 5}
    assert base.DATABASES["default"]["CONN_MAX_AGE"] == 0


def test_base_bounds_database_transport() -> None:
    options = base.DATABASES["default"]["OPTIONS"]

    assert isinstance(options, dict)
    assert options["connect_timeout"] == 5
    assert options["keepalives"] == 1
    assert options["tcp_user_timeout"] == 30_000


def test_base_applies_database_url_options(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "LATTICE_DATABASE_URL",
        "postgresql://u:p@db:5432/lattice?sslmode=verify-full&connect_timeout=2",
    )
    monkeypatch.delitem(sys.modules, "config.settings.base")

    fresh = importlib.import_module("config.settings.base")

    options = fresh.DATABASES["default"]["OPTIONS"]
    assert options["sslmode"] == "verify-full"
    assert options["connect_timeout"] == "2"
    assert options["pool"] == {"min_size": 1, "max_size": 10, "timeout": 5}


def test_base_pool_size_comes_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    # With several uvicorn workers every process has its own pool, so the size
    # is an operator setting (docs/operations.md, sizing).
    monkeypatch.setenv("LATTICE_DB_POOL_MIN_SIZE", "2")
    monkeypatch.setenv("LATTICE_DB_POOL_MAX_SIZE", "6")
    monkeypatch.setenv("LATTICE_DB_POOL_TIMEOUT", "3")
    monkeypatch.delitem(sys.modules, "config.settings.base")

    fresh = importlib.import_module("config.settings.base")

    options = fresh.DATABASES["default"]["OPTIONS"]
    assert options["pool"] == {"min_size": 2, "max_size": 6, "timeout": 3.0}


def test_test_settings_disable_pool() -> None:
    options = settings.DATABASES["default"]["OPTIONS"]

    assert isinstance(options, dict)
    assert "pool" not in options


def test_production_settings_are_hardened(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(base, "ENV", PRODUCTION_ENV)

    prod = _fresh_import("config.settings.prod")

    assert prod.DEBUG is False
    assert prod.SECURE_SSL_REDIRECT is True
    assert prod.SECURE_HSTS_SECONDS >= 31_536_000
    assert prod.SECURE_HSTS_INCLUDE_SUBDOMAINS is True
    assert prod.SECURE_HSTS_PRELOAD is False
    assert prod.SILENCED_SYSTEM_CHECKS == ["security.W021"]
    assert prod.SESSION_COOKIE_SECURE is True
    assert prod.CSRF_COOKIE_SECURE is True
    assert prod.SECURE_REDIRECT_EXEMPT == [r"^healthz$", r"^readyz$"]


def test_production_takes_the_scheme_from_the_trusted_proxy_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # uvicorn applies X-Forwarded-Proto to the ASGI scope only for the edge
    # address (--forwarded-allow-ips). Django must not read the raw header as
    # well, or a client that reaches the backend directly could forge HTTPS.
    monkeypatch.setattr(base, "ENV", PRODUCTION_ENV)

    prod = _fresh_import("config.settings.prod")

    assert getattr(prod, "SECURE_PROXY_SSL_HEADER", None) is None


@pytest.mark.parametrize("tty", [True, False])
def test_dev_settings_pick_log_renderer(monkeypatch: pytest.MonkeyPatch, *, tty: bool) -> None:
    monkeypatch.setattr(sys.stderr, "isatty", lambda: tty)

    dev = _fresh_import("config.settings.dev")

    processors = dev.LOGGING["formatters"]["structured"]["processors"]
    assert type(processors[-1]).__name__ == ("ConsoleRenderer" if tty else "JSONRenderer")


def test_asgi_application_is_django_handler() -> None:
    asgi = _fresh_import("config.asgi")

    assert isinstance(asgi.django_application, ASGIHandler)
    assert asgi.application.application_mapping["http"] is asgi.http_application
    assert asgi.http_application.app is asgi.django_application
    assert asgi.http_application.max_body_bytes == 256 * 1024


@pytest.mark.parametrize("insecure", [False, True])
def test_dev_settings_can_switch_to_an_insecure_dev_cookie(
    monkeypatch: pytest.MonkeyPatch, *, insecure: bool
) -> None:
    monkeypatch.setenv("LATTICE_DEV_INSECURE_COOKIE", str(insecure).lower())
    monkeypatch.delitem(sys.modules, "config.settings.base")

    dev = _fresh_import("config.settings.dev")

    expected = ("lattice_rt_dev", False) if insecure else ("__Host-lattice_rt", True)
    assert expected == (dev.LATTICE_REFRESH_COOKIE_NAME, dev.LATTICE_REFRESH_COOKIE_SECURE)


def test_production_pins_the_host_cookie(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(base, "ENV", PRODUCTION_ENV)

    prod = _fresh_import("config.settings.prod")

    assert prod.LATTICE_REFRESH_COOKIE_NAME == "__Host-lattice_rt"
    assert prod.LATTICE_REFRESH_COOKIE_SECURE is True
