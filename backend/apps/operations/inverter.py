"""Build the inverse of an applied operation from its preimage (specification 2.4).

One function per kind; a registry maps kind -> function. The inverse is a
complete ``{kind, payload}`` built only from the payload and the preimage the
applier read before mutating, never from post-mutation state. Undo applies
it as a new operation; redo applies the inverse stored on the undo.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any, Final

from apps.operations.schemas import (
    INVERSE_ADAPTER,
    INVERSE_KINDS,
    InverseOperation,
    LinkCreatePayload,
    LinkDeletePayload,
    LinkRestorePayload,
    LinkUpdateInversePayload,
    LinkUpdatePayload,
    MapUpdateSettingsPayload,
    NodeCreatePayload,
    NodeDeletePayload,
    NodeMovePayload,
    NodeRestorePayload,
    NodeUpdateStylePayload,
    NodeUpdateTextInversePayload,
    NodeUpdateTextPayload,
)

if TYPE_CHECKING:
    from apps.operations.applier import Preimage

__all__ = ["INVERTERS", "invert"]


def _node_create(payload: NodeCreatePayload, preimage: Preimage) -> dict[str, Any]:
    return {"node_id": payload.node_id, "base_seq": preimage.seq}


def _node_update_text(
    payload: NodeUpdateTextPayload | NodeUpdateTextInversePayload, preimage: Preimage
) -> dict[str, Any]:
    return {"node_id": payload.node_id, "text": preimage.values["text"]}


def _node_update_style(payload: NodeUpdateStylePayload, preimage: Preimage) -> dict[str, Any]:
    return {"node_id": payload.node_id, "style_patch": preimage.values["style"]}


def _node_move(payload: NodeMovePayload, preimage: Preimage) -> dict[str, Any]:
    return {
        "node_id": payload.node_id,
        "parent_id": preimage.values["parent_id"],
        "after_id": preimage.values["after_id"],
    }


def _node_delete(payload: NodeDeletePayload, preimage: Preimage) -> dict[str, Any]:
    return {"node_id": payload.node_id, "deleted_by_seq": preimage.seq}


def _node_restore(payload: NodeRestorePayload, preimage: Preimage) -> dict[str, Any]:
    return {"node_id": payload.node_id, "base_seq": preimage.seq}


def _link_create(payload: LinkCreatePayload, _preimage: Preimage) -> dict[str, Any]:
    return {"link_id": payload.link_id}


def _link_update(
    payload: LinkUpdatePayload | LinkUpdateInversePayload, preimage: Preimage
) -> dict[str, Any]:
    return {"link_id": payload.link_id, "label": preimage.values["label"]}


def _link_delete(payload: LinkDeletePayload, preimage: Preimage) -> dict[str, Any]:
    return {"link_id": payload.link_id, "deleted_by_seq": preimage.seq}


def _link_restore(payload: LinkRestorePayload, _preimage: Preimage) -> dict[str, Any]:
    return {"link_id": payload.link_id}


def _map_update_settings(_payload: MapUpdateSettingsPayload, preimage: Preimage) -> dict[str, Any]:
    return {"settings_patch": preimage.values["settings"]}


type Inverter = Callable[[Any, "Preimage"], dict[str, Any]]

#: kind -> function returning the inverse payload; the inverse kind is
#: ``INVERSE_KINDS[kind]``.
INVERTERS: Final[Mapping[str, Inverter]] = {
    "node.create": _node_create,
    "node.update_text": _node_update_text,
    "node.update_style": _node_update_style,
    "node.move": _node_move,
    "node.delete": _node_delete,
    "node.restore": _node_restore,
    "link.create": _link_create,
    "link.update": _link_update,
    "link.delete": _link_delete,
    "link.restore": _link_restore,
    "map.update_settings": _map_update_settings,
}


def invert(kind: str, payload: Any, preimage: Preimage) -> InverseOperation:  # noqa: ANN401
    """Return the validated inverse ``{kind, payload}`` of an applied operation."""
    inverse_payload = INVERTERS[kind](payload, preimage)
    return INVERSE_ADAPTER.validate_python(
        {"kind": INVERSE_KINDS[kind], "payload": inverse_payload}
    )
