"""Response shapes of the export endpoint (OpenAPI documentation only)."""

from __future__ import annotations

from typing import Any

from rest_framework import serializers

from apps.exports.renderers import SCHEMA_VERSION
from apps.maps.serializers import SnapshotLinkSerializer, SnapshotNodeSerializer


class JsonExportSerializer(serializers.Serializer[Any]):
    """A map exported as JSON: the snapshot format plus export metadata."""

    schema_version = serializers.ChoiceField(
        choices=[(SCHEMA_VERSION, str(SCHEMA_VERSION))],
        help_text="Format version of this document.",
    )
    exported_at = serializers.DateTimeField(help_text="When the export was built (UTC).")
    map_id = serializers.UUIDField()
    title = serializers.CharField()
    version = serializers.IntegerField(help_text="Seq of the latest operation reflected.")
    settings = serializers.DictField()
    nodes = SnapshotNodeSerializer(many=True)
    links = SnapshotLinkSerializer(many=True)
