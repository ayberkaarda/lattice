"""Reads of the operation log: canonical form, catch-up, history, undo/redo targets."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Final

from django.db.models import Exists, OuterRef

from apps.operations.models import Operation
from apps.operations.schemas import format_timestamp

if TYPE_CHECKING:
    import uuid

    from django.db.models import QuerySet

    from apps.accounts.models import User

#: Undo looks at the actor's last 100 normal and redo operations (specification 4.5).
UNDO_DEPTH: Final = 100
#: Catch-up serves at most this many operations; further behind is STALE_MAP.
CATCH_UP_LIMIT: Final = 2000

CANONICAL_FIELDS: Final = (
    "seq",
    "actor_id",
    "client_id",
    "client_seq",
    "undo_of_seq",
    "redo_of_seq",
    "kind",
    "payload",
    "result",
    "created_at",
)


def canonical(row: Operation | dict[str, Any]) -> dict[str, Any]:
    """Return the JSON form of a stored operation (``CanonicalOperation``)."""
    values = (
        row if isinstance(row, dict) else {name: getattr(row, name) for name in CANONICAL_FIELDS}
    )
    client_id = values["client_id"]
    return {
        "seq": values["seq"],
        "actor_id": str(values["actor_id"]),
        "client_id": None if client_id is None else str(client_id),
        "client_seq": values["client_seq"],
        "undo_of_seq": values["undo_of_seq"],
        "redo_of_seq": values["redo_of_seq"],
        "kind": values["kind"],
        "payload": values["payload"],
        "result": values["result"],
        "created_at": format_timestamp(values["created_at"]),
    }


def submission(
    map_id: uuid.UUID, actor: User, client_id: uuid.UUID, client_seq: int
) -> Operation | None:
    """Return the operation an earlier request with this submission identity created."""
    return Operation.objects.filter(
        map_id=map_id, actor=actor, client_id=client_id, client_seq=client_seq
    ).first()


def operations_since(map_id: uuid.UUID, since: int, limit: int) -> list[dict[str, Any]]:
    """Operations with ``seq > since`` in ascending order (catch-up)."""
    rows = (
        Operation.objects.filter(map_id=map_id, seq__gt=since)
        .order_by("seq")
        .values(*CANONICAL_FIELDS)[:limit]
    )
    return [canonical(row) for row in rows]


def operations_before(map_id: uuid.UUID, before: int, limit: int) -> list[dict[str, Any]]:
    """Operations with ``seq < before``, newest first (history)."""
    rows = (
        Operation.objects.filter(map_id=map_id, seq__lt=before)
        .order_by("-seq")
        .values(*CANONICAL_FIELDS)[:limit]
    )
    return [canonical(row) for row in rows]


def _of_actor(map_id: uuid.UUID, actor: User) -> QuerySet[Operation]:
    return Operation.objects.filter(map_id=map_id, actor=actor)


def undo_target(map_id: uuid.UUID, actor: User) -> Operation | None:
    """Return the actor's latest normal or redo operation that has not been undone.

    Only the actor's last :data:`UNDO_DEPTH` normal and redo operations are
    eligible, whether or not they were undone; older ones never are. Call
    under the map lock.
    """
    window = list(
        _of_actor(map_id, actor)
        .filter(undo_of_seq__isnull=True)
        .order_by("-seq")
        .values_list("seq", flat=True)[:UNDO_DEPTH]
    )
    if not window:
        return None
    undone = set(
        Operation.objects.filter(map_id=map_id, undo_of_seq__in=window).values_list(
            "undo_of_seq", flat=True
        )
    )
    target = next((seq for seq in window if seq not in undone), None)
    if target is None:
        return None
    return Operation.objects.get(map_id=map_id, seq=target)


def redo_target(map_id: uuid.UUID, actor: User) -> Operation | None:
    """Return the actor's latest undo not redone and issued after their last normal operation.

    A new normal operation by the actor therefore clears the redo chain.
    Call under the map lock.
    """
    last_normal = (
        _of_actor(map_id, actor)
        .filter(undo_of_seq__isnull=True, redo_of_seq__isnull=True)
        .order_by("-seq")
        .values_list("seq", flat=True)
        .first()
    )
    redone = Operation.objects.filter(map_id=OuterRef("map_id"), redo_of_seq=OuterRef("seq"))
    undos = _of_actor(map_id, actor).filter(undo_of_seq__isnull=False).filter(~Exists(redone))
    if last_normal is not None:
        undos = undos.filter(seq__gt=last_normal)
    return undos.order_by("-seq").first()
