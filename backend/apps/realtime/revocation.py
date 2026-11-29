"""Revocation events for open sockets (specification 4.6).

Services that change who may read or write a map call one of the functions
below **inside the transaction that makes the change**. The event is sent
from ``transaction.on_commit`` (robust: a transport failure is logged and
never undoes the change), so it is never sent for a change that rolls back,
and a consumer that re-reads the database on receipt sees the committed
state. Outside a transaction the event is sent immediately.

An event carries no decision: every socket that receives it re-reads its
account, session, membership and map from PostgreSQL, closes with 4401
(account or session), 4403 (membership) or 4410 (archived), or updates its
role in place (an editor downgraded to viewer keeps reading and gets a new
``hello`` with the new role).

Before the group event, the same on-commit callback rewrites a revocation
*generation token* per group in Redis (``generation_key``): an opaque random
value, so it never repeats, also not after Redis lost and recreated it. Every
socket compares its user's and its map's tokens with the ones it last
validated against before it sends anything that carries content, and re-reads
PostgreSQL on a mismatch, on a missing token (unknown, never "unchanged") or
when Redis cannot be read, so a lost or late group event does not let a
revoked socket receive content. A token that cannot be rewritten is deleted
instead (logged as an error). The 60 s periodic re-read remains for recovery
only: the accepted residual is a process that dies between commit and the
rewrite. Operations are refused at once anyway: the operation service
re-checks role, account and the socket's session under row locks.

=============================  ===========================================
Change                         Call
=============================  ===========================================
role change, removal, leave    ``notify_user(user_id, MEMBERSHIP_CHANGED)``
workspace deleted              ``notify_users(member_ids, WORKSPACE_DELETED)``
account deactivated            ``notify_user(user_id, ACCOUNT_DEACTIVATED)``
session revoked (logout, ...)  automatic: ``accounts.signals.sessions_revoked``
map archived                   ``notify_map(map_id, MAP_ARCHIVED)``
=============================  ===========================================

The functions are synchronous and must not be called from a running event
loop (use ``sync_to_async`` there).
"""

from __future__ import annotations

import functools
import secrets
from enum import StrEnum
from typing import TYPE_CHECKING, Any, Final

import redis
import structlog
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.db import transaction

from apps.realtime.groups import REVALIDATE_EVENT, map_group, user_group
from apps.realtime.store import PREFIX, RealtimeUnavailable, client

logger = structlog.get_logger("lattice.realtime")

if TYPE_CHECKING:
    import uuid
    from collections.abc import Iterable

__all__ = [
    "GENERATION_TTL_SECONDS",
    "Generations",
    "RevocationReason",
    "establish",
    "generation_key",
    "generations",
    "notify_map",
    "notify_maps",
    "notify_user",
    "notify_users",
    "on_sessions_revoked",
]


class RevocationReason(StrEnum):
    """Why sockets must re-read their authorization (for logs and tests only)."""

    MEMBERSHIP_CHANGED = "membership_changed"
    WORKSPACE_DELETED = "workspace_deleted"
    ACCOUNT_DEACTIVATED = "account_deactivated"
    SESSION_REVOKED = "session_revoked"
    MAP_ARCHIVED = "map_archived"


#: Generation tokens outlive any socket (a socket renews within 15 minutes and
#: revalidates every 60 s); a missing token means "unknown", which is safe.
GENERATION_TTL_SECONDS: Final = 7 * 24 * 3600

#: ``(user token, map token)``; ``None`` for a token Redis does not hold.
Generations = tuple[str | None, str | None]


def generation_key(group: str) -> str:
    """Redis key of the revocation generation of a ``user.{id}`` or ``map.{id}`` group."""
    return f"{PREFIX}gen:{group}"


def _keys(user_id: uuid.UUID, map_id: uuid.UUID) -> list[str]:
    return [generation_key(user_group(user_id)), generation_key(map_group(map_id))]


def _new_token() -> str:
    return secrets.token_hex(16)


def _decode(value: object) -> str | None:
    return value.decode() if isinstance(value, bytes) else None


def generations(user_id: uuid.UUID, map_id: uuid.UUID) -> Generations:
    """Return the current revocation tokens of a user and a map.

    A token is an opaque random value rewritten by every revocation, so it
    never repeats, also not after Redis lost and recreated it; a missing
    token (``None``) is *unknown*, never "unchanged". Raises
    :class:`~apps.realtime.store.RealtimeUnavailable` without Redis.
    """
    try:
        user_value, map_value = client().mget(_keys(user_id, map_id))
    except redis.RedisError:
        raise RealtimeUnavailable from None
    return _decode(user_value), _decode(map_value)


def establish(user_id: uuid.UUID, map_id: uuid.UUID) -> tuple[str, str]:
    """Create missing tokens (set-if-absent) and return the tokens now in place.

    Call *before* reading the authorization from PostgreSQL and cache the
    result with it: a revocation committed after this call rewrites a token,
    so the next comparison sees the change. Raises ``RealtimeUnavailable``.
    """
    keys = _keys(user_id, map_id)
    try:
        pipeline = client().pipeline()
        for key in keys:
            pipeline.set(key, _new_token(), nx=True, ex=GENERATION_TTL_SECONDS)
        pipeline.mget(keys)
        *_, values = pipeline.execute()
    except redis.RedisError:
        raise RealtimeUnavailable from None
    user_token, map_token = (_decode(value) for value in values)
    if user_token is None or map_token is None:
        raise RealtimeUnavailable
    return user_token, map_token


def _rotate(group: str) -> None:
    """Replace a group's token; if that fails, delete it (missing reads as unknown)."""
    key = generation_key(group)
    try:
        client().set(key, _new_token(), ex=GENERATION_TTL_SECONDS)
    except redis.RedisError:
        logger.exception("realtime_revocation_token_write_failed", group=group)
    else:
        return
    try:
        client().delete(key)
    except redis.RedisError:
        # Sockets that can still read this key keep serving from cache until
        # their periodic re-read (at most REVALIDATE_INTERVAL_SECONDS).
        logger.exception("realtime_revocation_token_not_invalidated", group=group)


def _send(group: str, reason: RevocationReason) -> None:
    # The token goes first: a socket compares it before every message it
    # sends, so even a lost or late group event cannot leave it serving content.
    _rotate(group)
    layer = get_channel_layer()
    if layer is None:
        return
    async_to_sync(layer.group_send)(group, {"type": REVALIDATE_EVENT, "reason": reason.value})


def _after_commit(groups: Iterable[str], reason: RevocationReason) -> None:
    for group in sorted(set(groups)):
        transaction.on_commit(functools.partial(_send, group, reason), robust=True)


def notify_user(user_id: uuid.UUID, reason: RevocationReason) -> None:
    """Make every socket of ``user_id`` re-read its authorization after commit."""
    _after_commit([user_group(user_id)], reason)


def notify_users(user_ids: Iterable[uuid.UUID], reason: RevocationReason) -> None:
    """:func:`notify_user` for several users (for example all members of a workspace)."""
    _after_commit([user_group(user_id) for user_id in user_ids], reason)


def notify_map(map_id: uuid.UUID, reason: RevocationReason) -> None:
    """Make every socket open on ``map_id`` re-read its authorization after commit."""
    _after_commit([map_group(map_id)], reason)


def notify_maps(map_ids: Iterable[uuid.UUID], reason: RevocationReason) -> None:
    """:func:`notify_map` for several maps."""
    _after_commit([map_group(map_id) for map_id in map_ids], reason)


def on_sessions_revoked(
    sender: object,  # noqa: ARG001 - signal protocol
    *,
    user_id: uuid.UUID,
    **kwargs: Any,  # noqa: ANN401 - session_ids, reason
) -> None:
    """Receiver of ``accounts.signals.sessions_revoked`` (sent after commit)."""
    del kwargs
    notify_user(user_id, RevocationReason.SESSION_REVOKED)
