"""Test factories for workspace models (reusable by other apps' tests).

A workspace must always have an owner (enforced by a deferred trigger), so
:class:`WorkspaceFactory` creates the workspace and its first owner in one
transaction. Pass ``owner=`` to choose that user.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

import factory
from django.db import transaction
from django.utils import timezone
from factory.declarations import LazyAttribute, LazyFunction, Sequence, SubFactory

from apps.accounts.tests.factories import UserFactory
from apps.workspaces.models import Invitation, InvitationRole, Membership, Role, Workspace
from apps.workspaces.tokens import INVITATION_LIFETIME

if TYPE_CHECKING:
    from apps.accounts.models import User


def _first_owner(workspace: Workspace) -> User:
    owner = (
        Membership.objects.select_related("user")
        .filter(workspace=workspace, role=Role.OWNER)
        .order_by("joined_at", "id")
        .first()
    )
    assert owner is not None
    return owner.user


class WorkspaceFactory(factory.django.DjangoModelFactory[Workspace]):
    """A workspace with one owner (``owner`` kwarg, default a new user)."""

    class Meta:
        model = Workspace
        skip_postgeneration_save = True

    slug = Sequence(lambda n: f"workspace-{n}")
    name = Sequence(lambda n: f"Workspace {n}")

    @classmethod
    def _create(cls, model_class: type[Workspace], *args: Any, **kwargs: Any) -> Workspace:  # noqa: ANN401
        owner = kwargs.pop("owner", None) or UserFactory.create()
        kwargs.setdefault("created_by", owner)
        with transaction.atomic():
            workspace = model_class.objects.create(*args, **kwargs)
            Membership.objects.create(workspace=workspace, user=owner, role=Role.OWNER)
        return workspace


class MembershipFactory(factory.django.DjangoModelFactory[Membership]):
    """A member of a new workspace."""

    class Meta:
        model = Membership

    workspace = SubFactory(WorkspaceFactory)
    user = SubFactory(UserFactory)
    role = Role.EDITOR


class InvitationFactory(factory.django.DjangoModelFactory[Invitation]):
    """A pending invitation without a delivered token."""

    class Meta:
        model = Invitation

    workspace = SubFactory(WorkspaceFactory)
    email = Sequence(lambda n: f"invitee{n}@example.com")
    role = InvitationRole.EDITOR
    created_at = LazyFunction(timezone.now)
    expires_at = LazyAttribute(lambda o: o.created_at + INVITATION_LIFETIME)

    invited_by = LazyAttribute(lambda o: _first_owner(o.workspace))
