"""Helpers for the operation engine tests: submissions, undo/redo and content views."""

from __future__ import annotations

import itertools
import uuid
from typing import TYPE_CHECKING, Any

from apps.maps.models import Link, Map, Node
from apps.operations import services
from apps.operations.models import Operation
from apps.operations.schemas import OPERATION_ADAPTER, SUBMISSION_ADAPTER, UndoRedoRequest

if TYPE_CHECKING:
    from apps.accounts.models import User

CLIENT = uuid.UUID("0190a0b0-0000-7000-8000-000000000001")
_counter = itertools.count(1)


def next_client_seq() -> int:
    """Return a fresh client sequence number (unique per test process)."""
    return next(_counter)


def submission(kind: str, payload: dict[str, Any], **identity: Any) -> Any:  # noqa: ANN401
    """Build a validated submission (fresh identity unless given)."""
    document = {
        "client_id": str(identity.get("client_id", CLIENT)),
        "client_seq": identity.get("client_seq", next_client_seq()),
        "kind": kind,
        "payload": payload,
    }
    return SUBMISSION_ADAPTER.validate_python(document)


def submit(
    target: Map,
    actor: User,
    kind: str,
    payload: dict[str, Any],
    **identity: Any,  # noqa: ANN401
) -> dict[str, Any]:
    """Apply one operation through the service and return the canonical operation."""
    result = services.apply_operation(
        map_id=target.pk, actor=actor, submission=submission(kind, payload, **identity)
    )
    OPERATION_ADAPTER.validate_python(result.operation)
    return result.operation


def _request(expected: int, **identity: Any) -> UndoRedoRequest:  # noqa: ANN401
    return UndoRedoRequest(
        client_id=identity.get("client_id", CLIENT),
        client_seq=identity.get("client_seq", next_client_seq()),
        expected_target_seq=expected,
    )


def undo(target: Map, actor: User, expected: int, **identity: Any) -> dict[str, Any]:  # noqa: ANN401
    """Undo through the service."""
    result = services.undo(map_id=target.pk, actor=actor, request=_request(expected, **identity))
    OPERATION_ADAPTER.validate_python(result.operation)
    return result.operation


def redo(target: Map, actor: User, expected: int, **identity: Any) -> dict[str, Any]:  # noqa: ANN401
    """Redo through the service."""
    result = services.redo(map_id=target.pk, actor=actor, request=_request(expected, **identity))
    OPERATION_ADAPTER.validate_python(result.operation)
    return result.operation


def new_id() -> str:
    """Return a fresh version 7 UUID string (ids of new nodes and links)."""
    return str(uuid.uuid7())


def create_node(  # noqa: PLR0913 - mirrors the payload members
    target: Map,
    actor: User,
    parent: Node | uuid.UUID | str,
    text: str = "",
    *,
    after: Node | uuid.UUID | str | None = None,
    style: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Submit ``node.create`` and return the canonical operation."""
    return submit(
        target,
        actor,
        "node.create",
        {
            "node_id": new_id(),
            "parent_id": _id(parent),
            "after_id": None if after is None else _id(after),
            "text": text,
            "style": style or {},
        },
    )


def _id(value: Node | Link | uuid.UUID | str) -> str:
    return str(value.pk) if isinstance(value, (Node, Link)) else str(value)


def node(node_id: uuid.UUID | str) -> Node:
    """Reload a node."""
    return Node.objects.get(pk=node_id)


def version(target: Map) -> int:
    """Return the current map version."""
    return Map.objects.values_list("version", flat=True).get(pk=target.pk)


def logical_content(target: Map) -> dict[str, Any]:
    """The logical content of a map (specification 7, state-machine test).

    Live node ids with their parent, text and style, the sibling order under
    every parent, live links and the settings. Versions, stamps, keys,
    tombstones and history are excluded.
    """
    nodes = list(
        Node.objects.filter(map=target, deleted_at__isnull=True)
        .order_by("parent_id", "position")
        .values_list("id", "parent_id", "text", "style")
    )
    children: dict[str, list[str]] = {}
    for node_id, parent_id, _text, _style in nodes:
        children.setdefault(str(parent_id), []).append(str(node_id))
    links = sorted(
        (str(source), str(target_id), label)
        for source, target_id, label in Link.objects.filter(
            map=target, deleted_at__isnull=True
        ).values_list("source_id", "target_id", "label")
    )
    link_ids = sorted(
        str(link_id)
        for link_id in Link.objects.filter(map=target, deleted_at__isnull=True).values_list(
            "id", flat=True
        )
    )
    settings = Map.objects.values_list("settings", flat=True).get(pk=target.pk)
    return {
        "nodes": {str(n): (str(p), text, style) for n, p, text, style in nodes},
        "children": children,
        "links": links,
        "link_ids": link_ids,
        "settings": settings,
    }


def operation(target: Map, seq: int) -> Operation:
    """Return a stored operation."""
    return Operation.objects.get(map=target, seq=seq)
