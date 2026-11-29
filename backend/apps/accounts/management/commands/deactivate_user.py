"""Deactivate an account: ``python manage.py deactivate_user <email>``.

The operator path to :func:`apps.accounts.services.deactivate_user`; there is
no self-service or admin UI for it. The account is kept (users are never
deleted), its sessions stop working and its open sockets are closed. The
command fails with ``LAST_OWNER`` while the account is the only active owner
of a workspace that has other active members; promote another member to
owner first.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.core.management.base import BaseCommand, CommandError

from apps.accounts import selectors, services
from apps.accounts.models import User
from common.exceptions import DomainError

if TYPE_CHECKING:
    from argparse import ArgumentParser


class Command(BaseCommand):
    """Deactivate the account with the given address."""

    help = "Deactivate an account (refused while it is a workspace's last active owner)."

    def add_arguments(self, parser: ArgumentParser) -> None:
        """Declare the arguments."""
        parser.add_argument("email", help="Address of the account to deactivate.")

    def handle(self, *args: Any, **options: Any) -> None:  # noqa: ANN401
        """Deactivate the account."""
        del args
        email = User.objects.normalize_email(options["email"].strip())
        user = selectors.find_user_by_email(email)
        if user is None:
            msg = f"No account has the address {email}."
            raise CommandError(msg)
        try:
            changed = services.deactivate_user(user.pk)
        except DomainError as error:
            workspaces = error.extra.get("workspaces")
            where = f" Workspaces: {', '.join(workspaces)}." if workspaces else ""
            msg = f"{error.reason}: {error.detail}{where}"
            raise CommandError(msg) from None
        if changed:
            self.stdout.write(f"Account {user.email} deactivated.")
        else:
            self.stdout.write(f"Account {user.email} is already inactive.")
