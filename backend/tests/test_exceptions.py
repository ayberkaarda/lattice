from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from django.core.exceptions import PermissionDenied
from django.http import Http404
from rest_framework import exceptions as drf
from rest_framework.test import APIRequestFactory
from rest_framework.views import APIView

from common.exceptions import (
    DomainConflict,
    DomainNotFound,
    DomainPermissionDenied,
    DomainValidationError,
    Reason,
    flatten_errors,
    problem_exception_handler,
)

if TYPE_CHECKING:
    from rest_framework.request import Request
    from rest_framework.response import Response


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
    ("exc", "status", "reason"),
    [
        (DomainConflict(), 409, "VERSION_CONFLICT"),
        (DomainConflict(reason=Reason.LAST_OWNER), 409, "LAST_OWNER"),
        (DomainNotFound(), 404, "NOT_FOUND"),
        (DomainPermissionDenied(), 403, "FORBIDDEN"),
        (DomainValidationError(reason=Reason.LIMIT_EXCEEDED), 422, "LIMIT_EXCEEDED"),
        (Http404(), 404, "NOT_FOUND"),
        (PermissionDenied(), 403, "FORBIDDEN"),
        (drf.NotFound(), 404, "NOT_FOUND"),
        (drf.NotAcceptable(), 406, "NOT_ACCEPTABLE"),
        (drf.Throttled(wait=12.4), 429, "RATE_LIMITED"),
        (drf.APIException(), 500, "INVALID_PAYLOAD"),
    ],
)
def test_errors_become_problem_details(exc: Exception, status: int, reason: str) -> None:
    response = _view_raising(exc)

    assert response.status_code == status
    assert response["Content-Type"] == "application/problem+json"
    body = response.data
    assert body["status"] == status
    assert body["reason"] == reason
    assert body["type"] == "urn:lattice:problem:" + reason.lower().replace("_", "-")
    assert body["instance"] == "/api/v1/things/"
    assert body["title"]
    assert body["detail"]


def test_throttled_sets_retry_after() -> None:
    response = _view_raising(drf.Throttled(wait=12.4))

    # DRF rounds the wait up to whole seconds.
    assert response["Retry-After"] == "13"
    assert "13 seconds" in response.data["detail"]


def test_domain_errors_carry_errors_and_extra_members() -> None:
    error = DomainConflict(
        "Text changed meanwhile.",
        errors={"text": ["stale"]},
        extra={"current": {"version": 3}, "status": "ignored"},
    )

    response = _view_raising(error)

    assert response.data["detail"] == "Text changed meanwhile."
    assert response.data["errors"] == {"text": ["stale"]}
    assert response.data["current"] == {"version": 3}
    assert response.data["status"] == 409


def test_unhandled_exceptions_become_opaque_500(caplog: pytest.LogCaptureFixture) -> None:
    response = _view_raising(RuntimeError("database password is hunter2"))

    assert response.status_code == 500
    assert response.data["reason"] == "INTERNAL_ERROR"
    assert "hunter2" not in str(response.data)
    assert any("unhandled_exception" in record.getMessage() for record in caplog.records)


def test_handler_works_without_request() -> None:
    response = problem_exception_handler(DomainNotFound(), {})

    assert "instance" not in response.data


@pytest.mark.parametrize(
    ("detail", "expected"),
    [
        ({"email": ["bad"]}, {"email": ["bad"]}),
        (["bad", "worse"], {"non_field_errors": ["bad", "worse"]}),
        ("bad", {"non_field_errors": ["bad"]}),
        ({"layout": {"kind": ["unknown"]}}, {"layout.kind": ["unknown"]}),
        ({"nodes": [{"text": ["long"]}, {}]}, {"nodes.0.text": ["long"]}),
        ([{"a": ["x"]}], {"0.a": ["x"]}),
    ],
)
def test_flatten_errors(detail: Any, expected: dict[str, list[str]]) -> None:  # noqa: ANN401
    assert flatten_errors(detail) == expected


def test_validation_errors_are_422_with_field_errors() -> None:
    response = _view_raising(drf.ValidationError({"name": ["required"]}))

    assert response.status_code == 422
    assert response.data["errors"] == {"name": ["required"]}
    assert response.data["detail"] == "The request is invalid."


def test_not_authenticated_without_challenge_is_forbidden() -> None:
    response = _view_raising(drf.NotAuthenticated())

    # No authenticator on the view can issue a challenge, so DRF answers 403.
    assert response.status_code == 403
    assert response.data["reason"] == "FORBIDDEN"
