"""One coherent, successful request per contract operation.

Each builder receives the :class:`ContractWorld` and may prepare state first
through the API (an operation to undo, an email token, an archived map), then
returns the request that must succeed. Credentials are the world's real ones.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from django.test import TestCase
from rest_framework.test import APIClient

from apps.accounts.cookies import refresh_cookie_name
from apps.accounts.csrf import CSRF_HEADER
from apps.accounts.tests.factories import DEFAULT_PASSWORD
from apps.accounts.tests.helpers import token_from_last_email
from tests.contract.conftest import ORIGIN

if TYPE_CHECKING:
    from collections.abc import Callable
    from contextlib import AbstractContextManager

    from tests.contract.conftest import ContractWorld

STRONG_PASSWORD = "plum orbit lantern seventeen"
CLIENT_ID = "0190a0b0-0000-7000-8000-0000000000c1"


@dataclass(frozen=True)
class Example:
    """The parts of one request; ``body=None`` sends none."""

    path: dict[str, str] = field(default_factory=dict)
    query: dict[str, Any] = field(default_factory=dict)
    body: Any = None
    headers: dict[str, str] = field(default_factory=dict)
    cookies: dict[str, str] = field(default_factory=dict)


def _bearer(world: ContractWorld, role: str = "owner") -> dict[str, str]:
    return {"Authorization": f"Bearer {world.credentials[role].access}", "Origin": ORIGIN}


def _cookie_auth(world: ContractWorld) -> tuple[dict[str, str], dict[str, str]]:
    headers = {"Origin": ORIGIN, CSRF_HEADER: "1"}
    return headers, {refresh_cookie_name(): world.credentials["owner"].refresh}


def _client(world: ContractWorld, role: str = "owner") -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {world.credentials[role].access}")
    return client


def _plan(world: ContractWorld) -> str:
    return world.path_values["map_id"][0]


def _root(world: ContractWorld) -> str:
    return world.path_values["node_id"][0]


def _child(world: ContractWorld) -> str:
    return world.path_values["node_id"][1]


def _user(world: ContractWorld, index: int) -> str:
    """The id of owner (0), editor (1), viewer (2) or outsider (3)."""
    return world.path_values["user_id"][index]


_client_seq = iter(range(1, 2**31))


def _create_node(world: ContractWorld) -> dict[str, Any]:
    return {
        "client_id": CLIENT_ID,
        "client_seq": next(_client_seq),
        "kind": "node.create",
        "payload": {
            "node_id": str(uuid.uuid7()),
            "parent_id": _root(world),
            "after_id": None,
            "text": "New idea",
            "style": {},
        },
    }


def _submitted_seq(world: ContractWorld) -> int:
    response = _client(world).post(
        f"/api/v1/maps/{_plan(world)}/operations/", _create_node(world), format="json"
    )
    assert response.status_code == 201, response.content
    return int(response.json()["seq"])


def _emails_sent() -> AbstractContextManager[object]:
    """Run the on-commit hooks (email tasks) of the requests inside, in the test transaction."""
    return TestCase.captureOnCommitCallbacks(execute=True)


def _undo_body(seq: int) -> dict[str, Any]:
    return {"client_id": CLIENT_ID, "client_seq": next(_client_seq), "expected_target_seq": seq}


# ---------------------------------------------------------------- auth


def _login(world: ContractWorld) -> Example:
    del world
    return Example(body={"email": "owner@example.com", "password": DEFAULT_PASSWORD})


def _logout(world: ContractWorld) -> Example:
    headers, cookies = _cookie_auth(world)
    return Example(headers=headers, cookies=cookies)


def _refresh(world: ContractWorld) -> Example:
    headers, cookies = _cookie_auth(world)
    return Example(headers=headers, cookies=cookies)


def _me(world: ContractWorld) -> Example:
    return Example(headers=_bearer(world))


def _me_patch(world: ContractWorld) -> Example:
    return Example(
        headers=_bearer(world), body={"display_name": "Renamed", "preferences": {"theme": "dark"}}
    )


def _reset_request(world: ContractWorld) -> Example:
    del world
    return Example(body={"email": "owner@example.com"})


def _reset_confirm(world: ContractWorld) -> Example:
    del world
    with _emails_sent():
        response = APIClient().post(
            "/api/v1/auth/password-reset/request/", {"email": "owner@example.com"}, format="json"
        )
    assert response.status_code == 202, response.content
    return Example(body={"token": token_from_last_email(), "new_password": STRONG_PASSWORD})


def _password_change(world: ContractWorld) -> Example:
    return Example(
        headers=_bearer(world),
        body={"current_password": DEFAULT_PASSWORD, "new_password": STRONG_PASSWORD},
    )


def _register(world: ContractWorld) -> Example:
    del world
    return Example(
        body={"email": "new@example.com", "display_name": "New", "password": STRONG_PASSWORD}
    )


def _verify(world: ContractWorld) -> Example:
    del world
    with _emails_sent():
        response = APIClient().post(
            "/api/v1/auth/register/",
            {"email": "fresh@example.com", "display_name": "Fresh", "password": STRONG_PASSWORD},
            format="json",
        )
    assert response.status_code == 202, response.content
    return Example(body={"token": token_from_last_email()})


def _resend(world: ContractWorld) -> Example:
    return Example(headers=_bearer(world))


def _accept(world: ContractWorld) -> Example:
    with _emails_sent():
        response = _client(world).post(
            "/api/v1/workspaces/acme/invitations/",
            {"email": "outsider@example.com", "role": "editor"},
            format="json",
        )
    assert response.status_code == 201, response.content
    return Example(headers=_bearer(world, "outsider"), body={"token": token_from_last_email()})


# ---------------------------------------------------------------- maps and operations


def _map(world: ContractWorld, **parts: Any) -> Example:  # noqa: ANN401
    return Example(path={"map_id": _plan(world)}, headers=_bearer(world), **parts)


def _unarchive(world: ContractWorld) -> Example:
    response = _client(world).post(f"/api/v1/maps/{_plan(world)}/archive/")
    assert response.status_code == 200, response.content
    return _map(world)


def _undo(world: ContractWorld) -> Example:
    return _map(world, body=_undo_body(_submitted_seq(world)))


def _redo(world: ContractWorld) -> Example:
    seq = _submitted_seq(world)
    response = _client(world).post(
        f"/api/v1/maps/{_plan(world)}/undo/", _undo_body(seq), format="json"
    )
    assert response.status_code == 201, response.content
    # Redo targets the undo operation.
    return _map(world, body=_undo_body(int(response.json()["seq"])))


def _node_view_state(world: ContractWorld, **parts: Any) -> Example:  # noqa: ANN401
    return Example(
        path={"map_id": _plan(world), "node_id": _child(world)}, headers=_bearer(world), **parts
    )


def _view_state_delete(world: ContractWorld) -> Example:
    response = _client(world).put(
        f"/api/v1/maps/{_plan(world)}/view-state/nodes/{_child(world)}/",
        {"collapsed": True},
        format="json",
    )
    assert response.status_code == 200, response.content
    return _node_view_state(world)


# ---------------------------------------------------------------- workspaces


def _workspace(world: ContractWorld, **parts: Any) -> Example:  # noqa: ANN401
    return Example(path={"slug": "acme"}, headers=_bearer(world), **parts)


def _member(world: ContractWorld, index: int, **parts: Any) -> Example:  # noqa: ANN401
    return Example(
        path={"slug": "acme", "user_id": _user(world, index)}, headers=_bearer(world), **parts
    )


EXAMPLES: dict[str, Callable[[ContractWorld], Example]] = {
    "POST /api/v1/auth/login/": _login,
    "POST /api/v1/auth/logout/": _logout,
    "GET /api/v1/auth/me/": _me,
    "PATCH /api/v1/auth/me/": _me_patch,
    "POST /api/v1/auth/password-reset/confirm/": _reset_confirm,
    "POST /api/v1/auth/password-reset/request/": _reset_request,
    "POST /api/v1/auth/password/change/": _password_change,
    "POST /api/v1/auth/refresh/": _refresh,
    "POST /api/v1/auth/register/": _register,
    "POST /api/v1/auth/verify-email/": _verify,
    "POST /api/v1/auth/verify-email/resend/": _resend,
    "POST /api/v1/invitations/accept/": _accept,
    "GET /api/v1/maps/{map_id}/": _map,
    "PATCH /api/v1/maps/{map_id}/": lambda w: _map(w, body={"title": "Renamed plan"}),
    "POST /api/v1/maps/{map_id}/archive/": _map,
    "POST /api/v1/maps/{map_id}/duplicate/": lambda w: _map(w, body={"title": "Plan copy"}),
    "GET /api/v1/maps/{map_id}/export/": lambda w: _map(w, query={"kind": "json"}),
    "GET /api/v1/maps/{map_id}/operations/": lambda w: _map(w, query={"since": 0}),
    "POST /api/v1/maps/{map_id}/operations/": lambda w: _map(w, body=_create_node(w)),
    "POST /api/v1/maps/{map_id}/redo/": _redo,
    "GET /api/v1/maps/{map_id}/snapshot/": _map,
    "POST /api/v1/maps/{map_id}/unarchive/": _unarchive,
    "POST /api/v1/maps/{map_id}/undo/": _undo,
    "GET /api/v1/maps/{map_id}/view-state/": _map,
    "PUT /api/v1/maps/{map_id}/view-state/nodes/{node_id}/": lambda w: _node_view_state(
        w, body={"collapsed": True}
    ),
    "DELETE /api/v1/maps/{map_id}/view-state/nodes/{node_id}/": _view_state_delete,
    "POST /api/v1/realtime/tickets/": lambda w: Example(
        headers=_bearer(w), body={"map_id": _plan(w)}
    ),
    "GET /api/v1/workspaces/": lambda w: Example(headers=_bearer(w), query={"page_size": 10}),
    "POST /api/v1/workspaces/": lambda w: Example(headers=_bearer(w), body={"name": "New team"}),
    "GET /api/v1/workspaces/{slug}/": _workspace,
    "PATCH /api/v1/workspaces/{slug}/": lambda w: _workspace(w, body={"name": "Acme Renamed"}),
    "DELETE /api/v1/workspaces/{slug}/": _workspace,
    "GET /api/v1/workspaces/{slug}/invitations/": lambda w: _workspace(w, query={"page_size": 10}),
    "POST /api/v1/workspaces/{slug}/invitations/": lambda w: _workspace(
        w, body={"email": "someone@example.com", "role": "editor"}
    ),
    "DELETE /api/v1/workspaces/{slug}/invitations/{invitation_id}/": lambda w: Example(
        path={"slug": "acme", "invitation_id": w.path_values["invitation_id"][0]},
        headers=_bearer(w),
    ),
    "GET /api/v1/workspaces/{slug}/maps/": lambda w: _workspace(
        w, query={"page_size": 10, "archived": "false", "search": "plan"}
    ),
    "POST /api/v1/workspaces/{slug}/maps/": lambda w: _workspace(w, body={"title": "New map"}),
    "GET /api/v1/workspaces/{slug}/members/": lambda w: _workspace(w, query={"page_size": 10}),
    "PATCH /api/v1/workspaces/{slug}/members/{user_id}/": lambda w: _member(
        w, 1, body={"role": "viewer"}
    ),
    "DELETE /api/v1/workspaces/{slug}/members/{user_id}/": lambda w: _member(w, 2),
    "POST /api/v1/workspaces/{slug}/ownership-transfer/": lambda w: _workspace(
        w, body={"user_id": _user(w, 1), "own_role": "viewer"}
    ),
}


def _history(world: ContractWorld) -> Example:
    _submitted_seq(world)
    latest = _submitted_seq(world)
    return _map(world, query={"before": latest, "page_size": 10})


#: Further successes for operations whose parameters select different behaviour.
EXTRA_EXAMPLES: dict[str, Callable[[ContractWorld], Example]] = {
    "GET /api/v1/maps/{map_id}/operations/ [history]": _history,
}
