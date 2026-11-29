"""Section 9, raw SQL, ordering and migrations.

Application code may run SQL text only at the reviewed call sites listed in
``REVIEWED_CALL_SITES``; each passes a constant statement and separate
parameters. Migrations may run SQL only in ``REVIEWED_SQL_MIGRATIONS`` and may
not drop or rename anything (expand/contract: a destructive change ships in a
later release than the code that stops using the column or table).
docs/security-checklist.md keeps the inventory with a reason per entry.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any

import pytest
from django.db import migrations
from django.db.migrations.loader import MigrationLoader
from django.db.models import Field
from django.urls import URLPattern, URLResolver, get_resolver

from tests.security.paths import BACKEND

if TYPE_CHECKING:
    from collections.abc import Iterator

SOURCE_ROOTS = ("apps", "common", "config")
PROJECT_APPS = ("accounts", "workspaces", "maps", "operations")

#: (file, enclosing function) of every ``cursor.execute`` in application code.
REVIEWED_CALL_SITES = {
    ("apps/accounts/locks.py", "share_live_session"),
    ("apps/maps/locking.py", "_role"),
    ("apps/maps/locking.py", "transaction_isolation"),
    ("apps/maps/selectors.py", "_execute"),
    ("common/db.py", "apply_timeouts"),
    ("common/health.py", "check_database"),
}
#: Module-level SQL constants passed through the reviewed wrappers above.
REVIEWED_SQL_CONSTANTS = {
    ("apps/maps/locking.py", "_MAP_MEMBER_SQL"),
    ("apps/maps/locking.py", "_WORKSPACE_MEMBER_SQL"),
    ("apps/maps/selectors.py", "_SUBTREE_SQL"),
    ("apps/maps/selectors.py", "_DEPTH_SQL"),
}
REVIEWED_SQL_MIGRATIONS = {
    ("maps", "0002_constraint_ddl"),
    ("operations", "0002_constraint_ddl"),
    ("workspaces", "0002_constraint_triggers"),
    ("workspaces", "0003_serialize_owner_check"),
    ("workspaces", "0004_document_owner_check_lock_order"),
}
REVIEWED_PYTHON_MIGRATIONS = {("accounts", "0002_one_open_token_per_purpose")}
DESTRUCTIVE = (
    migrations.DeleteModel,
    migrations.RemoveField,
    migrations.RenameField,
    migrations.RenameModel,
    migrations.AlterModelTable,
)
QUERYSET_SQL_METHODS = {"raw", "extra"}
SQL_EXPRESSIONS = {"RawSQL"}


def _sources() -> Iterator[tuple[str, ast.Module]]:
    for root in SOURCE_ROOTS:
        for path in sorted((BACKEND / root).rglob("*.py")):
            relative = path.relative_to(BACKEND).as_posix()
            if "/tests/" in f"/{relative}" or "/migrations/" in relative:
                continue
            yield relative, ast.parse(path.read_text(encoding="utf-8"), filename=relative)


def _parents(tree: ast.Module) -> dict[ast.AST, ast.AST]:
    return {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}


def _function_of(node: ast.AST, parents: dict[ast.AST, ast.AST]) -> str:
    current: ast.AST | None = node
    while current is not None:
        if isinstance(current, ast.FunctionDef | ast.AsyncFunctionDef):
            return current.name
        current = parents.get(current)
    return "<module>"


def _execute_calls() -> Iterator[tuple[str, str, ast.Call]]:
    for relative, tree in _sources():
        parents = _parents(tree)
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr in {"execute", "executemany"}
                and node.args  # redis pipelines call execute() without arguments
            ):
                yield relative, _function_of(node, parents), node


def test_sql_runs_only_at_the_reviewed_call_sites() -> None:
    found = {(relative, function) for relative, function, _ in _execute_calls()}

    assert found == REVIEWED_CALL_SITES


def test_sql_text_is_never_built_from_values() -> None:
    # The statement is a literal or a name bound to a literal; never an f-string,
    # a concatenation, %-formatting or str.format.
    built = [
        f"{relative}:{call.lineno} {function}"
        for relative, function, call in _execute_calls()
        if not isinstance(call.args[0], ast.Constant | ast.Name)
    ]
    built_constants = [
        f"{relative}:{node.lineno}"
        for relative, tree in _sources()
        for node in ast.walk(tree)
        if isinstance(node, ast.Assign)
        and any(isinstance(t, ast.Name) and t.id.endswith("_SQL") for t in node.targets)
        and not isinstance(node.value, ast.Constant)
    ]

    assert built == []
    assert built_constants == []


def test_the_sql_constants_are_the_reviewed_ones() -> None:
    constants = {
        (relative, target.id)
        for relative, tree in _sources()
        for node in tree.body
        if isinstance(node, ast.Assign)
        for target in node.targets
        if isinstance(target, ast.Name) and target.id.endswith("_SQL")
    }

    assert constants == REVIEWED_SQL_CONSTANTS


def test_the_recursive_walks_are_parametrised_ctes() -> None:
    for relative, name in REVIEWED_SQL_CONSTANTS:
        tree = ast.parse((BACKEND / relative).read_text(encoding="utf-8"))
        (value,) = [
            node.value
            for node in tree.body
            if isinstance(node, ast.Assign)
            and any(isinstance(t, ast.Name) and t.id == name for t in node.targets)
        ]
        assert isinstance(value, ast.Constant)
        assert isinstance(value.value, str)
        assert "%(" in value.value, name
        assert "{" not in value.value, name


def test_no_queryset_raw_extra_or_rawsql() -> None:
    used = [
        f"{relative}:{node.lineno}"
        for relative, tree in _sources()
        for node in ast.walk(tree)
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr in QUERYSET_SQL_METHODS
        )
        or (
            isinstance(node, ast.Name | ast.alias)
            and getattr(node, "id", getattr(node, "name", "")) in SQL_EXPRESSIONS
        )
        or (isinstance(node, ast.Attribute) and node.attr in SQL_EXPRESSIONS)
    ]

    assert used == []


def _project_migrations() -> Iterator[tuple[tuple[str, str], migrations.Migration]]:
    loader = MigrationLoader(None, ignore_no_migrations=True)
    for key, migration in sorted(loader.disk_migrations.items()):
        if key[0] in PROJECT_APPS:
            yield key, migration


def test_every_project_app_has_migrations() -> None:
    assert {key[0] for key, _ in _project_migrations()} == set(PROJECT_APPS)


def test_sql_and_python_run_only_in_the_reviewed_migrations() -> None:
    with_sql = set()
    with_python = set()
    for key, migration in _project_migrations():
        for operation in migration.operations:
            if isinstance(operation, migrations.RunSQL):
                with_sql.add(key)
            if isinstance(operation, migrations.RunPython):
                with_python.add(key)

    assert with_sql == REVIEWED_SQL_MIGRATIONS
    assert with_python == REVIEWED_PYTHON_MIGRATIONS


def test_no_migration_drops_or_renames_schema() -> None:
    destructive = [
        f"{app}.{name}: {type(operation).__name__}"
        for (app, name), migration in _project_migrations()
        for operation in migration.operations
        if isinstance(operation, DESTRUCTIVE)
    ]

    assert destructive == []


def test_reviewed_sql_migrations_can_be_reversed() -> None:
    for key, migration in _project_migrations():
        for operation in migration.operations:
            if isinstance(operation, migrations.RunSQL):
                assert operation.reversible, key


def _views(patterns: list[URLPattern | URLResolver]) -> Iterator[Any]:
    for pattern in patterns:
        if isinstance(pattern, URLResolver):
            yield from _views(pattern.url_patterns)
        else:
            view = getattr(pattern.callback, "cls", None)
            if view is not None:
                yield view


def _ordered_views() -> list[Any]:
    return [
        view for view in _views(get_resolver().url_patterns) if getattr(view, "ordering_fields", ())
    ]


def test_ordering_allowlists_name_concrete_non_null_fields() -> None:
    views = _ordered_views()

    assert len(views) >= 4
    for view in views:
        model = view.serializer_class.Meta.model
        for name in view.ordering_fields:
            field = model._meta.get_field(name)  # noqa: SLF001
            assert isinstance(field, Field)
            assert field.concrete
            assert not field.null, f"{view.__name__}.{name}"
        default = view.default_ordering.removeprefix("-")
        assert default in view.ordering_fields, view.__name__


@pytest.mark.parametrize("value", ["password", "-email", "id;drop", "title,-id", "user__email"])
def test_ordering_outside_the_allowlist_is_a_422(value: str) -> None:
    from rest_framework.exceptions import ValidationError  # noqa: PLC0415
    from rest_framework.request import Request  # noqa: PLC0415
    from rest_framework.test import APIRequestFactory  # noqa: PLC0415

    from common.pagination import CursorPagination  # noqa: PLC0415

    request = Request(APIRequestFactory().get("/", {"ordering": value}))
    for view in _ordered_views():
        with pytest.raises(ValidationError):
            CursorPagination().get_ordering(request, view())
