"""Contract models of the operation log: the single schema source.

Every operation a client submits, every inverse stored next to an operation
and every canonical operation the server acknowledges and broadcasts is
described here. The JSON Schemas in ``contracts/shared-types/`` are exported
from these models (``manage.py export_shared_types``), and the frontend types
and validators are generated from those files, so a rule is stated once.

Rules shared by all models:

* Unknown members are rejected (``extra="forbid"``) and values are never
  coerced (``strict=True``): ``"5"`` is not an integer and ``1`` is not a
  string. Undo and redo metadata never travels in a payload.
* Every rule is expressible in JSON Schema, so the generated validators accept
  and reject exactly what these models do. Rules that need the database or
  compare two members (``source_id != target_id``, a move into the node's own
  subtree, whether an anchor is a sibling) belong to the operation service.
* Identifiers are lower-case, hyphenated UUID strings. Identifiers of new rows
  chosen by clients (``node.create`` ``node_id``, ``link.create`` ``link_id``)
  must be version 7.
* ``style`` and ``settings`` never hold ``null``. In their merge patches
  (RFC 7396) ``null`` therefore always means "remove this key", and an inverse
  patch uses ``null`` for keys that were absent before.
* Sequence numbers and versions stay within ``Number.MAX_SAFE_INTEGER`` so
  that browsers read them exactly.
* Timestamps are RFC 3339 strings in UTC with exactly six fractional digits
  (``2026-01-02T03:04:05.678901Z``), so equal instants have equal strings and
  strings sort like instants.
"""

import json
import re
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from enum import StrEnum
from typing import Annotated, Final, Literal, TypedDict
from uuid import UUID

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    TypeAdapter,
    WithJsonSchema,
    with_config,
)
from pydantic_core import PydanticCustomError

from common.exceptions import Reason

__all__ = [
    "CLIENT_KINDS",
    "INVERSE_ADAPTER",
    "INVERSE_KINDS",
    "LINK_LABEL_MAX_LENGTH",
    "MAX_SAFE_INTEGER",
    "NODE_TEXT_MAX_LENGTH",
    "OPERATION_ADAPTER",
    "OPERATION_KINDS",
    "POSITION_KEY_MAX_LENGTH",
    "SERVER_ONLY_KINDS",
    "SETTINGS_MAX_BYTES",
    "STYLE_MAX_BYTES",
    "SUBMISSION_ADAPTER",
    "TIMESTAMP_PATTERN",
    "UUID7_PATTERN",
    "UUID_PATTERN",
    "CanonicalOperation",
    "ContractModel",
    "InverseOperation",
    "LinkCreateOperation",
    "LinkCreatePayload",
    "LinkCreateResult",
    "LinkCreateSubmission",
    "LinkDeleteInverse",
    "LinkDeleteOperation",
    "LinkDeletePayload",
    "LinkDeleteResult",
    "LinkDeleteSubmission",
    "LinkRestoreInverse",
    "LinkRestoreOperation",
    "LinkRestorePayload",
    "LinkRestoreResult",
    "LinkState",
    "LinkUpdateInverse",
    "LinkUpdateInversePayload",
    "LinkUpdateOperation",
    "LinkUpdatePayload",
    "LinkUpdateResult",
    "LinkUpdateSubmission",
    "MapUpdateSettingsInverse",
    "MapUpdateSettingsOperation",
    "MapUpdateSettingsPayload",
    "MapUpdateSettingsResult",
    "MapUpdateSettingsSubmission",
    "NodeCreateOperation",
    "NodeCreatePayload",
    "NodeCreateResult",
    "NodeCreateSubmission",
    "NodeDeleteInverse",
    "NodeDeleteOperation",
    "NodeDeletePayload",
    "NodeDeleteResult",
    "NodeDeleteSubmission",
    "NodeMoveInverse",
    "NodeMoveOperation",
    "NodeMovePayload",
    "NodeMoveResult",
    "NodeMoveSubmission",
    "NodePlacement",
    "NodeRestoreInverse",
    "NodeRestoreOperation",
    "NodeRestorePayload",
    "NodeRestoreResult",
    "NodeState",
    "NodeUpdateStyleInverse",
    "NodeUpdateStyleOperation",
    "NodeUpdateStylePayload",
    "NodeUpdateStyleResult",
    "NodeUpdateStyleSubmission",
    "NodeUpdateTextInverse",
    "NodeUpdateTextInversePayload",
    "NodeUpdateTextOperation",
    "NodeUpdateTextPayload",
    "NodeUpdateTextResult",
    "NodeUpdateTextSubmission",
    "OperationKind",
    "OperationSubmission",
    "Reason",
    "Settings",
    "SettingsPatch",
    "Style",
    "StylePatch",
    "UndoConflictReason",
    "UndoRedoRequest",
    "encoded_size",
    "format_timestamp",
]

# ---------------------------------------------------------------- limits

#: Largest integer a JavaScript number represents exactly (2**53 - 1).
MAX_SAFE_INTEGER: Final = 9_007_199_254_740_991
#: ``Operation.client_seq`` is a 32-bit column.
CLIENT_SEQ_MAX: Final = 2_147_483_647
#: Node and link versions are 32-bit columns.
VERSION_MAX: Final = 2_147_483_647

NODE_TEXT_MAX_LENGTH: Final = 2000
LINK_LABEL_MAX_LENGTH: Final = 200
POSITION_KEY_MAX_LENGTH: Final = 64
#: Size limits of the stored JSON documents, checked by the service after a merge.
STYLE_MAX_BYTES: Final = 4 * 1024
SETTINGS_MAX_BYTES: Final = 8 * 1024

UUID_PATTERN: Final = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
#: Version nibble 7 and the RFC 9562 variant bits (``10xx``).
UUID7_PATTERN: Final = r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
#: Fractional-index keys: canonical base-62 ASCII (never ending in ``0``),
#: compared byte-wise like ``COLLATE "C"``. Same rule as
#: ``apps.maps.ordering.KEY_PATTERN`` and the database check.
POSITION_KEY_PATTERN: Final = r"^[0-9A-Za-z]*[1-9A-Za-z]$"
COLOR_PATTERN: Final = r"^#[0-9a-f]{6}$"
#: RFC 3339 date-time in UTC with microseconds (see :func:`format_timestamp`).
TIMESTAMP_PATTERN: Final = (
    r"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
    r"T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{6}Z$"
)
#: PostgreSQL text cannot hold NUL characters.
NO_NUL_PATTERN: Final = r"^[^\x00]*$"


def encoded_size(value: Mapping[str, object]) -> int:
    """Return the size in bytes of ``value`` as compact UTF-8 JSON.

    The service compares this with :data:`STYLE_MAX_BYTES` and
    :data:`SETTINGS_MAX_BYTES` after applying a merge patch.
    """
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


def format_timestamp(value: datetime) -> str:
    """Return an aware datetime in the canonical form of :data:`TIMESTAMP_PATTERN`."""
    if value.utcoffset() is None:
        msg = "Timestamps must be timezone-aware"
        raise ValueError(msg)
    return value.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


# ---------------------------------------------------------------- scalar types

_UUID_ERROR: Final = "uuid_format"
_UUID_MESSAGE: Final = "Input should be a {label} in lower-case hyphenated form"
_EMPTY_PATCH_ERROR: Final = "empty_patch"
_EMPTY_PATCH_MESSAGE: Final = "A patch must change at least one key"


def _uuid_validator(pattern: str, label: str) -> Callable[[object], UUID]:
    compiled = re.compile(pattern)

    def validate(value: object) -> UUID:
        text = str(value) if isinstance(value, UUID) else value
        if not isinstance(text, str) or compiled.fullmatch(text) is None:
            raise PydanticCustomError(_UUID_ERROR, _UUID_MESSAGE, {"label": label})
        return UUID(text)

    return validate


Uuid = Annotated[
    UUID,
    BeforeValidator(_uuid_validator(UUID_PATTERN, "UUID")),
    WithJsonSchema({"type": "string", "pattern": UUID_PATTERN}),
]
"""Any UUID, as a lower-case hyphenated string."""

Uuid7 = Annotated[
    UUID,
    BeforeValidator(_uuid_validator(UUID7_PATTERN, "version 7 UUID")),
    WithJsonSchema({"type": "string", "pattern": UUID7_PATTERN}),
]
"""A version 7 UUID, as a lower-case hyphenated string (ids of new rows)."""

Seq = Annotated[int, Field(ge=1, le=MAX_SAFE_INTEGER)]
"""An operation sequence number of a map (``seq >= 1``)."""

MapVersion = Annotated[int, Field(ge=0, le=MAX_SAFE_INTEGER)]
"""A map version a client observed (``0`` for a map without operations)."""

ClientSeq = Annotated[int, Field(ge=1, le=CLIENT_SEQ_MAX)]
"""The per-client submission counter."""

Version = Annotated[int, Field(ge=1, le=VERSION_MAX)]
"""The version of a node or link; a new row starts at 1."""

Timestamp = Annotated[str, Field(pattern=TIMESTAMP_PATTERN)]
"""An instant as an RFC 3339 UTC string with microseconds (``...T03:04:05.678901Z``).

Kept as a string so that what is accepted is what is sent: a parsed datetime
would drop the fractional part of whole seconds when serialized again.
"""

NodeText = Annotated[str, Field(max_length=NODE_TEXT_MAX_LENGTH, pattern=NO_NUL_PATTERN)]
LinkLabel = Annotated[
    str, Field(min_length=1, max_length=LINK_LABEL_MAX_LENGTH, pattern=NO_NUL_PATTERN)
]
PositionKey = Annotated[
    str, Field(min_length=1, max_length=POSITION_KEY_MAX_LENGTH, pattern=POSITION_KEY_PATTERN)
]
Color = Annotated[str, Field(pattern=COLOR_PATTERN)]
Icon = Literal[
    "star",
    "flag",
    "check",
    "alert",
    "question",
    "idea",
    "heart",
    "bookmark",
    "clock",
    "user",
    "link",
    "lock",
]
Layout = Literal["radial", "horizontal"]
#: The map accent, one hue of the categorical palette.
Theme = Literal["clay", "ochre", "moss", "fern", "lagoon", "cobalt", "iris", "orchid"]

# ---------------------------------------------------------------- style and settings

_DOCUMENT_CONFIG = ConfigDict(extra="forbid", strict=True)
_PATCH_CONFIG = ConfigDict(extra="forbid", strict=True, json_schema_extra={"minProperties": 1})


@with_config(_DOCUMENT_CONFIG)
class Style(TypedDict, total=False):
    """Visual style of a node. Keys are optional and never ``null``."""

    color: Color
    icon: Icon


@with_config(_PATCH_CONFIG)
class StylePatch(TypedDict, total=False):
    """RFC 7396 merge patch of a node style: ``null`` removes the key."""

    color: Color | None
    icon: Icon | None


@with_config(_DOCUMENT_CONFIG)
class Settings(TypedDict, total=False):
    """Map settings. Keys are optional and never ``null``."""

    layout: Layout
    theme: Theme


@with_config(_PATCH_CONFIG)
class SettingsPatch(TypedDict, total=False):
    """RFC 7396 merge patch of map settings: ``null`` removes the key."""

    layout: Layout | None
    theme: Theme | None


def _require_members[T: Mapping[str, object]](patch: T) -> T:
    if not patch:
        raise PydanticCustomError(_EMPTY_PATCH_ERROR, _EMPTY_PATCH_MESSAGE)
    return patch


NonEmptyStylePatch = Annotated[StylePatch, AfterValidator(_require_members)]
NonEmptySettingsPatch = Annotated[SettingsPatch, AfterValidator(_require_members)]

# ---------------------------------------------------------------- payloads


class ContractModel(BaseModel):
    """Base of every contract model: strict, closed and immutable."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class NodeCreatePayload(ContractModel):
    """Create a node under ``parent_id``, after the sibling ``after_id`` (``null``: first)."""

    node_id: Uuid7
    parent_id: Uuid
    after_id: Uuid | None
    text: NodeText
    style: Style


class NodeUpdateTextPayload(ContractModel):
    """Replace the text of a node that is still at ``prev_version``."""

    node_id: Uuid
    text: NodeText
    prev_version: Version


class NodeUpdateTextInversePayload(ContractModel):
    """Inverse of a text update: restore the previous text (no version precondition)."""

    node_id: Uuid
    text: NodeText


class NodeUpdateStylePayload(ContractModel):
    """Merge ``style_patch`` into the style of a node (last writer wins per key)."""

    node_id: Uuid
    style_patch: NonEmptyStylePatch


class NodeMovePayload(ContractModel):
    """Move a node under ``parent_id``, after the sibling ``after_id`` (``null``: first)."""

    node_id: Uuid
    parent_id: Uuid
    after_id: Uuid | None


class NodeDeletePayload(ContractModel):
    """Delete the subtree of a node unless it changed after map version ``base_seq``.

    ``base_seq`` is the map version the client saw: ``0`` for a map without
    operations, never above the current version.
    """

    node_id: Uuid
    base_seq: MapVersion


class NodeRestorePayload(ContractModel):
    """Revive the rows deleted by operation ``deleted_by_seq`` (undo and redo only)."""

    node_id: Uuid
    deleted_by_seq: Seq


class LinkCreatePayload(ContractModel):
    """Create a cross-link between two live nodes of the map."""

    link_id: Uuid7
    source_id: Uuid
    target_id: Uuid
    label: LinkLabel | None


class LinkUpdatePayload(ContractModel):
    """Replace the label of a link that is still at ``prev_version``."""

    link_id: Uuid
    label: LinkLabel | None
    prev_version: Version


class LinkUpdateInversePayload(ContractModel):
    """Inverse of a label update: restore the previous label (no version precondition)."""

    link_id: Uuid
    label: LinkLabel | None


class LinkDeletePayload(ContractModel):
    """Delete a link."""

    link_id: Uuid


class LinkRestorePayload(ContractModel):
    """Revive a link deleted by operation ``deleted_by_seq`` (undo and redo only)."""

    link_id: Uuid
    deleted_by_seq: Seq


class MapUpdateSettingsPayload(ContractModel):
    """Merge ``settings_patch`` into the map settings (last writer wins per key)."""

    settings_patch: NonEmptySettingsPatch


# ---------------------------------------------------------------- kinds

type OperationKind = Literal[
    "node.create",
    "node.update_text",
    "node.update_style",
    "node.move",
    "node.delete",
    "node.restore",
    "link.create",
    "link.update",
    "link.delete",
    "link.restore",
    "map.update_settings",
]

OPERATION_KINDS: Final[tuple[str, ...]] = (
    "node.create",
    "node.update_text",
    "node.update_style",
    "node.move",
    "node.delete",
    "node.restore",
    "link.create",
    "link.update",
    "link.delete",
    "link.restore",
    "map.update_settings",
)
#: Produced only by undo and redo; clients cannot submit them.
SERVER_ONLY_KINDS: Final = frozenset({"node.restore", "link.restore"})
CLIENT_KINDS: Final = frozenset(OPERATION_KINDS) - SERVER_ONLY_KINDS
#: Kind of the inverse stored for each kind (specification 2.4).
INVERSE_KINDS: Final[Mapping[str, str]] = {
    "node.create": "node.delete",
    "node.update_text": "node.update_text",
    "node.update_style": "node.update_style",
    "node.move": "node.move",
    "node.delete": "node.restore",
    "node.restore": "node.delete",
    "link.create": "link.delete",
    "link.update": "link.update",
    "link.delete": "link.restore",
    "link.restore": "link.delete",
    "map.update_settings": "map.update_settings",
}

# ---------------------------------------------------------------- submissions


class _Submission(ContractModel):
    client_id: Uuid
    client_seq: ClientSeq


class NodeCreateSubmission(_Submission):
    """Client submission of ``node.create``."""

    kind: Literal["node.create"]
    payload: NodeCreatePayload


class NodeUpdateTextSubmission(_Submission):
    """Client submission of ``node.update_text``."""

    kind: Literal["node.update_text"]
    payload: NodeUpdateTextPayload


class NodeUpdateStyleSubmission(_Submission):
    """Client submission of ``node.update_style``."""

    kind: Literal["node.update_style"]
    payload: NodeUpdateStylePayload


class NodeMoveSubmission(_Submission):
    """Client submission of ``node.move``."""

    kind: Literal["node.move"]
    payload: NodeMovePayload


class NodeDeleteSubmission(_Submission):
    """Client submission of ``node.delete``."""

    kind: Literal["node.delete"]
    payload: NodeDeletePayload


class LinkCreateSubmission(_Submission):
    """Client submission of ``link.create``."""

    kind: Literal["link.create"]
    payload: LinkCreatePayload


class LinkUpdateSubmission(_Submission):
    """Client submission of ``link.update``."""

    kind: Literal["link.update"]
    payload: LinkUpdatePayload


class LinkDeleteSubmission(_Submission):
    """Client submission of ``link.delete``."""

    kind: Literal["link.delete"]
    payload: LinkDeletePayload


class MapUpdateSettingsSubmission(_Submission):
    """Client submission of ``map.update_settings``."""

    kind: Literal["map.update_settings"]
    payload: MapUpdateSettingsPayload


OperationSubmission = Annotated[
    NodeCreateSubmission
    | NodeUpdateTextSubmission
    | NodeUpdateStyleSubmission
    | NodeMoveSubmission
    | NodeDeleteSubmission
    | LinkCreateSubmission
    | LinkUpdateSubmission
    | LinkDeleteSubmission
    | MapUpdateSettingsSubmission,
    Field(discriminator="kind"),
]
"""``{client_id, client_seq, kind, payload}`` as sent over REST and ``op.submit``."""

SUBMISSION_ADAPTER: Final[TypeAdapter[OperationSubmission]] = TypeAdapter(OperationSubmission)

# ---------------------------------------------------------------- inverses


class NodeUpdateTextInverse(ContractModel):
    """Stored inverse of ``node.update_text``."""

    kind: Literal["node.update_text"]
    payload: NodeUpdateTextInversePayload


class NodeUpdateStyleInverse(ContractModel):
    """Stored inverse of ``node.update_style`` (previous values, ``null`` for absent keys)."""

    kind: Literal["node.update_style"]
    payload: NodeUpdateStylePayload


class NodeMoveInverse(ContractModel):
    """Stored inverse of ``node.move`` (previous parent and anchor)."""

    kind: Literal["node.move"]
    payload: NodeMovePayload


class NodeDeleteInverse(ContractModel):
    """Stored inverse of ``node.create`` and ``node.restore``."""

    kind: Literal["node.delete"]
    payload: NodeDeletePayload


class NodeRestoreInverse(ContractModel):
    """Stored inverse of ``node.delete``."""

    kind: Literal["node.restore"]
    payload: NodeRestorePayload


class LinkUpdateInverse(ContractModel):
    """Stored inverse of ``link.update``."""

    kind: Literal["link.update"]
    payload: LinkUpdateInversePayload


class LinkDeleteInverse(ContractModel):
    """Stored inverse of ``link.create`` and ``link.restore``."""

    kind: Literal["link.delete"]
    payload: LinkDeletePayload


class LinkRestoreInverse(ContractModel):
    """Stored inverse of ``link.delete``."""

    kind: Literal["link.restore"]
    payload: LinkRestorePayload


class MapUpdateSettingsInverse(ContractModel):
    """Stored inverse of ``map.update_settings`` (previous values, ``null`` for absent keys)."""

    kind: Literal["map.update_settings"]
    payload: MapUpdateSettingsPayload


InverseOperation = Annotated[
    NodeUpdateTextInverse
    | NodeUpdateStyleInverse
    | NodeMoveInverse
    | NodeDeleteInverse
    | NodeRestoreInverse
    | LinkUpdateInverse
    | LinkDeleteInverse
    | LinkRestoreInverse
    | MapUpdateSettingsInverse,
    Field(discriminator="kind"),
]
"""``{kind, payload}`` stored in ``Operation.inverse``; undo and redo apply it as an operation."""

INVERSE_ADAPTER: Final[TypeAdapter[InverseOperation]] = TypeAdapter(InverseOperation)

# ---------------------------------------------------------------- states and results


class NodeState(ContractModel):
    """Server state of a live node, as in the snapshot and in conflict rejections."""

    id: Uuid
    parent_id: Uuid | None
    position: PositionKey
    text: NodeText
    style: Style
    version: Version


class LinkState(ContractModel):
    """Server state of a live link, as in the snapshot and in conflict rejections."""

    id: Uuid
    source_id: Uuid
    target_id: Uuid
    label: LinkLabel | None
    version: Version


class NodePlacement(ContractModel):
    """New sibling key and version of a node whose position the server rewrote."""

    node_id: Uuid
    position: PositionKey
    version: Version


class NodeCreateResult(ContractModel):
    """The created node and the siblings rebalanced to make room for it."""

    node: NodeState
    rebalanced: list[NodePlacement]


class NodeUpdateTextResult(ContractModel):
    """New version of the node."""

    version: Version


class NodeUpdateStyleResult(ContractModel):
    """The merged style and the new version of the node."""

    style: Style
    version: Version


class NodeMoveResult(ContractModel):
    """New key and version of the moved node and the siblings rebalanced for it."""

    position: PositionKey
    version: Version
    rebalanced: list[NodePlacement]


class NodeDeleteResult(ContractModel):
    """Rows this operation marked deleted (rows deleted earlier keep their marker)."""

    node_ids: Annotated[list[Uuid], Field(min_length=1)]
    link_ids: list[Uuid]


class NodeRestoreResult(ContractModel):
    """Revived rows, links that stayed deleted, and siblings rebalanced for the subtree root."""

    nodes: Annotated[list[NodeState], Field(min_length=1)]
    links: list[LinkState]
    skipped_links: list[Uuid]
    rebalanced: list[NodePlacement]


class LinkCreateResult(ContractModel):
    """The created link."""

    link: LinkState


class LinkUpdateResult(ContractModel):
    """New version of the link."""

    version: Version


class LinkDeleteResult(ContractModel):
    """A link deletion has no further outcome."""


class LinkRestoreResult(ContractModel):
    """The revived link."""

    link: LinkState


class MapUpdateSettingsResult(ContractModel):
    """The merged map settings."""

    settings: Settings


# ---------------------------------------------------------------- canonical operations


class _Operation(ContractModel):
    seq: Seq
    actor_id: Uuid
    client_id: Uuid | None
    client_seq: ClientSeq | None
    undo_of_seq: Seq | None
    redo_of_seq: Seq | None
    created_at: Timestamp


class NodeCreateOperation(_Operation):
    """Canonical ``node.create``."""

    kind: Literal["node.create"]
    payload: NodeCreatePayload
    result: NodeCreateResult


class NodeUpdateTextOperation(_Operation):
    """Canonical ``node.update_text``; undo and redo carry the inverse payload."""

    kind: Literal["node.update_text"]
    payload: NodeUpdateTextPayload | NodeUpdateTextInversePayload
    result: NodeUpdateTextResult


class NodeUpdateStyleOperation(_Operation):
    """Canonical ``node.update_style``."""

    kind: Literal["node.update_style"]
    payload: NodeUpdateStylePayload
    result: NodeUpdateStyleResult


class NodeMoveOperation(_Operation):
    """Canonical ``node.move``."""

    kind: Literal["node.move"]
    payload: NodeMovePayload
    result: NodeMoveResult


class NodeDeleteOperation(_Operation):
    """Canonical ``node.delete``."""

    kind: Literal["node.delete"]
    payload: NodeDeletePayload
    result: NodeDeleteResult


class NodeRestoreOperation(_Operation):
    """Canonical ``node.restore`` (undo and redo only)."""

    kind: Literal["node.restore"]
    payload: NodeRestorePayload
    result: NodeRestoreResult


class LinkCreateOperation(_Operation):
    """Canonical ``link.create``."""

    kind: Literal["link.create"]
    payload: LinkCreatePayload
    result: LinkCreateResult


class LinkUpdateOperation(_Operation):
    """Canonical ``link.update``; undo and redo carry the inverse payload."""

    kind: Literal["link.update"]
    payload: LinkUpdatePayload | LinkUpdateInversePayload
    result: LinkUpdateResult


class LinkDeleteOperation(_Operation):
    """Canonical ``link.delete``."""

    kind: Literal["link.delete"]
    payload: LinkDeletePayload
    result: LinkDeleteResult


class LinkRestoreOperation(_Operation):
    """Canonical ``link.restore`` (undo and redo only)."""

    kind: Literal["link.restore"]
    payload: LinkRestorePayload
    result: LinkRestoreResult


class MapUpdateSettingsOperation(_Operation):
    """Canonical ``map.update_settings``."""

    kind: Literal["map.update_settings"]
    payload: MapUpdateSettingsPayload
    result: MapUpdateSettingsResult


CanonicalOperation = Annotated[
    NodeCreateOperation
    | NodeUpdateTextOperation
    | NodeUpdateStyleOperation
    | NodeMoveOperation
    | NodeDeleteOperation
    | NodeRestoreOperation
    | LinkCreateOperation
    | LinkUpdateOperation
    | LinkDeleteOperation
    | LinkRestoreOperation
    | MapUpdateSettingsOperation,
    Field(discriminator="kind"),
]
"""An accepted operation as acknowledged, broadcast and replayed by catch-up.

``client_id`` and ``client_seq`` are ``null`` for server-created operations;
``undo_of_seq`` / ``redo_of_seq`` are set on undo and redo operations.
``created_at`` is the commit time of the operation (server clock, UTC).
"""

OPERATION_ADAPTER: Final[TypeAdapter[CanonicalOperation]] = TypeAdapter(CanonicalOperation)

# ---------------------------------------------------------------- undo and redo


class UndoRedoRequest(ContractModel):
    """Body of ``undo/`` and ``redo/``: idempotent like a submission, bound to the target."""

    client_id: Uuid
    client_seq: ClientSeq
    expected_target_seq: Seq


class UndoConflictReason(StrEnum):
    """Sub-reason of ``UNDO_CONFLICT``; values shared with ``Reason`` are identical."""

    TARGET_CHANGED = "TARGET_CHANGED"
    FIELD_CHANGED = "FIELD_CHANGED"
    SUBTREE_CHANGED = Reason.SUBTREE_CHANGED.value
    PARENT_DELETED = Reason.PARENT_DELETED.value
    CYCLE = Reason.CYCLE.value
    INVALID_ANCHOR = Reason.INVALID_ANCHOR.value
    LIMIT_EXCEEDED = Reason.LIMIT_EXCEEDED.value
