"""Fixtures for the property-based contract tests against ``contracts/openapi.yaml``.

The cases run in-process through Django's WSGI handler, on the test database
connection: each example runs inside a savepoint that is rolled back, so every
request sees the same world and no example leaks rows into the next one.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

import pytest
from django.core.handlers.wsgi import WSGIHandler
from django.core.signals import request_finished, request_started
from django.db import close_old_connections
from rest_framework.test import APIClient

from apps.accounts.cookies import refresh_cookie_name
from apps.accounts.tests.factories import DEFAULT_PASSWORD, UserFactory
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import (
    InvitationFactory,
    MembershipFactory,
    WorkspaceFactory,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

    from apps.accounts.models import User

ORIGIN = "http://localhost:4200"
LOGIN = "/api/v1/auth/login/"


@dataclass(frozen=True)
class Credentials:
    """What a signed-in browser of one user holds."""

    access: str
    refresh: str


@dataclass(frozen=True)
class ContractWorld:
    """Workspace ``acme`` with one member per role, a map with a small tree and a link.

    ``outsider`` belongs to ``globex`` only. ``path_values`` lists the real
    identifiers each path parameter can take, so generated cases reach
    existing resources and not only 404s.
    """

    credentials: dict[str, Credentials]
    path_values: dict[str, list[str]]
    users: dict[str, User]


@pytest.fixture
def contract_world(db: None) -> ContractWorld:  # noqa: ARG001
    owner = UserFactory.create(email="owner@example.com")
    workspace = WorkspaceFactory.create(owner=owner, slug="acme", name="Acme")
    editor = MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user
    viewer = MembershipFactory.create(workspace=workspace, role=Role.VIEWER).user
    outsider = UserFactory.create(email="outsider@example.com")
    other = WorkspaceFactory.create(owner=outsider, slug="globex", name="Globex")
    plan = make_map(workspace, created_by=owner, title="Launch plan")
    root = root_of(plan)
    child = add_node(root, "Child")
    grandchild = add_node(child, "Grandchild")
    add_link(root, grandchild, label="relates")
    foreign = make_map(other, created_by=outsider, title="Globex roadmap")
    invitation = InvitationFactory.create(workspace=workspace, email="invitee@example.com")

    users = {"owner": owner, "editor": editor, "viewer": viewer, "outsider": outsider}
    credentials = {role: _sign_in(user.email) for role, user in users.items()}
    return ContractWorld(
        credentials=credentials,
        users=users,
        path_values={
            "slug": [workspace.slug, other.slug],
            "map_id": [str(plan.id), str(foreign.id)],
            "node_id": [str(root.id), str(child.id), str(grandchild.id), str(root_of(foreign).id)],
            "invitation_id": [str(invitation.id)],
            "user_id": [str(user.id) for user in users.values()],
        },
    )


def _sign_in(email: str) -> Credentials:
    client = APIClient()
    response = client.post(LOGIN, {"email": email, "password": DEFAULT_PASSWORD})
    assert response.status_code == 200, response.content
    return Credentials(
        access=response.json()["access"],
        refresh=str(response.cookies[refresh_cookie_name()].value),
    )


@pytest.fixture
def wsgi_app() -> Iterator[WSGIHandler]:
    """Django's WSGI handler, kept on the test transaction's connection.

    Like Django's test client, requests must not close the connection at
    their end: that would drop the transaction the test runs in.
    """
    keep_connection_open()
    try:
        yield WSGIHandler()
    finally:
        request_started.connect(close_old_connections)
        request_finished.connect(close_old_connections)


def keep_connection_open() -> None:
    """Stop requests from closing the test connection (idempotent).

    Django's test client reconnects these handlers after each of its requests,
    so call this again after using it and before sending through ``wsgi_app``.
    """
    request_started.disconnect(close_old_connections)
    request_finished.disconnect(close_old_connections)
