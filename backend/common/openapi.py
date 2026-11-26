"""OpenAPI helpers shared by every app (drf-spectacular)."""

from __future__ import annotations

from typing import Any

from rest_framework import serializers

from common.exceptions import PROBLEM_CONTENT_TYPE, Reason


class ProblemSerializer(serializers.Serializer[Any]):
    """RFC 9457 Problem Details document returned by every error response."""

    type = serializers.CharField()
    title = serializers.CharField()
    status = serializers.IntegerField()
    detail = serializers.CharField()
    reason = serializers.ChoiceField(choices=[(reason.value, reason.value) for reason in Reason])
    instance = serializers.CharField(required=False)
    # The metaclass turns this into a declared field; Serializer.errors is untouched.
    errors = serializers.DictField(  # type: ignore[assignment]
        child=serializers.ListField(child=serializers.CharField()),
        required=False,
        help_text="Per-field messages; nested fields use dotted paths.",
    )


class DetailSerializer(serializers.Serializer[Any]):
    """Plain acknowledgement with a human-readable message."""

    detail = serializers.CharField()


def problems(*statuses: int) -> dict[tuple[int, str], type[ProblemSerializer]]:
    """Return drf-spectacular ``responses`` entries for the given error statuses."""
    return {(status, PROBLEM_CONTENT_TYPE): ProblemSerializer for status in statuses}
