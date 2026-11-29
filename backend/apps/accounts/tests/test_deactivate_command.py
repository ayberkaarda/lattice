"""The ``deactivate_user`` operator command."""

from __future__ import annotations

from io import StringIO

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from apps.workspaces.models import Role
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory

pytestmark = pytest.mark.django_db


def _run(*args: str) -> str:
    out = StringIO()
    call_command("deactivate_user", *args, stdout=out)
    return out.getvalue()


def _is_active(user: User) -> bool:
    return User.objects.values_list("is_active", flat=True).get(pk=user.pk)


def test_deactivates_the_account(user: User) -> None:
    output = _run(user.email)

    assert "deactivated" in output
    assert user.email in output
    assert not _is_active(user)


def test_address_is_normalized() -> None:
    user = UserFactory.create(email="mixed@example.com")

    _run("  mixed@EXAMPLE.COM ")

    assert not _is_active(user)


def test_already_inactive_is_reported(user: User) -> None:
    User.objects.filter(pk=user.pk).update(is_active=False)

    assert "already inactive" in _run(user.email)


def test_last_active_owner_fails_with_the_reason(user: User) -> None:
    workspace = WorkspaceFactory.create(owner=user)
    MembershipFactory.create(workspace=workspace, role=Role.EDITOR)

    with pytest.raises(CommandError) as caught:
        _run(user.email)

    assert "LAST_OWNER" in str(caught.value)
    assert workspace.slug in str(caught.value)
    assert caught.value.returncode != 0
    assert _is_active(user)


def test_unknown_address_fails() -> None:
    with pytest.raises(CommandError) as caught:
        _run("nobody@example.com")

    assert "nobody@example.com" in str(caught.value)
