from __future__ import annotations

import smtplib
import threading
from datetime import timedelta
from typing import TYPE_CHECKING, Any

import pytest
import time_machine
from django.core import mail
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.tests.factories import UserFactory
from apps.workspaces import services, tasks
from apps.workspaces.models import Invitation, Membership, Role, Workspace
from apps.workspaces.tests.factories import (
    InvitationFactory,
    MembershipFactory,
    WorkspaceFactory,
)
from apps.workspaces.tests.helpers import (
    ACCEPT,
    PROBLEM_KEYS,
    auth,
    invitation_url,
    invitations_url,
    token_from_last_email,
    workspace_url,
)
from apps.workspaces.tokens import hash_token, issue_invitation_token

if TYPE_CHECKING:
    from pytest_django import DjangoCaptureOnCommitCallbacks
    from rest_framework.response import _MonkeyPatchedResponse as TestResponse

    from apps.accounts.models import User
    from apps.workspaces.tests.conftest import World

pytestmark = pytest.mark.django_db

INVALID = {
    "type": "urn:lattice:problem:invalid-token",
    "title": "Unprocessable Content",
    "status": 422,
    "detail": "The invitation is invalid or has expired.",
    "reason": "INVALID_TOKEN",
    "instance": ACCEPT,
}


def _invite(
    client: APIClient,
    owner: User,
    *,
    email: str = "invitee@example.com",
    role: str = "editor",
    slug: str = "acme",
) -> TestResponse:
    with TestCase.captureOnCommitCallbacks(execute=True):
        response: TestResponse = client.post(
            invitations_url(slug), {"email": email, "role": role}, **auth(owner)
        )
    return response


def _accept(client: APIClient, user: User, token: str) -> TestResponse:
    response: TestResponse = client.post(ACCEPT, {"token": token}, **auth(user))
    return response


class TestSending:
    def test_invite_returns_the_invitation_and_emails_a_fragment_link(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        response = _invite(api_client, world.owner)

        assert response.status_code == 201, response.content
        body = response.json()
        assert set(body) == {"id", "email", "role", "invited_by", "created_at", "expires_at"}
        assert body["email"] == "invitee@example.com"
        assert body["role"] == "editor"
        assert body["invited_by"] == str(world.owner.pk)
        invitation = Invitation.objects.get(pk=body["id"])
        assert invitation.expires_at - invitation.created_at == timedelta(days=7)
        assert len(mail.outbox) == 1
        message = mail.outbox[0]
        assert message.to == ["invitee@example.com"]
        assert message.subject == "You have been invited to a Lattice workspace"
        assert "Acme Secret Plans" in message.body
        assert world.owner.display_name in message.body
        assert "as editor" in message.body
        token = token_from_last_email()
        assert f"http://localhost:4200/invitations/accept#token={token}" in message.body
        assert bytes(invitation.token_hash or b"") == hash_token(token)
        assert token not in response.content.decode()

    def test_reinviting_replaces_the_open_invitation(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        _invite(api_client, world.owner)
        old_token = token_from_last_email()
        second = _invite(
            api_client,
            world.owner,
            email="INVITEE@example.com",
            role="viewer",
        )
        new_token = token_from_last_email()
        invitee = UserFactory.create(email="invitee@example.com")

        assert second.status_code == 201
        assert _accept(api_client, invitee, old_token).json() == INVALID
        accepted = _accept(api_client, invitee, new_token)
        assert accepted.status_code == 201
        assert accepted.json()["role"] == "viewer"

    def test_list_shows_pending_invitations_only(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        now = timezone.now()
        InvitationFactory.create(workspace=world.workspace, revoked_at=now)
        InvitationFactory.create(
            workspace=world.workspace,
            created_at=now - timedelta(days=8),
            expires_at=now - timedelta(days=1),
        )
        InvitationFactory.create(
            workspace=world.workspace, accepted_at=now, accepted_by=world.editor
        )
        _invite(api_client, world.owner)

        response = api_client.get(invitations_url("acme"), **auth(world.owner))

        assert response.status_code == 200
        emails = [item["email"] for item in response.json()["results"]]
        assert emails == ["invitee@example.com", "pending@example.com"]
        assert "token" not in response.content.decode()
        assert "elsewhere@example.com" not in response.content.decode()

    def test_list_query_count_is_constant(self, api_client: APIClient, world: World) -> None:
        credentials = auth(world.owner)
        with CaptureQueriesContext(connection) as one:
            api_client.get(invitations_url("acme"), **credentials)
        InvitationFactory.create_batch(6, workspace=world.workspace)
        with CaptureQueriesContext(connection) as many:
            response = api_client.get(invitations_url("acme"), **credentials)

        assert len(response.json()["results"]) == 7
        assert len(one) == len(many) == 3

    def test_current_member_is_rejected(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        response = _invite(
            api_client,
            world.owner,
            email=world.editor.email.upper(),
        )

        assert response.status_code == 409
        assert response.json()["reason"] == "ALREADY_MEMBER"
        assert mail.outbox == []

    @pytest.mark.parametrize(
        "payload",
        [
            {"email": "not-an-email", "role": "editor"},
            {"email": "a@example.com", "role": "owner"},
            {"email": "a@example.com", "role": "admin"},
            {"email": "a@example.com"},
            {"role": "viewer"},
            {"email": "a" * 250 + "@example.com", "role": "viewer"},
        ],
    )
    def test_invalid_payload_is_rejected(
        self, api_client: APIClient, world: World, payload: dict[str, Any]
    ) -> None:
        response = api_client.post(invitations_url("acme"), payload, **auth(world.owner))

        assert response.status_code == 422
        assert response.json()["reason"] == "INVALID_PAYLOAD"
        assert Invitation.objects.count() == 2

    def test_sending_is_throttled_per_user(self, api_client: APIClient, world: World) -> None:
        credentials = auth(world.owner)

        def send(n: int, auth_kwargs: dict[str, Any]) -> TestResponse:
            response: TestResponse = api_client.post(
                invitations_url("acme"), {"email": f"x{n}@ex.com", "role": "viewer"}, **auth_kwargs
            )
            return response

        statuses = [send(n, credentials).status_code for n in range(30)]
        blocked = send(30, credentials)
        # Listing is never throttled, and other owners have their own budget.
        listing = api_client.get(invitations_url("acme"), **credentials)
        other_owner = send(31, auth(world.co_owner))

        assert statuses == [201] * 30
        assert blocked.status_code == 429
        assert blocked.json()["reason"] == "RATE_LIMITED"
        assert 1 <= int(blocked["Retry-After"]) <= 3600
        assert listing.status_code == 200
        assert other_owner.status_code == 201

    def test_owner_revokes_an_invitation(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        created = _invite(api_client, world.owner)
        token = token_from_last_email()
        invitee = UserFactory.create(email="invitee@example.com")

        revoked = api_client.delete(
            invitation_url("acme", created.json()["id"]), **auth(world.owner)
        )
        again = api_client.delete(invitation_url("acme", created.json()["id"]), **auth(world.owner))

        assert revoked.status_code == 204
        assert again.status_code == 404
        assert _accept(api_client, invitee, token).json() == INVALID

    @pytest.mark.parametrize("target", ["not-a-uuid", "00000000-0000-7000-8000-000000000000"])
    def test_revoking_unknown_invitations_is_not_found(
        self, api_client: APIClient, world: World, target: str
    ) -> None:
        response = api_client.delete(invitation_url("acme", target), **auth(world.owner))

        assert response.status_code == 404

    def test_revoking_another_workspaces_invitation_is_not_found(
        self, api_client: APIClient, world: World
    ) -> None:
        response = api_client.delete(
            invitation_url("acme", world.other_invitation.pk), **auth(world.owner)
        )

        assert response.status_code == 404
        world.other_invitation.refresh_from_db()
        assert world.other_invitation.revoked_at is None


class TestAccepting:
    @pytest.fixture
    def token(
        self,
        api_client: APIClient,
        world: World,
    ) -> str:
        _invite(api_client, world.owner)
        return token_from_last_email()

    @pytest.fixture
    def invitee(self, world: World) -> User:  # noqa: ARG002 - the world must exist first
        return UserFactory.create(email="Invitee@Example.com")

    def test_accept_creates_the_membership(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        response = _accept(api_client, invitee, token)

        assert response.status_code == 201, response.content
        body = response.json()
        assert body["slug"] == "acme"
        assert body["role"] == "editor"
        membership = Membership.objects.get(workspace=world.workspace, user=invitee)
        assert membership.role == Role.EDITOR
        assert membership.invited_by_id == world.owner.pk
        invitation = Invitation.objects.get(email="invitee@example.com")
        assert invitation.accepted_by_id == invitee.pk
        assert invitation.accepted_at is not None
        assert api_client.get(workspace_url("acme"), **auth(invitee)).status_code == 200

    def test_retry_by_the_same_user_returns_the_membership(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        first = _accept(api_client, invitee, token)
        retry = _accept(api_client, invitee, token)

        assert (first.status_code, retry.status_code) == (201, 200)
        assert retry.json() == first.json()
        assert Membership.objects.filter(workspace=world.workspace, user=invitee).count() == 1

    def test_reuse_after_leaving_is_rejected(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        assert _accept(api_client, invitee, token).status_code == 201
        Membership.objects.filter(workspace=world.workspace, user=invitee).delete()

        response = _accept(api_client, invitee, token)

        assert response.status_code == 422
        assert response.json() == INVALID
        assert not Membership.objects.filter(workspace=world.workspace, user=invitee).exists()

    def test_wrong_account_is_rejected(
        self, api_client: APIClient, world: World, token: str
    ) -> None:
        response = _accept(api_client, world.outsider, token)

        assert response.json() == INVALID
        assert not Membership.objects.filter(
            workspace=world.workspace, user=world.outsider
        ).exists()

    def test_other_user_cannot_reuse_an_accepted_token(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        assert _accept(api_client, invitee, token).status_code == 201

        assert _accept(api_client, world.outsider, token).json() == INVALID

    def test_expired_invitation_is_rejected(
        self, api_client: APIClient, token: str, invitee: User
    ) -> None:
        with time_machine.travel(timezone.now() + timedelta(days=7, seconds=1)):
            response = _accept(api_client, invitee, token)

        assert response.json() == INVALID
        assert not Membership.objects.filter(user=invitee).exists()

    def test_invitation_is_valid_until_shortly_before_expiry(
        self, api_client: APIClient, token: str, invitee: User
    ) -> None:
        with time_machine.travel(timezone.now() + timedelta(days=6, hours=23)):
            response = _accept(api_client, invitee, token)

        assert response.status_code == 201

    def test_revoked_invitation_is_rejected(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        Invitation.objects.filter(email="invitee@example.com").update(revoked_at=timezone.now())

        assert _accept(api_client, invitee, token).json() == INVALID
        assert not Membership.objects.filter(workspace=world.workspace, user=invitee).exists()

    @pytest.mark.parametrize("new_role", [Role.EDITOR, Role.VIEWER])
    def test_inviter_demoted_before_acceptance_invalidates_it(
        self, api_client: APIClient, world: World, token: str, invitee: User, new_role: Role
    ) -> None:
        Membership.objects.filter(workspace=world.workspace, user=world.owner).update(role=new_role)

        assert _accept(api_client, invitee, token).json() == INVALID
        assert not Membership.objects.filter(workspace=world.workspace, user=invitee).exists()

    def test_inviter_removed_or_deactivated_invalidates_it(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        world.owner.is_active = False
        world.owner.save(update_fields=["is_active"])
        assert _accept(api_client, invitee, token).json() == INVALID

        world.owner.is_active = True
        world.owner.save(update_fields=["is_active"])
        Membership.objects.filter(workspace=world.workspace, user=world.owner).delete()
        assert _accept(api_client, invitee, token).json() == INVALID

    def test_existing_member_is_not_upgraded(
        self, api_client: APIClient, world: World, token: str, invitee: User
    ) -> None:
        MembershipFactory.create(workspace=world.workspace, user=invitee, role=Role.VIEWER)

        response = _accept(api_client, invitee, token)

        assert response.status_code == 409
        assert response.json()["reason"] == "ALREADY_MEMBER"
        assert Membership.objects.get(workspace=world.workspace, user=invitee).role == "viewer"
        assert Invitation.objects.get(email="invitee@example.com").accepted_at is None

    def test_unverified_user_cannot_accept(
        self, api_client: APIClient, token: str, invitee: User
    ) -> None:
        invitee.is_email_verified = False
        invitee.save(update_fields=["is_email_verified"])

        response = _accept(api_client, invitee, token)

        assert response.status_code == 403
        assert response.json()["reason"] == "EMAIL_NOT_VERIFIED"
        assert not Membership.objects.filter(user=invitee).exists()

    def test_anonymous_cannot_accept(self, api_client: APIClient, token: str) -> None:
        response = api_client.post(ACCEPT, {"token": token})

        assert response.status_code == 401

    @pytest.mark.parametrize("payload", [{}, {"token": ""}, {"token": "x" * 129}])
    def test_malformed_token_is_a_payload_error(
        self, api_client: APIClient, invitee: User, payload: dict[str, str]
    ) -> None:
        response = api_client.post(ACCEPT, payload, **auth(invitee))

        assert response.status_code == 422
        assert response.json()["reason"] == "INVALID_PAYLOAD"

    def test_workspace_deleted_after_the_lookup_is_rejected(
        self, world: World, token: str, invitee: User, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        real_now = timezone.now

        def delete_then_now() -> Any:  # noqa: ANN401
            Workspace.objects.filter(pk=world.workspace.pk).delete()
            return real_now()

        monkeypatch.setattr(timezone, "now", delete_then_now)

        with pytest.raises(services.InvalidInvitation):
            services.accept_invitation(user=invitee, token=token)

    def test_service_rejects_empty_and_overlong_tokens(self, invitee: User) -> None:
        for token in ("", "x" * 129):
            with pytest.raises(services.InvalidInvitation):
                services.accept_invitation(user=invitee, token=token)

    def test_acceptance_is_throttled_per_user(self, api_client: APIClient, invitee: User) -> None:
        statuses = [_accept(api_client, invitee, f"guess-{n}").status_code for n in range(30)]
        blocked = _accept(api_client, invitee, "guess-30")

        assert statuses == [422] * 30
        assert blocked.status_code == 429
        assert _accept(api_client, UserFactory.create(), "guess").status_code == 422

    def test_accept_query_count(self, api_client: APIClient, token: str, invitee: User) -> None:
        with CaptureQueriesContext(connection) as queries:
            response = _accept(api_client, invitee, token)

        assert response.status_code == 201
        # Includes one timeout statement per bounded transaction (the session the
        # helper creates and the acceptance itself; common.db.bounded_atomic).
        assert len(queries) == 17


class TestEnumeration:
    def test_invite_response_does_not_depend_on_account_existence(
        self,
        api_client: APIClient,
        world: World,
        django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
    ) -> None:
        UserFactory.create(email="known@example.com")
        credentials = auth(world.owner)

        def send(email: str) -> tuple[TestResponse, int]:
            with (
                CaptureQueriesContext(connection) as queries,
                django_capture_on_commit_callbacks(execute=False) as callbacks,
            ):
                response: TestResponse = api_client.post(
                    invitations_url("acme"), {"email": email, "role": "viewer"}, **credentials
                )
            assert len(callbacks) == 1
            return response, len(queries)

        known, known_queries = send("known@example.com")
        unknown, unknown_queries = send("unknown@example.com")

        assert known.status_code == unknown.status_code == 201
        assert known_queries == unknown_queries
        ignored = {"id", "email", "created_at", "expires_at"}
        known_body = {k: v for k, v in known.json().items() if k not in ignored}
        unknown_body = {k: v for k, v in unknown.json().items() if k not in ignored}
        assert known_body == unknown_body
        skip = {"X-Request-ID", "Content-Length"}
        assert {k: v for k, v in known.headers.items() if k not in skip} == {
            k: v for k, v in unknown.headers.items() if k not in skip
        }

    def test_every_unusable_token_gets_the_same_answer(
        self,
        api_client: APIClient,
        world: World,
    ) -> None:
        invitee = UserFactory.create(email="invitee@example.com")
        tokens: dict[str, str] = {"unknown": "x" * 43}
        for case in ("revoked", "expired", "used", "wrong_email", "demoted_inviter"):
            email = "invitee@example.com" if case != "wrong_email" else "someone@example.com"
            workspace = WorkspaceFactory.create(owner=world.owner)
            _invite(
                api_client,
                world.owner,
                email=email,
                slug=str(workspace.slug),
            )
            tokens[case] = token_from_last_email()
            invitation = Invitation.objects.get(workspace=workspace)
            if case == "revoked":
                invitation.revoked_at = timezone.now()
                invitation.save(update_fields=["revoked_at"])
            elif case == "expired":
                invitation.created_at = timezone.now() - timedelta(days=8)
                invitation.expires_at = timezone.now() - timedelta(days=1)
                invitation.save(update_fields=["created_at", "expires_at"])
            elif case == "used":
                other = UserFactory.create()
                invitation.accepted_at = timezone.now()
                invitation.accepted_by = other
                invitation.save(update_fields=["accepted_at", "accepted_by"])
            elif case == "demoted_inviter":
                MembershipFactory.create(workspace=workspace, role=Role.OWNER)
                Membership.objects.filter(workspace=workspace, user=world.owner).update(
                    role=Role.VIEWER
                )

        responses = {case: _accept(api_client, invitee, token) for case, token in tokens.items()}

        for case, response in responses.items():
            assert response.status_code == 422, case
            assert response.json() == INVALID, case
            assert response["Content-Type"] == "application/problem+json"
        assert not Membership.objects.filter(user=invitee).exists()

    def test_non_member_and_missing_workspace_look_the_same(
        self, api_client: APIClient, world: World
    ) -> None:
        credentials = auth(world.outsider)
        for path in ("", "members/", "invitations/"):
            with CaptureQueriesContext(connection) as existing_queries:
                existing = api_client.get(f"{workspace_url('acme')}{path}", **credentials)
            with CaptureQueriesContext(connection) as missing_queries:
                missing = api_client.get(f"{workspace_url('nope')}{path}", **credentials)

            assert existing.status_code == missing.status_code == 404
            existing_body = {k: v for k, v in existing.json().items() if k != "instance"}
            missing_body = {k: v for k, v in missing.json().items() if k != "instance"}
            assert existing_body == missing_body
            assert set(existing.json()) == PROBLEM_KEYS
            assert len(existing_queries) == len(missing_queries)


class TestTasks:
    def test_token_is_issued_inside_the_task_only(
        self,
        api_client: APIClient,
        world: World,
        django_capture_on_commit_callbacks: DjangoCaptureOnCommitCallbacks,
    ) -> None:
        with django_capture_on_commit_callbacks(execute=False) as callbacks:
            response = api_client.post(
                invitations_url("acme"),
                {"email": "late@example.com", "role": "viewer"},
                **auth(world.owner),
            )
        invitation = Invitation.objects.get(pk=response.json()["id"])

        assert invitation.token_hash is None
        assert len(callbacks) == 1
        callbacks[0]()
        invitation.refresh_from_db()
        assert bytes(invitation.token_hash or b"") == hash_token(token_from_last_email())

    def test_task_skips_invitations_that_are_no_longer_pending(self, world: World) -> None:
        now = timezone.now()
        revoked = InvitationFactory.create(workspace=world.workspace, revoked_at=now)
        accepted = InvitationFactory.create(
            workspace=world.workspace, accepted_at=now, accepted_by=world.editor
        )

        for invitation in (revoked, accepted):
            tasks.send_invitation_email(str(invitation.pk))
        tasks.send_invitation_email("00000000-0000-7000-8000-000000000000")

        assert mail.outbox == []
        assert issue_invitation_token(revoked.pk) is None

    def test_retry_issues_a_fresh_token(
        self, world: World, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def fail(**_: object) -> None:
            raise smtplib.SMTPServerDisconnected

        monkeypatch.setattr(tasks, "send_plain_email", fail)
        with pytest.raises(smtplib.SMTPServerDisconnected):
            tasks.send_invitation_email(str(world.invitation.pk))
        world.invitation.refresh_from_db()
        first_hash = bytes(world.invitation.token_hash or b"")
        monkeypatch.undo()

        tasks.send_invitation_email(str(world.invitation.pk))
        world.invitation.refresh_from_db()

        assert bytes(world.invitation.token_hash or b"") != first_hash
        assert bytes(world.invitation.token_hash or b"") == hash_token(token_from_last_email())

    def test_cleanup_deletes_stale_invitations_only(self, world: World) -> None:
        now = timezone.now()
        revoked = InvitationFactory.create(workspace=world.workspace, revoked_at=now)
        expired = InvitationFactory.create(
            workspace=world.workspace,
            created_at=now - timedelta(days=8),
            expires_at=now - timedelta(days=1),
        )
        accepted = InvitationFactory.create(
            workspace=world.workspace, accepted_at=now, accepted_by=world.editor
        )

        tasks.cleanup_stale_invitations()

        remaining = set(Invitation.objects.values_list("id", flat=True))
        assert revoked.pk not in remaining
        assert expired.pk not in remaining
        assert {accepted.pk, world.invitation.pk, world.other_invitation.pk} <= remaining

    def test_cleanup_is_scheduled(self, settings: Any) -> None:  # noqa: ANN401
        entries = {entry["task"] for entry in settings.CELERY_BEAT_SCHEDULE.values()}
        assert tasks.cleanup_stale_invitations.name in entries


def _run_parallel(calls: list[Any]) -> list[TestResponse]:
    barrier = threading.Barrier(len(calls))
    responses: list[TestResponse] = []
    guard = threading.Lock()

    def run(call: Any) -> None:  # noqa: ANN401
        try:
            barrier.wait(timeout=10)
            response = call(APIClient())
            with guard:
                responses.append(response)
        finally:
            connection.close()

    threads = [threading.Thread(target=run, args=(call,)) for call in calls]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert len(responses) == len(calls)
    return responses


@pytest.fixture
def raced_invitation(transactional_db: None) -> tuple[Workspace, User, User, str]:  # noqa: ARG001
    owner = UserFactory.create()
    invitee = UserFactory.create()
    workspace = WorkspaceFactory.create(owner=owner)
    invitation = InvitationFactory.create(workspace=workspace, email=invitee.email)
    issued = issue_invitation_token(invitation.pk)
    assert issued is not None
    return workspace, owner, invitee, issued[1]


def test_concurrent_accepts_create_one_membership(
    raced_invitation: tuple[Workspace, User, User, str],
) -> None:
    workspace, _, invitee, token = raced_invitation
    credentials = auth(invitee)

    responses = _run_parallel(
        [lambda c: c.post(ACCEPT, {"token": token}, **credentials) for _ in range(4)]
    )

    assert sorted(response.status_code for response in responses) == [200, 200, 200, 201]
    assert Membership.objects.filter(workspace=workspace, user=invitee).count() == 1


def test_concurrent_accept_and_revoke_agree(
    raced_invitation: tuple[Workspace, User, User, str],
) -> None:
    workspace, owner, invitee, token = raced_invitation
    invitation = Invitation.objects.get(workspace=workspace)
    owner_auth, invitee_auth = auth(owner), auth(invitee)

    responses = _run_parallel(
        [
            lambda c: c.post(ACCEPT, {"token": token}, **invitee_auth),
            lambda c: c.delete(invitation_url(workspace.slug, invitation.pk), **owner_auth),
        ]
    )
    accepted, revoked = sorted(
        responses, key=lambda response: response.request["REQUEST_METHOD"] != "POST"
    )

    invitation.refresh_from_db()
    joined = Membership.objects.filter(workspace=workspace, user=invitee).exists()
    if accepted.status_code == 201:
        assert revoked.status_code == 404
        assert joined
        assert invitation.accepted_at is not None
        assert invitation.revoked_at is None
    else:
        assert (accepted.status_code, revoked.status_code) == (422, 204)
        assert not joined
        assert invitation.revoked_at is not None
        assert invitation.accepted_at is None
