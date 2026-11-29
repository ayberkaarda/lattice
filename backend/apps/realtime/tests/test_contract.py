"""Realtime contract models: shared conformance cases, kinds and the schema export."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, get_args

import pytest
from django.conf import settings
from pydantic import ConfigDict, TypeAdapter, ValidationError

from apps.operations import schemas as operations
from apps.operations.management.commands import export_shared_types as export
from apps.realtime import schemas

CONFORMANCE = (
    Path(settings.BASE_DIR).parent / "contracts" / "shared-types" / "fixtures" / "conformance.json"
)

ADAPTERS: dict[str, TypeAdapter[Any]] = {
    "CloseCode": TypeAdapter(schemas.CloseCode, config=ConfigDict(strict=True)),
    "PingMessage": TypeAdapter(schemas.PingMessage),
    "AuthRenewMessage": TypeAdapter(schemas.AuthRenewMessage),
    "OpSubmitMessage": schemas.OP_SUBMIT_ADAPTER,
    "HelloMessage": TypeAdapter(schemas.HelloMessage),
    "OpAckMessage": TypeAdapter(schemas.OpAckMessage),
    "OpRejectMessage": TypeAdapter(schemas.OpRejectMessage),
    "OpBroadcastMessage": schemas.OP_BROADCAST_ADAPTER,
    "PongMessage": TypeAdapter(schemas.PongMessage),
    "ErrorMessage": TypeAdapter(schemas.ErrorMessage),
    "PresenceUpdateMessage": TypeAdapter(schemas.PresenceUpdateMessage),
    "PresenceSnapshotMessage": TypeAdapter(schemas.PresenceSnapshotMessage),
    "PresenceBroadcastMessage": TypeAdapter(schemas.PresenceBroadcastMessage),
}


def _cases(*, valid: bool) -> list[Any]:
    document = json.loads(CONFORMANCE.read_text(encoding="utf-8"))
    bucket = "valid" if valid else "invalid"
    return [
        pytest.param(root, case["value"], id=f"{root}: {case['name']}")
        for root, groups in document["cases"].items()
        if root in ADAPTERS
        for case in groups[bucket]
    ]


def _kinds(union: object) -> set[str]:
    (members, _discriminator) = get_args(union)
    return {get_args(member.model_fields["kind"].annotation)[0] for member in get_args(members)}


def test_every_realtime_root_is_exported_and_has_cases() -> None:
    document = json.loads(CONFORMANCE.read_text(encoding="utf-8"))
    exported = {item.title for item in export.EXPORTS.values()}

    assert set(ADAPTERS) <= exported
    for root in ADAPTERS:
        assert document["cases"][root]["valid"]
        assert document["cases"][root]["invalid"]


@pytest.mark.parametrize(("root", "value"), _cases(valid=True))
def test_valid_messages_are_accepted_from_json(root: str, value: object) -> None:
    adapter = ADAPTERS[root]
    parsed = adapter.validate_json(json.dumps(value))
    assert adapter.dump_python(parsed, mode="json", exclude_unset=True) == value


@pytest.mark.parametrize(("root", "value"), _cases(valid=False))
def test_invalid_messages_are_rejected(root: str, value: object) -> None:
    with pytest.raises(ValidationError):
        ADAPTERS[root].validate_json(json.dumps(value))


def test_op_submit_covers_exactly_the_client_kinds() -> None:
    assert _kinds(schemas.OpSubmitMessage) == _kinds(operations.OperationSubmission)


def test_op_broadcast_covers_every_operation_kind() -> None:
    assert _kinds(schemas.OpBroadcastMessage) == _kinds(operations.CanonicalOperation)


def test_op_submit_is_a_submission_plus_its_type() -> None:
    (members, _) = get_args(schemas.OpSubmitMessage)
    submissions = set(get_args(get_args(operations.OperationSubmission)[0]))
    for member in get_args(members):
        (base,) = (cls for cls in member.__mro__[1:] if cls in submissions)
        assert set(member.model_fields) == {*base.model_fields, "type"}


def test_close_codes_match_the_specification() -> None:
    codes = {code.name: code.value for code in schemas.CloseCode}

    assert codes["AUTHENTICATION_FAILED"] == 4401
    assert codes["FORBIDDEN"] == 4403
    assert codes["MAP_ARCHIVED"] == 4410
    assert codes["TOO_MANY_CONNECTIONS"] == 4429
    assert schemas.MAX_FRAME_BYTES == 65536
