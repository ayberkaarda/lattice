"""Defects the contract tests found, each kept as the minimal failing request."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

import pytest

from apps.workspaces.models import SLUG_PATTERN, Workspace
from common.parsers import MAX_JSON_DEPTH
from tests.contract.test_openapi_contract import SCHEMA

if TYPE_CHECKING:
    from rest_framework.test import APIClient

    from tests.contract.conftest import ContractWorld

pytestmark = pytest.mark.django_db


def _as(api_client: APIClient, world: ContractWorld, role: str) -> APIClient:
    api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {world.credentials[role].access}")
    return api_client


@pytest.mark.parametrize("name", ["0_0", "a_b", "a__b", "_x_", "x" * 50 + "_y"])
def test_workspace_names_with_underscores_get_a_valid_slug(
    api_client: APIClient, contract_world: ContractWorld, name: str
) -> None:
    # Was a 500: slugify keeps "_", which the slug check constraint refuses on every attempt.
    response = _as(api_client, contract_world, "owner").post(
        "/api/v1/workspaces/", {"name": name}, format="json"
    )

    assert response.status_code == 201, response.content
    slug = response.json()["slug"]
    assert Workspace.objects.filter(slug=slug, name=name).exists()
    assert re.fullmatch(SLUG_PATTERN, slug)


@pytest.mark.parametrize(
    "preferences",
    [{"\u0000": None}, {"theme": "da\u0000rk"}, {"nested": [{"k\u0000": 1}]}],
)
def test_preferences_with_nul_characters_are_rejected(
    api_client: APIClient, contract_world: ContractWorld, preferences: dict[str, object]
) -> None:
    # Was a 500: PostgreSQL text and jsonb cannot hold U+0000.
    response = _as(api_client, contract_world, "owner").patch(
        "/api/v1/auth/me/", {"preferences": preferences}, format="json"
    )

    assert response.status_code == 422, response.content
    assert response.json()["reason"] == "INVALID_PAYLOAD"
    assert "preferences" in response.json()["errors"]


@pytest.mark.parametrize(
    ("method", "path", "body", "field"),
    [
        ("patch", "/api/v1/maps/{map_id}/", {"title": 0}, "title"),
        ("post", "/api/v1/workspaces/acme/maps/", {"title": 1.5}, "title"),
        ("post", "/api/v1/workspaces/", {"name": 7}, "name"),
        ("patch", "/api/v1/workspaces/acme/", {"name": 7}, "name"),
        ("patch", "/api/v1/auth/me/", {"display_name": 0}, "display_name"),
        ("post", "/api/v1/maps/{map_id}/duplicate/", {"title": 3}, "title"),
    ],
)
def test_numbers_are_not_accepted_as_strings(  # noqa: PLR0913, PLR0917
    api_client: APIClient,
    contract_world: ContractWorld,
    method: str,
    path: str,
    body: dict[str, object],
    field: str,
) -> None:
    # Was a 200: DRF turned the JSON number 0 into the title "0" although the contract says string.
    url = path.format(map_id=contract_world.path_values["map_id"][0])
    response = getattr(_as(api_client, contract_world, "owner"), method)(url, body, format="json")

    assert response.status_code == 422, response.content
    assert field in response.json()["errors"]


@pytest.mark.parametrize("page_size", ["0", "-1", "abc", "1.5", ""])
@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/workspaces/",
        "/api/v1/workspaces/acme/maps/",
        "/api/v1/workspaces/acme/members/",
        "/api/v1/workspaces/acme/invitations/",
    ],
)
def test_invalid_page_sizes_are_rejected(
    api_client: APIClient, contract_world: ContractWorld, path: str, page_size: str
) -> None:
    # Was a 200 with the default page: the contract says integer >= 1.
    response = _as(api_client, contract_world, "owner").get(path, {"page_size": page_size})

    assert response.status_code == 422, response.content
    assert "page_size" in response.json()["errors"]


@pytest.mark.parametrize(
    "page_size", [chr(0xB2), chr(0x661)], ids=["superscript-two", "arabic-indic-one"]
)
def test_non_ascii_digits_are_rejected_as_page_sizes(
    api_client: APIClient, contract_world: ContractWorld, page_size: str
) -> None:
    # Was a 500: str.isdigit() accepts the superscript two, which int() then refuses.
    response = _as(api_client, contract_world, "owner").get(
        "/api/v1/workspaces/", {"page_size": page_size}
    )

    assert response.status_code == 422, response.content
    assert "page_size" in response.json()["errors"]


def test_page_sizes_too_long_for_int_are_capped(
    api_client: APIClient, contract_world: ContractWorld
) -> None:
    # Was a 500: int() refuses strings of more than 4300 digits.
    response = _as(api_client, contract_world, "owner").get(
        "/api/v1/workspaces/", {"page_size": "9" * 5000}
    )

    assert response.status_code == 200, response.content


def _nested(depth: int) -> str:
    """A ``preferences`` body whose whole document is ``depth`` containers deep."""
    inner = depth - 2  # the body object and the preferences object
    return '{"preferences": {"a": ' + "[" * inner + "]" * inner + "}}"


@pytest.mark.parametrize("depth", [MAX_JSON_DEPTH + 1, 900, 5000, 100_000])
def test_deeply_nested_json_bodies_are_rejected_as_malformed(
    api_client: APIClient, contract_world: ContractWorld, depth: int
) -> None:
    # Was a 500 (SCHEMA-01): json.load raised RecursionError past ~1000 levels, and
    # shallower documents could still exhaust the stack in later validation.
    response = _as(api_client, contract_world, "owner").generic(
        "PATCH", "/api/v1/auth/me/", _nested(depth), content_type="application/json"
    )

    assert response.status_code == 400, response.content
    assert response["Content-Type"] == "application/problem+json"
    assert response.json()["reason"] == "MALFORMED_REQUEST"


@pytest.mark.parametrize(
    "path",
    ["/api/v1/workspaces/", "/api/v1/maps/{map_id}/operations/", "/api/v1/auth/login/"],
)
def test_every_json_endpoint_rejects_deep_nesting(
    api_client: APIClient, contract_world: ContractWorld, path: str
) -> None:
    url = path.format(map_id=contract_world.path_values["map_id"][0])
    body = "[" * 5000 + "]" * 5000
    response = _as(api_client, contract_world, "owner").generic(
        "POST", url, body, content_type="application/json"
    )

    assert response.status_code == 400, response.content
    assert response.json()["reason"] == "MALFORMED_REQUEST"


def test_nesting_up_to_the_limit_is_accepted(
    api_client: APIClient, contract_world: ContractWorld
) -> None:
    response = _as(api_client, contract_world, "owner").generic(
        "PATCH", "/api/v1/auth/me/", _nested(MAX_JSON_DEPTH), content_type="application/json"
    )

    assert response.status_code == 200, response.content


@pytest.mark.parametrize(
    ("name", "bounds"),
    [("since", (0, 2**53 - 1)), ("before", (1, 2**53 - 1)), ("page_size", (1, 500))],
)
def test_operation_list_parameters_document_the_bounds_the_server_enforces(
    name: str, bounds: tuple[int, int]
) -> None:
    # Was drift: the contract said a bare integer, so ?before=0 or ?page_size=501 were
    # schema-valid requests that the server refuses with 422.
    parameters = SCHEMA.raw_schema["paths"]["/api/v1/maps/{map_id}/operations/"]["get"][
        "parameters"
    ]
    (schema,) = [p["schema"] for p in parameters if p["name"] == name]

    assert (schema["type"], schema.get("minimum"), schema.get("maximum")) == ("integer", *bounds)


SURROGATE = "\\" + "ud800"  # a JSON escape of an unpaired UTF-16 surrogate


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("PATCH", "/api/v1/auth/me/", '{"preferences": {"x": "a' + SURROGATE + '"}}'),
        ("PATCH", "/api/v1/auth/me/", '{"preferences": {"' + SURROGATE + '": 1}}'),
        ("PATCH", "/api/v1/maps/{map_id}/", '{"title": "a' + SURROGATE + '"}'),
        (
            "POST",
            "/api/v1/maps/{map_id}/operations/",
            '{"client_id": "0190a0b0-0000-7000-8000-000000000001", "client_seq": 1, '
            '"kind": "node.update_text", "payload": {"node_id": "{root_id}", '
            '"text": "a' + SURROGATE + '", "prev_version": 0}}',
        ),
    ],
    ids=["preferences-value", "preferences-key", "map-title", "node-text"],
)
def test_unpaired_surrogates_are_rejected_as_malformed(
    api_client: APIClient, contract_world: ContractWorld, method: str, path: str, body: str
) -> None:
    # Was a 500 for preferences: the value reached UTF-8 encoding (UnicodeEncodeError).
    map_id = contract_world.path_values["map_id"][0]
    root_id = contract_world.path_values["node_id"][0]
    raw = body.replace("{root_id}", root_id)
    response = _as(api_client, contract_world, "owner").generic(
        method, path.format(map_id=map_id), raw, content_type="application/json"
    )

    assert response.status_code == 400, response.content
    assert response.json()["reason"] == "MALFORMED_REQUEST"


def test_surrogate_pairs_are_ordinary_characters(
    api_client: APIClient, contract_world: ContractWorld
) -> None:
    body = '{"preferences": {"emoji": "' + "\\" + "ud83d" + "\\" + "ude00" + '"}}'
    response = _as(api_client, contract_world, "owner").generic(
        "PATCH", "/api/v1/auth/me/", body, content_type="application/json"
    )

    assert response.status_code == 200, response.content
    assert response.json()["preferences"] == {"emoji": "\U0001f600"}
