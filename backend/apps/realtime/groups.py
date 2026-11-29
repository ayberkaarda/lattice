"""Channel group names and the events sent to them.

Every socket joins ``map.{map_id}`` (committed operations of its map and map
revocations) and ``user.{user_id}`` (revocations of its user). Group names
contain only ASCII letters, digits, ``.`` and ``-`` as the channel layer
requires.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    import uuid

__all__ = [
    "OP_BROADCAST_EVENT",
    "PRESENCE_SNAPSHOT_EVENT",
    "PRESENCE_UPDATE_EVENT",
    "REVALIDATE_EVENT",
    "map_group",
    "user_group",
]

#: Channel-layer event carrying ``{"op": <canonical operation>}``; handled by
#: ``MapConsumer.op_broadcast``.
OP_BROADCAST_EVENT: Final = "op.broadcast"
#: Channel-layer event asking every receiving socket to re-read its
#: authorization; handled by ``MapConsumer.realtime_revalidate``.
REVALIDATE_EVENT: Final = "realtime.revalidate"
#: ``{"origin": <connection id>, "presence": [<entry>, ...]}`` after a join or leave;
#: handled by ``MapConsumer.presence_snapshot``.
PRESENCE_SNAPSHOT_EVENT: Final = "presence.snapshot"
#: ``{"entry": {connection_id, user_id, state}}`` with the cursor; handled by
#: ``MapConsumer.presence_update``.
PRESENCE_UPDATE_EVENT: Final = "presence.update"


def map_group(map_id: uuid.UUID) -> str:
    """Group of every socket open on a map."""
    return f"map.{map_id}"


def user_group(user_id: uuid.UUID) -> str:
    """Group of every socket of a user."""
    return f"user.{user_id}"
