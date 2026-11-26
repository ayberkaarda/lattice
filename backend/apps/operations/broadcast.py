"""Delivery of committed operations to realtime subscribers (extension point).

The operation service calls :func:`publish` from ``transaction.on_commit``
once per accepted operation (REST, realtime, undo and redo alike), after the
transaction that assigned its ``seq`` has committed; a rolled-back operation
is never published and an idempotent replay is not published again. The
argument is the canonical operation (``CanonicalOperation`` in JSON form)
that the submitter is acknowledged with.

Where the operations go is configured by ``LATTICE_OPERATION_SINK``, the
dotted path of a class implementing :class:`OperationSink`; it is
instantiated without arguments on every call. The default,
:class:`DiscardingSink`, delivers nothing: no realtime transport is
installed, so clients learn about other members' operations only through
catch-up (``GET maps/{id}/operations/?since=``). The realtime app replaces it
with a sink that sends to the map's channel group.

Delivery order across workers is not guaranteed (specification 4.6), so a
sink must not assume it is called in ``seq`` order. A sink that raises is
logged and does not affect the committed operation or the response.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Protocol, runtime_checkable

from django.conf import settings
from django.utils.module_loading import import_string

if TYPE_CHECKING:
    import uuid
    from collections.abc import Mapping

__all__ = ["DiscardingSink", "OperationSink", "get_sink", "publish"]


@runtime_checkable
class OperationSink(Protocol):
    """Receiver of committed operations."""

    def publish(self, *, map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
        """Deliver one committed canonical operation of ``map_id``."""


class DiscardingSink:
    """Default sink: delivers nothing because no realtime transport is installed."""

    def publish(self, *, map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
        """Drop the operation; clients converge through catch-up."""
        del map_id, operation


def get_sink() -> OperationSink:
    """Instantiate the configured sink (``LATTICE_OPERATION_SINK``)."""
    sink_class = import_string(settings.LATTICE_OPERATION_SINK)
    sink = sink_class()
    if not isinstance(sink, OperationSink):
        msg = f"{settings.LATTICE_OPERATION_SINK} does not implement OperationSink"
        raise TypeError(msg)
    return sink


def publish(map_id: uuid.UUID, operation: Mapping[str, Any]) -> None:
    """Hand one committed operation to the configured sink."""
    get_sink().publish(map_id=map_id, operation=operation)
