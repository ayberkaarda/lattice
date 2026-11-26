"""Map services: lifecycle, the map lock, limits and sibling positions."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from django.db import connection, transaction
from django.utils import timezone

from apps.maps import ordering, selectors, services
from apps.maps.errors import InvalidAnchor, MapArchived
from apps.maps.limits import LimitExceeded
from apps.maps.models import Link, Map, Node, NodeViewState
from apps.maps.tests.factories import add_node, root_of
from apps.workspaces.models import Membership, Role
from apps.workspaces.permissions import Action
from common.exceptions import DomainNotFound, DomainPermissionDenied

if TYPE_CHECKING:
    from pytest_django.fixtures import Settings

    from apps.maps.tests.conftest import MapWorld


def _limit(settings: Settings, **values: int) -> None:
    settings.LATTICE_LIMITS = {**settings.LATTICE_LIMITS, **values}


# ---------------------------------------------------------------- lifecycle


def test_create_map_with_its_root(maps_world: MapWorld) -> None:
    created = services.create_map(
        workspace_id=maps_world.workspace.pk, actor=maps_world.editor, title="Fresh"
    )

    root = root_of(created)
    assert (created.version, created.settings, created.settings_seqs) == (0, {}, {})
    assert created.created_by_id == maps_world.editor.pk
    assert (root.text, root.position, root.parent_id, root.version) == ("Fresh", "V", None, 1)
    assert root.created_seq == root.last_seq == 0


def test_root_text_is_cut_to_the_text_limit(maps_world: MapWorld, settings: Settings) -> None:
    _limit(settings, MAX_NODE_TEXT_LENGTH=3)

    created = services.create_map(
        workspace_id=maps_world.workspace.pk, actor=maps_world.owner, title="Roadmap"
    )

    assert root_of(created).text == "Roa"


def test_maps_per_workspace_limit(maps_world: MapWorld, settings: Settings) -> None:
    _limit(settings, MAX_MAPS_PER_WORKSPACE=2)  # plan and old (archived) already exist

    with pytest.raises(LimitExceeded) as info:
        services.create_map(
            workspace_id=maps_world.workspace.pk, actor=maps_world.owner, title="Third"
        )

    assert info.value.extra == {"limit": "MAX_MAPS_PER_WORKSPACE", "maximum": 2}
    assert Map.objects.filter(workspace=maps_world.workspace).count() == 2
    _limit(settings, MAX_MAPS_PER_WORKSPACE=3)
    services.create_map(workspace_id=maps_world.workspace.pk, actor=maps_world.owner, title="Ok")


def test_create_map_checks_the_role(maps_world: MapWorld) -> None:
    with pytest.raises(DomainPermissionDenied):
        services.create_map(
            workspace_id=maps_world.workspace.pk, actor=maps_world.viewer, title="No"
        )
    with pytest.raises(DomainNotFound):
        services.create_map(
            workspace_id=maps_world.workspace.pk, actor=maps_world.outsider, title="No"
        )
    with pytest.raises(DomainNotFound):
        services.create_map(workspace_id=maps_world.plan.pk, actor=maps_world.owner, title="No")


def test_rename_map(maps_world: MapWorld) -> None:
    before = maps_world.plan.updated_at

    renamed = services.rename_map(
        map_id=maps_world.plan.pk, actor=maps_world.editor, title="Renamed"
    )
    same = services.rename_map(map_id=maps_world.plan.pk, actor=maps_world.editor, title="Renamed")

    assert renamed.title == "Renamed"
    assert renamed.updated_at > before
    assert same.updated_at == renamed.updated_at
    # The root keeps its own text: it is shared content, changed by operations.
    assert root_of(maps_world.plan).text == "Launch plan"


def test_archived_maps_cannot_be_renamed(maps_world: MapWorld) -> None:
    with pytest.raises(MapArchived):
        services.rename_map(map_id=maps_world.old.pk, actor=maps_world.owner, title="X")


def test_archive_removes_view_state_and_is_idempotent(maps_world: MapWorld) -> None:
    for user in (maps_world.owner, maps_world.viewer):
        NodeViewState.objects.create(
            user=user, map=maps_world.plan, node=maps_world.child, collapsed=True
        )
    NodeViewState.objects.create(
        user=maps_world.owner, map=maps_world.old, node=maps_world.old_root
    )

    archived = services.archive_map(map_id=maps_world.plan.pk, actor=maps_world.owner)
    again = services.archive_map(map_id=maps_world.plan.pk, actor=maps_world.owner)

    assert archived.archived_at is not None
    assert again.archived_at == archived.archived_at
    assert list(NodeViewState.objects.values_list("map_id", flat=True)) == [maps_world.old.pk]


def test_unarchive(maps_world: MapWorld) -> None:
    restored = services.unarchive_map(map_id=maps_world.old.pk, actor=maps_world.owner)
    again = services.unarchive_map(map_id=maps_world.old.pk, actor=maps_world.owner)

    assert restored.archived_at is None
    assert again.updated_at == restored.updated_at


@pytest.mark.parametrize("role", ["editor", "viewer"])
def test_only_owners_archive(maps_world: MapWorld, role: str) -> None:
    actor = maps_world.actor(role)
    assert actor is not None
    with pytest.raises(DomainPermissionDenied):
        services.archive_map(map_id=maps_world.plan.pk, actor=actor)
    with pytest.raises(DomainPermissionDenied):
        services.unarchive_map(map_id=maps_world.old.pk, actor=actor)


# ---------------------------------------------------------------- lock


def test_lock_map_rechecks_the_current_role(maps_world: MapWorld) -> None:
    Membership.objects.filter(user=maps_world.editor).update(role=Role.VIEWER)

    with pytest.raises(DomainPermissionDenied), transaction.atomic():
        services.lock_map(
            map_id=maps_world.plan.pk, actor=maps_world.editor, action=Action.SUBMIT_OPS
        )


def test_lock_map_hides_maps_from_inactive_users_and_non_members(maps_world: MapWorld) -> None:
    type(maps_world.editor).objects.filter(pk=maps_world.editor.pk).update(is_active=False)

    for actor in (maps_world.editor, maps_world.outsider):
        with pytest.raises(DomainNotFound), transaction.atomic():
            services.lock_map(map_id=maps_world.plan.pk, actor=actor, action=Action.READ)
    with pytest.raises(DomainNotFound), transaction.atomic():
        services.lock_map(map_id=maps_world.root.pk, actor=maps_world.owner, action=Action.READ)


def test_lock_map_rejects_archived_maps_unless_allowed(maps_world: MapWorld) -> None:
    with transaction.atomic():
        with pytest.raises(MapArchived):
            services.lock_map(
                map_id=maps_world.old.pk, actor=maps_world.owner, action=Action.SUBMIT_OPS
            )
        locked = services.lock_map(
            map_id=maps_world.old.pk,
            actor=maps_world.owner,
            action=Action.READ,
            allow_archived=True,
        )
    assert (locked.map.pk, locked.role) == (maps_world.old.pk, Role.OWNER)


# ---------------------------------------------------------------- positions


def _children(parent: Node) -> list[str]:
    rows = Node.objects.filter(parent=parent, deleted_at__isnull=True).order_by("position")
    return list(rows.values_list("text", flat=True))


def test_place_node_first_and_after_an_anchor(maps_world: MapWorld) -> None:
    plan, root = maps_world.plan.pk, maps_world.root
    second = add_node(root, "second")

    first = services.place_node(map_id=plan, parent_id=root.pk, after_id=None)
    middle = services.place_node(map_id=plan, parent_id=root.pk, after_id=maps_world.child.pk)
    last = services.place_node(map_id=plan, parent_id=root.pk, after_id=second.pk)

    assert first.key < maps_world.child.position < middle.key < second.position < last.key
    assert first.rebalanced == middle.rebalanced == last.rebalanced == {}


def test_place_node_into_an_empty_parent(maps_world: MapWorld) -> None:
    placement = services.place_node(
        map_id=maps_world.plan.pk, parent_id=maps_world.grandchild.pk, after_id=None
    )

    assert placement.key == ordering.FIRST_KEY


def test_place_node_rejects_invalid_anchors(maps_world: MapWorld) -> None:
    plan, root = maps_world.plan.pk, maps_world.root
    gone = add_node(root, "gone")
    Node.objects.filter(pk=gone.pk).update(deleted_at=timezone.now(), deleted_by_seq=2)

    for anchor in (gone.pk, maps_world.grandchild.pk, maps_world.foreign_root.pk, root.pk):
        with pytest.raises(InvalidAnchor):
            services.place_node(map_id=plan, parent_id=root.pk, after_id=anchor)
    with pytest.raises(InvalidAnchor):
        services.place_node(
            map_id=plan,
            parent_id=root.pk,
            after_id=maps_world.child.pk,
            moving_id=maps_world.child.pk,
        )


def test_moving_within_a_parent_ignores_the_moved_node(maps_world: MapWorld) -> None:
    root = maps_world.root
    second = add_node(root, "second")

    placement = services.place_node(
        map_id=maps_world.plan.pk,
        parent_id=root.pk,
        after_id=second.pk,
        moving_id=maps_world.child.pk,
    )
    services.apply_positions(
        map_id=maps_world.plan.pk, parent_id=root.pk, positions={maps_world.child.pk: placement.key}
    )

    assert _children(root) == ["second", "Confidential child"]


def test_rebalance_rewrites_siblings_without_collisions(maps_world: MapWorld) -> None:
    parent = maps_world.grandchild
    low = add_node(parent, "low", position="A" * 63 + "1")
    high = add_node(parent, "high", position="A" * 63 + "2")
    # Holds a key the rebalance hands out, so a direct rewrite would collide.
    tail = add_node(parent, "tail", position=ordering.spread(4)[2])
    plan = maps_world.plan.pk

    placement = services.place_node(map_id=plan, parent_id=parent.pk, after_id=low.pk)

    assert set(placement.rebalanced) == {low.pk, high.pk, tail.pk}
    assert placement.rebalanced[high.pk] == tail.position
    services.apply_positions(map_id=plan, parent_id=parent.pk, positions=placement.rebalanced)
    add_node(parent, "new", position=placement.key)
    assert _children(parent) == ["low", "new", "high", "tail"]
    keys = [key for _, key in selectors.live_siblings(plan, parent.pk)]
    assert keys == ordering.spread(4)


def test_apply_positions_swaps_keys(maps_world: MapWorld) -> None:
    root = maps_world.root
    second = add_node(root, "second")
    plan = maps_world.plan.pk

    services.apply_positions(
        map_id=plan,
        parent_id=root.pk,
        positions={maps_world.child.pk: second.position, second.pk: maps_world.child.position},
    )

    assert _children(root) == ["second", "Confidential child"]
    services.apply_positions(map_id=plan, parent_id=root.pk, positions={})
    assert _children(root) == ["second", "Confidential child"]


def test_placement_reads_only_the_neighbours(
    maps_world: MapWorld, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = maps_world.root
    siblings = [add_node(root, f"s{index}") for index in range(40)]
    plan = maps_world.plan.pk

    def whole_list(*_: object, **__: object) -> list[tuple[object, str]]:
        msg = "placement must not read the whole sibling list"
        raise AssertionError(msg)

    monkeypatch.setattr(selectors, "live_siblings", whole_list)
    middle = services.place_node(map_id=plan, parent_id=root.pk, after_id=siblings[19].pk)
    first = services.place_node(map_id=plan, parent_id=root.pk, after_id=None)
    last = services.place_node(map_id=plan, parent_id=root.pk, after_id=siblings[-1].pk)
    moved = services.place_node(
        map_id=plan, parent_id=root.pk, after_id=siblings[19].pk, moving_id=siblings[20].pk
    )

    assert siblings[19].position < middle.key < siblings[20].position
    assert first.key < maps_world.child.position
    assert last.key > siblings[-1].position
    assert siblings[19].position < moved.key < siblings[21].position
    assert middle.rebalanced == first.rebalanced == last.rebalanced == moved.rebalanced == {}


class _RowCounter:
    """Count rows returned to Python by SELECT statements (execute wrapper)."""

    def __init__(self) -> None:
        self.rows = 0

    def __call__(
        self,
        execute: Any,  # noqa: ANN401
        sql: str,
        params: Any,  # noqa: ANN401
        many: bool,  # noqa: FBT001
        context: dict[str, Any],
    ) -> Any:  # noqa: ANN401
        result = execute(sql, params, many, context)
        if sql.lstrip().upper().startswith("SELECT"):
            self.rows += max(context["cursor"].rowcount, 0)
        return result


def test_a_single_move_does_not_materialise_the_sibling_list(maps_world: MapWorld) -> None:
    root = maps_world.root
    siblings = [add_node(root, f"s{index}") for index in range(300)]
    plan = maps_world.plan.pk
    counter = _RowCounter()

    with connection.execute_wrapper(counter):
        placement = services.place_node(
            map_id=plan, parent_id=root.pk, after_id=siblings[100].pk, moving_id=siblings[250].pk
        )
        services.apply_positions(
            map_id=plan, parent_id=root.pk, positions={siblings[250].pk: placement.key}
        )

    assert counter.rows <= 4
    order = [key for key, _ in selectors.live_siblings(plan, root.pk)]
    assert order.index(siblings[250].pk) == order.index(siblings[100].pk) + 1


def test_restoring_links_by_marker_uses_an_index(maps_world: MapWorld) -> None:
    now = timezone.now()
    nodes = [add_node(maps_world.grandchild, f"n{index}") for index in range(60)]
    Link.objects.bulk_create(
        Link(
            map=maps_world.plan,
            source=nodes[index],
            target=nodes[index + 1],
            deleted_at=now,
            deleted_by_seq=index + 1,
            last_seq=index + 1,
        )
        for index in range(59)
    )
    query = Link.objects.filter(map_id=maps_world.plan.pk, deleted_by_seq=7)
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE maps_link")
        cursor.execute("SET LOCAL enable_seqscan = off")
        plan = query.explain()

    assert "maps_link_deleted_by" in plan
