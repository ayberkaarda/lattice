"""Section 9, supply chain and CI: pins, lockfiles, workflow hardening, secrets."""

from __future__ import annotations

import json
import re
import tomllib
from typing import Any

import pytest
import yaml

from config.env import EnvSettings
from tests.security.paths import BACKEND, REPO, WORKFLOWS

CI = WORKFLOWS / "ci.yml"
FULL_SHA = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
EXACT_NPM_VERSION = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")
PACKAGE_MANIFESTS = ("frontend/package.json", "tools/codegen/package.json")


def _workflows() -> dict[str, dict[str, Any]]:
    loaded = {}
    for path in sorted([*WORKFLOWS.glob("*.yml"), *WORKFLOWS.glob("*.yaml")]):
        loaded[path.name] = yaml.safe_load(path.read_text(encoding="utf-8"))
    return loaded


def _triggers(workflow: dict[Any, Any]) -> dict[str, Any]:
    # PyYAML reads the bare key `on` as the boolean True (YAML 1.1).
    triggers = workflow.get("on", workflow.get(True))
    assert isinstance(triggers, dict)
    return triggers


def _steps(job: dict[str, Any]) -> list[dict[str, Any]]:
    return list(job.get("steps", []))


def _ci() -> dict[str, Any]:
    return _workflows()["ci.yml"]


def _run_lines(job: dict[str, Any]) -> str:
    return "\n".join(str(step.get("run", "")) for step in _steps(job))


def test_ci_is_the_only_workflow() -> None:
    # Every check below reads all workflows; a new one must be added on purpose.
    assert list(_workflows()) == ["ci.yml"]


def test_every_action_is_pinned_by_full_commit_sha() -> None:
    unpinned = [
        f"{name}:{job_name}:{step['uses']}"
        for name, workflow in _workflows().items()
        for job_name, job in workflow["jobs"].items()
        for step in _steps(job)
        if "uses" in step and not FULL_SHA.match(step["uses"])
    ]

    assert unpinned == []


def test_the_default_token_is_read_only_everywhere() -> None:
    for workflow in _workflows().values():
        assert workflow["permissions"] == {"contents": "read"}
        for job in workflow["jobs"].values():
            assert job.get("permissions", {"contents": "read"}) == {"contents": "read"}


def test_no_privileged_triggers() -> None:
    for workflow in _workflows().values():
        assert not {"pull_request_target", "workflow_run"} & set(_triggers(workflow))


def test_no_secrets_reach_any_job() -> None:
    # Fork pull requests run the same jobs; none of them can use a secret.
    for path in WORKFLOWS.iterdir():
        text = path.read_text(encoding="utf-8")
        assert "secrets." not in text, path.name
        assert "secrets[" not in text, path.name


def test_checkouts_do_not_persist_the_token() -> None:
    for workflow in _workflows().values():
        for job in workflow["jobs"].values():
            for step in _steps(job):
                if str(step.get("uses", "")).startswith("actions/checkout@"):
                    assert step.get("with", {}).get("persist-credentials") is False


def test_installs_use_the_frozen_lockfiles() -> None:
    for workflow in _workflows().values():
        for job in workflow["jobs"].values():
            for line in _run_lines(job).splitlines():
                if re.search(r"\buv sync\b", line):
                    assert "--locked" in line or "--frozen" in line, line
                assert not re.search(r"\bnpm (install|i)\b", line), line


def test_the_audit_runs_on_every_pull_request_and_nightly() -> None:
    workflow = _ci()
    triggers = _triggers(workflow)
    audit = workflow["jobs"]["audit"]
    commands = _run_lines(audit)

    assert "pull_request" in triggers
    assert triggers["schedule"]
    assert "if" not in audit
    assert "uv export" in commands
    assert "--locked" in commands
    assert "pip-audit" in commands
    assert commands.count("npm audit --audit-level=high") == len(PACKAGE_MANIFESTS)
    audited = {
        step.get("working-directory")
        for step in _steps(audit)
        if "npm audit" in step.get("run", "")
    }
    assert audited == {"frontend", "tools/codegen"}


def test_only_the_audit_runs_on_the_schedule() -> None:
    for name, job in _ci()["jobs"].items():
        if name != "audit":
            assert job["if"] == "github.event_name != 'schedule'", name


def test_backend_test_job_checks_migrations_and_deploy_settings() -> None:
    commands = _run_lines(_ci()["jobs"]["backend-test"])

    assert "manage.py migrate --noinput" in commands
    assert "makemigrations --check --dry-run" in commands
    assert "check --deploy --fail-level WARNING" in commands
    migrate = commands.index("manage.py migrate --noinput")
    assert migrate < commands.index("pytest")


def test_python_dependencies_are_exact_pins() -> None:
    project = tomllib.loads((BACKEND / "pyproject.toml").read_text(encoding="utf-8"))
    groups = project.get("dependency-groups", {})
    requirements = [
        *project["project"]["dependencies"],
        *(item for group in groups.values() for item in group if isinstance(item, str)),
    ]

    loose = [
        item
        for item in requirements
        if not re.fullmatch(r"[A-Za-z0-9_.\-\[\],]+==[^,;<>~=!*]+", item)
    ]
    assert requirements
    assert loose == []
    assert (BACKEND / "uv.lock").is_file()


@pytest.mark.parametrize("manifest", PACKAGE_MANIFESTS)
def test_npm_dependencies_are_exact_pins(manifest: str) -> None:
    package = json.loads((REPO / manifest).read_text(encoding="utf-8"))
    declared = {
        **package.get("dependencies", {}),
        **package.get("devDependencies", {}),
        **package.get("optionalDependencies", {}),
    }

    loose = {name: spec for name, spec in declared.items() if not EXACT_NPM_VERSION.match(spec)}
    assert declared
    assert loose == {}
    assert (REPO / manifest).with_name("package-lock.json").is_file()


def test_env_files_are_ignored_and_the_example_is_not() -> None:
    patterns = (REPO / ".gitignore").read_text(encoding="utf-8").splitlines()

    assert ".env" in patterns
    assert ".env.*" in patterns
    assert "!.env.example" in patterns
    assert (REPO / ".env.example").is_file()


def _example_names() -> set[str]:
    text = (REPO / ".env.example").read_text(encoding="utf-8")
    return set(re.findall(r"(?m)^#?\s*([A-Z][A-Z0-9_]+)=", text))


def test_env_example_lists_every_backend_variable() -> None:
    expected = {f"LATTICE_{name.upper()}" for name in EnvSettings.model_fields}

    assert expected - _example_names() == set()


@pytest.mark.parametrize("compose", ["compose.yaml", "compose.test.yaml"])
def test_env_example_lists_every_compose_variable(compose: str) -> None:
    text = (REPO / compose).read_text(encoding="utf-8")
    used = set(re.findall(r"\$\{(LATTICE_[A-Z0-9_]+)", text))

    assert used
    assert used - _example_names() == set()


def test_env_example_holds_no_real_looking_secret() -> None:
    values = dict(
        re.findall(
            r"(?m)^([A-Z][A-Z0-9_]+)=(.*)$", (REPO / ".env.example").read_text(encoding="utf-8")
        )
    )

    assert "insecure" in values["LATTICE_SECRET_KEY"]
    assert values["LATTICE_DEBUG"] == "true"
    for name, value in values.items():
        if "PASSWORD" in name:
            assert value.endswith("-dev-password"), name


def test_ci_smoke_tests_the_production_stack_with_a_backup_round_trip() -> None:
    jobs = _ci()["jobs"]

    assert "uv run tasks.py prod-smoke" in _run_lines(jobs["prod-smoke"])
    assert "compose.prod.yaml --env-file deploy/prod.env.example config -q" in _run_lines(
        jobs["images"]
    )
