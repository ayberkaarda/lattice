"""Seed deterministic demo accounts, a workspace and maps.

``python manage.py seed_demo`` is for local development and end-to-end
tests. It is idempotent (see :mod:`apps.maps.demo`) and refuses to run with
the production settings unless ``--allow-production`` is given. That flag
prints a warning first: the run reactivates existing demo accounts and resets
their passwords to the demo password (by default the published one).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.management.base import BaseCommand, CommandError

from apps.maps import demo

if TYPE_CHECKING:
    from argparse import ArgumentParser


PRODUCTION_WARNING = (
    "WARNING: --allow-production given. This creates or REACTIVATES the demo accounts "
    + ", ".join(spec.email for spec in demo.USERS)
    + " and RESETS their passwords to the given (by default the published) demo password, "
    "verifies their email and gives them their demo roles. Anyone who knows that password "
    "can log in as them. Remove or deactivate these accounts when you no longer need them."
)


class Command(BaseCommand):
    """Create the demo data that does not exist yet."""

    help = "Create demo accounts, the 'demo' workspace and demo maps (idempotent)."

    def add_arguments(self, parser: ArgumentParser) -> None:
        """Declare the options."""
        parser.add_argument(
            "--password",
            default=demo.DEFAULT_PASSWORD,
            help="Password of every demo account (default: the published demo password).",
        )
        parser.add_argument(
            "--allow-production",
            action="store_true",
            help="Run even with the production settings (creates well-known accounts).",
        )

    def handle(self, *args: Any, **options: Any) -> None:  # noqa: ANN401
        """Seed the database."""
        del args
        if settings.LATTICE_IS_PRODUCTION and not options["allow_production"]:
            msg = (
                "seed_demo creates accounts with a published password and refuses to run "
                "with the production settings; pass --allow-production to override."
            )
            raise CommandError(msg)
        if options["allow_production"]:
            self.stderr.write(self.style.ERROR(PRODUCTION_WARNING))
        try:
            result = demo.seed(password=options["password"])
        except ValidationError as error:
            msg = "The demo password does not meet the password policy: " + " ".join(error.messages)
            raise CommandError(msg) from None
        self.stdout.write(
            f"Demo data ready: {result.users_created} users, "
            f"{result.memberships_created} memberships, "
            f"{int(result.workspace_created)} workspaces and {result.maps_created} maps created."
        )
        for spec in demo.USERS:
            self.stdout.write(f"  {spec.role.value}: {spec.email}")
