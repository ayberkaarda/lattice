"""Contract models: shared conformance cases plus the Python-only behaviour."""

from __future__ import annotations

import json
import re
import uuid
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, get_args

import pytest
from django.conf import settings
from pydantic import TypeAdapter, ValidationError

from apps.operations import schemas
from apps.realtime.tests.test_contract import ADAPTERS as REALTIME_ADAPTERS
from common import exceptions

CONFORMANCE = (
    Path(settings.BASE_DIR).parent / "contracts" / "shared-types" / "fixtures" / "conformance.json"
)

ADAPTERS: dict[str, TypeAdapter[Any]] = {
    "OperationSubmission": schemas.SUBMISSION_ADAPTER,
    "CanonicalOperation": schemas.OPERATION_ADAPTER,
    "InverseOperation": schemas.INVERSE_ADAPTER,
    "UndoRedoRequest": TypeAdapter(schemas.UndoRedoRequest),
    "NodeState": TypeAdapter(schemas.NodeState),
    "LinkState": TypeAdapter(schemas.LinkState),
    "Style": TypeAdapter(schemas.Style),
    "Settings": TypeAdapter(schemas.Settings),
    "Reason": TypeAdapter(schemas.Reason),
    "UndoConflictReason": TypeAdapter(schemas.UndoConflictReason),
}

CLIENT = "6f1c2d3e-4b5a-4c6d-8e7f-8091a2b3c4d5"
NODE = "0192f1a0-0000-7000-8000-000000000002"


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


class TestConformance:
    """The cases in contracts/shared-types/fixtures also drive the frontend validators."""

    def test_every_root_has_cases(self) -> None:
        document = json.loads(CONFORMANCE.read_text(encoding="utf-8"))
        # The realtime roots are checked by apps/realtime/tests/test_contract.py.
        assert set(document["cases"]) == set(ADAPTERS) | set(REALTIME_ADAPTERS)
        for groups in document["cases"].values():
            assert groups["valid"]
            assert groups["invalid"]

    @pytest.mark.parametrize(("root", "value"), _cases(valid=True))
    def test_valid_values_are_accepted_and_round_trip(self, root: str, value: object) -> None:
        adapter = ADAPTERS[root]
        from_python = adapter.validate_python(value)
        from_json = adapter.validate_json(json.dumps(value))
        assert from_python == from_json
        # Serialization is canonical: what was accepted is what is stored and sent.
        assert adapter.dump_python(from_python, mode="json") == value

    @pytest.mark.parametrize(("root", "value"), _cases(valid=False))
    def test_invalid_values_are_rejected(self, root: str, value: object) -> None:
        adapter = ADAPTERS[root]
        with pytest.raises(ValidationError):
            adapter.validate_python(value)
        with pytest.raises(ValidationError):
            adapter.validate_json(json.dumps(value))


class TestKinds:
    def test_operation_kinds_match_the_literal(self) -> None:
        assert get_args(schemas.OperationKind.__value__) == schemas.OPERATION_KINDS
        assert len(set(schemas.OPERATION_KINDS)) == 11

    def test_clients_submit_every_kind_but_restores(self) -> None:
        assert _kinds(schemas.OperationSubmission) == schemas.CLIENT_KINDS
        assert {"node.restore", "link.restore"} == schemas.SERVER_ONLY_KINDS
        assert set(schemas.OPERATION_KINDS) == schemas.CLIENT_KINDS | schemas.SERVER_ONLY_KINDS

    def test_canonical_operations_cover_every_kind(self) -> None:
        assert _kinds(schemas.CanonicalOperation) == set(schemas.OPERATION_KINDS)

    def test_inverse_kinds_follow_the_specification(self) -> None:
        assert set(schemas.INVERSE_KINDS) == set(schemas.OPERATION_KINDS)
        assert _kinds(schemas.InverseOperation) == set(schemas.INVERSE_KINDS.values())
        # Creations are never an inverse; restores and deletions pair up.
        assert {"node.create", "link.create"}.isdisjoint(schemas.INVERSE_KINDS.values())
        for kind in ("node.delete", "node.restore", "link.delete", "link.restore"):
            assert schemas.INVERSE_KINDS[schemas.INVERSE_KINDS[kind]] == kind


class TestReasons:
    def test_reason_is_the_shared_enum(self) -> None:
        assert schemas.Reason is exceptions.Reason

    def test_undo_sub_reasons_reuse_reason_values(self) -> None:
        new = {"FIELD_CHANGED", "TARGET_CHANGED"}
        values = {member.value for member in schemas.UndoConflictReason}
        assert values - {member.value for member in exceptions.Reason} == new
        for member in schemas.UndoConflictReason:
            if member.value not in new:
                assert exceptions.Reason(member.value).value == member.value


class TestIdentifiers:
    def test_uuid_objects_are_accepted(self) -> None:
        node_id = uuid.uuid7()
        payload = schemas.NodeDeletePayload.model_validate({"node_id": node_id, "base_seq": 1})
        assert payload.node_id == node_id
        assert isinstance(payload.node_id, uuid.UUID)

    def test_parsed_ids_are_uuid_objects(self) -> None:
        payload = schemas.NodeDeletePayload.model_validate({"node_id": NODE, "base_seq": 1})
        assert payload.node_id == uuid.UUID(NODE)

    def test_new_ids_must_be_version_7_objects_too(self) -> None:
        with pytest.raises(ValidationError) as caught:
            schemas.LinkCreatePayload.model_validate(
                {"link_id": uuid.uuid4(), "source_id": NODE, "target_id": NODE, "label": None}
            )
        (error,) = caught.value.errors()
        assert error["type"] == "uuid_format"
        assert error["loc"] == ("link_id",)
        assert "version 7 UUID" in error["msg"]

    def test_bytes_are_not_ids(self) -> None:
        with pytest.raises(ValidationError) as caught:
            schemas.LinkDeletePayload.model_validate({"link_id": uuid.uuid7().bytes})
        assert caught.value.errors()[0]["type"] == "uuid_format"

    def test_patterns_match_python_uuid_rendering(self) -> None:
        for _ in range(100):
            assert re.fullmatch(schemas.UUID7_PATTERN, str(uuid.uuid7()))
            assert re.fullmatch(schemas.UUID_PATTERN, str(uuid.uuid4()))
        assert not re.fullmatch(schemas.UUID7_PATTERN, str(uuid.uuid4()))


class TestTimestamps:
    def test_utc_instants_keep_six_fractional_digits(self) -> None:
        value = datetime(2026, 11, 29, 10, 15, 30, 123456, tzinfo=UTC)
        assert schemas.format_timestamp(value) == "2026-11-29T10:15:30.123456Z"
        whole = datetime(2026, 11, 29, 10, 15, 30, tzinfo=UTC)
        assert schemas.format_timestamp(whole) == "2026-11-29T10:15:30.000000Z"

    def test_other_offsets_are_converted_to_utc(self) -> None:
        istanbul = timezone(timedelta(hours=3))
        value = datetime(2026, 11, 29, 0, 30, 0, 5, tzinfo=istanbul)
        assert schemas.format_timestamp(value) == "2026-11-28T21:30:00.000005Z"

    def test_naive_datetimes_are_refused(self) -> None:
        with pytest.raises(ValueError, match="timezone-aware"):
            schemas.format_timestamp(datetime(2026, 11, 29, 10, 15))  # noqa: DTZ001

    def test_formatted_values_match_the_pattern_and_parse_back(self) -> None:
        value = datetime(1999, 12, 31, 23, 59, 59, 999999, tzinfo=UTC)
        text = schemas.format_timestamp(value)
        assert re.fullmatch(schemas.TIMESTAMP_PATTERN, text)
        assert datetime.fromisoformat(text) == value


class TestPatches:
    def test_null_in_a_patch_means_remove(self) -> None:
        payload = schemas.NodeUpdateStylePayload.model_validate(
            {"node_id": NODE, "style_patch": {"icon": None}}
        )
        assert payload.style_patch == {"icon": None}
        assert payload.model_dump(mode="json")["style_patch"] == {"icon": None}

    def test_absent_keys_stay_absent(self) -> None:
        payload = schemas.MapUpdateSettingsPayload.model_validate(
            {"settings_patch": {"layout": "radial"}}
        )
        assert payload.model_dump()["settings_patch"] == {"layout": "radial"}

    def test_empty_patches_are_rejected(self) -> None:
        with pytest.raises(ValidationError) as caught:
            schemas.MapUpdateSettingsPayload.model_validate({"settings_patch": {}})
        assert caught.value.errors()[0]["type"] == "empty_patch"

    def test_stored_documents_reject_null(self) -> None:
        with pytest.raises(ValidationError):
            TypeAdapter(schemas.Style).validate_python({"color": None})
        with pytest.raises(ValidationError):
            TypeAdapter(schemas.Settings).validate_python({"layout": None})


class TestLimits:
    def test_encoded_size_counts_utf8_bytes(self) -> None:
        assert schemas.encoded_size({"color": "#a1b2c3"}) == len('{"color":"#a1b2c3"}')
        assert schemas.encoded_size({"a": "ü"}) == 10

    def test_allowlisted_documents_stay_within_the_size_limits(self) -> None:
        longest_icon = max(get_args(schemas.Icon), key=len)
        style: schemas.Style = {"color": "#ffffff", "icon": longest_icon}
        assert schemas.encoded_size(style) < schemas.STYLE_MAX_BYTES
        longest_theme = max(get_args(schemas.Theme), key=len)
        map_settings: schemas.Settings = {"layout": "horizontal", "theme": longest_theme}
        assert schemas.encoded_size(map_settings) < schemas.SETTINGS_MAX_BYTES

    def test_text_length_counts_code_points(self) -> None:
        text = "\U0001f600" * schemas.NODE_TEXT_MAX_LENGTH
        payload = schemas.NodeUpdateTextInversePayload.model_validate(
            {"node_id": NODE, "text": text}
        )
        assert len(payload.text) == schemas.NODE_TEXT_MAX_LENGTH
        assert len(text.encode("utf-16-le")) // 2 == 2 * schemas.NODE_TEXT_MAX_LENGTH

    def test_label_and_position_limits(self) -> None:
        assert schemas.LINK_LABEL_MAX_LENGTH == 200
        assert schemas.POSITION_KEY_MAX_LENGTH == 64
        assert schemas.MAX_SAFE_INTEGER == 2**53 - 1


class TestModels:
    def test_models_are_immutable(self) -> None:
        payload = schemas.LinkDeletePayload.model_validate({"link_id": NODE})
        with pytest.raises(ValidationError):
            payload.link_id = uuid.uuid7()  # type: ignore[misc]

    def test_submission_adapter_returns_the_kind_model(self) -> None:
        submission = schemas.SUBMISSION_ADAPTER.validate_python(
            {
                "client_id": CLIENT,
                "client_seq": 1,
                "kind": "node.move",
                "payload": {"node_id": NODE, "parent_id": NODE, "after_id": None},
            }
        )
        assert isinstance(submission, schemas.NodeMoveSubmission)
        assert isinstance(submission.payload, schemas.NodeMovePayload)

    def test_undo_payloads_are_told_apart_from_client_payloads(self) -> None:
        base = {
            "seq": 2,
            "actor_id": NODE,
            "client_id": None,
            "client_seq": None,
            "undo_of_seq": 1,
            "redo_of_seq": None,
            "created_at": "2026-11-29T10:15:30.000000Z",
            "kind": "link.update",
            "result": {"version": 3},
        }
        undo = schemas.OPERATION_ADAPTER.validate_python(
            {**base, "payload": {"link_id": NODE, "label": None}}
        )
        assert isinstance(undo.payload, schemas.LinkUpdateInversePayload)
        normal = schemas.OPERATION_ADAPTER.validate_python(
            {**base, "payload": {"link_id": NODE, "label": "x", "prev_version": 2}}
        )
        assert isinstance(normal.payload, schemas.LinkUpdatePayload)

    def test_link_delete_result_is_empty(self) -> None:
        assert schemas.LinkDeleteResult().model_dump() == {}

    def test_every_public_name_exists(self) -> None:
        missing = [name for name in schemas.__all__ if not hasattr(schemas, name)]
        assert missing == []
