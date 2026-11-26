from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from apps.accounts.tests.factories import UserFactory

if TYPE_CHECKING:
    from apps.accounts.models import User


@pytest.fixture
def user(db: None) -> User:  # noqa: ARG001
    return UserFactory.create()
