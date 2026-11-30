"""Section 9 and 10, release: static checks of compose.prod.yaml.

The running stack is checked by ``uv run tasks.py prod-smoke`` (CI job
``prod-smoke``). These tests read the file itself, so a weakened proxy trust
setting, a mutable image tag, a published database port or a committed secret
fails the ordinary backend test run.
"""

from __future__ import annotations

import re
from typing import Any

import pytest
import yaml

from tests.security.paths import REPO

PROD = REPO / "compose.prod.yaml"
PROD_EXAMPLE = REPO / "deploy" / "prod.env.example"
APP_SERVICES = ("migrate", "backend", "worker", "beat")
REQUIRED = re.compile(r"\$\{(LATTICE_[A-Z0-9_]+):\?[^}]+\}")


def _compose() -> dict[str, Any]:
    loaded = yaml.safe_load(PROD.read_text(encoding="utf-8"))
    assert isinstance(loaded, dict)
    return loaded


def _services() -> dict[str, dict[str, Any]]:
    return dict(_compose()["services"])


def _command(service: str) -> list[str]:
    command = _services()[service]["command"]
    assert isinstance(command, list)
    return [str(part) for part in command]


def _option(command: list[str], name: str) -> str:
    return command[command.index(name) + 1]


def test_the_stack_has_the_release_services_and_no_development_ones() -> None:
    assert set(_services()) == {"db", "redis", "migrate", "backend", "worker", "beat", "edge"}


def test_backend_runs_several_uvicorn_workers_behind_the_edge() -> None:
    command = _command("backend")

    assert command[:2] == ["uvicorn", "config.asgi:application"]
    assert _option(command, "--workers") == "${LATTICE_WEB_WORKERS:-2}"
    assert "--proxy-headers" in command
    assert _option(command, "--ws-max-size") == "65536"
    assert "--no-server-header" in command


def test_only_the_edge_address_is_trusted_for_forwarded_headers() -> None:
    services = _services()
    trusted = _option(_command("backend"), "--forwarded-allow-ips")
    edge_address = services["edge"]["networks"]["edge"]["ipv4_address"]

    assert "*" not in trusted
    assert trusted == edge_address
    assert edge_address.startswith("${LATTICE_EDGE_ADDRESS")
    # The flag wins over the variable; both name the same single address.
    assert services["backend"]["environment"]["FORWARDED_ALLOW_IPS"] == edge_address
    subnet = _compose()["networks"]["edge"]["ipam"]["config"][0]["subnet"]
    assert subnet.startswith("${LATTICE_EDGE_SUBNET")


def test_only_the_edge_publishes_ports() -> None:
    published = {name for name, service in _services().items() if service.get("ports")}

    assert published == {"edge"}


def test_the_data_network_is_internal_and_holds_the_stores() -> None:
    networks = _compose()["networks"]
    services = _services()

    assert networks["data"]["internal"] is True
    assert set(services["db"]["networks"]) == {"data"}
    assert set(services["redis"]["networks"]) == {"data"}
    assert set(services["edge"]["networks"]) == {"edge"}


def test_images_carry_an_immutable_required_release_tag() -> None:
    for name in (*APP_SERVICES, "edge"):
        image = _services()[name]["image"]
        assert image.endswith(":${LATTICE_IMAGE_TAG:?set LATTICE_IMAGE_TAG to the release tag}")
    for name in ("db", "redis"):
        assert re.fullmatch(r"[a-z]+:\d+\.\d+(\.\d+)?", _services()[name]["image"])


def test_the_edge_is_the_production_target_with_an_operator_certificate() -> None:
    edge = _services()["edge"]

    assert edge["build"]["target"] == "edge"
    assert "${LATTICE_TLS_DIR:?" in " ".join(edge["volumes"])
    assert any(volume.endswith(":/run/edge-tls:ro") for volume in edge["volumes"])


def test_postgres_keeps_its_data_in_a_named_volume() -> None:
    assert "pgdata:/var/lib/postgresql" in _services()["db"]["volumes"]
    assert "pgdata" in _compose()["volumes"]
    assert "tmpfs" not in _services()["db"]


def test_migrations_run_once_before_the_application() -> None:
    services = _services()

    assert _command("migrate") == ["python", "manage.py", "migrate", "--noinput"]
    assert services["migrate"]["restart"] == "no"
    for name in ("backend", "worker", "beat"):
        condition = services[name]["depends_on"]["migrate"]["condition"]
        assert condition == "service_completed_successfully"


def test_application_containers_are_locked_down() -> None:
    for name in (*APP_SERVICES, "edge"):
        service = _services()[name]
        assert service["read_only"] is True, name
        assert service["cap_drop"] == ["ALL"], name
        assert "no-new-privileges:true" in service["security_opt"], name
        assert "user" not in service, name  # the images' own non-root users


def test_secrets_are_required_and_never_defaulted() -> None:
    text = PROD.read_text(encoding="utf-8")

    required = set(REQUIRED.findall(text))
    assert {
        "LATTICE_SECRET_KEY",
        "LATTICE_DB_PASSWORD",
        "LATTICE_EMAIL_URL",
        "LATTICE_PUBLIC_ORIGIN",
        "LATTICE_ALLOWED_HOSTS",
        "LATTICE_TLS_DIR",
        "LATTICE_IMAGE_TAG",
    } <= required
    for name in ("LATTICE_SECRET_KEY", "LATTICE_DB_PASSWORD", "LATTICE_EMAIL_URL"):
        assert not re.search(rf"\$\{{{name}:-", text), name


def test_the_backend_runs_the_production_settings() -> None:
    environment = _compose()["x-backend-env"]

    assert environment["DJANGO_SETTINGS_MODULE"] == "config.settings.prod"
    assert environment["LATTICE_DEBUG"] == "false"


def _example() -> dict[str, str]:
    text = PROD_EXAMPLE.read_text(encoding="utf-8")
    return dict(re.findall(r"(?m)^#?\s*([A-Z][A-Z0-9_]+)=(.*)$", text))


def test_the_prod_example_lists_every_compose_variable() -> None:
    used = set(re.findall(r"\$\{(LATTICE_[A-Z0-9_]+)", PROD.read_text(encoding="utf-8")))

    assert used
    assert used - set(_example()) == set()


@pytest.mark.parametrize("name", ["LATTICE_SECRET_KEY", "LATTICE_DB_PASSWORD"])
def test_the_prod_example_holds_placeholders_not_secrets(name: str) -> None:
    assert "change-me" in _example()[name]
