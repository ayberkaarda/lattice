"""DRF input fields that accept exactly the JSON types the API contract declares.

DRF's ``CharField`` (and ``EmailField``, a subclass) turns a JSON number into
its string, so ``{"title": 0}`` would rename a map to ``"0"`` although the
contract says ``type: string``. These fields refuse anything but a string.
"""

from __future__ import annotations

from rest_framework import serializers


class StrictCharField(serializers.CharField):
    """A ``CharField`` that takes JSON strings only."""

    def to_internal_value(self, data: object) -> str:
        """Refuse numbers and other non-string JSON values."""
        if not isinstance(data, str):
            self.fail("invalid")
        return super().to_internal_value(data)


class StrictEmailField(serializers.EmailField):
    """An ``EmailField`` that takes JSON strings only."""

    def to_internal_value(self, data: object) -> str:
        """Refuse numbers and other non-string JSON values."""
        if not isinstance(data, str):
            self.fail("invalid")
        return super().to_internal_value(data)
