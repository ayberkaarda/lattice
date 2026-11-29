"""Revocation of open sockets: events from apps.realtime.revocation and their effects."""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import TYPE_CHECKING

import pytest
from django.apps import apps as django_apps
from django.db import transaction
from django.utils import timezone

from apps.accounts.models import User
from apps.accounts.sessions import create_session, end_session
from apps.maps.models import Map
from apps.operations.models import Operation
from apps.realtime import revocation
from apps.realtime.consumers import MapConsumer
from apps.realtime.revocation import RevocationReason
from apps.realtime.schemas import CloseCode, HelloMessage
from apps.realtime.tests.helpers import (
    close,
    create_frame,
    expect_close,
    expect_silence,
    next_output,
    open_socket,
    receive_type,
    send,
)
from apps.realtime.threads import in_db
from apps.workspaces.models import Membership, Role

if TYPE_CHECKING:
    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]


def _set_role(world: RealtimeWorld, user: User, role: Role) -> None:
    with transaction.atomic():
        Membership.objects.filter(workspace=world.workspace, user=user).update(role=role)
        revocation.notify_user(user.pk, RevocationReason.MEMBERSHIP_CHANGED)


def _remove(world: RealtimeWorld, user: User, *, notify: bool = True) -> None:
    with transaction.atomic():
        Membership.objects.filter(workspace=world.workspace, user=user).delete()
        if notify:
            revocation.notify_user(user.pk, RevocationReason.MEMBERSHIP_CHANGED)


def _archive(world: RealtimeWorld, *, notify: bool = True) -> None:
    with transaction.atomic():
        Map.objects.filter(pk=world.map.pk).update(archived_at=timezone.now())
        if notify:
            revocation.notify_map(world.map.pk, RevocationReason.MAP_ARCHIVED)


def _frame(world: RealtimeWorld, client_seq: int = 1) -> dict[str, object]:
    return create_frame(world.root, "x", client_id=str(uuid.uuid4()), client_seq=client_seq)


# ---------------------------------------------------------------- role changes in place


async def test_an_editor_downgraded_to_viewer_keeps_reading_but_cannot_write(
    world: RealtimeWorld,
) -> None:
    socket, hello = await open_socket(world.editor, world.map)
    writer, _ = await open_socket(world.other, world.map)
    assert hello["role"] == "editor"

    await in_db(_set_role)(world, world.editor, Role.VIEWER)
    again = await receive_type(socket, "hello")

    HelloMessage.model_validate_json(json.dumps(again))
    assert again["role"] == "viewer"
    await send(socket, _frame(world))
    assert (await receive_type(socket, "op.reject"))["reason"] == "FORBIDDEN"
    # Reads continue.
    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")
    await receive_type(socket, "op.broadcast")
    await close(socket, writer)


async def test_a_viewer_upgraded_to_editor_may_write_at_once(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.viewer, world.map)

    await in_db(_set_role)(world, world.viewer, Role.EDITOR)
    assert (await receive_type(socket, "hello"))["role"] == "editor"

    await send(socket, _frame(world))
    await receive_type(socket, "op.ack")
    await close(socket)


async def test_an_unchanged_role_sends_nothing(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    await in_db(revocation.notify_user)(world.editor.pk, RevocationReason.MEMBERSHIP_CHANGED)

    await expect_silence(socket)
    await close(socket)


# ---------------------------------------------------------------- removal


async def test_a_removed_member_is_closed_while_idle_and_gets_no_further_broadcasts(
    world: RealtimeWorld,
) -> None:
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)

    await in_db(_remove)(world, world.viewer)
    output = await next_output(removed)
    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")

    assert (output["type"], output["code"]) == ("websocket.close", CloseCode.FORBIDDEN)
    assert await removed.receive_nothing(timeout=0.3)  # not even presence
    await removed.disconnect()
    await close(writer)


async def test_a_removed_member_is_closed_while_editing(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    await send(socket, _frame(world, 1))
    await receive_type(socket, "op.ack")
    await receive_type(socket, "op.broadcast")

    await in_db(_remove)(world, world.editor)

    await expect_close(socket, CloseCode.FORBIDDEN)


async def test_no_operation_is_accepted_after_a_committed_removal_even_before_the_event(
    world: RealtimeWorld,
) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    await in_db(_remove)(world, world.editor, notify=False)

    frame = _frame(world)
    await send(socket, frame)
    reject = await receive_type(socket, "op.reject")

    assert (reject["client_id"], reject["reason"]) == (frame["client_id"], "NOT_FOUND")
    await expect_close(socket, CloseCode.FORBIDDEN)


async def test_workspace_wide_events_reach_every_member(world: RealtimeWorld) -> None:
    editor, _ = await open_socket(world.editor, world.map)
    viewer, _ = await open_socket(world.viewer, world.map)

    def delete_memberships() -> None:
        with transaction.atomic():
            Membership.objects.filter(user__in=[world.editor, world.viewer]).delete()
            revocation.notify_users(
                [world.editor.pk, world.viewer.pk], RevocationReason.WORKSPACE_DELETED
            )

    await in_db(delete_memberships)()

    await expect_close(editor, CloseCode.FORBIDDEN)
    await expect_close(viewer, CloseCode.FORBIDDEN)


# ---------------------------------------------------------------- checks before every message


@pytest.fixture
def without_watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    """Leave the periodic re-read to the per-message checks alone."""

    async def idle(self: MapConsumer) -> None:
        del self

    monkeypatch.setattr(MapConsumer, "_watch", idle)


@pytest.mark.usefixtures("without_watchdog")
async def test_a_stale_authorization_is_re_read_before_an_inbound_frame(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    socket, _ = await open_socket(world.editor, world.map)
    await in_db(_remove)(world, world.editor, notify=False)
    await asyncio.sleep(0.25)

    await send(socket, _frame(world))

    await expect_close(socket, CloseCode.FORBIDDEN)
    assert await in_db(Operation.objects.count)() == 0


@pytest.mark.usefixtures("without_watchdog")
async def test_a_stale_authorization_is_re_read_before_an_outbound_broadcast(
    world: RealtimeWorld, timings: dict[str, int | float]
) -> None:
    timings["REVALIDATE_INTERVAL_SECONDS"] = 0.2
    removed, _ = await open_socket(world.viewer, world.map)
    writer, _ = await open_socket(world.editor, world.map)
    await in_db(_remove)(world, world.viewer, notify=False)
    await asyncio.sleep(0.25)

    await send(writer, _frame(world))
    await receive_type(writer, "op.ack")

    # The broadcast triggers the re-read; the removed viewer never sees it.
    await expect_close(removed, CloseCode.FORBIDDEN)
    await close(writer)


# ---------------------------------------------------------------- archive


async def test_archiving_closes_every_socket_of_the_map(world: RealtimeWorld) -> None:
    sockets = [(await open_socket(user, world.map))[0] for user in (world.owner, world.viewer)]

    await in_db(_archive)(world)

    for socket in sockets:
        await expect_close(socket, CloseCode.MAP_ARCHIVED)


async def test_an_operation_on_an_archived_map_closes_the_socket(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)
    await in_db(_archive)(world, notify=False)

    await send(socket, _frame(world))

    assert (await receive_type(socket, "op.reject"))["reason"] == "MAP_ARCHIVED"
    await expect_close(socket, CloseCode.MAP_ARCHIVED)


async def test_map_events_for_several_maps(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    def archive_all() -> None:
        with transaction.atomic():
            Map.objects.filter(pk=world.map.pk).update(archived_at=timezone.now())
            revocation.notify_maps([world.map.pk, uuid.uuid4()], RevocationReason.MAP_ARCHIVED)

    await in_db(archive_all)()

    await expect_close(socket, CloseCode.MAP_ARCHIVED)


# ---------------------------------------------------------------- account and session


async def test_a_deactivated_account_is_closed(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    def deactivate() -> None:
        with transaction.atomic():
            User.objects.filter(pk=world.editor.pk).update(is_active=False)
            revocation.notify_user(world.editor.pk, RevocationReason.ACCOUNT_DEACTIVATED)

    await in_db(deactivate)()

    await expect_close(socket, CloseCode.AUTHENTICATION_FAILED)


async def test_logout_closes_only_the_sockets_of_that_session(world: RealtimeWorld) -> None:
    # Another suite clears every receiver of the signal; connecting again is idempotent.
    django_apps.get_app_config("realtime").ready()
    issued = await in_db(create_session)(world.editor)
    ended, _ = await open_socket(world.editor, world.map, session_id=issued.session_id)
    other_tab, _ = await open_socket(world.editor, world.map)

    # The accounts service publishes sessions_revoked after commit.
    await in_db(end_session)(issued.refresh)

    await expect_close(ended, CloseCode.AUTHENTICATION_FAILED)
    await send(other_tab, {"type": "ping"})
    await receive_type(other_tab, "pong")
    await close(other_tab)


# ---------------------------------------------------------------- transactions


async def test_nothing_is_sent_for_a_change_that_rolls_back(world: RealtimeWorld) -> None:
    socket, _ = await open_socket(world.editor, world.map)

    def rolled_back() -> None:
        with transaction.atomic():
            Membership.objects.filter(user=world.editor).update(role=Role.VIEWER)
            revocation.notify_user(world.editor.pk, RevocationReason.MEMBERSHIP_CHANGED)
            transaction.set_rollback(True)

    await in_db(rolled_back)()

    await expect_silence(socket)
    await send(socket, _frame(world))
    await receive_type(socket, "op.ack")
    await close(socket)
