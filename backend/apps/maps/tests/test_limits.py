"""Limits come from the environment and are validated at startup."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from django.core.exceptions import ImproperlyConfigured

from apps.maps import limits
from apps.operations import schemas
from config.env import load_env

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

DEFAULTS = {
    "max_nodes_per_map": 10_000,
    "max_tree_depth": 256,
    "max_links_per_map": 20_000,
    "max_maps_per_workspace": 1_000,
    "max_node_text_length": 2_000,
    "max_link_label_length": 200,
    "max_style_bytes": 4_096,
    "max_settings_bytes": 8_192,
}


def test_defaults_match_the_specification() -> None:
    env = load_env(env_file=None)

    assert {name: getattr(env, name) for name in DEFAULTS} == DEFAULTS
    assert limits.current() == limits.Limits(**DEFAULTS)


def test_limits_are_read_from_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LATTICE_MAX_NODES_PER_MAP", "500")
    monkeypatch.setenv("LATTICE_MAX_TREE_DEPTH", "32")

    env = load_env(env_file=None)

    assert (env.max_nodes_per_map, env.max_tree_depth) == (500, 32)


@pytest.mark.parametrize(
    ("name", "value"),
    [
        ("LATTICE_MAX_NODES_PER_MAP", "0"),
        ("LATTICE_MAX_TREE_DEPTH", "1"),
        ("LATTICE_MAX_LINKS_PER_MAP", "-1"),
        ("LATTICE_MAX_MAPS_PER_WORKSPACE", "lots"),
        ("LATTICE_MAX_STYLE_BYTES", "99999999"),
    ],
)
def test_invalid_limits_stop_startup(
    monkeypatch: pytest.MonkeyPatch, name: str, value: str
) -> None:
    monkeypatch.setenv(name, value)

    with pytest.raises(ImproperlyConfigured) as info:
        load_env(env_file=None)

    assert name in str(info.value)


def test_current_follows_settings(settings: Settings) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_TREE_DEPTH": 8}

    assert limits.current().max_tree_depth == 8


def test_limit_exceeded_names_the_limit() -> None:
    error = limits.LimitExceeded(limits.MAX_LINKS_PER_MAP, 20_000)

    assert error.status_code == 409
    assert error.reason == "LIMIT_EXCEEDED"
    assert error.extra == {"limit": "MAX_LINKS_PER_MAP", "maximum": 20_000}
    assert "MAX_LINKS_PER_MAP" in error.detail


@pytest.mark.parametrize(
    ("name", "ceiling", "contract"),
    [
        ("LATTICE_MAX_NODE_TEXT_LENGTH", 2_000, "NODE_TEXT_MAX_LENGTH"),
        ("LATTICE_MAX_LINK_LABEL_LENGTH", 200, "LINK_LABEL_MAX_LENGTH"),
        ("LATTICE_MAX_STYLE_BYTES", 4_096, "STYLE_MAX_BYTES"),
        ("LATTICE_MAX_SETTINGS_BYTES", 8_192, "SETTINGS_MAX_BYTES"),
    ],
)
def test_content_limits_may_only_lower_the_contract_ceilings(
    monkeypatch: pytest.MonkeyPatch, name: str, ceiling: int, contract: str
) -> None:
    assert getattr(schemas, contract) == ceiling
    monkeypatch.setenv(name, str(ceiling))
    assert load_env(env_file=None)
    monkeypatch.setenv(name, str(ceiling - 1))
    assert load_env(env_file=None)

    monkeypatch.setenv(name, str(ceiling + 1))
    with pytest.raises(ImproperlyConfigured) as info:
        load_env(env_file=None)

    assert name in str(info.value)
