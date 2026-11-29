"""The map WebSocket consumer: ``ws/maps/{map_id}/?ticket=<ticket>`` (specification 4.6).

Handshake, in this order (the Origin allowlist runs before, in
:mod:`apps.realtime.origin`):

1. accept the transport, so that the client can see the close codes below;
2. consume the one-time ticket (``GETDEL``); it must exist and name this map
   (4401 otherwise);
3. join ``user.{id}`` and ``map.{id}``, then re-check account and session
   (4401), membership (4403) and archive state (4410) and read the map
   version: an operation committed after this read is delivered as a
   broadcast, one committed before it is covered by the version;
4. take a slot of the per-user socket limit (4429);
5. join presence, send ``hello {connection_id, version, role, presence}`` and
   a ``presence.snapshot`` to the other sockets of the map.

Afterwards the consumer answers ``ping`` with ``pong {version}`` (and refreshes
its presence entry), applies ``op.submit`` through the operation service
(owners and editors; one token from the user's bucket, shared with REST, and
from the connection's bucket; the ack or reject goes to the submitter, the
commit reaches every socket of the map through :mod:`apps.realtime.broadcast`),
relays ``presence.update`` (any member, presence bucket of the connection;
cursors are relayed, never stored), and renews its authorization with
``auth.renew``. ``ABUSE_REJECTIONS`` rate limits within
``ABUSE_WINDOW_SECONDS`` close the socket with 4429. Without Redis an
operation is rejected with ``SERVICE_UNAVAILABLE`` (fail closed) while
presence degrades to nothing; the socket stays open.

Its cached authorization is re-read on every revocation event
(:mod:`apps.realtime.revocation`) and at least every
``REVALIDATE_INTERVAL_SECONDS``, and checked before every inbound operation
and every outbound broadcast. A socket that misses ``auth.renew`` within
``RENEW_INTERVAL_SECONDS`` is closed with 4401, one that stays silent for
``IDLE_TIMEOUT_SECONDS`` with 1001.

Database and Redis calls run in worker threads (``thread_sensitive=False``),
so one slow socket does not serialize the others.
"""

from __future__ import annotations

import asyncio
import collections
import contextlib
import dataclasses
import functools
import json
import math
import time
import uuid
from typing import TYPE_CHECKING, Any, Final
from urllib.parse import parse_qs

import structlog
from channels.generic.websocket import AsyncWebsocketConsumer
from django.db import DatabaseError
from django.utils import timezone
from pydantic import BaseModel, ConfigDict, TypeAdapter, ValidationError

from apps.operations import parsing, services
from apps.operations.schemas import SUBMISSION_ADAPTER, ClientSeq, Uuid
from apps.realtime import revocation, sockets, tickets
from apps.realtime.access import Access, AccessDenied, check_access, map_version
from apps.realtime.groups import (
    PRESENCE_SNAPSHOT_EVENT,
    PRESENCE_UPDATE_EVENT,
    map_group,
    user_group,
)
from apps.realtime.presence import PresenceUnavailable, get_presence_store
from apps.realtime.schemas import (
    MAX_FRAME_BYTES,
    AuthRenewMessage,
    CloseCode,
    PingMessage,
    PresenceUpdateMessage,
)
from apps.realtime.store import RealtimeUnavailable, realtime_settings
from apps.realtime.threads import in_db, in_thread
from common import ratelimit
from common.exceptions import DomainError, Reason
from common.parsers import is_text, json_defect

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Iterable

__all__ = ["MapConsumer"]

logger = structlog.get_logger("lattice.realtime")

#: Rejections after which the socket's own authorization is re-read at once:
#: the operation service found the caller without access to the map (or the
#: map archived), possibly before the revocation event arrived.
_ACCESS_REASONS: Final = frozenset({Reason.FORBIDDEN, Reason.NOT_FOUND, Reason.MAP_ARCHIVED})
#: Field errors quoted in the ``detail`` of an invalid submission.
_MAX_QUOTED_ERRORS: Final = 5
#: Frames that cost a database or Redis round trip without spending an
#: operation or presence token; they have their own small per-connection budget.
_CONTROL_TYPES: Final = frozenset({"ping", "auth.renew"})
#: Rebuilds of a hello whose gate re-read the authorization before giving up (1013).
_HELLO_ATTEMPTS: Final = 3
#: Passes of the outbound gate whose lease ran out while it waited, before giving up (1013).
_GATE_ATTEMPTS: Final = 3

_PING: Final[TypeAdapter[PingMessage]] = TypeAdapter(PingMessage)
_AUTH_RENEW: Final[TypeAdapter[AuthRenewMessage]] = TypeAdapter(AuthRenewMessage)
_PRESENCE_UPDATE: Final[TypeAdapter[PresenceUpdateMessage]] = TypeAdapter(PresenceUpdateMessage)


def _decode_frame(text: str) -> dict[str, Any] | str:
    """Return the JSON object of a text frame, or the detail of its refusal."""
    try:
        message = json.loads(text)
    except ValueError, RecursionError:
        return "A frame must be a JSON object."
    # Deep nesting is refused like malformed JSON; text members are left to each
    # message type's validation, which refuses lone surrogates as invalid members.
    if not isinstance(message, dict) or json_defect(message, text=False) is not None:
        return "A frame must be a JSON object."
    return message


class _Identity(BaseModel):
    """The submission identity of an ``op.submit`` frame, read before full validation."""

    model_config = ConfigDict(extra="ignore", strict=True)

    client_id: Uuid
    client_seq: ClientSeq


_IDENTITY: Final[TypeAdapter[_Identity]] = TypeAdapter(_Identity)


class _LocalBucket:
    """In-memory token bucket of one connection (no Redis or database work)."""

    def __init__(self, per_second: float, burst: float) -> None:
        self._rate = per_second
        self._burst = burst
        self._tokens = burst
        self._stamp = time.monotonic()

    def take(self) -> bool:
        now = time.monotonic()
        self._tokens = min(self._burst, self._tokens + (now - self._stamp) * self._rate)
        self._stamp = now
        if self._tokens < 1:
            return False
        self._tokens -= 1
        return True


def _parse_map_id(value: object) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value))
    except ValueError:
        return None


def _ticket_of(query_string: bytes) -> str | None:
    values = parse_qs(query_string.decode("latin-1")).get("ticket", [])
    return values[0] if len(values) == 1 else None


def _member_names(schema: object) -> set[str]:
    """Every property name declared anywhere in a JSON schema."""
    names: set[str] = set()
    pending = [schema]
    while pending:
        node = pending.pop()
        if isinstance(node, dict):
            properties = node.get("properties")
            if isinstance(properties, dict):
                names.update(properties)
            pending.extend(node.values())
        elif isinstance(node, list):
            pending.extend(node)
    return names


#: Member names a refusal detail may quote: those the protocol declares. Any other
#: name in an error location was chosen by the client and is never echoed.
_KNOWN_MEMBERS: Final = frozenset(
    {"type", "kind", "non_field_errors"}
    | _member_names(SUBMISSION_ADAPTER.json_schema())
    | _member_names(_PRESENCE_UPDATE.json_schema())
)
_UNKNOWN_MEMBER: Final = "<member>"


def _safe_path(parts: Iterable[object]) -> str:
    """Return an error location with every client-chosen member name replaced."""
    shown = [
        str(part)
        if isinstance(part, int)
        or (isinstance(part, str) and part.isdecimal())
        or part in _KNOWN_MEMBERS
        else _UNKNOWN_MEMBER
        for part in parts
    ]
    return ".".join(shown)


def _validation_detail(error: DomainError) -> str:
    if not error.errors:
        return error.detail
    # Messages never carry submitted values (parsing replaces the one that did);
    # paths keep only member names the protocol declares.
    quoted = [
        f"{_safe_path(path.split('.'))}: {'; '.join(messages)}"
        for path, messages in list(error.errors.items())[:_MAX_QUOTED_ERRORS]
        if all(is_text(message) for message in messages)
    ]
    return f"{error.detail} ({', '.join(quoted)})"


def frame_text(message: dict[str, Any]) -> str:
    """Serialise an outbound frame; text that is not UTF-8 encodable is escaped.

    A last line of defence: an unpaired surrogate anywhere in a frame would
    otherwise fail at the transport and end the consumer.
    """
    text = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
    if is_text(text):
        return text
    return json.dumps(message, ensure_ascii=True, separators=(",", ":"))


class MapConsumer(AsyncWebsocketConsumer):  # type: ignore[misc]  # channels is untyped
    """One client's realtime connection to one map."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:  # noqa: ANN401
        super().__init__(*args, **kwargs)
        self._closing = False
        self._map_id: uuid.UUID | None = None
        self._user_id: uuid.UUID | None = None
        self._session_id: uuid.UUID | None = None
        self._access: Access | None = None
        self._joined: list[str] = []
        self._leased = False
        self._watchdog: asyncio.Task[None] | None = None
        self._revalidating = asyncio.Lock()
        self._checked_at = 0.0
        self._last_seen = 0.0
        self._renew_deadline = 0.0
        self._timings: dict[str, int] = {}
        #: Public id of this connection in presence entries (not the channel name).
        self.connection_id = uuid.uuid4().hex
        self._present = False
        self._presence_state: dict[str, Any] = {}
        self._rate_limited: collections.deque[float] = collections.deque()
        #: Revocation generations (user, map) the cached access was read against.
        self._generations: tuple[str, str] | None = None
        #: Monotonic time at which the socket's slot lease runs out unless confirmed.
        self._lease_deadline = math.inf
        #: Start of the current run of rate-limited operation/presence frames.
        self._limited_since: float | None = None
        #: Time of the latest token-bucket refusal (a run ends after a quiet interval).
        self._last_refused = 0.0
        self._retry_at = 0.0
        #: Monotonic time at which the socket's session expires.
        self._session_deadline = math.inf
        self._cleaned = False
        self._frames = _LocalBucket(math.inf, math.inf)
        self._controls = _LocalBucket(math.inf, math.inf)

    # ------------------------------------------------------------ lifecycle

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:  # noqa: ANN401
        """Run the consumer; clean up on every exit path, a crash included."""
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._closing = True
            await self._cleanup()

    async def connect(self) -> None:
        """Run the handshake (see the module documentation)."""
        self._timings = dict(realtime_settings())
        self._frames = _LocalBucket(
            self._timings["FRAMES_PER_SECOND"], self._timings["FRAME_BURST"]
        )
        self._controls = _LocalBucket(
            self._timings["CONTROL_FRAMES_PER_SECOND"], self._timings["CONTROL_FRAME_BURST"]
        )
        map_id = _parse_map_id(self.scope["url_route"]["kwargs"].get("map_id"))
        ticket = _ticket_of(self.scope.get("query_string", b""))
        await self.accept()
        try:
            claims = await in_thread(tickets.consume)(ticket)
        except RealtimeUnavailable:
            await self._shutdown(CloseCode.TRY_AGAIN_LATER)
            return
        if claims is None or claims.map_id != map_id:
            await self._shutdown(CloseCode.AUTHENTICATION_FAILED)
            return
        self._map_id, self._user_id, self._session_id = (
            claims.map_id,
            claims.user_id,
            claims.session_id,
        )
        await self._join_groups()
        access = await self._load_access()
        if access is None:
            return
        # Redis starts the lease when its script runs, never before this instant.
        requested_at = time.monotonic()
        try:
            admitted = await in_thread(sockets.acquire)(claims.user_id, self.channel_name)
        except RealtimeUnavailable:
            await self._shutdown(CloseCode.TRY_AGAIN_LATER)
            return
        if not admitted:
            await self._shutdown(CloseCode.TOO_MANY_CONNECTIONS)
            return
        self._leased = True
        self._lease_deadline = requested_at + sockets.local_lease_seconds()
        now = time.monotonic()
        self._last_seen = now
        self._renew_deadline = now + self._timings["RENEW_INTERVAL_SECONDS"]
        await self._start()

    async def _start(self) -> None:
        """Join presence, send hello, announce, watch; stop as soon as the socket closes.

        Each step confirms the lease first: a late admission answer may
        already be expired.
        """
        steps: tuple[Callable[[], Awaitable[object]], ...] = (
            self._presence_join,
            self._send_hello,
            self._publish_presence_snapshot,
        )
        for step in steps:
            await step()
            if self._closing:
                return
        self._watchdog = asyncio.create_task(self._watch())

    async def disconnect(self, code: int) -> None:
        """Release the slot and the groups, stop the watchdog."""
        del code
        self._closing = True
        await self._cleanup()

    async def _cleanup(self) -> None:
        """Stop the watchdog, leave presence and the groups, release the slot.

        Idempotent; every step runs even when an earlier one fails.
        """
        if self._cleaned:
            return
        self._cleaned = True
        steps: list[tuple[str, Callable[[], Awaitable[None]]]] = [
            ("watchdog", self._stop_watchdog),
            ("presence", self._presence_leave),
            *(
                (f"group {group}", functools.partial(self._discard, group))
                for group in self._joined
            ),
            ("lease", self._release_lease),
        ]
        for name, step in steps:
            try:
                await step()
            except Exception:
                logger.warning("realtime_cleanup_step_failed", step=name, exc_info=True)
        self._joined = []

    async def _stop_watchdog(self) -> None:
        if self._watchdog is not None and self._watchdog is not asyncio.current_task():
            self._watchdog.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._watchdog

    async def _discard(self, group: str) -> None:
        await self.channel_layer.group_discard(group, self.channel_name)

    async def _release_lease(self) -> None:
        if self._leased and self._user_id is not None:
            self._leased = False
            await in_thread(sockets.release)(self._user_id, self.channel_name)

    async def _shutdown(self, code: CloseCode) -> None:
        """Close with ``code``; nothing more is sent or processed afterwards."""
        if self._closing:
            return
        self._closing = True
        await self.close(code=int(code))

    async def _join_groups(self) -> None:
        """Join (or re-join, refreshing the layer's group expiry) the socket's groups."""
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        assert self._user_id is not None  # noqa: S101
        for group in (map_group(self._map_id), user_group(self._user_id)):
            await self.channel_layer.group_add(group, self.channel_name)
            # Recorded as soon as it is joined, so cleanup discards partial joins too.
            if group not in self._joined:
                self._joined.append(group)

    # ------------------------------------------------------------ authorization

    async def _read_generations(self) -> revocation.Generations | None:
        """Read the user's and the map's revocation tokens (``None`` without Redis)."""
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        assert self._user_id is not None  # noqa: S101
        try:
            return await in_thread(revocation.generations)(self._user_id, self._map_id)
        except RealtimeUnavailable:
            return None

    async def _establish_generations(self) -> tuple[str, str] | None:
        """Create missing tokens and return the ones in place (``None`` without Redis)."""
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        assert self._user_id is not None  # noqa: S101
        try:
            return await in_thread(revocation.establish)(self._user_id, self._map_id)
        except RealtimeUnavailable:
            return None

    async def _load_access(self) -> Access | None:
        """Re-read the authorization from PostgreSQL; close and return ``None`` when gone.

        The revocation tokens are established and read *before* the database:
        a revocation that commits afterwards rewrites one of them, so the next
        outbound message re-reads again. Without Redis nothing is cached and
        every outbound message re-reads PostgreSQL.
        """
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        assert self._user_id is not None  # noqa: S101
        assert self._session_id is not None  # noqa: S101
        generations = await self._establish_generations()
        try:
            access = await in_db(check_access)(
                user_id=self._user_id, session_id=self._session_id, map_id=self._map_id
            )
        except AccessDenied as denied:
            await self._shutdown(denied.code)
            return None
        except DatabaseError:
            logger.exception("realtime_access_check_failed")
            await self._shutdown(CloseCode.TRY_AGAIN_LATER)
            return None
        self._access = access
        self._generations = generations
        self._checked_at = time.monotonic()
        remaining = (access.session_expires_at - timezone.now()).total_seconds()
        self._session_deadline = self._checked_at + remaining
        return access

    async def _revalidate(self) -> None:
        """Refresh the cached authorization now (revocation event, period, renew, gate).

        A changed role is announced with a new ``hello`` *after* the lock is
        released, through the ordinary gate, which may re-read again.
        """
        async with self._revalidating:
            if self._closing:
                return
            previous = self._access
            access = await self._load_access()
            if access is None:
                return
            await self._join_groups()
            await self._refresh_lease()
            role_changed = previous is not None and previous.role != access.role
        if role_changed and not self._closing:
            # Role changed in place (for example editor -> viewer).
            await self._send_hello()

    async def _refresh_lease(self) -> None:
        """Keep the socket's slot; close if it was lost and the user is at the limit."""
        assert self._user_id is not None  # noqa: S101 - set by the handshake
        # The deadline counts from before the call: Redis extends the lease when
        # its script runs, which is never earlier than this instant.
        requested_at = time.monotonic()
        try:
            kept = await in_thread(sockets.refresh)(self._user_id, self.channel_name)
        except RealtimeUnavailable:
            logger.warning("realtime_socket_refresh_failed")
            if time.monotonic() >= self._lease_deadline:
                # Ownership of the slot can no longer be confirmed.
                await self._shutdown(CloseCode.TRY_AGAIN_LATER)
            return
        if not kept:
            self._leased = False
            await self._shutdown(CloseCode.TOO_MANY_CONNECTIONS)
            return
        self._lease_deadline = max(
            self._lease_deadline, requested_at + sockets.local_lease_seconds()
        )

    def _lease_held(self) -> bool:
        """Whether the slot lease is certainly still held in Redis (no I/O)."""
        return not self._closing and time.monotonic() < self._lease_deadline

    async def _lease_valid(self) -> bool:
        """Confirm the slot again once its lease ran out; ``True`` only while it is held.

        Closes with 1013 when even a successful confirmation came back too late.
        """
        if self._closing:
            return False
        if time.monotonic() >= self._lease_deadline:
            await self._refresh_lease()
            if not self._closing and not self._lease_held():
                await self._shutdown(CloseCode.TRY_AGAIN_LATER)
        return not self._closing

    async def _authorized(self) -> bool:
        """Whether the socket may send content now (the gate of every outbound message).

        Cheap when nothing changed: one Redis read of the user's and the map's
        revocation generations. A changed (or unreadable) generation, or a
        cache older than the period, re-reads PostgreSQL first. The lease is
        checked again after those waits, so a ``True`` means it is held at the
        moment of return; the caller sends or admits without awaiting first.
        """
        for _ in range(_GATE_ATTEMPTS):
            if self._closing or self._access is None or not await self._lease_valid():
                return False
            elapsed = time.monotonic() - self._checked_at
            stale = elapsed >= self._timings["REVALIDATE_INTERVAL_SECONDS"]
            if not stale:
                current = await self._read_generations()
                # A missing token is unknown, never unchanged.
                stale = self._generations is None or current != self._generations
            if stale:
                await self._revalidate()
            if self._lease_held():  # also False once closed
                return True
            # Closed, or the lease ran out during the waits above: check again.
        await self._shutdown(CloseCode.TRY_AGAIN_LATER)
        return False

    async def _watch(self) -> None:
        """Enforce the renew deadline, the idle timeout and the revalidation period."""
        try:
            while not self._closing:
                now = time.monotonic()
                idle_at = self._last_seen + self._timings["IDLE_TIMEOUT_SECONDS"]
                stale_at = self._checked_at + self._timings["REVALIDATE_INTERVAL_SECONDS"]
                ends_at = min(self._renew_deadline, self._session_deadline)
                due = min(ends_at, idle_at, stale_at, self._lease_deadline)
                if due > now:
                    await asyncio.sleep(due - now)
                elif now >= self._lease_deadline:
                    await self._lease_valid()
                elif now >= ends_at:
                    # auth.renew missed, or the session itself expired.
                    await self._shutdown(CloseCode.AUTHENTICATION_FAILED)
                elif now >= idle_at:
                    await self._shutdown(CloseCode.GOING_AWAY)
                else:
                    await self._revalidate()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("realtime_watchdog_failed")
            await self._shutdown(CloseCode.TRY_AGAIN_LATER)

    # ------------------------------------------------------------ inbound frames

    async def receive(  # noqa: PLR0911 - one early return per refusal
        self, text_data: str | None = None, bytes_data: bytes | None = None
    ) -> None:
        """Dispatch one client frame by its ``type``."""
        if self._closing:
            return
        self._last_seen = time.monotonic()
        if text_data is None:
            del bytes_data
            await self._shutdown(CloseCode.UNSUPPORTED_DATA)
            return
        if len(text_data.encode()) > MAX_FRAME_BYTES:
            await self._shutdown(CloseCode.MESSAGE_TOO_BIG)
            return
        # The frame budget comes before any Redis or PostgreSQL work.
        if not self._frames.take():
            await self._refuse(Reason.RATE_LIMITED, "Too many frames.")
            return
        message = _decode_frame(text_data)
        if isinstance(message, str):
            await self._refuse(Reason.INVALID_PAYLOAD, message)
            return
        kind = message.get("type")
        if not isinstance(kind, str):
            await self._refuse(Reason.INVALID_PAYLOAD, "A frame needs a string type.")
            return
        handlers: dict[str, Callable[[dict[str, Any]], Awaitable[None]]] = {
            "ping": self._on_ping,
            "auth.renew": self._on_auth_renew,
            "op.submit": self._on_op_submit,
            "presence.update": self._on_presence_update,
        }
        handler = handlers.get(kind)
        if handler is None:
            await self._refuse(Reason.INVALID_PAYLOAD, "Unknown message type.")
            return
        if kind in _CONTROL_TYPES and not self._controls.take():
            await self._refuse(Reason.RATE_LIMITED, f"Too many {kind} frames.")
            return
        await handler(message)

    async def _refuse(self, reason: Reason, detail: str) -> None:
        """Answer a refused frame with ``error`` and count it toward the abuse close."""
        await self._send_error(reason, detail)
        await self._note_rate_limited()

    async def _on_ping(self, message: dict[str, Any]) -> None:
        try:
            _PING.validate_python(message)
        except ValidationError:
            await self._refuse(Reason.INVALID_PAYLOAD, "ping has no members besides type.")
            return
        if not await self._authorized():
            return
        await self._presence_heartbeat()
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        version = await in_db(map_version)(self._map_id)
        await self._send_json({"type": "pong", "version": version})

    async def _on_auth_renew(self, message: dict[str, Any]) -> None:
        try:
            renew = _AUTH_RENEW.validate_python(message)
        except ValidationError:
            await self._shutdown(CloseCode.AUTHENTICATION_FAILED)
            return
        try:
            claims = await in_thread(tickets.consume)(renew.ticket)
        except RealtimeUnavailable:
            await self._send_error(Reason.SERVICE_UNAVAILABLE, "Try auth.renew again.")
            return
        # A socket is never authorized beyond its session: the fresh ticket must
        # come from the same AuthSession (refresh rotation keeps its id).
        if claims is None or (claims.user_id, claims.session_id, claims.map_id) != (
            self._user_id,
            self._session_id,
            self._map_id,
        ):
            await self._shutdown(CloseCode.AUTHENTICATION_FAILED)
            return
        await self._revalidate()
        if not self._closing:
            self._renew_deadline = time.monotonic() + self._timings["RENEW_INTERVAL_SECONDS"]

    async def _on_op_submit(  # noqa: PLR0911 - one early return per refusal
        self, message: dict[str, Any]
    ) -> None:
        try:
            identity = _IDENTITY.validate_python(message)
        except ValidationError:
            await self._refuse(
                Reason.INVALID_PAYLOAD, "op.submit needs a valid client_id and client_seq."
            )
            return
        if not await self._authorized():
            return
        access = self._access
        assert access is not None  # noqa: S101 - authorized
        if not access.can_submit:
            await self._send_reject(identity, Reason.FORBIDDEN, "Viewers cannot submit operations.")
            await self._note_rate_limited()
            return
        refusal = await self._admit_operation(access)
        if refusal is not None:
            await self._send_reject(identity, *refusal)
            return
        submission_document = {key: value for key, value in message.items() if key != "type"}
        try:
            submission = parsing.parse_submission(submission_document)
        except DomainError as error:
            await self._send_reject(identity, error.reason, _validation_detail(error), error.extra)
            return
        # The limiter call above may have outlasted the lease: confirm it before applying.
        if not self._lease_held() and not await self._authorized():
            return
        access = self._access
        assert access is not None  # noqa: S101 - authorized
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        try:
            result = await in_db(services.apply_operation)(
                map_id=self._map_id,
                actor=access.user,
                submission=submission,
                session_id=self._session_id,
            )
        except DomainError as error:
            if error.reason == Reason.AUTHENTICATION_FAILED:
                # The socket's session ended (revoked or expired), checked under lock.
                await self._shutdown(CloseCode.AUTHENTICATION_FAILED)
                return
            await self._send_reject(identity, error.reason, error.detail, error.extra)
            if error.reason in _ACCESS_REASONS:
                await self._revalidate()
            return
        operation = result.operation
        await self._send_json(
            {
                "type": "op.ack",
                "client_id": operation["client_id"],
                "client_seq": operation["client_seq"],
                "seq": operation["seq"],
                "op": operation,
            }
        )

    # ------------------------------------------------------------ channel-layer events

    async def op_broadcast(self, event: dict[str, Any]) -> None:
        """Forward a committed operation of the map (``groups.OP_BROADCAST_EVENT``)."""
        await self._send_json({"type": "op.broadcast", **event["op"]})

    async def realtime_revalidate(self, event: dict[str, Any]) -> None:
        """Re-read the authorization (``groups.REVALIDATE_EVENT``, from revocation)."""
        del event
        await self._revalidate()

    async def presence_snapshot(self, event: dict[str, Any]) -> None:
        """Forward the map's presence after a join or leave (not to its originator)."""
        if event["origin"] == self.connection_id:
            return
        await self._send_json({"type": "presence.snapshot", "presence": event["presence"]})

    async def presence_update(self, event: dict[str, Any]) -> None:
        """Forward another connection's presence state, cursor included."""
        entry = event["entry"]
        if entry["connection_id"] == self.connection_id:
            return
        await self._send_json({"type": "presence.update", **entry})

    # ------------------------------------------------------------ rate limits

    async def _admit_operation(self, access: Access) -> tuple[Reason, str] | None:
        """Take one token from the user's and this connection's operation buckets.

        The user bucket is the one REST submissions, undos and redos draw
        from (``common.ratelimit``). Returns the rejection, if any.
        """
        buckets = ratelimit.operation_buckets(access.user.pk, self.connection_id)
        try:
            decision = await ratelimit.get_limiter().atake(*buckets)
        except ratelimit.RateLimitUnavailable:
            logger.warning("realtime_rate_limit_unavailable")
            return Reason.SERVICE_UNAVAILABLE, "The rate limit cannot be checked; try again."
        if decision.allowed:
            # An admitted operation does not end the current run of refusals.
            return None
        await self._note_bucket_refusal(decision.retry_after)
        return Reason.RATE_LIMITED, f"Too many operations; retry in {decision.retry_after:.3f} s."

    async def _note_bucket_refusal(self, retry_after: float) -> None:
        """Count a token-bucket refusal toward the abuse close, after a grace period.

        Frames already in flight when the first ``RATE_LIMITED`` goes out (a burst,
        or the unacknowledged submissions an honest client resends right after
        reconnecting) are refused but not counted: only refusals at least
        ``RATE_LIMIT_GRACE_SECONDS`` into a run of refusals count. A run ends
        only after a quiet interval: no refusal for ``RATE_LIMIT_GRACE_SECONDS``
        and the advertised ``retry in`` time passed. Admitted operations in
        between do not end it, so a client that keeps sending into an empty
        bucket (some frames admitted as it refills, the others refused) gets one
        grace per burst, while one that backs off as told starts afresh. Every
        refused frame is still charged nothing and applies nothing, so the grace
        cannot admit new work.
        """
        now = time.monotonic()
        grace = self._timings["RATE_LIMIT_GRACE_SECONDS"]
        started = self._limited_since
        if started is None or (now - self._last_refused >= grace and now >= self._retry_at):
            started = self._limited_since = now
        self._last_refused = now
        self._retry_at = max(self._retry_at, now + retry_after)
        if now - started >= grace:
            await self._note_rate_limited()

    async def _note_rate_limited(self) -> None:
        """Close with 4429 after ``ABUSE_REJECTIONS`` refusals within the window."""
        now = time.monotonic()
        window = self._timings["ABUSE_WINDOW_SECONDS"]
        self._rate_limited.append(now)
        while self._rate_limited and self._rate_limited[0] <= now - window:
            self._rate_limited.popleft()
        if len(self._rate_limited) >= self._timings["ABUSE_REJECTIONS"]:
            logger.warning("realtime_rate_limit_abuse")
            await self._shutdown(CloseCode.TOO_MANY_CONNECTIONS)

    # ------------------------------------------------------------ presence

    async def _on_presence_update(self, message: dict[str, Any]) -> None:
        """Store (cursor excluded) and fan out the sender's presence state."""
        try:
            update = _PRESENCE_UPDATE.validate_python(message)
        except ValidationError as error:
            details = error.errors(include_url=False, include_input=False)
            where = ", ".join(_safe_path(item["loc"]) for item in details[:5])
            await self._refuse(Reason.INVALID_PAYLOAD, f"Invalid presence.update ({where}).")
            return
        if not await self._authorized():
            return
        try:
            decision = await ratelimit.get_limiter().atake(
                ratelimit.presence_bucket(self.connection_id)
            )
        except ratelimit.RateLimitUnavailable:
            logger.warning("realtime_rate_limit_unavailable")
            await self._send_error(Reason.SERVICE_UNAVAILABLE, "presence.update was dropped.")
            return
        if not decision.allowed:
            await self._send_error(
                Reason.RATE_LIMITED,
                f"Too many presence updates; retry in {decision.retry_after:.3f} s.",
            )
            await self._note_bucket_refusal(decision.retry_after)
            return
        # The limiter call above may have outlasted the lease: the join confirms it.
        state = update.state.model_dump(mode="json", exclude_unset=True)
        self._presence_state = state
        if not await self._presence_join():
            await self._send_error(Reason.SERVICE_UNAVAILABLE, "presence.update was dropped.")
            return
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        assert self._user_id is not None  # noqa: S101
        entry = {"connection_id": self.connection_id, "user_id": str(self._user_id), "state": state}
        if not self._lease_held() and not await self._authorized():
            return
        await self.channel_layer.group_send(
            map_group(self._map_id), {"type": PRESENCE_UPDATE_EVENT, "entry": entry}
        )

    async def _presence_join(self) -> bool:
        """Store this connection's entry (restarting its expiry).

        ``False`` without Redis, or when the lease cannot be confirmed (then
        nothing is stored and the socket is closing).
        """
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        if not await self._lease_valid():
            return False
        try:
            await get_presence_store().ajoin(
                self._map_id, self.connection_id, user_id=self._user_id, state=self._presence_state
            )
        except PresenceUnavailable:
            logger.warning("realtime_presence_unavailable")
            return False
        self._present = True
        return True

    async def _presence_heartbeat(self) -> None:
        """Refresh this connection's entry on ``ping`` (re-join if it expired)."""
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        try:
            alive = await get_presence_store().arefresh(self._map_id, self.connection_id)
        except PresenceUnavailable:
            logger.warning("realtime_presence_unavailable")
            return
        if not alive:
            await self._presence_join()

    async def _read_presence(self) -> list[dict[str, Any]]:
        """Return the map's presence entries (empty without Redis: presence is best effort)."""
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        try:
            entries = await get_presence_store().asnapshot(self._map_id)
        except PresenceUnavailable:
            logger.warning("realtime_presence_unavailable")
            return []
        return [dataclasses.asdict(entry) for entry in entries]

    async def _publish_presence_snapshot(self, *, leaving: bool = False) -> None:
        """Tell the other sockets of the map who is present now.

        An active socket publishes only while its lease is confirmed, checked
        after the snapshot read; the removal notice of a ``leaving`` socket
        always goes out.
        """
        assert self._map_id is not None  # noqa: S101 - set by the handshake
        event = {
            "type": PRESENCE_SNAPSHOT_EVENT,
            "origin": self.connection_id,
            "presence": await self._read_presence(),
        }
        if not leaving and not await self._lease_valid():
            return
        await self.channel_layer.group_send(map_group(self._map_id), event)

    async def _presence_leave(self) -> None:
        """Remove this connection's entry on close and tell the others."""
        if not self._present or self._map_id is None:
            return
        self._present = False
        try:
            await get_presence_store().aleave(self._map_id, self.connection_id)
        except PresenceUnavailable:
            logger.warning("realtime_presence_unavailable")
            return
        await self._publish_presence_snapshot(leaving=True)

    # ------------------------------------------------------------ outbound frames

    async def _send_json(self, message: dict[str, Any]) -> None:
        """Send one content-bearing frame, gated immediately before the send.

        The gate (:meth:`_authorized`: revocation tokens, a PostgreSQL re-read
        on any change, the lease) runs after the frame's content was gathered
        and right before it leaves; nothing is awaited in between.
        """
        if self._closing or not await self._authorized():
            return
        await self._send_frame(message)

    async def _send_frame(self, message: dict[str, Any]) -> None:
        """Write a frame without the gate.

        Only for content-free ``error`` frames and for frames whose gate just passed.
        """
        if self._closing:
            return
        await self.send(text_data=frame_text(message))

    async def _send_hello(self) -> None:
        """Send ``hello``: gather presence first, then pass the gate, then send at once.

        If the gate re-read the authorization (role, version), the content is
        gathered again with the new state.
        """
        for _ in range(_HELLO_ATTEMPTS):
            checked_at = self._checked_at
            presence = await self._read_presence()
            if self._closing or not await self._authorized():
                return
            if self._checked_at != checked_at:
                continue  # re-read meanwhile: rebuild with the current access
            access = self._access
            assert access is not None  # noqa: S101 - authorized
            await self._send_frame(
                {
                    "type": "hello",
                    "connection_id": self.connection_id,
                    "version": access.version,
                    "role": access.role.value,
                    "presence": presence,
                }
            )
            return
        # The authorization keeps changing under us; let the client reconnect.
        await self._shutdown(CloseCode.TRY_AGAIN_LATER)

    async def _send_error(self, reason: Reason, detail: str) -> None:
        await self._send_frame({"type": "error", "reason": reason.value, "detail": detail})

    async def _send_reject(
        self,
        identity: _Identity,
        reason: Reason,
        detail: str,
        extra: dict[str, Any] | None = None,
    ) -> None:
        message: dict[str, Any] = {
            "type": "op.reject",
            "client_id": str(identity.client_id),
            "client_seq": identity.client_seq,
            "reason": reason.value,
            "detail": detail,
        }
        for name in ("current", "limit", "maximum"):
            if extra and name in extra:
                message[name] = extra[name]
        await self._send_json(message)
