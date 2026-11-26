"""Role/action matrix of a workspace (specification 4.3).

Non-members never reach this module: selectors answer 404 for them, so the
existence of a workspace is not revealed. A member whose role does not allow
an action gets 403 ``FORBIDDEN``. Services re-check the matrix after locking
the workspace row, so a role change committed in the meantime is honoured.
"""

from __future__ import annotations

from enum import StrEnum

from apps.workspaces.models import Role
from common.exceptions import DomainPermissionDenied


class Action(StrEnum):
    """Something a member may try to do in a workspace."""

    READ = "read"
    RENAME = "rename"
    DELETE = "delete"
    MANAGE_MEMBERS = "manage_members"
    LEAVE = "leave"


_EVERYONE = frozenset(Role)
_OWNERS = frozenset({Role.OWNER})

ALLOWED_ROLES: dict[Action, frozenset[Role]] = {
    Action.READ: _EVERYONE,
    Action.RENAME: _OWNERS,
    Action.DELETE: _OWNERS,
    # Invite, revoke an invitation, change a role, remove another member.
    Action.MANAGE_MEMBERS: _OWNERS,
    # The last owner may not leave; that rule is enforced under the lock.
    Action.LEAVE: _EVERYONE,
}


def is_allowed(role: str, action: Action) -> bool:
    """Return whether ``role`` may perform ``action``."""
    return role in ALLOWED_ROLES[action]


def require(role: str, action: Action) -> None:
    """Raise :class:`DomainPermissionDenied` unless ``role`` may perform ``action``."""
    if not is_allowed(role, action):
        raise DomainPermissionDenied
