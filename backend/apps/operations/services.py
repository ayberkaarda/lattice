"""The operation service: submit, undo and redo (specification 4.4, 4.5).

Every entry point runs one transaction that

1. runs in ``apps.maps.locking.bounded_atomic`` (``lock_timeout`` and
   ``statement_timeout`` from ``LATTICE_OPERATION_*_TIMEOUT_MS``, 2 s / 5 s per
   specification 4.1; timeouts, deadlocks and serialization failures ->
   ``MapBusy``, which is ``ResourceBusy``),
2. calls ``apps.maps.services.lock_map`` first: it share-locks the actor's
   membership, re-checks the role there, then locks the map row. Everything
   after it touches only map-level rows (nodes, links, operations), in the
   lock order of ``apps.maps.locking``; no workspace or membership lock is
   taken afterwards,
3. answers an idempotent resubmission from the log: same
   ``(map, actor, client_id, client_seq)`` and payload hash -> the stored
   canonical operation, different hash -> ``IDEMPOTENCY_MISMATCH``,
4. rejects archived maps (``MAP_ARCHIVED``),
5. applies the payload through :mod:`apps.operations.applier`, builds the
   inverse from the preimage (:mod:`apps.operations.inverter`), inserts the
   operation with ``seq = Map.version + 1`` and bumps the map version,
6. registers the broadcast (:mod:`apps.operations.broadcast`) with
   ``transaction.on_commit``.

Undo and redo are derived from PostgreSQL under the same lock: the target is
selected by :mod:`apps.operations.selectors`, the last-writer stamps of every
field the target wrote must be unchanged (``FIELD_CHANGED``), and the stored
inverse is applied as a new operation with ``undo_of_seq`` / ``redo_of_seq``
that reinstates the stamps the target replaced.
"""

from __future__ import annotations

import functools
import hashlib
import json
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

from django.db import transaction
from django.utils import timezone

from apps.accounts.locks import share_live_session
from apps.maps import locking
from apps.maps.errors import MapArchived
from apps.maps.services import lock_map
from apps.operations import applier, broadcast, inverter, selectors, stamps
from apps.operations.errors import (
    IdempotencyMismatch,
    NothingToUndo,
    StaleTarget,
    UndoConflict,
)
from apps.operations.models import Operation
from apps.operations.schemas import (
    INVERSE_ADAPTER,
    ContractModel,
    OperationSubmission,
    UndoConflictReason,
    UndoRedoRequest,
)
from apps.workspaces.permissions import Action
from common.exceptions import DomainAuthenticationFailed, DomainError, Reason

if TYPE_CHECKING:
    from collections.abc import Mapping

    from apps.accounts.models import User
    from apps.maps.models import Map

__all__ = [
    "OperationResult",
    "Origin",
    "apply_inverse",
    "apply_operation",
    "payload_hash",
    "redo",
    "undo",
]

#: Errors of an inverse that become UNDO_CONFLICT with a sub-reason.
_SUB_REASONS: Final[Mapping[Reason, UndoConflictReason]] = {
    Reason.SUBTREE_CHANGED: UndoConflictReason.SUBTREE_CHANGED,
    Reason.PARENT_DELETED: UndoConflictReason.PARENT_DELETED,
    Reason.CYCLE: UndoConflictReason.CYCLE,
    Reason.INVALID_ANCHOR: UndoConflictReason.INVALID_ANCHOR,
    Reason.LIMIT_EXCEEDED: UndoConflictReason.LIMIT_EXCEEDED,
    # The row the inverse writes is no longer in the state the target left.
    Reason.NODE_DELETED: UndoConflictReason.FIELD_CHANGED,
    Reason.VERSION_CONFLICT: UndoConflictReason.FIELD_CHANGED,
    Reason.NOT_FOUND: UndoConflictReason.FIELD_CHANGED,
}


@dataclass(frozen=True, slots=True)
class OperationResult:
    """The canonical operation and whether this request created it.

    ``created`` is ``False`` for an idempotent resubmission answered from the
    log (re-acknowledged, not broadcast again).
    """

    operation: dict[str, Any]
    created: bool


def payload_hash(document: Mapping[str, Any]) -> bytes:
    """SHA-256 of a request's canonical JSON (sorted keys, compact)."""
    encoded = json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode()).digest()


def _replay(existing: Operation, request_hash: bytes) -> OperationResult:
    if bytes(existing.payload_hash or b"") != request_hash:
        raise IdempotencyMismatch
    return OperationResult(operation=selectors.canonical(existing), created=False)


@dataclass(frozen=True, slots=True)
class Origin:
    """Who caused an operation and how it relates to earlier ones.

    ``client_id``, ``client_seq`` and ``request_hash`` identify a client
    request (idempotency) and are ``None`` for server-created operations.
    ``restore`` maps stamp keys to the stamps an inverse reinstates.
    """

    actor: User
    client_id: uuid.UUID | None = None
    client_seq: int | None = None
    request_hash: bytes | None = None
    undo_of_seq: int | None = None
    redo_of_seq: int | None = None
    restore: Mapping[str, int] | None = None


def _execute(
    locked: Map,
    kind: str,
    payload: ContractModel,
    origin: Origin,
    owned: applier.Owned | None = None,
) -> dict[str, Any]:
    """Apply, invert, log and schedule the broadcast of one operation."""
    seq = locked.version + 1
    now = timezone.now()
    ctx = applier.Context(map=locked, seq=seq, now=now, restore=origin.restore, owned=owned)
    applied = applier.apply(kind, payload, ctx)
    inverse = inverter.invert(kind, payload, applied.preimage)
    operation = Operation.objects.create(
        map=locked,
        seq=seq,
        actor=origin.actor,
        kind=kind,
        payload=payload.model_dump(mode="json"),
        inverse=inverse.model_dump(mode="json"),
        undo_of_seq=origin.undo_of_seq,
        redo_of_seq=origin.redo_of_seq,
        client_id=origin.client_id,
        client_seq=origin.client_seq,
        payload_hash=origin.request_hash,
        result=applied.result.model_dump(mode="json"),
        preimage=applied.preimage.to_json(),
        created_at=now,
    )
    locked.version = seq
    locked.updated_at = now
    locked.save(update_fields=["version", "settings", "settings_seqs", "updated_at"])
    canonical = selectors.canonical(operation)
    transaction.on_commit(functools.partial(broadcast.publish, locked.pk, canonical), robust=True)
    return canonical


def apply_operation(
    *,
    map_id: uuid.UUID,
    actor: User,
    submission: OperationSubmission,
    session_id: uuid.UUID | None = None,
) -> OperationResult:
    """Apply a client submission to a map (owners and editors).

    ``session_id`` is the caller's ``AuthSession`` (the socket's, or the REST
    request's): see :func:`_require_live_session`. ``None`` skips the check
    (internal callers and tests only).
    """
    payload = submission.payload
    request_hash = payload_hash(
        {"kind": submission.kind, "payload": payload.model_dump(mode="json")}
    )
    with locking.bounded_atomic():
        locked = lock_map(map_id=map_id, actor=actor, action=Action.SUBMIT_OPS, allow_archived=True)
        _require_live_session(session_id, actor)
        existing = selectors.submission(map_id, actor, submission.client_id, submission.client_seq)
        if existing is not None:
            return _replay(existing, request_hash)
        _reject_archived(locked.map)
        origin = Origin(
            actor=actor,
            client_id=submission.client_id,
            client_seq=submission.client_seq,
            request_hash=request_hash,
        )
        operation = _execute(locked.map, submission.kind, payload, origin)
    return OperationResult(operation=operation, created=True)


def _require_live_session(session_id: uuid.UUID | None, actor: User) -> None:
    """Refuse the operation unless the caller's session is still live.

    Runs after :func:`lock_map` (membership share, user key share, map row):
    the session is share-locked and must be unrevoked and unexpired, so a
    request authenticated just before a committed logout, password change or
    reset, or session expiry is refused (``AUTHENTICATION_FAILED``, 401) and
    commits nothing. Revocations lock the user row before the session, so an
    operation either commits first or waits for them and is refused.
    """
    if session_id is not None and not share_live_session(session_id, actor.pk):
        raise DomainAuthenticationFailed


def _reject_archived(locked: Map) -> None:
    if locked.archived_at is not None:
        raise MapArchived


def _owned(target: Operation) -> applier.Owned | None:
    """Rows the inverse of ``target`` may delete: those ``target`` brought to life."""
    if target.kind == "node.create":
        return applier.Owned(
            nodes=frozenset({uuid.UUID(target.payload["node_id"])}), links=frozenset()
        )
    if target.kind == "node.restore":
        return applier.Owned(
            nodes=frozenset(uuid.UUID(row["id"]) for row in target.result["nodes"]),
            links=frozenset(uuid.UUID(row["id"]) for row in target.result["links"]),
        )
    return None


def apply_inverse(locked: Map, target: Operation, origin: Origin) -> dict[str, Any]:
    """Apply ``target``'s stored inverse as a new operation (undo, redo).

    Call inside an operation transaction with ``locked`` locked by
    ``lock_map``. Every stamp the target wrote must be unchanged
    (``UNDO_CONFLICT`` / ``FIELD_CHANGED``); errors of the inverse that undo
    cannot recover from become ``UNDO_CONFLICT`` with their sub-reason.
    ``origin.restore`` should be the target's recorded ``before`` stamps.
    """
    recorded = target.preimage["stamps"]
    if not stamps.unchanged(locked, recorded["after"]):
        raise UndoConflict(UndoConflictReason.FIELD_CHANGED)
    inverse = INVERSE_ADAPTER.validate_python(target.inverse)
    try:
        return _execute(locked, inverse.kind, inverse.payload, origin, _owned(target))
    except StaleTarget:
        raise UndoConflict(UndoConflictReason.FIELD_CHANGED) from None
    except DomainError as error:
        sub_reason = _SUB_REASONS.get(error.reason)
        if sub_reason is None:
            raise
        raise UndoConflict(sub_reason, extra=error.extra) from None


def _undo_or_redo(
    *,
    map_id: uuid.UUID,
    actor: User,
    request: UndoRedoRequest,
    redo: bool,
    session_id: uuid.UUID | None,
) -> OperationResult:
    action = "redo" if redo else "undo"
    request_hash = payload_hash(
        {"action": action, "expected_target_seq": request.expected_target_seq}
    )
    with locking.bounded_atomic():
        locked = lock_map(map_id=map_id, actor=actor, action=Action.SUBMIT_OPS, allow_archived=True)
        _require_live_session(session_id, actor)
        existing = selectors.submission(map_id, actor, request.client_id, request.client_seq)
        if existing is not None:
            return _replay(existing, request_hash)
        _reject_archived(locked.map)
        target = (selectors.redo_target if redo else selectors.undo_target)(map_id, actor)
        if target is None:
            raise NothingToUndo
        if target.seq != request.expected_target_seq:
            raise UndoConflict(UndoConflictReason.TARGET_CHANGED)
        origin = Origin(
            actor=actor,
            client_id=request.client_id,
            client_seq=request.client_seq,
            request_hash=request_hash,
            undo_of_seq=None if redo else target.seq,
            redo_of_seq=target.seq if redo else None,
            restore=target.preimage["stamps"]["before"],
        )
        operation = apply_inverse(locked.map, target, origin)
    return OperationResult(operation=operation, created=True)


def undo(
    *,
    map_id: uuid.UUID,
    actor: User,
    request: UndoRedoRequest,
    session_id: uuid.UUID | None = None,
) -> OperationResult:
    """Undo the actor's latest eligible operation in a map (specification 4.5).

    ``request.expected_target_seq`` must name that operation
    (``UNDO_CONFLICT`` / ``TARGET_CHANGED`` otherwise); without one the
    request fails with ``NOTHING_TO_UNDO``. ``session_id`` as for
    :func:`apply_operation`.
    """
    return _undo_or_redo(
        map_id=map_id, actor=actor, request=request, redo=False, session_id=session_id
    )


def redo(
    *,
    map_id: uuid.UUID,
    actor: User,
    request: UndoRedoRequest,
    session_id: uuid.UUID | None = None,
) -> OperationResult:
    """Redo the actor's latest undo that is still redoable (specification 4.5).

    ``request.expected_target_seq`` is the ``seq`` of that undo operation.
    ``session_id`` as for :func:`apply_operation`.
    """
    return _undo_or_redo(
        map_id=map_id, actor=actor, request=request, redo=True, session_id=session_id
    )
