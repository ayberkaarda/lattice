"""Export the contract models as JSON Schema 2020-12 files.

``python manage.py export_shared_types`` writes one ``<name>.schema.json`` per
exported root into ``contracts/shared-types/`` and removes schema files that
are no longer exported. The output is deterministic: keys are sorted, the
indentation and the trailing newline are fixed, and files whose content is
unchanged are not rewritten. ``--check`` writes nothing and fails when the
directory differs from a fresh export.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, NamedTuple

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from pydantic import BaseModel, TypeAdapter

from apps.operations import schemas
from apps.realtime import schemas as realtime

if TYPE_CHECKING:
    from argparse import ArgumentParser
    from collections.abc import Mapping

SCHEMA_DIALECT: Final = "https://json-schema.org/draft/2020-12/schema"
ID_PREFIX: Final = "urn:lattice:shared-types:"
SUFFIX: Final = ".schema.json"
DEFAULT_OUTPUT: Final = Path(settings.BASE_DIR).parent / "contracts" / "shared-types"

_SUBMISSION_DOC: Final = (
    "An operation as a client submits it over REST or op.submit: "
    "{client_id, client_seq, kind, payload}."
)
_OPERATION_DOC: Final = (
    "An accepted operation as acknowledged, broadcast and replayed by catch-up. "
    "client_id and client_seq are null for server-created operations; "
    "undo_of_seq / redo_of_seq are set on undo and redo operations; "
    "created_at is the commit time (RFC 3339, UTC, microseconds)."
)
_INVERSE_DOC: Final = (
    "The {kind, payload} stored in Operation.inverse; undo and redo apply it as a new operation."
)
_OP_SUBMIT_DOC: Final = (
    'WebSocket op.submit: an OperationSubmission with type "op.submit" '
    "(owners and editors; answered with op.ack or op.reject)."
)
_OP_BROADCAST_DOC: Final = (
    'WebSocket op.broadcast: a CanonicalOperation with type "op.broadcast", sent to every '
    "socket of the map for each committed operation (REST, realtime, undo and redo)."
)


class Export(NamedTuple):
    """One exported root: its type name, its source and, for unions, a description."""

    title: str
    source: TypeAdapter[Any] | type[Any]
    description: str | None = None


#: File stem -> exported root.
EXPORTS: Final[Mapping[str, Export]] = {
    "operation-submission": Export(
        "OperationSubmission", schemas.SUBMISSION_ADAPTER, _SUBMISSION_DOC
    ),
    "canonical-operation": Export("CanonicalOperation", schemas.OPERATION_ADAPTER, _OPERATION_DOC),
    "inverse-operation": Export("InverseOperation", schemas.INVERSE_ADAPTER, _INVERSE_DOC),
    "undo-redo-request": Export("UndoRedoRequest", schemas.UndoRedoRequest),
    "node-state": Export("NodeState", schemas.NodeState),
    "link-state": Export("LinkState", schemas.LinkState),
    "style": Export("Style", schemas.Style),
    "settings": Export("Settings", schemas.Settings),
    "reason": Export("Reason", schemas.Reason),
    "undo-conflict-reason": Export("UndoConflictReason", schemas.UndoConflictReason),
    # Realtime messages (apps.realtime.schemas), one root per message type.
    "close-code": Export("CloseCode", realtime.CloseCode),
    "ping-message": Export("PingMessage", realtime.PingMessage),
    "auth-renew-message": Export("AuthRenewMessage", realtime.AuthRenewMessage),
    "op-submit-message": Export("OpSubmitMessage", realtime.OP_SUBMIT_ADAPTER, _OP_SUBMIT_DOC),
    "hello-message": Export("HelloMessage", realtime.HelloMessage),
    "op-ack-message": Export("OpAckMessage", realtime.OpAckMessage),
    "op-reject-message": Export("OpRejectMessage", realtime.OpRejectMessage),
    "op-broadcast-message": Export(
        "OpBroadcastMessage", realtime.OP_BROADCAST_ADAPTER, _OP_BROADCAST_DOC
    ),
    "pong-message": Export("PongMessage", realtime.PongMessage),
    "presence-update-message": Export("PresenceUpdateMessage", realtime.PresenceUpdateMessage),
    "presence-snapshot-message": Export(
        "PresenceSnapshotMessage", realtime.PresenceSnapshotMessage
    ),
    "presence-broadcast-message": Export(
        "PresenceBroadcastMessage", realtime.PresenceBroadcastMessage
    ),
    "error-message": Export("ErrorMessage", realtime.ErrorMessage),
}


def _json_schema(source: TypeAdapter[Any] | type[Any]) -> dict[str, Any]:
    if isinstance(source, TypeAdapter):
        return source.json_schema()
    if isinstance(source, type) and issubclass(source, BaseModel):
        return source.model_json_schema()
    return TypeAdapter(source).json_schema()


def _normalize_discriminators(node: object) -> None:
    """Make tagged unions portable to standard validators.

    ``mapping`` is OpenAPI-only and duplicates the ``const`` of each branch,
    so only ``propertyName`` is kept; the union itself is declared an object,
    which every branch already is.
    """
    if isinstance(node, dict):
        discriminator = node.get("discriminator")
        if isinstance(discriminator, dict):
            node["discriminator"] = {"propertyName": discriminator["propertyName"]}
            node.setdefault("type", "object")
        for value in node.values():
            _normalize_discriminators(value)
    elif isinstance(node, list):
        for item in node:
            _normalize_discriminators(item)


def build_schema(stem: str, export: Export) -> dict[str, Any]:
    """Return the JSON Schema document of one exported root."""
    schema = _json_schema(export.source)
    _normalize_discriminators(schema)
    schema["title"] = export.title
    if export.description is not None:
        schema["description"] = export.description
    return {"$schema": SCHEMA_DIALECT, "$id": ID_PREFIX + stem, **schema}


def render(document: Mapping[str, Any]) -> str:
    """Serialize a schema document in the canonical, diff-stable form."""
    return json.dumps(document, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def rendered_exports() -> dict[str, str]:
    """Return ``{file name: content}`` for every exported root."""
    return {stem + SUFFIX: render(build_schema(stem, export)) for stem, export in EXPORTS.items()}


class Command(BaseCommand):
    """Write the shared JSON Schemas into ``contracts/shared-types/``."""

    help = "Export the operation contract models as JSON Schema 2020-12 files."
    # The export only imports the models; it needs no database, URLs or checks.
    requires_system_checks = ()

    def add_arguments(self, parser: ArgumentParser) -> None:  # noqa: D102
        parser.add_argument(
            "--output",
            type=Path,
            default=DEFAULT_OUTPUT,
            help="directory to write (default: contracts/shared-types)",
        )
        parser.add_argument(
            "--check",
            action="store_true",
            help="write nothing; fail if the directory differs from a fresh export",
        )

    def handle(self, *args: object, **options: Any) -> None:  # noqa: ANN401, ARG002, D102
        output: Path = options["output"]
        expected = rendered_exports()
        current = {
            path.name: path.read_text(encoding="utf-8") for path in output.glob("*" + SUFFIX)
        }
        changed = sorted(name for name, text in expected.items() if current.get(name) != text)
        stale = sorted(set(current) - set(expected))

        if options["check"]:
            if changed or stale:
                names = ", ".join([*changed, *stale])
                msg = f"Shared types are out of date ({names}); run export_shared_types."
                raise CommandError(msg)
            self.stdout.write(f"Shared types are up to date ({len(expected)} files).")
            return

        output.mkdir(parents=True, exist_ok=True)
        for name in changed:
            (output / name).write_text(expected[name], encoding="utf-8", newline="\n")
        for name in stale:
            (output / name).unlink()
        self.stdout.write(
            f"Exported {len(expected)} schemas: {len(changed)} written, {len(stale)} removed."
        )
