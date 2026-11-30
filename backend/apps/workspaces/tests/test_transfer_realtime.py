"""An open map socket of the caller after an ownership transfer (ADR 0015 revocation).

The transfer publishes ``MEMBERSHIP_CHANGED`` for the caller after commit, so
the caller's socket re-reads its authorization at once: it gets a new
``hello`` with the role it stepped down to, keeps reading, and its writes are
refused when that role is viewer.
"""

from __future__ import annotations

import json
import uuid
from typing import TYPE_CHECKING

import pytest
import pytest_asyncio
from channels.layers import channel_layers

from apps.accounts.tests.factories import UserFactory
from apps.maps.tests.factories import make_map, root_of
from apps.realtime.presence import get_presence_store
from apps.realtime.schemas import HelloMessage
from apps.realtime.tests.conftest import SINK
from apps.realtime.tests.helpers import close, create_frame, open_socket, receive_type, send
from apps.realtime.threads import in_db
from apps.workspaces import services
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from common.ratelimit import get_limiter

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Iterator

    from pytest_django.fixtures import Settings

    from apps.accounts.models import User
    from apps.maps.models import Map, Node
    from apps.workspaces.models import Workspace

    Team = tuple[Workspace, User, User, Map, Node]

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _fresh_channel_layer(settings: Settings) -> Iterator[None]:
    """Own channel layer per test; committed operations go through it (the production sink)."""
    settings.LATTICE_OPERATION_SINK = SINK
    channel_layers.backends = {}
    yield
    channel_layers.backends = {}


@pytest_asyncio.fixture(autouse=True)
async def _close_redis_clients() -> AsyncIterator[None]:
    yield
    await get_limiter().aclose()
    await get_presence_store().aclose()


@pytest.fixture
def team(transactional_db: None) -> Team:  # noqa: ARG001
    """An owner, the editor who receives ownership, and a map."""
    owner = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    recipient = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    board = make_map(workspace, created_by=owner, title="Board")
    return workspace, owner, recipient, board, root_of(board)


def _frame(root: Node) -> dict[str, object]:
    return create_frame(root, "x", client_id=str(uuid.uuid4()), client_seq=1)


async def test_caller_stepping_down_to_viewer_keeps_reading_but_cannot_write(team: Team) -> None:
    workspace, owner, recipient, board, root = team
    socket, hello = await open_socket(owner, board)
    writer, _ = await open_socket(recipient, board)
    assert hello["role"] == "owner"

    await in_db(services.transfer_ownership)(
        workspace_id=workspace.pk, actor=owner, user_id=recipient.pk, own_role=Role.VIEWER
    )
    again = await receive_type(socket, "hello")
    promoted = await receive_type(writer, "hello")

    HelloMessage.model_validate_json(json.dumps(again))
    assert again["role"] == "viewer"
    assert promoted["role"] == "owner"
    await send(socket, _frame(root))
    assert (await receive_type(socket, "op.reject"))["reason"] == "FORBIDDEN"
    # Reads continue: the new owner's write reaches the former owner's socket.
    await send(writer, _frame(root))
    await receive_type(writer, "op.ack")
    await receive_type(socket, "op.broadcast")
    await close(socket, writer)
