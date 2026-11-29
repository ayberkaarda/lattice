"""Section 9, rate limits: which endpoint and method is throttled by which scope.

The behaviour of each limit is tested next to its endpoint (see
docs/security-checklist.md); this inventory fails when an endpoint gains or
loses a throttle, or a configured rate stops being used.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast

from django.conf import settings
from django.urls import URLPattern, URLResolver, get_resolver
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory
from rest_framework.views import APIView

from apps.accounts.throttles import LatticeRateThrottle

if TYPE_CHECKING:
    from collections.abc import Iterator

EXPECTED = {
    ("accounts:register", "POST"): {"register"},
    ("accounts:verify-email", "POST"): {"token_confirm"},
    ("accounts:verify-email-resend", "POST"): {"verify_resend"},
    ("accounts:login", "POST"): {"login_ip", "login_email"},
    ("accounts:password-reset-request", "POST"): {"password_reset_ip", "password_reset_email"},
    ("accounts:password-reset-confirm", "POST"): {"token_confirm"},
    ("accounts:password-change", "POST"): {"password_change"},
    ("workspaces:invitation-list", "POST"): {"invitation"},
    ("workspaces:invitation-accept", "POST"): {"invitation_accept"},
    ("maps:map-duplicate", "POST"): {"map_duplicate"},
    ("exports:map-export", "GET"): {"map_export"},
    ("realtime:ticket", "POST"): {"realtime_ticket"},
    ("operations:operation-list", "POST"): {"operations"},
    ("operations:undo", "POST"): {"operations"},
    ("operations:redo", "POST"): {"operations"},
}
#: Token-bucket scopes whose rate comes from LATTICE_RATE_LIMIT_* settings.
BUCKET_SCOPES = {"operations"}


def _routes(
    patterns: list[URLPattern | URLResolver], namespace: str = ""
) -> Iterator[tuple[str, type[APIView]]]:
    for pattern in patterns:
        if isinstance(pattern, URLResolver):
            inner = f"{namespace}{pattern.namespace}:" if pattern.namespace else namespace
            yield from _routes(pattern.url_patterns, inner)
        else:
            view = getattr(pattern.callback, "cls", None)
            if isinstance(view, type) and issubclass(view, APIView):
                yield f"{namespace}{pattern.name}", view


def _scopes(view_class: type[APIView], method: str) -> set[str]:
    view = view_class()
    view.request = Request(APIRequestFactory().generic(method, "/"))
    view.args, view.kwargs = (), {}
    view.format_kwarg = None
    throttles: list[Any] = list(view.get_throttles())
    return {throttle.scope for throttle in throttles}


def _inventory() -> dict[tuple[str, str], set[str]]:
    inventory = {}
    for name, view in _routes(get_resolver().url_patterns):
        for method in view.http_method_names:
            if method in {"options", "head"} or not hasattr(view, method):
                continue
            inventory[name, method.upper()] = _scopes(view, method.upper())
    return inventory


def test_throttled_endpoints_are_exactly_the_reviewed_ones() -> None:
    throttled = {key: scopes for key, scopes in _inventory().items() if scopes}

    assert throttled == EXPECTED


def _rates() -> dict[str, str]:
    return cast("dict[str, str]", settings.REST_FRAMEWORK["DEFAULT_THROTTLE_RATES"])


def test_every_configured_rate_is_used_and_every_scope_has_one() -> None:
    used: set[str] = set().union(*EXPECTED.values())
    rates = _rates()

    assert set(rates) == used - BUCKET_SCOPES


def test_every_configured_rate_parses() -> None:
    parse = LatticeRateThrottle.parse_rate
    for scope, rate in _rates().items():
        count, duration = parse(LatticeRateThrottle.__new__(LatticeRateThrottle), rate)
        assert count, scope
        assert duration, scope


def test_the_shared_buckets_are_configured() -> None:
    assert settings.LATTICE_RATE_LIMIT_OPERATIONS_PER_SECOND > 0
    assert settings.LATTICE_RATE_LIMIT_OPERATIONS_BURST > 0
    assert settings.LATTICE_RATE_LIMIT_PRESENCE_PER_SECOND > 0
    assert settings.LATTICE_RATE_LIMIT_PRESENCE_BURST > 0
