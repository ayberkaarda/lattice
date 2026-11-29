"""Delivery of committed operations to the map's sockets (``LATTICE_OPERATION_SINK``).

The operation service calls the sink from ``transaction.on_commit`` once per
accepted operation (REST, realtime, undo and redo alike), so nothing is ever
sent for a rolled-back operation. The sink sends the canonical operation to
the ``map.{id}`` group; each consumer checks its authorization before it
forwards the operation as ``op.broadcast``. Delivery order across workers is
not guaranteed: clients order by ``seq`` (specification 4.6).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer

from apps.realtime.groups import OP_BROADCAST_EVENT, map_group

if TYPE_CHECKING:
    import uuid
    from collections.abc import Mapping

__all__ = ["ChannelLayerSink"]


class ChannelLayerSink:
    """``apps.operations.broadcast.OperationSink`` backed by the channel layer."""

    def publish(self, *, map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
        """Send one committed operation to every socket of ``map_id``.

        Must be called from synchronous code (``on_commit`` callbacks are).
        A transport failure propagates and is logged by Django's robust
        ``on_commit``; clients recover through the version watermark.
        """
        layer = get_channel_layer()
        if layer is None:
            return
        async_to_sync(layer.group_send)(
            map_group(map_id), {"type": OP_BROADCAST_EVENT, "op": dict(operation)}
        )
