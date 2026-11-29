"""Section 9, input allowlists: style and settings documents, avatar URLs."""

from __future__ import annotations

import pytest
from django.core.exceptions import ValidationError as DjangoValidationError
from pydantic import TypeAdapter, ValidationError

from apps.accounts.models import validate_avatar_url
from apps.operations import schemas

STYLE = TypeAdapter(schemas.Style)
STYLE_PATCH = TypeAdapter(schemas.StylePatch)
SETTINGS = TypeAdapter(schemas.Settings)


@pytest.mark.parametrize(
    "value",
    [
        {"background": "url(javascript:alert(1))"},
        {"color": "red"},
        {"color": "#abc"},
        {"color": "#aabbcc; fill: url(#x)"},
        {"color": "javascript:alert(1)"},
        {"icon": "<script>"},
        {"icon": "star", "onload": "alert(1)"},
    ],
)
def test_styles_accept_only_allowlisted_keys_and_values(value: object) -> None:
    with pytest.raises(ValidationError):
        STYLE.validate_python(value)
    with pytest.raises(ValidationError):
        STYLE_PATCH.validate_python(value)


def test_a_valid_style_round_trips() -> None:
    assert STYLE.validate_python({"color": "#aabbcc", "icon": "star"}) == {
        "color": "#aabbcc",
        "icon": "star",
    }


@pytest.mark.parametrize(
    "value", [{"layout": "<svg onload=alert(1)>"}, {"theme": "x"}, {"font": "serif"}]
)
def test_map_settings_accept_only_allowlisted_keys_and_values(value: object) -> None:
    with pytest.raises(ValidationError):
        SETTINGS.validate_python(value)


@pytest.mark.parametrize(
    "url",
    [
        "javascript:alert(1)",
        "JaVaScRiPt:alert(1)",
        "data:image/svg+xml,<svg onload=alert(1)>",
        "http://cdn.example.com/a.png",
        "//cdn.example.com/a.png",
        "vbscript:msgbox(1)",
        "https://",
    ],
)
def test_avatar_urls_must_be_https(url: str) -> None:
    with pytest.raises(DjangoValidationError):
        validate_avatar_url(url)


def test_an_https_avatar_url_is_accepted() -> None:
    validate_avatar_url("https://cdn.example.com/a.png")
