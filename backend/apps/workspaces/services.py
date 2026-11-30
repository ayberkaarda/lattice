"""Write operations of the workspaces app.

Every change to who belongs to a workspace, or with which role, locks the
workspace row (``SELECT ... FOR UPDATE``) first and re-checks the actor's
current role under that lock, so concurrent changes are serialised and an
actor demoted a moment ago cannot act on a stale role. Locks are always taken
in the order workspace, then invitation, then membership, then map (the global
order is documented in `apps.maps.locking`).

Every change that narrows who may read or write a map (role change, removal,
leave, workspace deletion) publishes a revocation event to the affected users'
realtime groups inside the same transaction (``apps.realtime.revocation``); it
is sent only after commit, so open sockets re-read the committed state.

Every transaction here runs in :func:`common.db.bounded_atomic` (bounded
lock waits, ``ResourceBusy`` -> 503).

Every writer of memberships must follow that order and lock the workspace row
first. The database owner check (a deferred trigger, migrations 0003/0004)
locks the workspace row at commit; a writer that changes membership rows
without holding the workspace lock can deadlock with these services. Writes
that bypass this module (raw SQL, admin scripts) are not a supported path.
"""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass
from typing import TYPE_CHECKING

from django.db import IntegrityError
from django.utils import timezone
from django.utils.text import slugify

from apps.accounts.models import User
from apps.maps.models import Map
from apps.realtime.revocation import RevocationReason, notify_user, notify_users
from apps.workspaces import tasks
from apps.workspaces.models import (
    SLUG_MAX_LENGTH,
    Invitation,
    Membership,
    Role,
    Workspace,
)
from apps.workspaces.permissions import Action, require
from apps.workspaces.tokens import INVITATION_LIFETIME, MAX_RAW_TOKEN_LENGTH, hash_token
from common.db import bounded_atomic
from common.exceptions import (
    DomainConflict,
    DomainNotFound,
    DomainValidationError,
    Reason,
)
from common.tasks import enqueue_on_commit

if TYPE_CHECKING:
    import uuid

SLUG_SUFFIX_LENGTH = 8
SLUG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
SLUG_ATTEMPTS = 5


class LastOwner(DomainConflict):
    """The change would leave the workspace without an active owner."""

    default_reason = Reason.LAST_OWNER
    default_detail = "A workspace must keep at least one active owner."


class AlreadyMember(DomainConflict):
    """The address or user already belongs to the workspace."""

    default_reason = Reason.ALREADY_MEMBER
    default_detail = "This person is already a member of the workspace."


class InactiveUser(DomainConflict):
    """The member's account is deactivated, so it cannot take on the change."""

    default_reason = Reason.INACTIVE_USER
    default_detail = "This person's account is deactivated."


class InvalidInvitation(DomainValidationError):
    """The invitation token cannot be used by the caller.

    Unknown, expired, revoked, already used, issued for another address and
    issued by someone who is no longer an owner all look the same.
    """

    default_reason = Reason.INVALID_TOKEN
    default_detail = "The invitation is invalid or has expired."


def _lock_workspace(workspace_id: uuid.UUID) -> Workspace:
    workspace = Workspace.objects.select_for_update().filter(pk=workspace_id).first()
    if workspace is None:
        raise DomainNotFound
    return workspace


def _locked_role(workspace: Workspace, user: User, action: Action) -> Membership:
    """Return the actor's membership under the workspace lock and check ``action``.

    A deactivated actor is a non-member (404), as in every authorization
    query: a request authenticated just before its user was deactivated must
    not act afterwards. Deactivation locks the same workspace row first, so
    the answer holds until the caller commits.
    """
    membership = (
        Membership.objects.select_for_update(of=("self",))
        .filter(workspace=workspace, user=user, user__is_active=True)
        .first()
    )
    if membership is None:
        raise DomainNotFound
    require(membership.role, action)
    return membership


def has_other_active_owner(workspace: Workspace | uuid.UUID, user_id: uuid.UUID) -> bool:
    """Whether an active owner other than ``user_id`` belongs to the workspace.

    Inactive owners do not count: they cannot act, so a workspace whose only
    other owner is deactivated has nobody left to manage it. Callers hold the
    workspace lock; every owner's deactivation takes that lock as well
    (``apps.accounts.services.deactivate_user``), so the answer stays true
    until the caller commits.
    """
    return (
        Membership.objects.filter(workspace=workspace, role=Role.OWNER, user__is_active=True)
        .exclude(user_id=user_id)
        .exists()
    )


# slugify keeps "_", which the slug format (lowercase alphanumerics and single hyphens) refuses.
_NOT_SLUG_CHARACTERS = re.compile(r"[^a-z0-9]+")


def _candidate_slug(name: str) -> str:
    words = _NOT_SLUG_CHARACTERS.sub("-", slugify(name))
    base = words.strip("-")[: SLUG_MAX_LENGTH - SLUG_SUFFIX_LENGTH - 1].strip("-") or "workspace"
    suffix = "".join(secrets.choice(SLUG_ALPHABET) for _ in range(SLUG_SUFFIX_LENGTH))
    return f"{base}-{suffix}"


# ---------------------------------------------------------------- workspaces


def create_workspace(*, creator: User, name: str) -> Workspace:
    """Create a workspace whose first owner is ``creator``.

    The slug is generated by the server from the name plus a random suffix,
    so a client can neither probe which slugs exist nor guess other slugs.
    """
    for _ in range(SLUG_ATTEMPTS):
        try:
            with bounded_atomic():
                workspace = Workspace.objects.create(
                    slug=_candidate_slug(name), name=name, created_by=creator
                )
                Membership.objects.create(workspace=workspace, user=creator, role=Role.OWNER)
        except IntegrityError:
            continue
        return workspace
    msg = "could not generate a unique workspace slug"
    raise RuntimeError(msg)


def rename_workspace(*, workspace_id: uuid.UUID, actor: User, name: str) -> Workspace:
    """Change the name (the slug is immutable)."""
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        _locked_role(workspace, actor, Action.RENAME)
        if workspace.name != name:
            workspace.name = name
            workspace.save(update_fields=["name"])
    return workspace


def delete_workspace(*, workspace_id: uuid.UUID, actor: User) -> None:
    """Delete the workspace with its memberships, invitations and maps.

    Follows the global lock order (``apps.maps.locking``): the workspace,
    then every membership, then every map (each in primary-key order), and
    only then deletes rows. Map writers hold their membership share and map
    lock until they commit, so deletion waits for them instead of deadlocking
    with them, and no map content can be written once deletion has its
    locks. Waits are bounded (``ResourceBusy``). Every member's sockets are
    told to re-read their authorization once the deletion commits.
    """
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        _locked_role(workspace, actor, Action.DELETE)
        member_ids = list(
            Membership.objects.select_for_update()
            .filter(workspace=workspace)
            .order_by("pk")
            .values_list("user_id", flat=True)
        )
        list(
            Map.objects.select_for_update()
            .filter(workspace=workspace)
            .order_by("pk")
            .values_list("pk", flat=True)
        )
        workspace.delete()
        notify_users(member_ids, RevocationReason.WORKSPACE_DELETED)


# ---------------------------------------------------------------- members


def change_member_role(
    *, workspace_id: uuid.UUID, actor: User, user_id: uuid.UUID, role: Role
) -> Membership:
    """Give a member another role; the last active owner cannot be demoted.

    An inactive owner may be demoted by an active one.

    Waits (bounded) for map requests that hold the member's membership share.
    """
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        _locked_role(workspace, actor, Action.MANAGE_MEMBERS)
        target = (
            Membership.objects.select_for_update(of=("self",))
            .select_related("user")
            .filter(workspace=workspace, user_id=user_id)
            .first()
        )
        if target is None:
            raise DomainNotFound
        if target.role == role:
            return target
        if target.role == Role.OWNER and not has_other_active_owner(workspace, target.user_id):
            raise LastOwner
        target.role = role
        target.save(update_fields=["role"])
        notify_user(target.user_id, RevocationReason.MEMBERSHIP_CHANGED)
    return target


@dataclass(frozen=True, slots=True)
class Transfer:
    """Outcome of an ownership transfer: the new owner and the caller's new membership."""

    owner: Membership
    previous_owner: Membership


def transfer_ownership(
    *, workspace_id: uuid.UUID, actor: User, user_id: uuid.UUID, own_role: Role
) -> Transfer:
    """Make another member an owner and step down to ``own_role`` in one transaction.

    The caller must be an owner (re-checked under the workspace lock) and
    ``own_role`` editor or viewer; the caller stays a member (leaving is a
    separate action). The recipient must be another member with an active
    account; one who already owns the workspace is accepted and the caller
    still steps down. Because the recipient is an active owner when the
    caller is demoted, the workspace never loses its last active owner.

    Lock order (``apps.maps.locking``): the workspace row, then the caller's
    membership, then the recipient's. Every other writer of these rows holds
    the workspace lock first, and map requests hold at most one membership
    share, so the order between the two memberships cannot deadlock. Waits
    (bounded) for map requests that hold either membership share. Both users'
    sockets re-read their authorization once the transfer commits.
    """
    if own_role == Role.OWNER:
        raise DomainValidationError(errors={"own_role": ["Choose editor or viewer."]})
    if user_id == actor.pk:
        raise DomainValidationError(errors={"user_id": ["Choose another member."]})
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        previous = _locked_role(workspace, actor, Action.MANAGE_MEMBERS)
        recipient = (
            Membership.objects.select_for_update(of=("self",))
            .select_related("user")
            .filter(workspace=workspace, user_id=user_id)
            .first()
        )
        if recipient is None:
            raise DomainNotFound
        # Every deactivation locks the recipient's workspaces first, so this
        # answer holds until commit.
        if not recipient.user.is_active:
            raise InactiveUser
        if recipient.role != Role.OWNER:
            recipient.role = Role.OWNER
            recipient.save(update_fields=["role"])
        previous.role = own_role
        previous.save(update_fields=["role"])
        previous.user = actor
        notify_users([actor.pk, recipient.user_id], RevocationReason.MEMBERSHIP_CHANGED)
    return Transfer(owner=recipient, previous_owner=previous)


def remove_member(*, workspace_id: uuid.UUID, actor: User, user_id: uuid.UUID) -> None:
    """Remove a member (owners) or leave the workspace (anyone, for themselves).

    The last active owner can neither be removed nor leave; an inactive owner
    may be removed by an active one. Waits (bounded) for map requests that
    hold the member's membership share.
    """
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        is_self = actor.pk == user_id
        actor_membership = _locked_role(
            workspace, actor, Action.LEAVE if is_self else Action.MANAGE_MEMBERS
        )
        if is_self:
            target = actor_membership
        else:
            target_or_none = (
                Membership.objects.select_for_update()
                .filter(workspace=workspace, user_id=user_id)
                .first()
            )
            if target_or_none is None:
                raise DomainNotFound
            target = target_or_none
        if target.role == Role.OWNER and not has_other_active_owner(workspace, target.user_id):
            raise LastOwner
        target.delete()
        notify_user(target.user_id, RevocationReason.MEMBERSHIP_CHANGED)


# ---------------------------------------------------------------- invitations


def invite(*, workspace_id: uuid.UUID, actor: User, email: str, role: Role) -> Invitation:
    """Invite an address to join with ``role`` and email it a link.

    The request does the same work whether or not the address has an account.
    A newer invitation of the same address replaces the open one. The token is
    issued by the email task, so it never passes through the broker.
    """
    normalized = User.objects.normalize_email(email)
    now = timezone.now()
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        _locked_role(workspace, actor, Action.MANAGE_MEMBERS)
        if Membership.objects.filter(workspace=workspace, user__email=normalized).exists():
            raise AlreadyMember
        Invitation.objects.filter(
            workspace=workspace,
            email=normalized,
            accepted_at__isnull=True,
            revoked_at__isnull=True,
        ).update(revoked_at=now)
        invitation = Invitation.objects.create(
            workspace=workspace,
            email=normalized,
            role=role,
            invited_by=actor,
            created_at=now,
            expires_at=now + INVITATION_LIFETIME,
        )
        enqueue_on_commit(tasks.send_invitation_email, str(invitation.id))
    return invitation


def revoke_invitation(*, workspace_id: uuid.UUID, actor: User, invitation_id: uuid.UUID) -> None:
    """Revoke a pending invitation; its link stops working at once."""
    now = timezone.now()
    with bounded_atomic():
        workspace = _lock_workspace(workspace_id)
        _locked_role(workspace, actor, Action.MANAGE_MEMBERS)
        updated = Invitation.objects.filter(
            pk=invitation_id,
            workspace=workspace,
            accepted_at__isnull=True,
            revoked_at__isnull=True,
            expires_at__gt=now,
        ).update(revoked_at=now)
        if updated == 0:
            raise DomainNotFound


@dataclass(frozen=True, slots=True)
class Acceptance:
    """Outcome of accepting an invitation."""

    membership: Membership
    created: bool


def accept_invitation(*, user: User, token: str) -> Acceptance:
    """Join the workspace of an invitation addressed to the caller.

    Locks the workspace and the invitation, revalidates that the invitation is
    pending and unexpired, that it was sent to the caller's address and that
    its inviter is still an active owner, then creates the membership and marks
    the invitation used in the same transaction. An existing member is never
    upgraded (``ALREADY_MEMBER``); a retry by the user who already accepted
    returns the existing membership.
    """
    if not token or len(token) > MAX_RAW_TOKEN_LENGTH:
        raise InvalidInvitation
    token_hash = hash_token(token)
    found = Invitation.objects.filter(token_hash=token_hash).values_list("workspace_id", flat=True)
    workspace_id = found.first()
    if workspace_id is None:
        raise InvalidInvitation
    now = timezone.now()
    with bounded_atomic():
        workspace = Workspace.objects.select_for_update().filter(pk=workspace_id).first()
        invitation = (
            Invitation.objects.select_for_update()
            .filter(token_hash=token_hash, workspace_id=workspace_id)
            .first()
        )
        if workspace is None or invitation is None:
            raise InvalidInvitation
        existing = (
            Membership.objects.select_related("workspace")
            .filter(workspace=workspace, user=user)
            .first()
        )
        if invitation.accepted_at is not None:
            if invitation.accepted_by_id == user.pk and existing is not None:
                return Acceptance(membership=existing, created=False)
            raise InvalidInvitation
        if (
            invitation.revoked_at is not None
            or invitation.expires_at <= now
            or invitation.email.casefold() != user.email.casefold()
            or not Membership.objects.filter(
                workspace=workspace,
                user_id=invitation.invited_by_id,
                role=Role.OWNER,
                user__is_active=True,
            ).exists()
        ):
            raise InvalidInvitation
        if existing is not None:
            raise AlreadyMember
        membership = Membership.objects.create(
            workspace=workspace,
            user=user,
            role=invitation.role,
            invited_by_id=invitation.invited_by_id,
            joined_at=now,
        )
        invitation.accepted_at = now
        invitation.accepted_by = user
        invitation.save(update_fields=["accepted_at", "accepted_by"])
    return Acceptance(membership=membership, created=True)
