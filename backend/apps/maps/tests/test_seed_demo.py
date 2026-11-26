"""The seed_demo command: deterministic, idempotent, never against production by accident."""

from __future__ import annotations

import importlib
import sys
from io import StringIO
from typing import TYPE_CHECKING, Any

import pytest
from django.conf import settings as django_settings
from django.core.management import call_command
from django.core.management.base import CommandError

from apps.accounts.models import User
from apps.maps import demo, selectors
from apps.maps.models import Link, Map, Node, NodeViewState
from apps.operations.models import Operation
from apps.operations.tests.helpers import create_node
from apps.workspaces.models import Membership, Role, Workspace
from config.env import EnvSettings
from config.settings import base

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

pytestmark = pytest.mark.django_db

PRODUCT_LAUNCH = """\
Product launch
  Research
    Customer interviews
    Competitor review
  Design
    Wireframes
    Visual identity
  Build
    Backend API
    Web client
  Launch
    Press kit
    Release notes
Customer interviews -> Wireframes (informs)
Backend API -> Release notes (None)"""


def _seed(*args: str) -> str:
    out = StringIO()
    call_command("seed_demo", *args, stdout=out)
    return out.getvalue()


def _state() -> tuple[Any, ...]:
    """Every row the seed may write, ids included, for unchanged-state checks."""
    return (
        sorted(
            User.objects.values_list(
                "id", "email", "display_name", "password", "is_active", "is_email_verified"
            )
        ),
        sorted(Workspace.objects.values_list("id", "slug", "name", "created_by_id")),
        sorted(Membership.objects.values_list("id", "workspace_id", "user_id", "role")),
        sorted(
            Map.objects.values_list("id", "workspace_id", "title", "version", "settings")
            .order_by()
            .distinct()
        ),
        sorted(Map.objects.values_list("id", "archived_at")),
        sorted(Node.objects.values_list("id", "map_id", "parent_id", "position", "text", "style")),
        sorted(Link.objects.values_list("id", "map_id", "source_id", "target_id", "label")),
    )


def _outline(title: str) -> str:
    """The tree of a demo map as indented text (ids left out)."""
    target = Map.objects.get(workspace__slug=demo.WORKSPACE_SLUG, title=title)
    snap = selectors.snapshot(target.pk)
    texts = {node["id"]: node["text"] for node in snap.nodes}
    children: dict[Any, list[dict[str, Any]]] = {}
    for node in snap.nodes:
        children.setdefault(node["parent_id"], []).append(node)
    lines: list[str] = []
    stack = [(node, 0) for node in reversed(children[None])]
    while stack:
        node, depth = stack.pop()
        lines.append("  " * depth + node["text"])
        stack.extend((child, depth + 1) for child in reversed(children.get(node["id"], [])))
    lines += [
        f"{texts[link['source_id']]} -> {texts[link['target_id']]} ({link['label']})"
        for link in snap.links
    ]
    return "\n".join(lines)


def test_seed_creates_the_demo_data() -> None:
    output = _seed()

    assert output.splitlines() == [
        "Demo data ready: 3 users, 3 memberships, 1 workspaces and 3 maps created.",
        "  owner: demo-owner@example.com",
        "  editor: demo-editor@example.com",
        "  viewer: demo-viewer@example.com",
    ]
    workspace = Workspace.objects.get(slug="demo")
    assert workspace.name == "Demo workspace"
    roles = dict(Membership.objects.filter(workspace=workspace).values_list("user__email", "role"))
    assert roles == {
        "demo-owner@example.com": Role.OWNER,
        "demo-editor@example.com": Role.EDITOR,
        "demo-viewer@example.com": Role.VIEWER,
    }
    for user in User.objects.all():
        assert user.is_active
        assert user.is_email_verified
        assert user.check_password(demo.DEFAULT_PASSWORD)
    maps = {m.title: m for m in Map.objects.filter(workspace=workspace)}
    assert sorted(maps) == ["Archived ideas", "Product launch", "Reading list"]
    assert maps["Archived ideas"].archived_at is not None
    assert maps["Product launch"].archived_at is None
    assert maps["Product launch"].settings == {"layout": "radial", "theme": "cobalt"}
    assert all(m.version == 0 for m in maps.values())
    assert not Operation.objects.exists()
    assert not NodeViewState.objects.exists()
    assert all(node.pk.version == 7 for node in Node.objects.all())
    assert _outline("Product launch") == PRODUCT_LAUNCH


def test_seed_is_idempotent() -> None:
    _seed()
    first = _state()

    output = _seed()

    assert output.splitlines()[0] == (
        "Demo data ready: 0 users, 0 memberships, 0 workspaces and 0 maps created."
    )
    assert _state() == first


def test_seed_is_deterministic_across_databases() -> None:
    _seed()
    first = {title: _outline(title) for title in ("Product launch", "Reading list")}
    Map.objects.filter(workspace__slug="demo").delete()

    _seed()

    assert {title: _outline(title) for title in first} == first


def test_seed_completes_partial_demo_data() -> None:
    _seed()
    workspace = Workspace.objects.get(slug="demo")
    viewer = User.objects.get(email="demo-viewer@example.com")
    Membership.objects.filter(workspace=workspace, user=viewer).delete()
    Membership.objects.filter(workspace=workspace, user__email="demo-editor@example.com").update(
        role=Role.VIEWER
    )
    User.objects.filter(pk=viewer.pk).update(is_active=False, is_email_verified=False)
    viewer.set_password("someone-changed-it-1234")
    User.objects.filter(pk=viewer.pk).update(password=viewer.password)
    Map.objects.filter(workspace=workspace, title="Reading list").delete()

    output = _seed()

    assert output.splitlines()[0] == (
        "Demo data ready: 0 users, 1 memberships, 0 workspaces and 1 maps created."
    )
    viewer.refresh_from_db()
    assert viewer.is_active
    assert viewer.is_email_verified
    assert viewer.check_password(demo.DEFAULT_PASSWORD)
    roles = dict(Membership.objects.filter(workspace=workspace).values_list("user__email", "role"))
    assert roles["demo-editor@example.com"] == Role.EDITOR
    assert roles["demo-viewer@example.com"] == Role.VIEWER
    assert Map.objects.filter(workspace=workspace).count() == 3


def test_edited_demo_maps_are_left_alone() -> None:
    _seed()
    launch = Map.objects.get(title="Product launch")
    owner = User.objects.get(email="demo-owner@example.com")
    create_node(launch, owner, Node.objects.get(map=launch, parent__isnull=True), "mine")

    _seed()

    assert Node.objects.filter(map=launch, text="mine").exists()
    assert Map.objects.get(pk=launch.pk).version == 1


def test_a_custom_password() -> None:
    _seed("--password", "another-demo-secret-42")

    assert User.objects.get(email="demo-editor@example.com").check_password(
        "another-demo-secret-42"
    )


@pytest.mark.parametrize("password", ["short", "12345678901234", "password1234"])
def test_a_weak_password_is_refused(password: str) -> None:
    with pytest.raises(CommandError, match="password policy"):
        _seed("--password", password)

    assert not User.objects.exists()


def test_production_settings_are_refused(settings: Settings) -> None:
    settings.LATTICE_IS_PRODUCTION = True

    with pytest.raises(CommandError, match="production"):
        _seed()

    assert not User.objects.exists()
    assert not Workspace.objects.exists()


def test_production_can_be_forced_explicitly(settings: Settings) -> None:
    settings.LATTICE_IS_PRODUCTION = True
    err = StringIO()

    call_command("seed_demo", "--allow-production", stdout=StringIO(), stderr=err)

    assert Workspace.objects.filter(slug="demo").exists()
    warning = err.getvalue()
    assert warning.startswith("WARNING: --allow-production given.")
    assert "RESETS their passwords" in warning
    assert all(spec.email in warning for spec in demo.USERS)


def test_without_the_flag_there_is_no_warning() -> None:
    err = StringIO()

    call_command("seed_demo", stdout=StringIO(), stderr=err)

    assert err.getvalue() == ""


def test_only_the_production_layer_sets_the_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    production_env = EnvSettings.model_validate(
        {
            "secret_key": "p" * 64,
            "allowed_hosts": "api.example.com",
            "allowed_origins": "https://app.example.com",
            "database_url": "postgresql://lattice:pw@db:5432/lattice",
            "redis_url": "redis://redis:6379/0",
            "email_url": "smtp+starttls://smtp.example.com",
        }
    )
    for name in ("config.settings.base", "config.settings.prod"):
        if name in sys.modules:
            monkeypatch.setitem(sys.modules, name, sys.modules[name])
    monkeypatch.setattr(base, "ENV", production_env)
    sys.modules.pop("config.settings.prod", None)

    prod = importlib.import_module("config.settings.prod")

    assert prod.LATTICE_IS_PRODUCTION is True
    assert base.LATTICE_IS_PRODUCTION is False
    assert django_settings.LATTICE_IS_PRODUCTION is False


def test_demo_content_respects_the_limits(settings: Settings) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, "MAX_NODES_PER_MAP": 5}

    with pytest.raises(Exception, match="MAX_NODES_PER_MAP"):
        _seed()

    assert not Map.objects.exists()
