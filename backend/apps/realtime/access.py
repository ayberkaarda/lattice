"""Authorization of a socket, re-read from PostgreSQL (synchronous; run in a thread).

A socket is authorized while its account is active, its ``AuthSession`` is
live, its user is a member of the map's workspace and the map is not
archived. Each failure maps to the close code the client sees.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from django.db.models import F

from apps.accounts.selectors import find_live_session
from apps.maps.models import Map
from apps.realtime.schemas import CloseCode
from apps.workspaces.models import Role
from apps.workspaces.permissions import Action, is_allowed

if TYPE_CHECKING:
    import uuid
    from datetime import datetime

    from apps.accounts.models import User

__all__ = ["Access", "AccessDenied", "check_access", "map_version"]


@dataclass(frozen=True, slots=True)
class Access:
    """What a socket may currently do."""

    user: User
    role: Role
    version: int
    #: When the socket's `AuthSession` expires (the socket closes with 4401 then).
    session_expires_at: datetime

    @property
    def can_submit(self) -> bool:
        """Owners and editors submit operations; viewers only read."""
        return is_allowed(self.role, Action.SUBMIT_OPS)


class AccessDenied(Exception):
    """The socket is no longer authorized; ``code`` is its close code."""

    def __init__(self, code: CloseCode) -> None:
        self.code = code
        super().__init__(code.name)


def check_access(*, user_id: uuid.UUID, session_id: uuid.UUID, map_id: uuid.UUID) -> Access:
    """Return the socket's current access or raise :class:`AccessDenied`."""
    session = find_live_session(session_id, user_id)
    if session is None:
        raise AccessDenied(CloseCode.AUTHENTICATION_FAILED)
    row = (
        Map.objects.filter(pk=map_id, workspace__memberships__user_id=user_id)
        .annotate(member_role=F("workspace__memberships__role"))
        .values("version", "archived_at", "member_role")
        .first()
    )
    if row is None:
        raise AccessDenied(CloseCode.FORBIDDEN)
    if row["archived_at"] is not None:
        raise AccessDenied(CloseCode.MAP_ARCHIVED)
    return Access(
        user=session.user,
        role=Role(row["member_role"]),
        version=row["version"],
        session_expires_at=session.expires_at,
    )


def map_version(map_id: uuid.UUID) -> int:
    """Return the current version of a map (the watermark), 0 if it vanished."""
    version = Map.objects.filter(pk=map_id).values_list("version", flat=True).first()
    return 0 if version is None else int(version)
