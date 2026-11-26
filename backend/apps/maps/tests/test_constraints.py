"""Every database invariant of maps, violated directly below the service layer.

Rows are written with the ORM or raw SQL, never through services, and the
deferred constraints are forced with ``SET CONSTRAINTS ALL IMMEDIATE``, so
each test shows that PostgreSQL itself rejects the state.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from django.db import DataError, IntegrityError, connection, transaction
from django.utils import timezone

from apps.maps.models import Link, Map, Node, NodeViewState
from apps.maps.tests.factories import add_link, add_node

if TYPE_CHECKING:
    import uuid
    from collections.abc import Callable

    from apps.maps.tests.conftest import MapWorld

FOREIGN_KEY = "23503"
UNIQUE = "23505"
CHECK = "23514"


def _force_deferred() -> None:
    with connection.cursor() as cursor:
        cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")


def _attempt(write: Callable[[], Any]) -> None:
    with transaction.atomic():
        write()
        _force_deferred()


def _rejected(write: Callable[[], Any], *, sqlstate: str, constraint: str) -> None:
    with pytest.raises(IntegrityError) as info:
        _attempt(write)
    cause: Any = info.value.__cause__
    assert cause.sqlstate == sqlstate
    assert cause.diag.constraint_name == constraint


def _sql(statement: str, *params: uuid.UUID) -> Callable[[], None]:
    def run() -> None:
        with connection.cursor() as cursor:
            cursor.execute(statement, list(params))

    return run


# ---------------------------------------------------------------- same map


def test_parent_must_be_in_the_same_map(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Node.objects.create(
            map=maps_world.plan, parent=maps_world.foreign_root, position="a"
        ),
        sqlstate=FOREIGN_KEY,
        constraint="maps_node_parent_same_map",
    )


def test_reparenting_into_another_map_is_rejected(maps_world: MapWorld) -> None:
    _rejected(
        _sql(
            "UPDATE maps_node SET parent_id = %s WHERE id = %s",
            maps_world.foreign_root.pk,
            maps_world.child.pk,
        ),
        sqlstate=FOREIGN_KEY,
        constraint="maps_node_parent_same_map",
    )


@pytest.mark.parametrize(
    ("end", "constraint"),
    [("source", "maps_link_source_same_map"), ("target", "maps_link_target_same_map")],
)
def test_link_endpoints_must_be_in_the_same_map(
    maps_world: MapWorld, end: str, constraint: str
) -> None:
    ends = {"source": maps_world.root, "target": maps_world.child}
    ends[end] = maps_world.foreign_root
    _rejected(
        lambda: Link.objects.create(map=maps_world.plan, **ends),
        sqlstate=FOREIGN_KEY,
        constraint=constraint,
    )


def test_view_state_node_must_be_in_the_same_map(maps_world: MapWorld) -> None:
    _rejected(
        lambda: NodeViewState.objects.create(
            user=maps_world.owner, map=maps_world.plan, node=maps_world.foreign_root
        ),
        sqlstate=FOREIGN_KEY,
        constraint="maps_view_state_node_same_map",
    )


def test_nodes_cannot_move_to_another_map(maps_world: MapWorld) -> None:
    _rejected(
        _sql(
            "UPDATE maps_node SET map_id = %s WHERE id = %s",
            maps_world.foreign.pk,
            maps_world.grandchild.pk,
        ),
        sqlstate=CHECK,
        constraint="maps_node_root_immutable",
    )


# ---------------------------------------------------------------- root


def test_a_map_has_at_most_one_root(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Node.objects.create(map=maps_world.plan, parent=None, position="a"),
        sqlstate=UNIQUE,
        constraint="maps_node_one_root",
    )


def test_a_map_cannot_be_committed_without_a_root(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Map.objects.create(
            workspace=maps_world.workspace, title="Rootless", created_by=maps_world.owner
        ),
        sqlstate=CHECK,
        constraint="maps_map_has_root",
    )


def test_the_root_cannot_be_hard_deleted(maps_world: MapWorld) -> None:
    def delete_tree() -> None:
        Link.objects.filter(map=maps_world.plan).delete()
        Node.objects.filter(map=maps_world.plan).delete()

    _rejected(delete_tree, sqlstate=CHECK, constraint="maps_map_has_root")


def test_the_root_cannot_be_reparented(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Node.objects.filter(pk=maps_world.root.pk).update(parent=maps_world.child),
        sqlstate=CHECK,
        constraint="maps_node_root_immutable",
    )


def test_a_child_cannot_become_the_root(maps_world: MapWorld) -> None:
    def promote() -> None:
        # Even with the old root out of the way first, the change is rejected.
        Node.objects.filter(pk=maps_world.child.pk).update(parent=None)

    _rejected(promote, sqlstate=CHECK, constraint="maps_node_root_immutable")


def test_the_root_cannot_be_soft_deleted(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Node.objects.filter(pk=maps_world.root.pk).update(
            deleted_at=timezone.now(), deleted_by_seq=1
        ),
        sqlstate=CHECK,
        constraint="maps_node_root_live",
    )


def test_root_text_and_position_may_change(maps_world: MapWorld) -> None:
    Node.objects.filter(pk=maps_world.root.pk).update(text="Renamed", position="a")
    _force_deferred()

    assert Node.objects.get(pk=maps_world.root.pk).text == "Renamed"


# ---------------------------------------------------------------- sibling order


def test_live_siblings_cannot_share_a_position(maps_world: MapWorld) -> None:
    _rejected(
        lambda: add_node(maps_world.root, position=maps_world.child.position),
        sqlstate=UNIQUE,
        constraint="maps_node_live_position_unique",
    )


def test_a_deleted_sibling_frees_its_position(maps_world: MapWorld) -> None:
    Node.objects.filter(pk=maps_world.grandchild.pk).update(
        deleted_at=timezone.now(), deleted_by_seq=1
    )
    again = add_node(maps_world.child, position=maps_world.grandchild.position)
    _force_deferred()

    assert again.position == maps_world.grandchild.position
    # Restoring the old row while the new one holds the key is rejected.
    _rejected(
        lambda: Node.objects.filter(pk=maps_world.grandchild.pk).update(
            deleted_at=None, deleted_by_seq=None
        ),
        sqlstate=UNIQUE,
        constraint="maps_node_live_position_unique",
    )


def test_same_position_under_different_parents_is_allowed(maps_world: MapWorld) -> None:
    add_node(maps_world.grandchild, position=maps_world.child.position)
    _force_deferred()


@pytest.mark.parametrize("position", ["V0", "", "a-b", "é", "z" * 65])
def test_positions_must_be_canonical_keys(maps_world: MapWorld, position: str) -> None:
    constraint = "maps_node_position_canonical"
    with pytest.raises((IntegrityError, DataError)) as info:
        _attempt(lambda: add_node(maps_world.child, position=position))
    cause: Any = info.value.__cause__
    if len(position) > 64:
        assert cause.sqlstate == "22001"  # varchar(64): string_data_right_truncation
    else:
        assert cause.diag.constraint_name == constraint


@pytest.mark.django_db
def test_positions_compare_byte_wise() -> None:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT collation_name FROM information_schema.columns "
            "WHERE table_name = 'maps_node' AND column_name = 'position'"
        )
        row = cursor.fetchone()
    assert row == ("C",)


# ---------------------------------------------------------------- links


def test_live_link_pair_is_unique(maps_world: MapWorld) -> None:
    _rejected(
        lambda: add_link(maps_world.root, maps_world.grandchild),
        sqlstate=UNIQUE,
        constraint="maps_link_live_pair_unique",
    )


def test_a_pair_can_be_linked_again_after_deletion(maps_world: MapWorld) -> None:
    Link.objects.filter(pk=maps_world.link.pk).update(deleted_at=timezone.now(), deleted_by_seq=3)
    again = add_link(maps_world.root, maps_world.grandchild)
    _force_deferred()

    assert Link.objects.filter(map=maps_world.plan).count() == 2
    assert again.deleted_at is None


def test_the_reverse_pair_is_a_different_link(maps_world: MapWorld) -> None:
    add_link(maps_world.grandchild, maps_world.root)
    _force_deferred()


def test_a_link_cannot_point_at_its_source(maps_world: MapWorld) -> None:
    _rejected(
        lambda: add_link(maps_world.child, maps_world.child),
        sqlstate=CHECK,
        constraint="maps_link_not_self",
    )


# ---------------------------------------------------------------- columns


@pytest.mark.parametrize(
    ("changes", "constraint"),
    [
        ({"deleted_at": timezone.now()}, "maps_node_deleted_pair"),
        ({"deleted_by_seq": 4}, "maps_node_deleted_pair"),
        ({"deleted_at": timezone.now(), "deleted_by_seq": 0}, "maps_node_deleted_pair"),
        ({"version": 0}, "maps_node_stamps_valid"),
        ({"text_seq": 5, "last_seq": 4}, "maps_node_stamps_valid"),
        ({"struct_seq": -1}, "maps_node_stamps_valid"),
        ({"style": {"color": None}}, "maps_node_style_object"),
        ({"style": ["red"]}, "maps_node_style_object"),
        ({"style_seqs": "x"}, "maps_node_style_seqs_object"),
    ],
)
def test_node_column_checks(
    maps_world: MapWorld, changes: dict[str, object], constraint: str
) -> None:
    _rejected(
        lambda: Node.objects.filter(pk=maps_world.child.pk).update(**changes),
        sqlstate=CHECK,
        constraint=constraint,
    )


def test_a_node_cannot_be_its_own_parent(maps_world: MapWorld) -> None:
    _rejected(
        lambda: Node.objects.filter(pk=maps_world.child.pk).update(parent=maps_world.child),
        sqlstate=CHECK,
        constraint="maps_node_not_own_parent",
    )


@pytest.mark.parametrize(
    ("changes", "constraint"),
    [
        ({"deleted_at": timezone.now()}, "maps_link_deleted_pair"),
        ({"version": 0}, "maps_link_stamps_valid"),
        ({"label_seq": 9, "last_seq": 8}, "maps_link_stamps_valid"),
    ],
)
def test_link_column_checks(
    maps_world: MapWorld, changes: dict[str, object], constraint: str
) -> None:
    _rejected(
        lambda: Link.objects.filter(pk=maps_world.link.pk).update(**changes),
        sqlstate=CHECK,
        constraint=constraint,
    )


@pytest.mark.parametrize(
    ("changes", "constraint"),
    [
        ({"title": "   "}, "maps_map_title_not_blank"),
        ({"version": -1}, "maps_map_version_non_negative"),
        ({"settings": {"layout": None}}, "maps_map_settings_object"),
        ({"settings": 3}, "maps_map_settings_object"),
        ({"settings_seqs": []}, "maps_map_settings_seqs_object"),
    ],
)
def test_map_column_checks(
    maps_world: MapWorld, changes: dict[str, object], constraint: str
) -> None:
    _rejected(
        lambda: Map.objects.filter(pk=maps_world.plan.pk).update(**changes),
        sqlstate=CHECK,
        constraint=constraint,
    )


def test_view_state_is_unique_per_user_and_node(maps_world: MapWorld) -> None:
    NodeViewState.objects.create(user=maps_world.owner, map=maps_world.plan, node=maps_world.child)

    _rejected(
        lambda: NodeViewState.objects.create(
            user=maps_world.owner, map=maps_world.plan, node=maps_world.child
        ),
        sqlstate=UNIQUE,
        constraint="maps_view_state_user_node",
    )


def test_valid_rows_pass_every_check(maps_world: MapWorld) -> None:
    Node.objects.filter(pk=maps_world.child.pk).update(
        style={"color": "#112233"},
        style_seqs={"color": 4},
        text_seq=3,
        struct_seq=2,
        last_seq=4,
        version=5,
    )
    Map.objects.filter(pk=maps_world.plan.pk).update(
        settings={"layout": "radial"}, settings_seqs={"layout": 4}, version=4
    )
    _force_deferred()


def test_string_forms_carry_ids_not_content(maps_world: MapWorld) -> None:
    view = NodeViewState(user=maps_world.owner, map=maps_world.plan, node=maps_world.child)

    for row in (maps_world.plan, maps_world.child, maps_world.link, view):
        text = str(row)
        assert str(maps_world.plan.pk) in text or str(maps_world.owner.pk) in text
        assert maps_world.plan.title not in text
        assert maps_world.child.text not in text
