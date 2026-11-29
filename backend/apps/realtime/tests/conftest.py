"""Fixtures of the realtime tests: a map with members and fast socket timings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import pytest
import pytest_asyncio
from channels.layers import channel_layers

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.factories import make_map, root_of
from apps.realtime.presence import get_presence_store
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.ratelimit import get_limiter

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Iterator

    from pytest_django.fixtures import Settings

    from apps.accounts.models import User
    from apps.maps.models import Map, Node
    from apps.workspaces.models import Workspace

SINK = "apps.realtime.broadcast.ChannelLayerSink"


@dataclass
class RealtimeWorld:
    """A workspace with an owner, two editors, a viewer and an outsider, and one map."""

    workspace: Workspace
    owner: User
    editor: User
    other: User
    viewer: User
    outsider: User
    map: Map
    root: Node


@pytest.fixture(autouse=True)
def _fresh_channel_layer() -> Iterator[None]:
    """Give every test its own channel layer instance (and its own event loop pools)."""
    channel_layers.backends = {}
    yield
    channel_layers.backends = {}


@pytest_asyncio.fixture(autouse=True)
async def _close_redis_clients() -> AsyncIterator[None]:
    """Close the per-event-loop Redis clients of the limiter and the presence store."""
    yield
    await get_limiter().aclose()
    await get_presence_store().aclose()


@pytest.fixture
def channel_sink(settings: Settings) -> None:
    """Deliver committed operations through the channel layer (the production sink)."""
    settings.LATTICE_OPERATION_SINK = SINK


@pytest.fixture
def world(transactional_db: None) -> RealtimeWorld:  # noqa: ARG001
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    other = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    created = make_map(workspace, created_by=owner, title="Board")
    return RealtimeWorld(
        workspace=workspace,
        owner=owner,
        editor=editor,
        other=other,
        viewer=viewer,
        outsider=UserFactory.create(),
        map=created,
        root=root_of(created),
    )


@pytest.fixture
def timings(settings: Settings) -> dict[str, int | float]:
    """The realtime timings, editable per test (read by each consumer at connect)."""
    configured: dict[str, int | float] = dict(settings.LATTICE_REALTIME)
    settings.LATTICE_REALTIME = configured
    return configured
