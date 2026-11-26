"""The append-only operation log of a map (specification 2.2, 2.3, 4.4).

Every accepted change of a map's shared content is one :class:`Operation`
row; ``seq`` is assigned under the map lock and equals ``Map.version`` after
the operation. Rows are never updated and only removed together with their
map (triggers in migration ``0002``). Undo and redo are new rows that point at
their target through ``undo_of_seq`` / ``redo_of_seq``.

``preimage`` is server-only: the previous values and last-writer stamps the
applier read before mutating (``values``, ``stamps.before``) and the stamps
it set (``stamps.after``). Undo and redo compare and restore stamps from it
(specification 4.5); clients never see it.
"""

from __future__ import annotations

from typing import ClassVar

from django.conf import settings as django_settings
from django.db import models
from django.db.models.functions import Length
from django.db.models.lookups import Exact
from django.utils import timezone

from apps.maps.models import Map, json_object_without_nulls
from apps.operations.schemas import OPERATION_KINDS

KIND_MAX_LENGTH = 32
PAYLOAD_HASH_BYTES = 32


class Operation(models.Model):
    """One accepted operation of a map."""

    id = models.BigAutoField(primary_key=True)
    map = models.ForeignKey(Map, on_delete=models.CASCADE, related_name="+", db_index=False)
    seq = models.BigIntegerField()
    actor = models.ForeignKey(
        django_settings.AUTH_USER_MODEL, on_delete=models.PROTECT, related_name="+"
    )
    kind = models.CharField(max_length=KIND_MAX_LENGTH)
    payload = models.JSONField()
    inverse = models.JSONField()
    undo_of_seq = models.BigIntegerField(null=True, blank=True)
    redo_of_seq = models.BigIntegerField(null=True, blank=True)
    client_id = models.UUIDField(null=True, blank=True)
    client_seq = models.IntegerField(null=True, blank=True)
    payload_hash = models.BinaryField(max_length=PAYLOAD_HASH_BYTES, null=True, blank=True)
    result = models.JSONField()
    preimage = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now, editable=False)

    class Meta:
        db_table = "operations_operation"
        indexes: ClassVar[list[models.Index]] = [
            # Undo and redo targets: the actor's latest entries of a map.
            models.Index(fields=["map", "actor", "seq"], name="operations_map_actor_seq"),
        ]
        constraints: ClassVar[list[models.BaseConstraint]] = [
            models.UniqueConstraint(fields=["map", "seq"], name="operations_map_seq_unique"),
            models.UniqueConstraint(
                fields=["map", "actor", "client_id", "client_seq"],
                name="operations_submission_unique",
            ),
            # One effective undo per target and one redo per undo.
            models.UniqueConstraint(
                fields=["map", "undo_of_seq"],
                condition=models.Q(undo_of_seq__isnull=False),
                name="operations_one_undo_per_target",
            ),
            models.UniqueConstraint(
                fields=["map", "redo_of_seq"],
                condition=models.Q(redo_of_seq__isnull=False),
                name="operations_one_redo_per_undo",
            ),
            models.CheckConstraint(condition=models.Q(seq__gte=1), name="operations_seq_positive"),
            models.CheckConstraint(
                condition=models.Q(kind__in=OPERATION_KINDS), name="operations_kind_known"
            ),
            models.CheckConstraint(
                condition=models.Q(
                    client_id__isnull=True, client_seq__isnull=True, payload_hash__isnull=True
                )
                | models.Q(
                    client_id__isnull=False,
                    client_seq__isnull=False,
                    client_seq__gte=1,
                    payload_hash__isnull=False,
                )
                & models.Q(Exact(Length("payload_hash"), PAYLOAD_HASH_BYTES)),
                name="operations_submission_identity",
            ),
            models.CheckConstraint(
                condition=models.Q(undo_of_seq__isnull=True) | models.Q(redo_of_seq__isnull=True),
                name="operations_undo_or_redo",
            ),
            models.CheckConstraint(
                condition=(
                    models.Q(undo_of_seq__isnull=True) | models.Q(undo_of_seq__lt=models.F("seq"))
                )
                & (models.Q(redo_of_seq__isnull=True) | models.Q(redo_of_seq__lt=models.F("seq"))),
                name="operations_refers_to_earlier",
            ),
            models.CheckConstraint(
                condition=json_object_without_nulls("inverse"), name="operations_inverse_object"
            ),
        ]

    def __str__(self) -> str:
        """Return the map id and seq (payloads are tenant data)."""
        return f"operation:{self.map_id}:{self.seq}"
