"""Lock order, revocation and bounded waits, with real concurrent transactions.

Global lock order: workspace -> invitation -> membership -> map -> map
content. Map writers and authorized readers hold a shared lock on the
actor's membership row before the map lock, so a removal or role change
waits for them (and they for it) instead of interleaving.
"""

from __future__ import annotations

import threading
from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, transaction
from django.utils import timezone

from apps.accounts.tests.factories import UserFactory
from apps.maps import selectors, services
from apps.maps.models import Map, Node, NodeViewState
from apps.maps.tests.concurrency import Worker, wait_for, wait_until_blocked
from apps.maps.tests.factories import add_node, root_of
from apps.maps.tests.helpers import map_url, maps_url, view_state_node_url
from apps.workspaces import services as workspace_services
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.permissions import Action
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory
from apps.workspaces.tests.helpers import auth, workspace_url
from common.exceptions import DomainNotFound

if TYPE_CHECKING:
    import uuid
    from collections.abc import Callable

    from pytest_django.fixtures import Settings
    from rest_framework.test import APIClient

    from apps.accounts.models import User

pytestmark = pytest.mark.django_db(transaction=True)

LOCK_NOT_AVAILABLE = "55P03"


class Tenant:
    """A committed workspace with an owner, an editor and one map with a child."""

    def __init__(self) -> None:
        self.owner: User = UserFactory.create()
        self.workspace: Workspace = WorkspaceFactory.create(owner=self.owner)
        self.editor: User = MembershipFactory.create(
            workspace=self.workspace, role=Role.EDITOR
        ).user
        self.plan: Map = services.create_map(
            workspace_id=self.workspace.pk, actor=self.owner, title="Plan"
        )
        self.root: Node = root_of(self.plan)
        self.child: Node = add_node(self.root, "child")


def _sqlstate(error: BaseException | None) -> str | None:
    return getattr(getattr(error, "__cause__", None), "sqlstate", None)


def _revoke(membership_id: uuid.UUID, *, late_node_of: Node | None = None) -> Callable[[], None]:
    """Delete a membership (and add a node) in one transaction with a short lock wait."""

    def run() -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute("SET LOCAL lock_timeout = '300ms'")
            cursor.execute("DELETE FROM workspaces_membership WHERE id = %s", [membership_id])
            if late_node_of is not None:
                add_node(late_node_of, "written after the removal")

    return run


# ---------------------------------------------------------------- workspace deletion


@pytest.mark.parametrize("change", ["update a node", "create a node"])
def test_workspace_deletion_waits_for_a_map_writer(change: str) -> None:
    tenant = Tenant()
    locked, go = threading.Event(), threading.Event()

    def write() -> None:
        with transaction.atomic():
            services.lock_map(map_id=tenant.plan.pk, actor=tenant.editor, action=Action.SUBMIT_OPS)
            locked.set()
            wait_for(go)
            if change == "update a node":
                Node.objects.filter(pk=tenant.child.pk).update(text="edited")
            else:
                add_node(tenant.root, "late")

    writer = Worker(write).start()
    wait_for(locked)
    deleter = Worker(
        lambda: workspace_services.delete_workspace(
            workspace_id=tenant.workspace.pk, actor=tenant.owner
        )
    ).start()
    assert deleter.pid is not None
    wait_until_blocked(deleter.pid)
    go.set()
    writer.join()
    deleter.join()

    assert writer.error is None, writer.error
    assert deleter.error is None, deleter.error
    assert not Workspace.objects.filter(pk=tenant.workspace.pk).exists()
    assert not Node.objects.filter(map_id=tenant.plan.pk).exists()


def _hold(statement: str, *params: uuid.UUID) -> tuple[Worker, threading.Event]:
    """Hold a row lock in another transaction until the returned event is set."""
    held, release = threading.Event(), threading.Event()

    def run() -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(statement, list(params))
            held.set()
            release.wait(5)

    worker = Worker(run).start()
    wait_for(held)
    return worker, release


def _busy(settings: Settings) -> None:
    settings.LATTICE_OPERATION_LOCK_TIMEOUT_MS = 200


def test_workspace_deletion_gives_up_with_busy(api_client: APIClient, settings: Settings) -> None:
    _busy(settings)
    tenant = Tenant()
    holder, release = _hold("SELECT 1 FROM maps_map WHERE id = %s FOR UPDATE", tenant.plan.pk)

    response = api_client.delete(workspace_url(str(tenant.workspace.slug)), **auth(tenant.owner))
    release.set()
    holder.join()

    assert response.status_code == 503, response.content
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    assert Workspace.objects.filter(pk=tenant.workspace.pk).exists()
    assert Node.objects.filter(map_id=tenant.plan.pk).count() == 2


# ---------------------------------------------------------------- revocation


def test_revocation_waits_for_an_authorized_writer(monkeypatch: pytest.MonkeyPatch) -> None:
    tenant = Tenant()
    membership = Membership.objects.get(workspace=tenant.workspace, user=tenant.editor)
    authorized, go = threading.Event(), threading.Event()
    save = Map.save

    def paused_save(self: Map, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        authorized.set()
        wait_for(go)
        save(self, *args, **kwargs)

    monkeypatch.setattr(Map, "save", paused_save)
    writer = Worker(
        lambda: services.rename_map(map_id=tenant.plan.pk, actor=tenant.editor, title="Renamed")
    ).start()
    wait_for(authorized)

    revoker = Worker(_revoke(membership.pk)).start().join()
    go.set()
    writer.join()

    assert writer.error is None, writer.error
    assert _sqlstate(revoker.error) == LOCK_NOT_AVAILABLE
    assert Membership.objects.filter(pk=membership.pk).exists()
    assert Map.objects.get(pk=tenant.plan.pk).title == "Renamed"


def test_snapshot_never_shows_content_written_after_revocation(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = Tenant()
    membership = Membership.objects.get(workspace=tenant.workspace, user=tenant.editor)
    revokers: list[Worker] = []
    snapshot = selectors.snapshot

    def revoke_then_snapshot(map_id: Any) -> selectors.Snapshot:  # noqa: ANN401
        revokers.append(Worker(_revoke(membership.pk, late_node_of=tenant.root)).start().join())
        return snapshot(map_id)

    monkeypatch.setattr(selectors, "snapshot", revoke_then_snapshot)

    response = api_client.get(map_url(tenant.plan.pk, "snapshot/"), **auth(tenant.editor))

    assert response.status_code == 200, response.content
    texts = [node["text"] for node in response.json()["nodes"]]
    assert "written after the removal" not in texts
    assert _sqlstate(revokers[0].error) == LOCK_NOT_AVAILABLE
    assert Membership.objects.filter(pk=membership.pk).exists()


def test_a_removed_member_cannot_load_the_snapshot() -> None:
    tenant = Tenant()
    workspace_services.remove_member(
        workspace_id=tenant.workspace.pk, actor=tenant.owner, user_id=tenant.editor.pk
    )

    reader = selectors.authorized_read(tenant.plan.pk, tenant.editor, Action.READ)
    with pytest.raises(DomainNotFound), reader:
        pass


# ---------------------------------------------------------------- bounded waits


MAP_LOCK = "SELECT 1 FROM maps_map WHERE id = %s FOR UPDATE"
WORKSPACE_LOCK = "SELECT 1 FROM workspaces_workspace WHERE id = %s FOR UPDATE"


@pytest.mark.parametrize(
    "request_kind",
    ["rename", "archive", "unarchive", "collapse", "clear", "create", "duplicate", "snapshot"],
)
def test_map_writers_give_up_with_busy(
    api_client: APIClient, settings: Settings, request_kind: str
) -> None:
    _busy(settings)
    tenant = Tenant()
    credentials = auth(tenant.owner)
    plan = tenant.plan.pk
    if request_kind in {"create", "duplicate"}:
        holder, release = _hold(WORKSPACE_LOCK, tenant.workspace.pk)
    elif request_kind == "snapshot":
        holder, release = _hold(
            "SELECT 1 FROM workspaces_membership WHERE workspace_id = %s AND user_id = %s "
            "FOR UPDATE",
            tenant.workspace.pk,
            tenant.owner.pk,
        )
    else:
        holder, release = _hold(MAP_LOCK, plan)
    calls: dict[str, Callable[[], Any]] = {
        "rename": lambda: api_client.patch(map_url(plan), {"title": "X"}, **credentials),
        "archive": lambda: api_client.post(map_url(plan, "archive/"), **credentials),
        "unarchive": lambda: api_client.post(map_url(plan, "unarchive/"), **credentials),
        "collapse": lambda: api_client.put(
            view_state_node_url(plan, tenant.child.pk), {"collapsed": True}, **credentials
        ),
        "clear": lambda: api_client.delete(
            view_state_node_url(plan, tenant.child.pk), **credentials
        ),
        "create": lambda: api_client.post(
            maps_url(str(tenant.workspace.slug)), {"title": "New"}, **credentials
        ),
        "duplicate": lambda: api_client.post(map_url(plan, "duplicate/"), {}, **credentials),
        "snapshot": lambda: api_client.get(map_url(plan, "snapshot/"), **credentials),
    }

    response = calls[request_kind]()
    release.set()
    holder.join()

    assert response.status_code == 503, response.content
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"
    assert Map.objects.get(pk=plan).title == "Plan"
    assert Map.objects.filter(workspace=tenant.workspace).count() == 1


# ---------------------------------------------------------------- reads after revocation


def _revoke_then(change: Callable[[], None], membership_id: uuid.UUID) -> Callable[[], None]:
    """Delete a membership and make ``change`` in one transaction (short lock wait)."""

    def run() -> None:
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute("SET LOCAL lock_timeout = '300ms'")
            cursor.execute("DELETE FROM workspaces_membership WHERE id = %s", [membership_id])
            change()

    return run


def test_map_list_never_shows_maps_created_after_revocation(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = Tenant()
    membership = Membership.objects.get(workspace=tenant.workspace, user=tenant.editor)
    revokers: list[Worker] = []
    original = selectors.maps_of_workspace

    def secret_map() -> None:
        services.create_map(workspace_id=tenant.workspace.pk, actor=tenant.owner, title="Secret")

    def revoke_then_list(workspace_id: uuid.UUID) -> Any:  # noqa: ANN401
        revokers.append(Worker(_revoke_then(secret_map, membership.pk)).start().join())
        return original(workspace_id)

    monkeypatch.setattr(selectors, "maps_of_workspace", revoke_then_list)

    response = api_client.get(maps_url(str(tenant.workspace.slug)), **auth(tenant.editor))

    assert response.status_code == 200, response.content
    assert [item["title"] for item in response.json()["results"]] == ["Plan"]
    assert _sqlstate(revokers[0].error) == LOCK_NOT_AVAILABLE
    assert not Map.objects.filter(title="Secret").exists()


def test_view_state_never_reflects_changes_after_revocation(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = Tenant()
    membership = Membership.objects.get(workspace=tenant.workspace, user=tenant.editor)
    NodeViewState.objects.create(
        user=tenant.editor, map=tenant.plan, node=tenant.child, collapsed=True
    )
    Node.objects.filter(pk=tenant.child.pk).update(deleted_at=timezone.now(), deleted_by_seq=1)
    revokers: list[Worker] = []
    original = selectors.collapsed_node_ids

    def restore_child() -> None:
        Node.objects.filter(pk=tenant.child.pk).update(deleted_at=None, deleted_by_seq=None)

    def revoke_then_read(map_id: uuid.UUID, user: User) -> list[uuid.UUID]:
        revokers.append(Worker(_revoke_then(restore_child, membership.pk)).start().join())
        return original(map_id, user)

    monkeypatch.setattr(selectors, "collapsed_node_ids", revoke_then_read)

    response = api_client.get(map_url(tenant.plan.pk, "view-state/"), **auth(tenant.editor))

    assert response.status_code == 200, response.content
    assert response.json() == {"collapsed": []}
    assert _sqlstate(revokers[0].error) == LOCK_NOT_AVAILABLE


def test_map_detail_never_shows_a_title_written_after_revocation(
    api_client: APIClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = Tenant()
    membership = Membership.objects.get(workspace=tenant.workspace, user=tenant.editor)
    revokers: list[Worker] = []
    original = selectors.with_counts

    def retitle() -> None:
        Map.objects.filter(pk=tenant.plan.pk).update(title="Secret")

    def revoke_then_count(maps: Any) -> Any:  # noqa: ANN401
        if not revokers:
            revokers.append(Worker(_revoke_then(retitle, membership.pk)).start().join())
        return original(maps)

    monkeypatch.setattr(selectors, "with_counts", revoke_then_count)

    response = api_client.get(map_url(tenant.plan.pk), **auth(tenant.editor))

    assert response.status_code in {200, 404}, response.content
    assert "Secret" not in response.content.decode()


# ---------------------------------------------------------------- duplicate lock order


def test_duplicate_inside_a_transaction_does_not_deadlock_with_deletion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = Tenant()
    paused, go = threading.Event(), threading.Event()
    original = services.create_map_from_content

    def paused_create(**kwargs: Any) -> Map:  # noqa: ANN401
        paused.set()
        wait_for(go)
        return original(**kwargs)

    monkeypatch.setattr(services, "create_map_from_content", paused_create)

    def duplicate_in_outer_transaction() -> None:
        with transaction.atomic():
            services.duplicate_map(map_id=tenant.plan.pk, actor=tenant.editor)

    duplicator = Worker(duplicate_in_outer_transaction).start()
    wait_for(paused)
    deleter = Worker(
        lambda: workspace_services.delete_workspace(
            workspace_id=tenant.workspace.pk, actor=tenant.owner
        )
    ).start()
    assert deleter.pid is not None
    wait_until_blocked(deleter.pid)
    go.set()
    duplicator.join()
    deleter.join()

    assert duplicator.error is None, duplicator.error
    assert deleter.error is None, deleter.error
    assert not Workspace.objects.filter(pk=tenant.workspace.pk).exists()


def test_opposing_cross_workspace_duplicates_both_commit(monkeypatch: pytest.MonkeyPatch) -> None:
    first, second = Tenant(), Tenant()
    MembershipFactory.create(workspace=second.workspace, user=first.editor, role=Role.EDITOR)
    MembershipFactory.create(workspace=first.workspace, user=second.editor, role=Role.EDITOR)
    arrived = threading.Barrier(2, timeout=10)
    original = services._lock_workspace_for_new_map  # noqa: SLF001 - pause point

    def lock_then_meet(workspace_id: uuid.UUID, actor: User) -> Workspace:
        locked = original(workspace_id, actor)
        arrived.wait()  # both hold their destination workspace before any further lock
        return locked

    monkeypatch.setattr(services, "_lock_workspace_for_new_map", lock_then_meet)
    workers = [
        Worker(
            lambda: services.duplicate_map(
                map_id=first.plan.pk, actor=first.editor, workspace_id=second.workspace.pk
            )
        ).start(),
        Worker(
            lambda: services.duplicate_map(
                map_id=second.plan.pk, actor=second.editor, workspace_id=first.workspace.pk
            )
        ).start(),
    ]
    for worker in workers:
        worker.join()

    assert [worker.error for worker in workers] == [None, None]
    assert Map.objects.filter(workspace=first.workspace).count() == 2
    assert Map.objects.filter(workspace=second.workspace).count() == 2
