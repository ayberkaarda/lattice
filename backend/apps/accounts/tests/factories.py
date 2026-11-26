"""Test factories for accounts models (reusable by other apps' tests)."""

from __future__ import annotations

from typing import Any

import factory
from django.contrib.auth.hashers import make_password
from factory.declarations import Sequence

from apps.accounts.models import User

DEFAULT_PASSWORD = "correct horse battery staple"
# Hash once: Argon2 is deliberately slow and most tests never log in.
_DEFAULT_PASSWORD_HASH = make_password(DEFAULT_PASSWORD)


class UserFactory(factory.django.DjangoModelFactory[User]):
    """An active user whose password is ``DEFAULT_PASSWORD``."""

    class Meta:
        model = User
        skip_postgeneration_save = True

    email = Sequence(lambda n: f"user{n}@example.com")
    display_name = Sequence(lambda n: f"User {n}")
    password = _DEFAULT_PASSWORD_HASH
    is_email_verified = True

    @classmethod
    def _create(cls, model_class: type[User], *args: Any, **kwargs: Any) -> User:  # noqa: ANN401
        return model_class.objects.create(*args, **kwargs)
