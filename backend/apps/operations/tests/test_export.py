"""The export_shared_types command: content, determinism and the drift check."""

from __future__ import annotations

import io
import json
from typing import TYPE_CHECKING, Any

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from pydantic import TypeAdapter

from apps.operations import schemas
from apps.operations.management.commands import export_shared_types as export

if TYPE_CHECKING:
    from pathlib import Path


def _run(*args: str) -> str:
    out = io.StringIO()
    call_command("export_shared_types", *args, stdout=out)
    return out.getvalue()


def _walk(node: object) -> list[dict[str, Any]]:
    if isinstance(node, dict):
        return [node, *(found for value in node.values() for found in _walk(value))]
    if isinstance(node, list):
        return [found for item in node for found in _walk(item)]
    return []


def test_committed_shared_types_are_up_to_date() -> None:
    assert f"up to date ({len(export.EXPORTS)} files)" in _run("--check")


def test_export_is_idempotent(tmp_path: Path) -> None:
    first = _run("--output", str(tmp_path))
    snapshot = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    second = _run("--output", str(tmp_path))

    assert f"{len(export.EXPORTS)} written, 0 removed" in first
    assert "0 written, 0 removed" in second
    assert {path.name: path.read_bytes() for path in tmp_path.iterdir()} == snapshot
    assert sorted(snapshot) == sorted(stem + export.SUFFIX for stem in export.EXPORTS)
    # LF line endings and a trailing newline on every platform.
    assert all(content.endswith(b"}\n") and b"\r" not in content for content in snapshot.values())
    _run("--output", str(tmp_path), "--check")


def test_export_rewrites_changed_and_removes_stale_files(tmp_path: Path) -> None:
    _run("--output", str(tmp_path))
    (tmp_path / "style.schema.json").write_text("{}\n", encoding="utf-8")
    (tmp_path / "retired.schema.json").write_text("{}\n", encoding="utf-8")
    (tmp_path / "fixtures").mkdir()
    (tmp_path / "notes.json").write_text("{}\n", encoding="utf-8")

    assert "1 written, 1 removed" in _run("--output", str(tmp_path))
    assert not (tmp_path / "retired.schema.json").exists()
    assert (tmp_path / "notes.json").exists()
    assert (tmp_path / "fixtures").is_dir()


def test_check_reports_changed_and_stale_files(tmp_path: Path) -> None:
    _run("--output", str(tmp_path))
    (tmp_path / "reason.schema.json").write_text("{}\n", encoding="utf-8")
    (tmp_path / "old.schema.json").write_text("{}\n", encoding="utf-8")

    with pytest.raises(CommandError, match=r"reason\.schema\.json, old\.schema\.json"):
        _run("--output", str(tmp_path), "--check")
    assert (tmp_path / "reason.schema.json").read_text(encoding="utf-8") == "{}\n"


def test_check_fails_on_an_empty_directory(tmp_path: Path) -> None:
    with pytest.raises(CommandError, match="out of date"):
        _run("--output", str(tmp_path / "missing"), "--check")


@pytest.mark.parametrize("stem", list(export.EXPORTS))
def test_documents_are_portable_json_schema(stem: str) -> None:
    document = json.loads(export.rendered_exports()[stem + export.SUFFIX])

    assert document["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert document["$id"] == f"urn:lattice:shared-types:{stem}"
    assert document["title"] == export.EXPORTS[stem].title
    assert document.get("description")
    for node in _walk(document):
        if "discriminator" in node:
            assert node["discriminator"] == {"propertyName": "kind"}
            assert node["type"] == "object"
        assert "format" not in node
        if node.get("type") == "object" and "oneOf" not in node:
            assert node["additionalProperties"] is False


def test_rendering_sorts_keys() -> None:
    assert export.render({"b": 1, "a": {"d": 2, "c": 3}}) == (
        '{\n  "a": {\n    "c": 3,\n    "d": 2\n  },\n  "b": 1\n}\n'
    )


def test_every_source_kind_is_supported() -> None:
    from_adapter = export.build_schema("x", export.Export("X", TypeAdapter(schemas.Reason)))
    from_model = export.build_schema("y", export.Export("Y", schemas.NodeState, "Doc."))
    from_type = export.build_schema("z", export.Export("Z", schemas.Settings))

    assert from_adapter["enum"] == [member.value for member in schemas.Reason]
    assert from_model["title"] == "Y"
    assert from_model["description"] == "Doc."
    assert set(from_type["properties"]) == {"layout", "theme"}
