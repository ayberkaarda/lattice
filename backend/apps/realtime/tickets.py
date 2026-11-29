"""One-time realtime tickets (specification 4.6).

A ticket is 256 random bits handed to an authenticated client by
``POST realtime/tickets/``. Redis keeps only its SHA-256 hash, bound to the
user, the ``AuthSession`` and the map, for ``TICKET_TTL_SECONDS`` (30 s).
The WebSocket handshake and ``auth.renew`` consume it with ``GETDEL``: of two
concurrent uses exactly one gets the claims. The consumer then re-checks
account, session, membership and archive state, so a ticket never outlives
the access it was issued for.
"""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import uuid
from dataclasses import dataclass
from typing import Final

import redis

from apps.realtime.schemas import TICKET_PATTERN
from apps.realtime.store import PREFIX, RealtimeUnavailable, client, realtime_settings

__all__ = ["TICKET_BYTES", "TicketClaims", "consume", "issue", "ticket_key", "ttl_seconds"]

#: 256 bits of entropy.
TICKET_BYTES: Final = 32
_TICKET: Final = re.compile(TICKET_PATTERN)


@dataclass(frozen=True, slots=True)
class TicketClaims:
    """What a ticket was issued for."""

    user_id: uuid.UUID
    session_id: uuid.UUID
    map_id: uuid.UUID


def ttl_seconds() -> int:
    """Lifetime of an unused ticket."""
    return int(realtime_settings()["TICKET_TTL_SECONDS"])


def ticket_key(raw: str) -> str:
    """Redis key of a ticket: its hash, never the ticket itself."""
    return f"{PREFIX}ticket:{hashlib.sha256(raw.encode()).hexdigest()}"


def issue(*, user_id: uuid.UUID, session_id: uuid.UUID, map_id: uuid.UUID) -> str:
    """Store a new ticket and return it (raises :class:`RealtimeUnavailable`)."""
    raw = secrets.token_urlsafe(TICKET_BYTES)
    claims = {"user_id": str(user_id), "session_id": str(session_id), "map_id": str(map_id)}
    try:
        client().set(ticket_key(raw), json.dumps(claims), ex=ttl_seconds(), nx=True)
    except redis.RedisError:
        raise RealtimeUnavailable from None
    return raw


def consume(raw: str | None) -> TicketClaims | None:
    """Atomically take a ticket; ``None`` if it is malformed, unknown, used or expired."""
    if raw is None or _TICKET.fullmatch(raw) is None:
        return None
    try:
        stored = client().getdel(ticket_key(raw))
    except redis.RedisError:
        raise RealtimeUnavailable from None
    if not isinstance(stored, bytes):
        return None
    try:
        claims = json.loads(stored)
        return TicketClaims(
            user_id=uuid.UUID(claims["user_id"]),
            session_id=uuid.UUID(claims["session_id"]),
            map_id=uuid.UUID(claims["map_id"]),
        )
    except ValueError, KeyError, TypeError:
        return None
