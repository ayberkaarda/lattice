"""Contract models of the realtime protocol (specification 4.6).

Every frame is one JSON object whose ``type`` names the message. The models
below describe each message exactly; they are exported to
``contracts/shared-types/`` next to the operation models
(``manage.py export_shared_types``) and the frontend types and validators are
generated from those files.

* ``op.submit`` is an operation submission (``OperationSubmission``) with
  ``type`` added; ``op.broadcast`` is a canonical operation
  (``CanonicalOperation``) with ``type`` added. Both are unions discriminated
  by ``kind``, one branch per operation kind, so a client validates them with
  the same rules as the REST bodies.
* ``op.ack`` carries the canonical operation in ``op``; clients deduplicate
  the ack and the broadcast of their own submission by ``seq``.
* ``hello`` and ``pong`` carry the current map version (the watermark): a
  value above the client's version means it missed operations and must catch
  up with ``GET maps/{id}/operations/?since=<version>``.

The same rules as for the operation models apply: unknown members are
rejected and values are never coerced (:class:`ContractModel`).
"""

from enum import IntEnum
from typing import Annotated, Final, Literal

from pydantic import Field, TypeAdapter

from apps.operations.schemas import (
    CanonicalOperation,
    ClientSeq,
    ContractModel,
    LinkCreateOperation,
    LinkCreateSubmission,
    LinkDeleteOperation,
    LinkDeleteSubmission,
    LinkRestoreOperation,
    LinkState,
    LinkUpdateOperation,
    LinkUpdateSubmission,
    MapUpdateSettingsOperation,
    MapUpdateSettingsSubmission,
    MapVersion,
    NodeCreateOperation,
    NodeCreateSubmission,
    NodeDeleteOperation,
    NodeDeleteSubmission,
    NodeMoveOperation,
    NodeMoveSubmission,
    NodeRestoreOperation,
    NodeState,
    NodeUpdateStyleOperation,
    NodeUpdateStyleSubmission,
    NodeUpdateTextOperation,
    NodeUpdateTextSubmission,
    Seq,
    Uuid,
)
from common.exceptions import Reason

__all__ = [
    "MAX_FRAME_BYTES",
    "OP_BROADCAST_ADAPTER",
    "OP_SUBMIT_ADAPTER",
    "TICKET_PATTERN",
    "AuthRenewMessage",
    "CloseCode",
    "Cursor",
    "ErrorMessage",
    "HelloMessage",
    "IssuedTicket",
    "MemberRole",
    "OpAckMessage",
    "OpBroadcastMessage",
    "OpRejectMessage",
    "OpSubmitMessage",
    "PingMessage",
    "PongMessage",
    "PresenceBroadcastMessage",
    "PresenceEntry",
    "PresenceSnapshotMessage",
    "PresenceState",
    "PresenceUpdateMessage",
    "TicketCreate",
]

#: Largest WebSocket frame a client may send (specification 2.3); the server
#: also runs with ``uvicorn --ws-max-size 65536``.
MAX_FRAME_BYTES: Final = 64 * 1024
#: 32 random bytes in unpadded base64url (``secrets.token_urlsafe(32)``).
TICKET_PATTERN: Final = r"^[A-Za-z0-9_-]{43}$"

Ticket = Annotated[str, Field(pattern=TICKET_PATTERN)]
MemberRole = Literal["owner", "editor", "viewer"]


class CloseCode(IntEnum):
    """WebSocket close codes used by the server.

    4401: authentication failed, the session ended or auth.renew was missed;
    4403: not a member or access revoked; 4410: the map is archived;
    4429: too many open sockets for the user (or sustained rate-limit abuse).
    1001 closes a connection that was silent for too long, 1003 a binary
    frame, 1009 a frame above 64 kB, 1013 a temporarily unavailable server.
    """

    NORMAL = 1000
    GOING_AWAY = 1001
    UNSUPPORTED_DATA = 1003
    MESSAGE_TOO_BIG = 1009
    TRY_AGAIN_LATER = 1013
    AUTHENTICATION_FAILED = 4401
    FORBIDDEN = 4403
    MAP_ARCHIVED = 4410
    TOO_MANY_CONNECTIONS = 4429


# ---------------------------------------------------------------- REST: tickets


class TicketCreate(ContractModel):
    """Body of ``POST realtime/tickets/``: the map the socket will open."""

    map_id: Uuid


class IssuedTicket(ContractModel):
    """A one-time ticket for ``ws/maps/{map_id}/?ticket=<ticket>`` or ``auth.renew``."""

    ticket: Ticket
    expires_in: int = Field(description="Seconds until the ticket expires unused.")


# ---------------------------------------------------------------- presence state

#: Canvas coordinates are bounded so that every client renders them exactly.
Coordinate = Annotated[float, Field(ge=-1e7, le=1e7)]
#: Most node ids one presence entry may list as selected.
MAX_SELECTION: Final = 100


class Cursor(ContractModel):
    """Pointer position in canvas coordinates (broadcast, never stored)."""

    x: Coordinate
    y: Coordinate


class PresenceState(ContractModel):
    """What a connection shows the other members; every member is optional.

    ``cursor`` is relayed to the other sockets but never stored, so it is
    absent from ``hello`` and ``presence.snapshot`` entries.
    """

    cursor: Cursor | None = None
    selection: list[Uuid] | None = Field(default=None, max_length=MAX_SELECTION)
    editing: Uuid | None = None


class PresenceEntry(ContractModel):
    """One connection present on the map (multiple tabs of a user are separate entries)."""

    connection_id: str = Field(min_length=1, max_length=128)
    user_id: Uuid
    state: PresenceState


# ---------------------------------------------------------------- client -> server


class PresenceUpdateMessage(ContractModel):
    """Replaces the sender's presence state (any member, at most 10 per second)."""

    type: Literal["presence.update"]
    state: PresenceState


class PingMessage(ContractModel):
    """Heartbeat (every 25 s); answered with ``pong`` carrying the map version."""

    type: Literal["ping"]


class AuthRenewMessage(ContractModel):
    """Renews the socket's authorization with a fresh ticket (at least every 15 min)."""

    type: Literal["auth.renew"]
    ticket: Ticket


class _OpSubmit(ContractModel):
    type: Literal["op.submit"]


class OpSubmitNodeCreate(_OpSubmit, NodeCreateSubmission):
    """``op.submit`` of ``node.create``."""


class OpSubmitNodeUpdateText(_OpSubmit, NodeUpdateTextSubmission):
    """``op.submit`` of ``node.update_text``."""


class OpSubmitNodeUpdateStyle(_OpSubmit, NodeUpdateStyleSubmission):
    """``op.submit`` of ``node.update_style``."""


class OpSubmitNodeMove(_OpSubmit, NodeMoveSubmission):
    """``op.submit`` of ``node.move``."""


class OpSubmitNodeDelete(_OpSubmit, NodeDeleteSubmission):
    """``op.submit`` of ``node.delete``."""


class OpSubmitLinkCreate(_OpSubmit, LinkCreateSubmission):
    """``op.submit`` of ``link.create``."""


class OpSubmitLinkUpdate(_OpSubmit, LinkUpdateSubmission):
    """``op.submit`` of ``link.update``."""


class OpSubmitLinkDelete(_OpSubmit, LinkDeleteSubmission):
    """``op.submit`` of ``link.delete``."""


class OpSubmitMapUpdateSettings(_OpSubmit, MapUpdateSettingsSubmission):
    """``op.submit`` of ``map.update_settings``."""


OpSubmitMessage = Annotated[
    OpSubmitNodeCreate
    | OpSubmitNodeUpdateText
    | OpSubmitNodeUpdateStyle
    | OpSubmitNodeMove
    | OpSubmitNodeDelete
    | OpSubmitLinkCreate
    | OpSubmitLinkUpdate
    | OpSubmitLinkDelete
    | OpSubmitMapUpdateSettings,
    Field(discriminator="kind"),
]
"""``{type: "op.submit", client_id, client_seq, kind, payload}`` (owners and editors)."""

OP_SUBMIT_ADAPTER: Final[TypeAdapter[OpSubmitMessage]] = TypeAdapter(OpSubmitMessage)

# ---------------------------------------------------------------- server -> client


class HelloMessage(ContractModel):
    """First message of every connection; sent again when the caller's role changes.

    ``connection_id`` identifies this connection in presence entries; ``presence``
    lists every connection on the map, this one included.
    """

    type: Literal["hello"]
    connection_id: str = Field(min_length=1, max_length=128)
    version: MapVersion
    role: MemberRole
    presence: list[PresenceEntry]


class PresenceSnapshotMessage(ContractModel):
    """Every connection present on the map; sent whenever a connection joins or leaves."""

    type: Literal["presence.snapshot"]
    presence: list[PresenceEntry]


class PresenceBroadcastMessage(ContractModel):
    """Another connection changed its presence state (``cursor`` included)."""

    type: Literal["presence.update"]
    connection_id: str = Field(min_length=1, max_length=128)
    user_id: Uuid
    state: PresenceState


class OpAckMessage(ContractModel):
    """The caller's submission was accepted (or is a replay of an accepted one)."""

    type: Literal["op.ack"]
    client_id: Uuid
    client_seq: ClientSeq
    seq: Seq
    op: CanonicalOperation


class OpRejectMessage(ContractModel):
    """The caller's submission was rejected; nothing changed.

    ``current`` is the server state of the node or link on ``VERSION_CONFLICT``;
    ``limit`` and ``maximum`` name the limit on ``LIMIT_EXCEEDED``. For
    ``UNDO_CONFLICT`` the sub-reason is in ``detail``.
    """

    type: Literal["op.reject"]
    client_id: Uuid
    client_seq: ClientSeq
    reason: Reason
    detail: str
    current: NodeState | LinkState | None = None
    limit: str | None = None
    maximum: int | None = None


class _OpBroadcast(ContractModel):
    type: Literal["op.broadcast"]


class OpBroadcastNodeCreate(_OpBroadcast, NodeCreateOperation):
    """``op.broadcast`` of ``node.create``."""


class OpBroadcastNodeUpdateText(_OpBroadcast, NodeUpdateTextOperation):
    """``op.broadcast`` of ``node.update_text``."""


class OpBroadcastNodeUpdateStyle(_OpBroadcast, NodeUpdateStyleOperation):
    """``op.broadcast`` of ``node.update_style``."""


class OpBroadcastNodeMove(_OpBroadcast, NodeMoveOperation):
    """``op.broadcast`` of ``node.move``."""


class OpBroadcastNodeDelete(_OpBroadcast, NodeDeleteOperation):
    """``op.broadcast`` of ``node.delete``."""


class OpBroadcastNodeRestore(_OpBroadcast, NodeRestoreOperation):
    """``op.broadcast`` of ``node.restore`` (undo and redo only)."""


class OpBroadcastLinkCreate(_OpBroadcast, LinkCreateOperation):
    """``op.broadcast`` of ``link.create``."""


class OpBroadcastLinkUpdate(_OpBroadcast, LinkUpdateOperation):
    """``op.broadcast`` of ``link.update``."""


class OpBroadcastLinkDelete(_OpBroadcast, LinkDeleteOperation):
    """``op.broadcast`` of ``link.delete``."""


class OpBroadcastLinkRestore(_OpBroadcast, LinkRestoreOperation):
    """``op.broadcast`` of ``link.restore`` (undo and redo only)."""


class OpBroadcastMapUpdateSettings(_OpBroadcast, MapUpdateSettingsOperation):
    """``op.broadcast`` of ``map.update_settings``."""


OpBroadcastMessage = Annotated[
    OpBroadcastNodeCreate
    | OpBroadcastNodeUpdateText
    | OpBroadcastNodeUpdateStyle
    | OpBroadcastNodeMove
    | OpBroadcastNodeDelete
    | OpBroadcastNodeRestore
    | OpBroadcastLinkCreate
    | OpBroadcastLinkUpdate
    | OpBroadcastLinkDelete
    | OpBroadcastLinkRestore
    | OpBroadcastMapUpdateSettings,
    Field(discriminator="kind"),
]
"""A committed operation of the map (any member's, REST or realtime, undo and redo too)."""

OP_BROADCAST_ADAPTER: Final[TypeAdapter[OpBroadcastMessage]] = TypeAdapter(OpBroadcastMessage)


class PongMessage(ContractModel):
    """Answer to ``ping`` with the current map version (the watermark)."""

    type: Literal["pong"]
    version: MapVersion


class ErrorMessage(ContractModel):
    """A frame could not be processed (not JSON, unknown type, invalid members)."""

    type: Literal["error"]
    reason: Reason
    detail: str
