"""An exhausted connection pool is a 503 SERVICE_UNAVAILABLE, never a 500.

Django borrows a pooled connection when a request first touches the database,
which may be in authentication before any service transaction starts. The
pool raises ``PoolTimeout`` after ``LATTICE_DB_POOL_TIMEOUT`` seconds; Django
wraps it in its own ``OperationalError``.
"""

from __future__ import annotations

from contextlib import contextmanager
from typing import TYPE_CHECKING, Any

import pytest
from django.db import OperationalError, connection
from psycopg_pool import PoolTimeout
from rest_framework.test import APIClient, APIRequestFactory
from rest_framework.views import APIView

from apps.accounts.sessions import create_session
from apps.accounts.tests.factories import UserFactory
from common.db import ResourceBusy, bounded_atomic

if TYPE_CHECKING:
    from collections.abc import Iterator

    from rest_framework.request import Request
    from rest_framework.response import Response

POOL_MESSAGE = "couldn't get a connection after 30.00 sec"


def _wrapped_pool_timeout() -> OperationalError:
    error = OperationalError(POOL_MESSAGE)
    error.__cause__ = PoolTimeout(POOL_MESSAGE)
    return error


def _view_raising(exc: Exception) -> Response:
    class Raising(APIView):
        authentication_classes = ()
        permission_classes = ()

        def get(self, request: Request) -> Response:  # noqa: ARG002
            raise exc

    response: Response = Raising.as_view()(APIRequestFactory().get("/api/v1/things/"))
    response.render()
    return response


@pytest.mark.parametrize(
    "exc", [PoolTimeout(POOL_MESSAGE), _wrapped_pool_timeout()], ids=["raw", "wrapped"]
)
def test_pool_timeout_is_service_unavailable(exc: Exception) -> None:
    response = _view_raising(exc)

    assert response.status_code == 503
    body = response.data
    assert body["reason"] == "SERVICE_UNAVAILABLE"
    assert POOL_MESSAGE not in str(body)


def test_other_operational_errors_stay_opaque_500() -> None:
    response = _view_raising(OperationalError("server closed the connection unexpectedly"))

    assert response.status_code == 500
    assert response.data["reason"] == "INTERNAL_ERROR"


@contextmanager
def _exhausted_pool(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Every new connection times out; undone before the database teardown needs one."""

    def no_connection(*args: Any, **kwargs: Any) -> Any:  # noqa: ANN401
        del args, kwargs
        raise PoolTimeout(POOL_MESSAGE)

    connection.close()
    with monkeypatch.context() as patch:
        patch.setattr(connection, "get_new_connection", no_connection)
        yield


def test_authenticated_request_with_an_exhausted_pool_is_503(
    transactional_db: None,  # noqa: ARG001
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    access = create_session(UserFactory.create()).access
    with _exhausted_pool(monkeypatch):
        response = APIClient().get("/api/v1/auth/me/", HTTP_AUTHORIZATION=f"Bearer {access}")

    assert response.status_code == 503
    assert response.json()["reason"] == "SERVICE_UNAVAILABLE"


def test_bounded_transaction_with_an_exhausted_pool_is_busy(
    transactional_db: None,  # noqa: ARG001
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with _exhausted_pool(monkeypatch), pytest.raises(ResourceBusy), bounded_atomic():
        pass
