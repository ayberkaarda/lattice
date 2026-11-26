from __future__ import annotations

import json
from datetime import timedelta
from typing import TYPE_CHECKING, Any, ClassVar

import pytest
from django.utils import timezone
from rest_framework import generics, serializers
from rest_framework.test import APIRequestFactory

from apps.accounts.models import User
from apps.accounts.tests.factories import UserFactory
from common.pagination import MAX_PAGE_SIZE, CursorPagination

if TYPE_CHECKING:
    from rest_framework.response import Response

pytestmark = pytest.mark.django_db


class _UserRow(serializers.ModelSerializer[User]):
    class Meta:
        model = User
        fields = ("id", "display_name")


class _UserList(generics.ListAPIView[User]):
    authentication_classes = ()
    permission_classes = ()
    serializer_class = _UserRow
    pagination_class = CursorPagination
    ordering_fields: ClassVar[tuple[str, ...]] = ("display_name", "created_at")
    default_ordering = "display_name"

    def get_queryset(self) -> Any:  # noqa: ANN401
        return User.objects.only("id", "display_name", "created_at")


def _get(query: str = "") -> Response:
    response: Response = _UserList.as_view()(APIRequestFactory().get("/users/" + query))
    return response


@pytest.fixture
def users() -> list[User]:
    now = timezone.now()
    # Duplicate names make the id tiebreaker matter.
    return [
        UserFactory.create(display_name=f"name {index // 2}", created_at=now + timedelta(index))
        for index in range(7)
    ]


def _walk(query: str) -> list[str]:
    seen: list[str] = []
    page = _get(query)
    while True:
        assert page.status_code == 200
        seen += [row["id"] for row in page.data["results"]]
        if page.data["next"] is None:
            return seen
        page = _UserList.as_view()(APIRequestFactory().get(page.data["next"]))


def test_cursor_walk_visits_every_row_once_in_order(users: list[User]) -> None:
    ascending = _walk("?page_size=2")
    descending = _walk("?page_size=3&ordering=-display_name")

    expected = sorted(users, key=lambda user: (user.display_name, user.id))
    assert ascending == [str(user.id) for user in expected]
    assert descending == [str(user.id) for user in reversed(expected)]


def test_ordering_by_id_alone(users: list[User]) -> None:
    assert (
        _walk("?ordering=-id") == [str(user.id) for user in sorted(users, key=lambda u: u.id)][::-1]
    )


@pytest.mark.parametrize("ordering", ["password", "-email", "display_name,id", "?"])
def test_ordering_outside_the_allowlist_is_rejected(users: list[User], ordering: str) -> None:  # noqa: ARG001
    response = _get(f"?ordering={ordering}")

    assert response.status_code == 422
    assert response.data["errors"] == {"ordering": ["Unsupported ordering field."]}


def test_page_size_is_capped(users: list[User]) -> None:  # noqa: ARG001
    pagination = CursorPagination()

    assert pagination.max_page_size == MAX_PAGE_SIZE == 500
    response = _get("?page_size=100000")
    assert response.status_code == 200
    assert len(response.data["results"]) == 7


def test_default_ordering_without_view_settings() -> None:
    factory_request = APIRequestFactory().get("/")
    from rest_framework.request import Request  # noqa: PLC0415

    ordering = CursorPagination().get_ordering(Request(factory_request), None)

    assert ordering == ("created_at", True)


def test_schema_documents_ordering_choices() -> None:
    parameters = CursorPagination().get_schema_operation_parameters(_UserList())
    names = [parameter["name"] for parameter in parameters]

    assert names == ["cursor", "page_size", "ordering"]
    assert parameters[-1]["schema"]["enum"] == [
        "display_name",
        "-display_name",
        "created_at",
        "-created_at",
    ]
    assert [p["name"] for p in CursorPagination().get_schema_operation_parameters(object())] == [  # type: ignore[arg-type]
        "cursor",
        "page_size",
    ]


def _walk_bounded(query: str, *, max_pages: int) -> tuple[list[str], str | None]:
    """Follow ``next`` links; return the ids seen and the last page's ``previous`` link."""
    seen: list[str] = []
    page = _get(query)
    for _ in range(max_pages):
        assert page.status_code == 200
        seen += [row["id"] for row in page.data["results"]]
        if page.data["next"] is None:
            return seen, page.data["previous"]
        page = _UserList.as_view()(APIRequestFactory().get(page.data["next"]))
    pytest.fail(f"pagination did not terminate within {max_pages} pages")


def _walk_back(link: str | None, *, max_pages: int) -> list[str]:
    seen: list[str] = []
    for _ in range(max_pages):
        if link is None:
            return seen
        page = _UserList.as_view()(APIRequestFactory().get(link))
        assert page.status_code == 200
        seen = [row["id"] for row in page.data["results"]] + seen
        link = page.data["previous"]
    pytest.fail(f"backward pagination did not terminate within {max_pages} pages")


@pytest.mark.parametrize("ordering", ["display_name", "-display_name"])
def test_more_than_a_thousand_equal_values_paginate_completely(ordering: str) -> None:
    template = UserFactory.build()
    User.objects.bulk_create(
        User(email=f"same{n}@example.com", display_name="same", password=template.password)
        for n in range(1100)
    )
    expected = sorted(str(pk) for pk in User.objects.values_list("id", flat=True))
    if ordering.startswith("-"):
        expected.reverse()

    forward, previous = _walk_bounded(f"?page_size=50&ordering={ordering}", max_pages=30)
    last_page = forward[-(len(forward) % 50 or 50) :]
    backward = _walk_back(previous, max_pages=30) + last_page

    assert forward == expected
    assert backward == expected


def test_invalid_cursor_is_rejected(users: list[User]) -> None:  # noqa: ARG001
    response = _get("?cursor=not-a-cursor")

    assert response.status_code == 422
    assert "cursor" in response.data["errors"]


def test_openapi_list_schemas_allow_null_links() -> None:
    from drf_spectacular.generators import SchemaGenerator  # noqa: PLC0415

    schema = SchemaGenerator().get_schema(request=None, public=True)  # type: ignore[no-untyped-call]

    def keys(node: object) -> set[str]:
        if isinstance(node, dict):
            return set(node) | {key for value in node.values() for key in keys(value)}
        if isinstance(node, list):
            return {key for value in node for key in keys(value)}
        return set()

    # "nullable" is OpenAPI 3.0; under 3.1 it does not allow null.
    assert "nullable" not in keys(schema)
    paginated = [
        component
        for name, component in schema["components"]["schemas"].items()
        if name.startswith("Paginated")
    ]
    assert paginated
    for component in paginated:
        for link in ("next", "previous"):
            assert component["properties"][link]["type"] == ["string", "null"]


@pytest.mark.parametrize("ordering", ["id", "-id"])
def test_ordering_by_id_pages_by_id(users: list[User], ordering: str) -> None:
    expected = sorted(str(user.id) for user in users)
    if ordering == "-id":
        expected.reverse()

    forward, previous = _walk_bounded(f"?page_size=2&ordering={ordering}", max_pages=10)

    assert forward == expected
    assert _walk_back(previous, max_pages=10) + forward[-1:] == expected


def test_cursor_with_an_invalid_value_is_rejected(users: list[User]) -> None:  # noqa: ARG001
    import base64  # noqa: PLC0415

    token = base64.urlsafe_b64encode(b'{"v":"x","i":"not-a-uuid","b":0}').decode()

    response = _get(f"?cursor={token}")

    assert response.status_code == 422
    assert response.data["errors"] == {"cursor": ["Invalid cursor."]}


def test_cursor_past_the_last_row_returns_an_empty_page(users: list[User]) -> None:
    last = max(users, key=lambda user: (user.display_name, user.id))
    import base64  # noqa: PLC0415

    payload = f'{{"v":"{last.display_name}","i":"{last.id}","b":0}}'.encode()
    token = base64.urlsafe_b64encode(payload).decode()

    response = _get(f"?cursor={token}")

    assert response.data == {"next": None, "previous": None, "results": []}


def test_nullable_ordering_fields_are_refused() -> None:
    from django.core.exceptions import ImproperlyConfigured  # noqa: PLC0415

    class _ByAvatar(_UserList):
        ordering_fields: ClassVar[tuple[str, ...]] = ("avatar_url",)

    from rest_framework.request import Request  # noqa: PLC0415

    request = Request(APIRequestFactory().get("/users/?ordering=avatar_url"))
    with pytest.raises(ImproperlyConfigured, match="must not be nullable"):
        CursorPagination().paginate_queryset(User.objects.all(), request, view=_ByAvatar())


@pytest.mark.parametrize(
    ("payload", "query"),
    [
        pytest.param({"v": None, "i": "x", "b": 0}, "", id="null-value"),
        pytest.param({"v": "a", "i": None, "b": 0}, "", id="null-id"),
        pytest.param({"v": "a", "i": "", "b": 0}, "", id="empty-id"),
        pytest.param({"v": [], "i": "x", "b": 0}, "&ordering=created_at", id="list-datetime"),
        pytest.param({"v": {}, "i": "x", "b": 0}, "", id="object-value"),
        pytest.param({"v": 5, "i": "x", "b": 0}, "&ordering=created_at", id="number-datetime"),
        pytest.param({"v": "a", "i": "x", "b": 2}, "", id="direction-2"),
        pytest.param({"v": "a", "i": "x", "b": "1"}, "", id="direction-string"),
        pytest.param({"v": "a", "i": "x", "b": True}, "", id="direction-bool"),
        pytest.param({"v": "a", "i": "x", "b": 0, "z": 1}, "", id="extra-key"),
        pytest.param({"v": "not-a-date", "i": "x", "b": 0}, "&ordering=created_at", id="bad-date"),
        pytest.param({"v": "9" * 5000, "i": "x", "b": 0}, "&ordering=-id", id="huge-id-value"),
        pytest.param([1, 2, 3], "", id="not-an-object"),
    ],
)
def test_tampered_cursors_are_rejected_with_422(
    users: list[User], payload: object, query: str
) -> None:
    import base64  # noqa: PLC0415

    valid_id = str(users[0].id)
    if isinstance(payload, dict) and payload.get("i") == "x":
        payload = {**payload, "i": valid_id}
    token = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode()

    response = _get(f"?cursor={token}{query}")

    assert response.status_code == 422
    assert response.data["errors"] == {"cursor": ["Invalid cursor."]}


@pytest.mark.parametrize("token", ["%%%", "A" * 2000, "e30"])
def test_malformed_or_oversized_cursor_tokens_are_rejected(
    users: list[User],  # noqa: ARG001
    token: str,
) -> None:
    response = _get(f"?cursor={token}")

    assert response.status_code == 422
