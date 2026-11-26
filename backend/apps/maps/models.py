"""Map models: maps, nodes, links and per-user node view state.

Models stay thin; reads live in ``selectors.py`` and writes in ``services.py``
(map lifecycle, view state) and ``apps.operations`` (everything that changes
the shared content of a map).

Invariants the database enforces (specification 2.3):

* The root is the single node with ``parent_id IS NULL``; a partial unique
  index allows at most one per map and a deferred constraint trigger
  (migration ``0002``) rejects any commit that leaves a map without one. A
  trigger rejects making the root a child or a child the root, and moving a
  node to another map; a check keeps the root live.
* ``UNIQUE (map_id, id)`` on nodes, and composite foreign keys keep a node's
  parent, a link's endpoints and a view-state row's node in the same map
  (``RunSQL`` in migration ``0002``; Django cannot express them). The plain
  single-column foreign keys are kept for the ORM.
* Sibling keys are canonical base-62 fractions (``apps.maps.ordering``)
  compared with ``COLLATE "C"`` and unique among the live children of a parent.
* A live link pair is unique and a link never points at its source.

Deleting a map (only through its workspace) removes its rows in bulk: the
related foreign keys use ``DO_NOTHING`` in Python and are checked by
PostgreSQL at commit, when every row of the map is gone.
"""

from __future__ import annotations

import uuid
from typing import ClassVar

from django.conf import settings as django_settings
from django.db import models
from django.db.models.functions import Greatest
from django.db.models.lookups import Exact
from django.utils import timezone

from apps.maps.ordering import KEY_PATTERN, MAX_KEY_LENGTH
from apps.workspaces.models import Workspace

TITLE_MAX_LENGTH = 200


def json_object_without_nulls(field: str) -> models.Q:
    """Condition: ``field`` is a JSON object and none of its members is ``null``.

    Patches are RFC 7396 merge patches, where ``null`` means "remove the key",
    so stored objects never hold ``null`` values (specification 2.4).
    """
    is_object = Exact(
        models.Func(models.F(field), function="jsonb_typeof", output_field=models.TextField()),
        "object",
    )
    has_null = Exact(
        models.Func(
            models.F(field),
            models.Value("$.* ? (@ == null)"),
            function="jsonb_path_exists",
            output_field=models.BooleanField(),
        ),
        False,  # noqa: FBT003 - SQL literal
    )
    return models.Q(is_object) & models.Q(has_null)


class Map(models.Model):
    """A mind map of a workspace.

    ``version`` is the ``seq`` of the latest operation (0 for a new map).
    ``settings_seqs`` holds the last-writer ``seq`` of every settings key, the
    stamps undo and redo compare (specification 4.5).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    workspace = models.ForeignKey(Workspace, on_delete=models.CASCADE, related_name="maps")
    title = models.CharField(max_length=TITLE_MAX_LENGTH)
    version = models.BigIntegerField(default=0)
    settings = models.JSONField(default=dict)
    settings_seqs = models.JSONField(default=dict)
    created_by = models.ForeignKey(
        django_settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+"
    )
    archived_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    updated_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = "maps_map"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["workspace", "updated_at"], name="maps_map_workspace_updated"),
            models.Index(fields=["workspace", "created_at"], name="maps_map_workspace_created"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.CheckConstraint(
                condition=models.Q(title__regex=r"\S"), name="maps_map_title_not_blank"
            ),
            models.CheckConstraint(
                condition=models.Q(version__gte=0), name="maps_map_version_non_negative"
            ),
            models.CheckConstraint(
                condition=json_object_without_nulls("settings"), name="maps_map_settings_object"
            ),
            models.CheckConstraint(
                condition=json_object_without_nulls("settings_seqs"),
                name="maps_map_settings_seqs_object",
            ),
        ]

    def __str__(self) -> str:
        """Return the id (titles are tenant data)."""
        return f"map:{self.id}"


class Node(models.Model):
    """A node of a map's tree.

    Last-writer stamps hold the ``seq`` of the operation that last wrote a
    field: ``text_seq`` for ``text``, ``style_seqs[key]`` per style key,
    ``struct_seq`` for ``parent`` and ``position``. ``last_seq`` is the latest
    operation that changed the node at all and ``version`` counts those
    changes. A soft-deleted node has ``deleted_at`` and the ``seq`` of the
    deleting operation in ``deleted_by_seq``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    map = models.ForeignKey(Map, on_delete=models.CASCADE, related_name="nodes", db_index=False)
    parent = models.ForeignKey(
        "self",
        on_delete=models.DO_NOTHING,
        null=True,
        blank=True,
        related_name="children",
        db_index=False,
    )
    position = models.CharField(max_length=MAX_KEY_LENGTH, db_collation="C")
    text = models.TextField(blank=True, default="")
    style = models.JSONField(default=dict, blank=True)
    version = models.IntegerField(default=1)
    created_seq = models.BigIntegerField(default=0)
    text_seq = models.BigIntegerField(default=0)
    style_seqs = models.JSONField(default=dict, blank=True)
    struct_seq = models.BigIntegerField(default=0)
    last_seq = models.BigIntegerField(default=0)
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by_seq = models.BigIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    updated_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = "maps_node"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["map", "parent"], name="maps_node_map_parent"),
            models.Index(
                fields=["map", "deleted_by_seq"],
                condition=models.Q(deleted_by_seq__isnull=False),
                name="maps_node_deleted_by",
            ),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(fields=["map", "id"], name="maps_node_map_id_unique"),
            models.UniqueConstraint(
                fields=["map"],
                condition=models.Q(parent__isnull=True),
                name="maps_node_one_root",
            ),
            models.UniqueConstraint(
                fields=["map", "parent", "position"],
                condition=models.Q(deleted_at__isnull=True),
                name="maps_node_live_position_unique",
            ),
            models.CheckConstraint(
                condition=models.Q(position__regex=KEY_PATTERN),
                name="maps_node_position_canonical",
            ),
            models.CheckConstraint(
                condition=~models.Q(parent=models.F("id")), name="maps_node_not_own_parent"
            ),
            models.CheckConstraint(
                condition=models.Q(parent__isnull=False) | models.Q(deleted_at__isnull=True),
                name="maps_node_root_live",
            ),
            models.CheckConstraint(
                condition=models.Q(deleted_at__isnull=True, deleted_by_seq__isnull=True)
                | models.Q(
                    deleted_at__isnull=False, deleted_by_seq__isnull=False, deleted_by_seq__gte=1
                ),
                name="maps_node_deleted_pair",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    version__gte=1,
                    created_seq__gte=0,
                    text_seq__gte=0,
                    struct_seq__gte=0,
                    last_seq__gte=Greatest("created_seq", "text_seq", "struct_seq"),
                ),
                name="maps_node_stamps_valid",
            ),
            models.CheckConstraint(
                condition=json_object_without_nulls("style"), name="maps_node_style_object"
            ),
            models.CheckConstraint(
                condition=json_object_without_nulls("style_seqs"),
                name="maps_node_style_seqs_object",
            ),
        ]

    def __str__(self) -> str:
        """Return the ids (node text is tenant data)."""
        return f"node:{self.map_id}:{self.id}"


class Link(models.Model):
    """A cross-link between two nodes of the same map.

    ``label_seq`` is the last-writer stamp of ``label``; ``version``,
    ``last_seq`` and the deletion marker work as on :class:`Node`.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    map = models.ForeignKey(Map, on_delete=models.CASCADE, related_name="links", db_index=False)
    source = models.ForeignKey(
        Node, on_delete=models.DO_NOTHING, related_name="outgoing_links", db_index=False
    )
    target = models.ForeignKey(
        Node, on_delete=models.DO_NOTHING, related_name="incoming_links", db_index=False
    )
    label = models.TextField(null=True, blank=True)  # noqa: DJ001 - null means "no label"
    version = models.IntegerField(default=1)
    label_seq = models.BigIntegerField(default=0)
    last_seq = models.BigIntegerField(default=0)
    deleted_at = models.DateTimeField(null=True, blank=True)
    deleted_by_seq = models.BigIntegerField(null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, editable=False)
    updated_at = models.DateTimeField(default=timezone.now)

    class Meta:
        db_table = "maps_link"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["map", "source"], name="maps_link_map_source"),
            models.Index(fields=["map", "target"], name="maps_link_map_target"),
            # Restore looks links up by the deleting operation's seq.
            models.Index(
                fields=["map", "deleted_by_seq"],
                condition=models.Q(deleted_by_seq__isnull=False),
                name="maps_link_deleted_by",
            ),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(
                fields=["map", "source", "target"],
                condition=models.Q(deleted_at__isnull=True),
                name="maps_link_live_pair_unique",
            ),
            models.CheckConstraint(
                condition=~models.Q(source=models.F("target")), name="maps_link_not_self"
            ),
            models.CheckConstraint(
                condition=models.Q(deleted_at__isnull=True, deleted_by_seq__isnull=True)
                | models.Q(
                    deleted_at__isnull=False, deleted_by_seq__isnull=False, deleted_by_seq__gte=1
                ),
                name="maps_link_deleted_pair",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    version__gte=1, label_seq__gte=0, last_seq__gte=models.F("label_seq")
                ),
                name="maps_link_stamps_valid",
            ),
        ]

    def __str__(self) -> str:
        """Return the ids."""
        return f"link:{self.map_id}:{self.id}"


class NodeViewState(models.Model):
    """One user's private view of a node (``collapsed``); never an operation."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid7, editable=False)
    user = models.ForeignKey(
        django_settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+", db_index=False
    )
    map = models.ForeignKey(Map, on_delete=models.CASCADE, related_name="+", db_index=False)
    node = models.ForeignKey(Node, on_delete=models.DO_NOTHING, related_name="+", db_index=False)
    collapsed = models.BooleanField(default=False)

    class Meta:
        db_table = "maps_node_view_state"
        indexes: ClassVar[list[models.Index]] = [
            models.Index(fields=["map", "user"], name="maps_view_state_map_user"),
            models.Index(fields=["map", "node"], name="maps_view_state_map_node"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(fields=["user", "node"], name="maps_view_state_user_node"),
        ]

    def __str__(self) -> str:
        """Return the ids."""
        return f"view:{self.user_id}:{self.node_id}"
