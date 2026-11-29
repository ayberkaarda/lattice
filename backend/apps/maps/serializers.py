"""Request and response shapes of the map API (I/O only).

Input serializers declare exactly the writable fields: a map's ``title``
and a node's ``collapsed`` view flag. Settings and content change only
through operations.
"""

from __future__ import annotations

from typing import Any

from rest_framework import serializers

from apps.maps.models import TITLE_MAX_LENGTH, Map
from apps.workspaces.models import SLUG_MAX_LENGTH
from apps.workspaces.serializers import clean_name
from common.serializer_fields import StrictCharField

SEARCH_MAX_LENGTH = TITLE_MAX_LENGTH


class MapSerializer(serializers.ModelSerializer[Map]):
    """A map as seen by a member of its workspace."""

    workspace = serializers.CharField(source="workspace.slug", read_only=True)
    created_by = serializers.UUIDField(source="created_by_id", read_only=True)
    settings = serializers.DictField(read_only=True, help_text="Layout and theme settings.")
    node_count = serializers.IntegerField(read_only=True, help_text="Live nodes.")
    link_count = serializers.IntegerField(read_only=True, help_text="Live links.")

    class Meta:
        model = Map
        fields = (
            "id",
            "workspace",
            "title",
            "version",
            "settings",
            "node_count",
            "link_count",
            "created_by",
            "archived_at",
            "created_at",
            "updated_at",
        )
        read_only_fields = fields


class MapWriteSerializer(serializers.Serializer[Any]):
    """Writable map fields: ``title`` only."""

    title = StrictCharField(max_length=TITLE_MAX_LENGTH)

    def validate_title(self, value: str) -> str:
        """Reject control characters."""
        try:
            return clean_name(value)
        except serializers.ValidationError:
            msg = "The title contains unsupported characters."
            raise serializers.ValidationError(msg) from None


class SnapshotNodeSerializer(serializers.Serializer[Any]):
    """A live node in a snapshot."""

    id = serializers.UUIDField()
    parent_id = serializers.UUIDField(allow_null=True, help_text="null for the root.")
    position = serializers.CharField(
        help_text='Sibling order key; compare byte-wise (base-62, COLLATE "C").'
    )
    text = serializers.CharField(allow_blank=True)
    # The metaclass turns these into declared fields; Field.style/label are untouched.
    style = serializers.DictField()  # type: ignore[assignment]
    version = serializers.IntegerField()


class SnapshotLinkSerializer(serializers.Serializer[Any]):
    """A live link in a snapshot."""

    id = serializers.UUIDField()
    source_id = serializers.UUIDField()
    target_id = serializers.UUIDField()
    # Declared field (see SnapshotNodeSerializer.style).
    label = serializers.CharField(allow_null=True)  # type: ignore[assignment]
    version = serializers.IntegerField()


class SnapshotSerializer(serializers.Serializer[Any]):
    """Everything needed to load a map, read from one database snapshot."""

    map_id = serializers.UUIDField()
    version = serializers.IntegerField(help_text="Seq of the latest operation reflected.")
    settings = serializers.DictField()
    nodes = SnapshotNodeSerializer(many=True)
    links = SnapshotLinkSerializer(many=True)


class ViewStateSerializer(serializers.Serializer[Any]):
    """The caller's view state of a map."""

    collapsed = serializers.ListField(
        child=serializers.UUIDField(), help_text="Ids of the live nodes the caller collapsed."
    )


class NodeViewStateWriteSerializer(serializers.Serializer[Any]):
    """Writable view-state field of one node."""

    collapsed = serializers.BooleanField()


class NodeViewStateSerializer(serializers.Serializer[Any]):
    """The caller's view state of one node."""

    node_id = serializers.UUIDField()
    collapsed = serializers.BooleanField()


class MapDuplicateSerializer(serializers.Serializer[Any]):
    """Writable fields of a duplicate request: an optional title and destination."""

    title = StrictCharField(
        max_length=TITLE_MAX_LENGTH,
        required=False,
        help_text='Title of the copy; defaults to the source title plus " (copy)".',
    )
    workspace = StrictCharField(
        max_length=SLUG_MAX_LENGTH,
        required=False,
        help_text="Slug of the destination workspace; defaults to the source's workspace.",
    )

    def validate_title(self, value: str) -> str:
        """Reject control characters."""
        return MapWriteSerializer().validate_title(value)
