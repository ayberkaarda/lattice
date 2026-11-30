"""Section 9, transport and browser: deploy checks, same-origin only, API headers."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from typing import TYPE_CHECKING, Any

import pytest
import yaml
from django.conf import settings

from apps.accounts.tests.factories import UserFactory
from apps.accounts.tests.helpers import bearer, log_in
from tests.security.paths import BACKEND

if TYPE_CHECKING:
    from rest_framework.test import APIClient

FOREIGN_ORIGIN = "https://evil.example"
API_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

PRODUCTION_ENVIRONMENT = {
    "DJANGO_SETTINGS_MODULE": "config.settings.prod",
    "LATTICE_SECRET_KEY": "deploy-check-" + "k7Qz" * 16,
    "LATTICE_DEBUG": "false",
    "LATTICE_ALLOWED_HOSTS": "lattice.example.com",
    "LATTICE_ALLOWED_ORIGINS": "https://lattice.example.com",
    "LATTICE_EMAIL_URL": "smtp+starttls://smtp.example.com",
    "LATTICE_DATABASE_URL": "postgresql://lattice:unused@db.example.com:5432/lattice",
    "LATTICE_REDIS_URL": "redis://redis.example.com:6379/0",
}


def _manage(*args: str, **overrides: str) -> subprocess.CompletedProcess[str]:
    environment = {
        name: value
        for name, value in os.environ.items()
        if not name.startswith("LATTICE_") and name != "DJANGO_SETTINGS_MODULE"
    }
    environment.update(PRODUCTION_ENVIRONMENT, **overrides)
    return subprocess.run(  # noqa: S603 - fixed arguments, no shell
        [sys.executable, "manage.py", *args],
        cwd=BACKEND,
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )


def test_check_deploy_is_clean_under_the_production_settings() -> None:
    result = _manage("check", "--deploy", "--fail-level", "WARNING")

    assert result.returncode == 0, result.stdout + result.stderr
    assert "System check identified no issues" in result.stdout


def test_production_settings_refuse_plain_http_origins() -> None:
    result = _manage("check", LATTICE_ALLOWED_ORIGINS="http://lattice.example.com")

    assert result.returncode != 0
    assert "LATTICE_ALLOWED_ORIGINS must use https" in result.stderr


def test_csrf_trusted_origins_are_the_allowed_origins() -> None:
    assert list(settings.LATTICE_ALLOWED_ORIGINS) == settings.CSRF_TRUSTED_ORIGINS


def test_no_cors_package_or_middleware_is_installed() -> None:
    assert importlib.util.find_spec("corsheaders") is None
    assert not [name for name in settings.INSTALLED_APPS if "cors" in name.lower()]
    assert not [name for name in settings.MIDDLEWARE if "cors" in name.lower()]


@pytest.mark.django_db
def test_a_cross_origin_preflight_is_not_granted(api_client: APIClient) -> None:
    response = api_client.options(
        "/api/v1/auth/login/",
        HTTP_ORIGIN=FOREIGN_ORIGIN,
        HTTP_ACCESS_CONTROL_REQUEST_METHOD="POST",
        HTTP_ACCESS_CONTROL_REQUEST_HEADERS="content-type, authorization",
    )

    granted = [name for name in response.headers if name.lower().startswith("access-control-")]
    assert granted == []


@pytest.mark.django_db
def test_a_cross_origin_api_response_grants_nothing(api_client: APIClient) -> None:
    auth = bearer(log_in(api_client, UserFactory.create().email))

    response = api_client.get("/api/v1/workspaces/", HTTP_ORIGIN=FOREIGN_ORIGIN, **auth)

    assert response.status_code == 200
    granted = [name for name in response.headers if name.lower().startswith("access-control-")]
    assert granted == []


@pytest.mark.django_db
def test_refresh_from_a_foreign_origin_is_refused(api_client: APIClient) -> None:
    log_in(api_client, UserFactory.create().email)

    response = api_client.post(
        "/api/v1/auth/refresh/", HTTP_ORIGIN=FOREIGN_ORIGIN, HTTP_X_LATTICE_CSRF="1"
    )

    assert response.status_code == 403


def test_the_admin_site_is_not_installed() -> None:
    assert "django.contrib.admin" not in settings.INSTALLED_APPS


@pytest.mark.django_db
@pytest.mark.parametrize("path", ["/admin/", "/admin/login/", "/api/v1/schema/"])
def test_admin_and_schema_paths_are_not_served_and_keep_the_strict_policy(
    api_client: APIClient, path: str
) -> None:
    response = api_client.get(path)

    assert response.status_code == 404
    assert response["Content-Security-Policy"] == API_CSP
    assert response["Referrer-Policy"] == "no-referrer"
    assert response["X-Content-Type-Options"] == "nosniff"


def test_django_owns_referrer_policy_and_nosniff() -> None:
    assert settings.SECURE_REFERRER_POLICY == "no-referrer"
    assert settings.SECURE_CONTENT_TYPE_NOSNIFF is True
    assert "django.middleware.security.SecurityMiddleware" in settings.MIDDLEWARE
    assert "django.middleware.csp.ContentSecurityPolicyMiddleware" in settings.MIDDLEWARE


def _compose(name: str) -> dict[str, Any]:
    loaded = yaml.safe_load((BACKEND.parent / name).read_text(encoding="utf-8"))
    assert isinstance(loaded, dict)
    return loaded


@pytest.mark.parametrize("name", ["compose.test.yaml", "compose.prod.yaml"])
def test_the_backend_trusts_forwarded_headers_from_the_edge_address_only(name: str) -> None:
    compose = _compose(name)
    services = compose["services"]
    edge_address = services["edge"]["networks"]["edge"]["ipv4_address"]
    environment = services["backend"]["environment"]

    assert edge_address == "${LATTICE_EDGE_ADDRESS:-172.31.240.2}"
    assert environment["FORWARDED_ALLOW_IPS"] == edge_address
    assert "*" not in environment["FORWARDED_ALLOW_IPS"]
    ipam = compose["networks"]["edge"]["ipam"]["config"][0]
    assert ipam["subnet"] == "${LATTICE_EDGE_SUBNET:-172.31.240.0/29}"
    # Automatic addresses (the backend's) cannot take the edge address.
    assert ipam["ip_range"] == "${LATTICE_EDGE_IP_RANGE:-172.31.240.4/30}"
    assert "edge" in services["backend"]["networks"]
    command = services["backend"].get("command", [])
    if "--forwarded-allow-ips" in command:
        assert command[command.index("--forwarded-allow-ips") + 1] == edge_address


def test_production_publishes_no_backend_port() -> None:
    services = _compose("compose.prod.yaml")["services"]

    assert "ports" not in services["backend"]
    assert {name for name, service in services.items() if "ports" in service} == {"edge"}


def test_production_beat_uses_the_heartbeat_scheduler_and_probe() -> None:
    beat = _compose("compose.prod.yaml")["services"]["beat"]

    assert "config.celery:HeartbeatScheduler" in beat["command"]
    assert beat["healthcheck"]["test"] == ["CMD", "python", "config/beat_health.py"]
