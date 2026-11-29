"""Property-based API tests: every operation of ``contracts/openapi.yaml`` against the app.

Schemathesis generates requests from the committed contract (valid ones and
ones that break it), the app answers them in-process, and the answers are
checked against the same contract: no 5xx, documented status codes, content
types, headers and bodies (Problem Details included), invalid input rejected
with a 4xx and valid input not rejected for reasons the contract cannot see.

Each example picks an actor (owner, editor, viewer, non-member or anonymous)
and, for every path parameter, either a real identifier from
:class:`ContractWorld` or a generated one. The run is deterministic
(``derandomize``) and bounded (``MAX_EXAMPLES`` per operation and mode).

A schema-valid request may still be refused for a rule JSON Schema cannot
state. Such a refusal is excused only when the Problem document matches one
of the operation's :data:`BLIND_RULES` exactly (status, reason, the fields in
``errors`` and, where the rule says so, their messages or the detail); any
other rejection of valid input fails. ``test_explicit_examples`` adds one
coherent, authenticated success per operation, so a blanket refusal fails
even if generation never produces a valid request.
"""

from __future__ import annotations

import json
import unicodedata
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
import schemathesis
from django.conf import settings as django_settings
from django.contrib.auth.password_validation import validate_password
from django.core.cache import cache
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.utils import timezone
from hypothesis import HealthCheck, given, settings
from hypothesis import strategies as st
from hypothesis.errors import Unsatisfiable
from schemathesis.checks import not_a_server_error
from schemathesis.core import NOT_SET
from schemathesis.specs.openapi.checks import (
    content_type_conformance,
    negative_data_rejection,
    positive_data_acceptance,
    response_headers_conformance,
    response_schema_conformance,
    status_code_conformance,
)

from apps.accounts.cookies import refresh_cookie_name
from apps.accounts.models import User
from apps.accounts.tests.factories import DEFAULT_PASSWORD
from apps.maps.models import Link, Map, Node
from tests.contract.conftest import ORIGIN, keep_connection_open
from tests.contract.examples import EXAMPLES, EXTRA_EXAMPLES, Example

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from django.core.handlers.wsgi import WSGIHandler

    from tests.contract.conftest import ContractWorld

CONTRACT = Path(__file__).resolve().parents[3] / "contracts" / "openapi.yaml"


@dataclass(frozen=True)
class SentRequest:
    """What a blind rule may inspect: the request that was sent and its actor."""

    path: dict[str, Any]
    query: dict[str, Any]
    body: Any
    actor: User | None

    def value(self, field: str) -> str:
        """The body member ``field`` as text ('' when absent or not a string)."""
        found = self.body.get(field) if isinstance(self.body, dict) else None
        return found if isinstance(found, str) else ""


@dataclass(frozen=True)
class BlindRule:
    """A 422 refusal of schema-valid input that the contract cannot express.

    The refusal is excused only when the response is exactly this refusal and
    the documented condition holds in the request that was sent:

    * ``reason`` and (when given) ``detail`` match;
    * ``field`` is the only key in ``errors`` (``None``: no ``errors`` at all);
    * with ``messages``, every message of ``field`` is listed and its own
      condition holds; otherwise ``holds`` must hold (``None``: true by
      construction, e.g. a generated token is never a live one).
    """

    reason: str
    field: str | None
    why: str
    messages: Mapping[str, Callable[[SentRequest], bool]] | None = None
    holds: Callable[[SentRequest], bool] | None = None
    detail: str | None = None

    def matches(self, problem: dict[str, Any], sent: SentRequest) -> bool:
        """Return whether a 422 Problem document is exactly this refusal of ``sent``."""
        if problem.get("reason") != self.reason:
            return False
        if self.detail is not None and problem.get("detail") != self.detail:
            return False
        errors: dict[str, list[str]] = problem.get("errors", {})
        expected = {self.field} if self.field is not None else set()
        if set(errors) != expected:
            return False
        if self.messages is not None:
            assert self.field is not None
            return all(
                message in self.messages and self.messages[message](sent)
                for message in errors[self.field]
            )
        return self.holds is None or self.holds(sent)


NUL = "Null characters are not allowed."
BLANK = "This field may not be blank."
UNSUPPORTED = {
    "display_name": "The display name contains unsupported characters.",
    "name": "The name contains unsupported characters.",
    "title": "The title contains unsupported characters.",
}


PREFERENCES_NUL = "Preferences must not contain the character U+0000."


def _holds_nul(value: object) -> bool:
    """Whether any string or key inside a JSON value holds U+0000."""
    if isinstance(value, str):
        return chr(0) in value
    if isinstance(value, dict):
        return any(_holds_nul(key) or _holds_nul(item) for key, item in value.items())
    if isinstance(value, list):
        return any(_holds_nul(item) for item in value)
    return False


def _has_nul(field: str) -> Callable[[SentRequest], bool]:
    return lambda sent: chr(0) in sent.value(field)


def _is_blank(field: str) -> Callable[[SentRequest], bool]:
    return lambda sent: not sent.value(field).strip()


def _has_control(field: str) -> Callable[[SentRequest], bool]:
    return lambda sent: any(unicodedata.category(c) in {"Cc", "Cf"} for c in sent.value(field))


def _nul_rule(field: str) -> BlindRule:
    return BlindRule(
        "INVALID_PAYLOAD", field, "strings refuse U+0000", messages={NUL: _has_nul(field)}
    )


def _name_rule(field: str) -> BlindRule:
    return BlindRule(
        "INVALID_PAYLOAD",
        field,
        "names refuse Cc/Cf characters, NUL and blank-after-trim; JSON Schema cannot say so",
        messages={
            BLANK: _is_blank(field),
            NUL: _has_nul(field),
            UNSUPPORTED[field]: _has_control(field),
        },
    )


def _weak(field: str, user: Callable[[SentRequest], User | None]) -> Callable[[SentRequest], bool]:
    def condition(sent: SentRequest) -> bool:
        try:
            validate_password(sent.value(field), user=user(sent))
        except DjangoValidationError:
            return True
        return False

    return condition


def _new_account(sent: SentRequest) -> User:
    email = User.objects.normalize_email(sent.value("email"))
    return User(email=email, display_name=sent.value("display_name"))


def _exactly_one_violated(sent: SentRequest) -> bool:
    return ("since" in sent.query) == ("before" in sent.query)


def _since_ahead(sent: SentRequest) -> bool:
    version = Map.objects.filter(pk=sent.path["map_id"]).values_list("version", flat=True).first()
    return version is not None and "since" in sent.query and int(sent.query["since"]) > version


def _id_not_available(sent: SentRequest) -> bool:
    payload = sent.body.get("payload") if isinstance(sent.body, dict) else None
    raw = (payload.get("node_id") or payload.get("link_id")) if isinstance(payload, dict) else None
    if not isinstance(raw, str):
        return False
    row_id = uuid.UUID(raw)
    created_ms = row_id.int >> 80
    now_ms = int(timezone.now().timestamp() * 1000)
    oldest = now_ms - int(django_settings.LATTICE_OPERATION_ID_MAX_AGE_SECONDS) * 1000
    newest = now_ms + int(django_settings.LATTICE_OPERATION_ID_MAX_AHEAD_SECONDS) * 1000
    taken = Node.objects.filter(pk=row_id).exists() or Link.objects.filter(pk=row_id).exists()
    return not oldest <= created_ms <= newest or taken


TOKEN_RULE = BlindRule("INVALID_TOKEN", None, "a generated token is never a live one")
CURSOR_RULE = BlindRule(
    "INVALID_PAYLOAD",
    "cursor",
    "a generated string is not an opaque cursor",
    messages={"Invalid cursor.": lambda sent: "cursor" in sent.query},
)
BLIND_RULES: dict[str, tuple[BlindRule, ...]] = {
    "GET /api/v1/maps/{map_id}/operations/": (
        BlindRule(
            "INVALID_PAYLOAD",
            "since",
            "exactly one of since/before; since must not be ahead of the map version",
            messages={
                "Give exactly one of since and before.": _exactly_one_violated,
                "Ahead of the map version.": _since_ahead,
            },
        ),
    ),
    "POST /api/v1/maps/{map_id}/operations/": (
        BlindRule(
            "INVALID_PAYLOAD",
            None,
            "client ids must be fresh UUIDv7s that no row uses",
            holds=_id_not_available,
            detail="The id is not available.",
        ),
    ),
    "POST /api/v1/auth/login/": (_nul_rule("password"),),
    "POST /api/v1/auth/register/": (
        BlindRule(
            "INVALID_PAYLOAD",
            "password",
            "the password strength policy",
            holds=_weak("password", _new_account),
        ),
        _name_rule("display_name"),
    ),
    "POST /api/v1/auth/password/change/": (
        BlindRule(
            "INVALID_CREDENTIALS",
            "current_password",
            "a generated password is wrong",
            holds=lambda sent: sent.value("current_password") != DEFAULT_PASSWORD,
        ),
        _nul_rule("current_password"),
        _nul_rule("new_password"),
        BlindRule(
            "INVALID_PAYLOAD",
            "new_password",
            "the password strength policy",
            holds=_weak("new_password", lambda sent: sent.actor),
        ),
    ),
    "POST /api/v1/auth/password-reset/confirm/": (
        TOKEN_RULE,
        _nul_rule("token"),
        _nul_rule("new_password"),
    ),
    "POST /api/v1/auth/verify-email/": (TOKEN_RULE, _nul_rule("token")),
    "POST /api/v1/invitations/accept/": (TOKEN_RULE, _nul_rule("token")),
    "PATCH /api/v1/auth/me/": (
        _name_rule("display_name"),
        BlindRule(
            "INVALID_PAYLOAD",
            "preferences",
            "preferences refuse U+0000 anywhere (PostgreSQL jsonb)",
            messages={PREFERENCES_NUL: lambda sent: _holds_nul(sent.body.get("preferences"))},
        ),
    ),
    "POST /api/v1/workspaces/": (_name_rule("name"),),
    "PATCH /api/v1/workspaces/{slug}/": (_name_rule("name"),),
    "POST /api/v1/workspaces/{slug}/maps/": (_name_rule("title"),),
    "PATCH /api/v1/maps/{map_id}/": (_name_rule("title"),),
    "POST /api/v1/maps/{map_id}/duplicate/": (_name_rule("title"),),
}

SCHEMA = schemathesis.openapi.from_path(
    CONTRACT,
    config=schemathesis.Config.from_dict(
        {
            "generation": {
                # The tests send real credentials themselves.
                "with-security-parameters": False,
                # Unknown query parameters are ignored by design (DRF).
                "allow-extra-parameters": False,
                # JSON Schema counts 1.0 as an integer; the API takes JSON integers only
                # (strict Pydantic models), which is what every client sends.
                "allow-whole-floats": False,
            }
        }
    ),
)


def _operations(schema: Any) -> list[Any]:  # noqa: ANN401
    """Every operation of the contract; an unresolvable one fails the import."""
    return [result.ok() for result in schema.get_all_operations()]


OPERATIONS = sorted(_operations(SCHEMA), key=lambda op: op.label)
ACTORS = ("owner", "editor", "viewer", "outsider", "anonymous")
CHECKS = [
    not_a_server_error,
    status_code_conformance,
    content_type_conformance,
    response_headers_conformance,
    response_schema_conformance,
    negative_data_rejection,
    positive_data_acceptance,
]
CHECKS_FOR_BLIND_REFUSALS = [check for check in CHECKS if check is not positive_data_acceptance]
MAX_EXAMPLES = 25
GENERATED = "<generated>"


def rules_for(label: str) -> tuple[BlindRule, ...]:
    """The documented blind refusals of an operation, plus the cursor rule of lists."""
    operation = SCHEMA.find_operation_by_label(label)
    assert operation is not None
    cursor = (CURSOR_RULE,) if any(p.name == "cursor" for p in operation.query) else ()
    return BLIND_RULES.get(label, ()) + cursor


def is_blind_refusal(label: str, status: int, content: bytes, sent: SentRequest) -> bool:
    """Return whether a response is a documented blind refusal of the request ``sent``."""
    if status != 422:
        return False
    try:
        problem = json.loads(content)
    except ValueError:
        return False
    if not isinstance(problem, dict):
        return False
    rules = rules_for(label)
    errors = problem.get("errors") or {}
    if not errors:
        return any(rule.matches(problem, sent) for rule in rules)
    # Several fields may be refused at once: each must be a documented refusal.
    return all(
        any(rule.matches({**problem, "errors": {name: messages}}, sent) for rule in rules)
        for name, messages in errors.items()
    )


def _sent(case: Any, actor: User | None) -> SentRequest:  # noqa: ANN401
    body = case.body if case.body is not NOT_SET else None
    return SentRequest(
        path=dict(case.path_parameters or {}),
        query=dict(case.query or {}),
        body=body,
        actor=actor,
    )


@pytest.mark.parametrize(
    "mode",
    [schemathesis.GenerationMode.POSITIVE, schemathesis.GenerationMode.NEGATIVE],
    ids=lambda mode: mode.value,
)
@pytest.mark.parametrize("operation", OPERATIONS, ids=lambda op: op.label)
def test_operation_honours_the_contract(
    operation: Any,  # noqa: ANN401
    mode: schemathesis.GenerationMode,
    contract_world: ContractWorld,
    wsgi_app: WSGIHandler,
) -> None:
    @settings(
        max_examples=MAX_EXAMPLES,
        derandomize=True,
        database=None,
        deadline=None,
        suppress_health_check=list(HealthCheck),
    )
    @given(data=st.data())
    def run(data: st.DataObject) -> None:
        actor = data.draw(st.sampled_from(ACTORS), label="actor")
        # A real identifier (one of the world's) or GENERATED, which leaves it to Schemathesis.
        drawn = {
            name: data.draw(st.sampled_from([*contract_world.path_values[name], GENERATED]))
            for name in _path_parameter_names(operation)
        }
        fixed = {name: value for name, value in drawn.items() if value != GENERATED}
        case = data.draw(operation.as_strategy(generation_mode=mode, path_parameters=fixed))
        headers = {"Origin": ORIGIN}
        cookies: dict[str, str] = {}
        if actor != "anonymous":
            credentials = contract_world.credentials[actor]
            headers["Authorization"] = f"Bearer {credentials.access}"
            cookies[refresh_cookie_name()] = credentials.refresh
        with transaction.atomic():
            # Throttle counters and token buckets live in Redis: start each example afresh.
            cache.clear()
            response = case.call(app=wsgi_app, headers=headers, cookies=cookies)
            sent = _sent(case, contract_world.users.get(actor))
            blind = is_blind_refusal(operation.label, response.status_code, response.content, sent)
            checks = CHECKS_FOR_BLIND_REFUSALS if blind else CHECKS
            case.validate_response(response, checks=checks, headers=headers)
            transaction.set_rollback(True)

    try:
        run()
    except Unsatisfiable:
        if mode is not schemathesis.GenerationMode.NEGATIVE:
            raise
        pytest.skip("no part of this request can violate the contract")


EXPLICIT = sorted(EXAMPLES.items()) + sorted(EXTRA_EXAMPLES.items())


@pytest.mark.parametrize(("label", "build"), EXPLICIT, ids=[name for name, _ in EXPLICIT])
def test_explicit_examples(
    label: str,
    build: Callable[[ContractWorld], Example],
    contract_world: ContractWorld,
    wsgi_app: WSGIHandler,
) -> None:
    """Coherent, authenticated requests (one per operation at least) succeed per the contract."""
    operation = SCHEMA.find_operation_by_label(label.split(" [", maxsplit=1)[0])
    assert operation is not None
    example = build(contract_world)
    keep_connection_open()
    case = operation.Case(
        path_parameters=example.path,
        query=example.query,
        body=example.body if example.body is not None else NOT_SET,
        headers=example.headers,
        cookies=example.cookies,
        media_type="application/json" if example.body is not None else None,
    )
    response = case.call(app=wsgi_app)

    assert 200 <= response.status_code < 300, (response.status_code, response.content[:500])
    case.validate_response(response, checks=CHECKS)


def test_every_operation_has_an_explicit_example() -> None:
    assert set(EXAMPLES) == {operation.label for operation in OPERATIONS}


OPS_LIST = "GET /api/v1/maps/{map_id}/operations/"
EXACTLY_ONE = {
    "reason": "INVALID_PAYLOAD",
    "errors": {"since": ["Give exactly one of since and before."]},
}
AHEAD = {"reason": "INVALID_PAYLOAD", "errors": {"since": ["Ahead of the map version."]}}


def _request(**parts: Any) -> SentRequest:  # noqa: ANN401
    return SentRequest(
        path=parts.get("path", {}),
        query=parts.get("query", {}),
        body=parts.get("body"),
        actor=None,
    )


@pytest.mark.parametrize(
    ("label", "status", "problem", "sent", "excused"),
    [
        (
            "GET /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"cursor": ["Invalid cursor."]}},
            _request(query={"cursor": "abc"}),
            True,
        ),
        (
            "GET /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"cursor": ["Invalid cursor."]}},
            _request(query={"page_size": 10}),
            False,
        ),
        (
            "GET /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"page_size": ["Enter a positive integer."]}},
            _request(query={"page_size": 10}),
            False,
        ),
        (
            "GET /api/v1/workspaces/",
            422,
            {
                "reason": "INVALID_PAYLOAD",
                "errors": {"cursor": ["Invalid cursor."], "ordering": ["Unsupported."]},
            },
            _request(query={"cursor": "abc", "ordering": "name"}),
            False,
        ),
        (OPS_LIST, 422, EXACTLY_ONE, _request(query={}), True),
        (OPS_LIST, 422, EXACTLY_ONE, _request(query={"since": 0, "before": 3}), True),
        (OPS_LIST, 422, EXACTLY_ONE, _request(query={"before": 1}), False),
        (OPS_LIST, 422, EXACTLY_ONE, _request(query={"since": 0}), False),
        (
            "POST /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"name": ["This field may not be blank."]}},
            _request(body={"name": "  "}),
            True,
        ),
        (
            "POST /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"name": ["This field may not be blank."]}},
            _request(body={"name": "Acme"}),
            False,
        ),
        (
            "POST /api/v1/workspaces/",
            422,
            {
                "reason": "INVALID_PAYLOAD",
                "errors": {"name": ["The name contains unsupported characters."]},
            },
            _request(body={"name": "Acme"}),
            False,
        ),
        (
            "POST /api/v1/workspaces/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {}},
            _request(body={"name": "  "}),
            False,
        ),
        (
            "POST /api/v1/auth/register/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"password": ["This password is too short."]}},
            _request(body={"email": "a@example.com", "display_name": "A", "password": "short"}),
            True,
        ),
        (
            "POST /api/v1/auth/register/",
            422,
            {"reason": "INVALID_PAYLOAD", "errors": {"password": ["This password is too short."]}},
            _request(
                body={"email": "a@example.com", "display_name": "A", "password": "plum orbit 42 x"}
            ),
            False,
        ),
        ("POST /api/v1/auth/verify-email/", 422, {"reason": "INVALID_TOKEN"}, _request(), True),
        ("POST /api/v1/auth/verify-email/", 400, {"reason": "INVALID_TOKEN"}, _request(), False),
        ("GET /api/v1/maps/{map_id}/", 422, {"reason": "INVALID_PAYLOAD"}, _request(), False),
    ],
)
def test_blind_rules_excuse_only_the_refusal_they_document(
    label: str, status: int, problem: dict[str, Any], sent: SentRequest, *, excused: bool
) -> None:
    assert is_blind_refusal(label, status, json.dumps(problem).encode(), sent) is excused


@pytest.mark.django_db
def test_since_ahead_of_the_map_is_excused_only_when_it_is(contract_world: ContractWorld) -> None:
    map_id = contract_world.path_values["map_id"][0]

    ahead = _request(path={"map_id": map_id}, query={"since": 5})
    current = _request(path={"map_id": map_id}, query={"since": 0})

    assert is_blind_refusal(OPS_LIST, 422, json.dumps(AHEAD).encode(), ahead)
    assert not is_blind_refusal(OPS_LIST, 422, json.dumps(AHEAD).encode(), current)


def _path_parameter_names(operation: Any) -> list[str]:  # noqa: ANN401
    return [parameter.name for parameter in operation.path_parameters]
