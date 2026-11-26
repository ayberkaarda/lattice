"""Deterministic demo data for local development and end-to-end tests.

:func:`seed` creates (or completes) three verified demo accounts, one per
workspace role, the workspace ``demo`` and a fixed set of maps. It is
idempotent: existing rows are found by their natural keys (email, slug, map
title within the workspace) and left as they are, missing ones are added,
and a second run changes nothing.

Map content goes through :func:`apps.maps.services.create_map_from_content`,
so demo maps obey the same limits and baseline as any new map (version 0,
empty operation log).
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

from django.contrib.auth.password_validation import validate_password
from django.db import transaction

from apps.accounts.models import User
from apps.maps import ordering, services
from apps.maps.models import Map
from apps.workspaces.models import Membership, Role, Workspace

if TYPE_CHECKING:
    from collections.abc import Sequence

DEFAULT_PASSWORD: Final = "lattice-demo-password"  # noqa: S105 - published demo credential
WORKSPACE_SLUG: Final = "demo"
WORKSPACE_NAME: Final = "Demo workspace"
# Local ids of template nodes (only used to wire links; written rows get UUIDv7 ids).
_TEMPLATE_NAMESPACE: Final = uuid.UUID("0190a0b0-0000-7000-8000-00000000d3e0")


@dataclass(frozen=True, slots=True)
class DemoUser:
    """A demo account and its role in the demo workspace."""

    email: str
    display_name: str
    role: Role


USERS: Final = (
    DemoUser("demo-owner@example.com", "Demo Owner", Role.OWNER),
    DemoUser("demo-editor@example.com", "Demo Editor", Role.EDITOR),
    DemoUser("demo-viewer@example.com", "Demo Viewer", Role.VIEWER),
)


@dataclass(frozen=True, slots=True)
class Item:
    """A template node: text, style, children and an optional name for links."""

    text: str
    children: Sequence[Item] = ()
    style: dict[str, str] = field(default_factory=dict)
    name: str | None = None


@dataclass(frozen=True, slots=True)
class DemoMap:
    """A template map."""

    title: str
    settings: dict[str, str]
    root: Item
    # (source name, target name, label)
    links: Sequence[tuple[str, str, str | None]] = ()
    archived: bool = False


MAPS: Final = (
    DemoMap(
        title="Product launch",
        settings={"layout": "radial", "theme": "cobalt"},
        root=Item(
            "Product launch",
            (
                Item(
                    "Research",
                    (
                        Item("Customer interviews", name="interviews"),
                        Item("Competitor review"),
                    ),
                    style={"icon": "idea"},
                ),
                Item(
                    "Design",
                    (Item("Wireframes", name="wireframes"), Item("Visual identity")),
                    style={"color": "#3b82f6"},
                ),
                Item("Build", (Item("Backend API", name="api"), Item("Web client"))),
                Item(
                    "Launch",
                    (Item("Press kit"), Item("Release notes", name="notes")),
                    style={"icon": "flag", "color": "#16a34a"},
                ),
            ),
            style={"icon": "star"},
        ),
        links=(("interviews", "wireframes", "informs"), ("api", "notes", None)),
    ),
    DemoMap(
        title="Reading list",
        settings={"layout": "horizontal", "theme": "moss"},
        root=Item(
            "Reading list",
            (
                Item("Distributed systems", (Item("Consensus"), Item("Clocks"))),
                Item("Interface design", (Item("Typography"), Item("Colour"))),
            ),
            style={"icon": "bookmark"},
        ),
    ),
    DemoMap(
        title="Archived ideas",
        settings={},
        root=Item("Archived ideas", (Item("Old idea"),)),
        archived=True,
    ),
)


@dataclass(frozen=True, slots=True)
class SeedResult:
    """What a run added (all zero on a repeated run)."""

    users_created: int
    memberships_created: int
    workspace_created: bool
    maps_created: int


def _content(template: DemoMap) -> services.MapContent:
    """Turn a template into map content with canonical sibling keys."""
    nodes: list[dict[str, Any]] = []
    named: dict[str, uuid.UUID] = {}
    queue: list[tuple[Item, uuid.UUID | None, str, str]] = [
        (template.root, None, ordering.FIRST_KEY, "0")
    ]
    while queue:
        item, parent_id, position, path = queue.pop(0)
        node_id = uuid.uuid5(_TEMPLATE_NAMESPACE, f"{template.title}/{path}")
        nodes.append(
            {
                "id": node_id,
                "parent_id": parent_id,
                "position": position,
                "text": item.text,
                "style": item.style,
            }
        )
        if item.name is not None:
            named[item.name] = node_id
        keys = ordering.spread(len(item.children))
        queue.extend(
            (child, node_id, key, f"{path}.{index}")
            for index, (child, key) in enumerate(zip(item.children, keys, strict=True))
        )
    links = [
        {"source_id": named[source], "target_id": named[target], "label": label}
        for source, target, label in template.links
    ]
    return services.MapContent(settings=template.settings, nodes=nodes, links=links)


def _ensure_user(spec: DemoUser, password: str) -> tuple[User, bool]:
    user = User.objects.filter(email__iexact=spec.email).first()
    if user is None:
        created = User.objects.create_user(
            spec.email, password, display_name=spec.display_name, is_email_verified=True
        )
        return created, True
    changed: list[str] = []
    if not user.is_active or not user.is_email_verified:
        user.is_active = user.is_email_verified = True
        changed += ["is_active", "is_email_verified"]
    if not user.check_password(password):
        user.set_password(password)
        changed.append("password")
    if changed:
        user.save(update_fields=changed)
    return user, False


def validate_demo_password(password: str) -> None:
    """Apply the password policy to the demo password for every demo account."""
    for spec in USERS:
        validate_password(password, User(email=spec.email, display_name=spec.display_name))


def seed(*, password: str = DEFAULT_PASSWORD) -> SeedResult:
    """Create the demo accounts, workspace and maps that do not exist yet."""
    validate_demo_password(password)
    with transaction.atomic():
        users = [(spec, *_ensure_user(spec, password)) for spec in USERS]
        owner = users[0][1]
        workspace = Workspace.objects.select_for_update().filter(slug=WORKSPACE_SLUG).first()
        workspace_created = workspace is None
        if workspace is None:
            workspace = Workspace.objects.create(
                slug=WORKSPACE_SLUG, name=WORKSPACE_NAME, created_by=owner
            )
        memberships_created = 0
        for spec, user, _ in users:
            membership, created = Membership.objects.get_or_create(
                workspace=workspace, user=user, defaults={"role": spec.role}
            )
            memberships_created += created
            if membership.role != spec.role:
                membership.role = spec.role
                membership.save(update_fields=["role"])
        existing = set(Map.objects.filter(workspace=workspace).values_list("title", flat=True))
        maps_created = 0
        for template in MAPS:
            if template.title in existing:
                continue
            created_map = services.create_map_from_content(
                workspace_id=workspace.pk,
                actor=owner,
                title=template.title,
                content=_content(template),
            )
            if template.archived:
                services.archive_map(map_id=created_map.pk, actor=owner)
            maps_created += 1
    return SeedResult(
        users_created=sum(created for _, _, created in users),
        memberships_created=memberships_created,
        workspace_created=workspace_created,
        maps_created=maps_created,
    )
