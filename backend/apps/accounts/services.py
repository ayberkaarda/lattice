"""Write operations of the accounts app.

Responses that could reveal whether an address has an account (register,
password reset request) do the same work and return the same result either
way; the email that differs is composed and sent by a Celery task.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.contrib.auth.hashers import check_password, get_hasher, identify_hasher, make_password
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import IntegrityError
from django.utils import timezone

from apps.accounts import selectors, sessions, tasks
from apps.accounts.locks import lock_active_sessions, lock_user
from apps.accounts.models import RevokeReason, TokenPurpose, User
from apps.accounts.tokens import consume_account_token, lock_token_owner, revoke_account_tokens
from apps.realtime.revocation import RevocationReason, notify_user
from apps.workspaces.models import Membership, Role, Workspace
from apps.workspaces.services import LastOwner, has_other_active_owner
from common.db import ResourceBusy, bounded_atomic
from common.exceptions import (
    DomainAuthenticationFailed,
    DomainNotFound,
    DomainValidationError,
    Reason,
)
from common.tasks import enqueue_on_commit

if TYPE_CHECKING:
    import uuid

    from apps.accounts.sessions import IssuedTokens


class InvalidCredentials(DomainAuthenticationFailed):
    """Unknown address, wrong password or deactivated account (indistinguishable)."""

    default_reason = Reason.INVALID_CREDENTIALS
    default_detail = "The email address or password is incorrect."


class WeakPassword(DomainValidationError):
    """The new password fails the password policy."""

    default_detail = "The password does not meet the requirements."


class WrongCurrentPassword(DomainValidationError):
    """The current password given for a password change is wrong."""

    default_reason = Reason.INVALID_CREDENTIALS
    default_detail = "The current password is incorrect."


class SoleActiveOwner(LastOwner):
    """Deactivation would leave active members of a workspace without an active owner."""

    default_detail = (
        "The account is the only active owner of a workspace that has other active "
        "members; promote another member to owner first."
    )


def check_password_policy(password: str, *, field: str, user: User) -> None:
    """Apply ``AUTH_PASSWORD_VALIDATORS``; every path that sets a password calls this."""
    try:
        validate_password(password, user=user)
    except DjangoValidationError as error:
        raise WeakPassword(errors={field: list(error.messages)}) from None


def register_user(*, email: str, display_name: str, password: str) -> None:
    """Create an unverified account, or notify the existing owner of the address.

    The caller cannot tell the two outcomes apart: both validate and hash the
    password, run the same existence query and enqueue one email task.
    """
    normalized = User.objects.normalize_email(email)
    check_password_policy(
        password, field="password", user=User(email=normalized, display_name=display_name)
    )
    password_hash = make_password(password)
    existing = selectors.find_user_by_email(normalized)
    if existing is None:
        try:
            with bounded_atomic():
                user = User.objects.create(
                    email=normalized, display_name=display_name, password=password_hash
                )
        except IntegrityError:
            # A concurrent registration won the unique index; treat it as existing.
            existing = selectors.find_user_by_email(normalized)
        else:
            enqueue_on_commit(tasks.send_verification_email, str(user.id))
            return
    if existing is not None and existing.is_active:
        enqueue_on_commit(tasks.send_account_exists_email, str(existing.id))


def verify_email(token: str) -> User:
    """Consume a verification token and mark the address as verified."""
    with bounded_atomic():
        user = consume_account_token(token, TokenPurpose.VERIFY_EMAIL)
        if not user.is_email_verified:
            user.is_email_verified = True
            user.save(update_fields=["is_email_verified"])
    return user


def resend_verification(user: User) -> None:
    """Send a new verification email (the previous link stops working)."""
    if not user.is_email_verified:
        enqueue_on_commit(tasks.send_verification_email, str(user.id))


def _verify_credentials(email: str, password: str) -> User | None:
    """Verify a password without writing anything.

    Unlike ``authenticate()``/``User.check_password()``, this never saves an
    upgraded hash: an upgrade outside the user lock could overwrite a password
    that a concurrent reset has just set. Unknown addresses still run the
    hasher once, so timing does not reveal whether an account exists.
    """
    user = selectors.find_user_by_email(email)
    if user is None:
        make_password(password)
        return None
    if not check_password(password, user.password) or not user.is_active:
        return None
    return user


def _hash_needs_upgrade(encoded: str) -> bool:
    """Mirror Django's upgrade rule: other preferred algorithm or outdated parameters."""
    preferred = get_hasher("default")
    current = identify_hasher(encoded)
    return current.algorithm != preferred.algorithm or preferred.must_update(encoded)


def log_in(*, email: str, password: str) -> tuple[User, IssuedTokens]:
    """Check credentials and start a new session.

    The hash is verified first without any write; then, under the user lock,
    the stored hash must still be the one that was verified (a password change
    or reset that committed in between wins), and only there is an outdated
    hash upgraded.
    """
    user = _verify_credentials(User.objects.normalize_email(email), password)
    if user is None:
        raise InvalidCredentials
    with bounded_atomic():
        locked = lock_user(user.pk)
        if locked is None or not locked.is_active or locked.password != user.password:
            raise InvalidCredentials
        changed = ["last_login"]
        if _hash_needs_upgrade(locked.password):
            locked.set_password(password)
            changed.append("password")
        locked.last_login = timezone.now()
        locked.save(update_fields=changed)
        issued = sessions.create_session(locked)
    return locked, issued


def request_password_reset(email: str) -> None:
    """Enqueue a reset email; the task decides whether an account exists."""
    enqueue_on_commit(tasks.send_password_reset_email, User.objects.normalize_email(email))


def _set_password(user: User, password: str, *, field: str, reason: RevokeReason) -> None:
    check_password_policy(password, field=field, user=user)
    user.set_password(password)
    user.save(update_fields=["password"])
    # Lock order: sessions before tokens (apps.accounts.locks); the user is locked.
    sessions.revoke_user_sessions(user, reason)
    revoke_account_tokens(user, TokenPurpose.RESET_PASSWORD, now=timezone.now())


def confirm_password_reset(*, token: str, new_password: str) -> None:
    """Consume a reset token, set the password and end every session of the user."""
    with bounded_atomic():
        # Lock order: user, sessions, then the token being consumed.
        owner = lock_token_owner(token, TokenPurpose.RESET_PASSWORD)
        lock_active_sessions(owner)
        user = consume_account_token(token, TokenPurpose.RESET_PASSWORD)
        _set_password(user, new_password, field="new_password", reason=RevokeReason.PASSWORD_RESET)


def change_password(*, user: User, current_password: str, new_password: str) -> IssuedTokens:
    """Change the password, end every session and start a fresh one for the caller."""
    with bounded_atomic():
        locked = lock_user(user.pk)
        if locked is None or not locked.check_password(current_password):
            raise WrongCurrentPassword(
                errors={"current_password": [WrongCurrentPassword.default_detail]}
            )
        _set_password(
            locked, new_password, field="new_password", reason=RevokeReason.PASSWORD_CHANGE
        )
        return sessions.create_session(locked)


PROFILE_FIELDS = ("display_name", "avatar_url", "preferences")


def update_profile(user: User, changes: dict[str, Any]) -> User:
    """Apply allowlisted profile changes; values are validated by the serializer."""
    fields = [name for name in PROFILE_FIELDS if name in changes]
    for name in fields:
        setattr(user, name, changes[name])
    if fields:
        with bounded_atomic():
            user.save(update_fields=fields)
    return user


#: Attempts before a deactivation whose memberships keep changing gives up (503).
DEACTIVATION_ATTEMPTS = 3


class _MembershipsChanged(Exception):
    """The user joined a workspace between the workspace locks and the user lock."""


def _member_workspace_ids(user_id: uuid.UUID) -> set[uuid.UUID]:
    return set(Membership.objects.filter(user_id=user_id).values_list("workspace_id", flat=True))


def _lock_member_workspaces(user_id: uuid.UUID) -> list[uuid.UUID]:
    """Lock every workspace the user belongs to, any role (``FOR UPDATE``, pk order).

    Every role counts: a promotion to owner locks the workspace first, so
    holding it keeps the user's role there fixed until this transaction ends.
    Only the workspace rows are locked (the membership filter is a subquery),
    so map requests holding the user's membership share are not waited for.
    """
    return list(
        Workspace.objects.select_for_update()
        .filter(pk__in=Membership.objects.filter(user_id=user_id).values("workspace_id"))
        .order_by("pk")
        .values_list("pk", flat=True)
    )


def _workspaces_left_without_active_owner(user_id: uuid.UUID) -> list[str]:
    """Slugs of owned workspaces whose other active members would lose their last active owner."""
    owned = Membership.objects.filter(user_id=user_id, role=Role.OWNER).order_by("workspace_id")
    stranded = []
    for workspace_id in owned.values_list("workspace_id", flat=True):
        if has_other_active_owner(workspace_id, user_id):
            continue
        others = Membership.objects.filter(workspace_id=workspace_id, user__is_active=True)
        if others.exclude(user_id=user_id).exists():
            stranded.append(workspace_id)
    return sorted(Workspace.objects.filter(pk__in=stranded).values_list("slug", flat=True))


def _deactivate_once(user_id: uuid.UUID) -> bool:
    with bounded_atomic():
        workspaces = _lock_member_workspaces(user_id)
        locked = lock_user(user_id)
        if locked is None:
            raise DomainNotFound
        if not locked.is_active:
            return False
        # A membership created before the user lock but after the workspace
        # query is not covered; none can be created from here on (inserting
        # one key-share-locks the user row).
        if not _member_workspace_ids(locked.pk) <= set(workspaces):
            raise _MembershipsChanged
        stranded = _workspaces_left_without_active_owner(locked.pk)
        if stranded:
            raise SoleActiveOwner(extra={"workspaces": stranded})
        locked.is_active = False
        locked.save(update_fields=["is_active"])
        notify_user(locked.pk, RevocationReason.ACCOUNT_DEACTIVATED)
    return True


def deactivate_user(user_id: uuid.UUID) -> bool:
    """Deactivate an account; return ``False`` if it was already inactive.

    The single supported way to deactivate a user (users are never deleted);
    operators run it through ``manage.py deactivate_user <email>``. A
    deactivated user cannot log in, refresh or use an access token, every
    authorization query treats them as a non-member, and their open sockets
    are closed once the change commits (``apps.realtime.revocation``).

    Refused with ``LAST_OWNER`` (409, nothing changes) while the user is the
    only active owner of a workspace that still has other active members:
    another member must be promoted to owner first. A workspace with no other
    active member may lose its owner, because nobody is locked out of it.

    Lock order (``apps.maps.locking``): every workspace the user is a member
    of, any role, in primary-key order, then the user row; no workspace lock
    is taken after the user lock. Role changes, removals and other owners'
    deactivations lock the workspace first as well, so while this transaction
    holds it the user's role there and every owner's ``is_active`` stay fixed,
    and the owner check here and theirs serialise. Map creation holds its
    workspace row and then key-share-locks the actor's user row; taking the
    user row first could deadlock with it. Map writers and authorized readers
    key-share-lock the actor's user row, so deactivation waits for requests in
    flight and requests that start later see the inactive account.

    The lock set must be complete: if the user joined a workspace after it was
    read (an accepted invitation, a new workspace), the transaction is rolled
    back and run again, at most ``DEACTIVATION_ATTEMPTS`` times; then it gives
    up with ``ResourceBusy`` (503, retry).
    """
    for _ in range(DEACTIVATION_ATTEMPTS):
        try:
            return _deactivate_once(user_id)
        except _MembershipsChanged:
            continue
    raise ResourceBusy
