"""Clients converge on the complete map state whatever the delivery order (specification 4.6).

The workload depends on order everywhere: a create that forces a sibling
rebalance, text versions, a style merge, a link and its label, map settings,
a move, a subtree delete that also deletes the link, an undo that restores
both, and an edit of the restored node. A client that applies only the
contiguous prefix of seqs (and drops seqs it already applied) always holds
exactly the fold of that prefix and ends equal to the database: nodes with
parent, canonical position, text, style and version; links with endpoints,
label and version; map settings. A client that deduplicates correctly but
applies across gaps fails on the same deliveries.
"""

from __future__ import annotations

import copy
import random
import uuid
from typing import TYPE_CHECKING, Any

import pytest
from rest_framework.test import APIClient

from apps.maps.models import Link, Map, Node
from apps.maps.tests.factories import add_node
from apps.operations.tests.helpers import new_id
from apps.realtime.tests.helpers import close, open_socket, receive_type, send
from apps.realtime.threads import in_db
from apps.workspaces.tests.helpers import auth

if TYPE_CHECKING:
    from collections.abc import Mapping

    from apps.realtime.tests.conftest import RealtimeWorld

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("channel_sink")]

State = dict[str, Any]


def _node(state: Mapping[str, Any]) -> dict[str, Any]:
    return {key: state[key] for key in ("parent_id", "position", "text", "style", "version")}


def _link(state: Mapping[str, Any]) -> dict[str, Any]:
    return {key: state[key] for key in ("source_id", "target_id", "label", "version")}


def database_state(world: RealtimeWorld) -> State:
    nodes = Node.objects.filter(map=world.map, deleted_at__isnull=True).values(
        "id", "parent_id", "position", "text", "style", "version"
    )
    links = Link.objects.filter(map=world.map, deleted_at__isnull=True).values(
        "id", "source_id", "target_id", "label", "version"
    )
    settings = Map.objects.values_list("settings", flat=True).get(pk=world.map.pk)
    return {
        "nodes": {
            str(row["id"]): {
                **_node(row),
                "parent_id": None if row["parent_id"] is None else str(row["parent_id"]),
            }
            for row in nodes
        },
        "links": {
            str(row["id"]): {
                **_link(row),
                "source_id": str(row["source_id"]),
                "target_id": str(row["target_id"]),
            }
            for row in links
        },
        "settings": dict(settings),
    }


def apply(state: State, operation: dict[str, Any]) -> None:  # noqa: C901, PLR0912 - one branch per kind
    """Apply one canonical operation; raises KeyError if it depends on something missing."""
    kind, payload, result = operation["kind"], operation["payload"], operation["result"]
    nodes, links = state["nodes"], state["links"]
    if kind == "node.create":
        nodes[result["node"]["id"]] = _node(result["node"])
    elif kind == "node.update_text":
        nodes[payload["node_id"]].update(text=payload["text"], version=result["version"])
    elif kind == "node.update_style":
        nodes[payload["node_id"]].update(style=result["style"], version=result["version"])
    elif kind == "node.move":
        nodes[payload["node_id"]].update(
            parent_id=payload["parent_id"], position=result["position"], version=result["version"]
        )
    elif kind == "node.delete":
        for node_id in result["node_ids"]:
            del nodes[node_id]
        for link_id in result["link_ids"]:
            del links[link_id]
    elif kind == "node.restore":
        for row in result["nodes"]:
            if row["parent_id"] is not None and row["parent_id"] not in nodes:
                raise KeyError(row["parent_id"])
            nodes[row["id"]] = _node(row)
        for row in result["links"]:
            links[row["id"]] = _link(row)
    elif kind == "link.create":
        for end in ("source_id", "target_id"):
            if result["link"][end] not in nodes:
                raise KeyError(result["link"][end])
        links[result["link"]["id"]] = _link(result["link"])
    elif kind == "link.update":
        links[payload["link_id"]].update(label=payload["label"], version=result["version"])
    elif kind == "map.update_settings":
        state["settings"] = dict(result["settings"])
    else:  # pragma: no cover - not part of the workload
        raise AssertionError(kind)
    for placement in result.get("rebalanced", []):
        nodes[placement["node_id"]].update(
            position=placement["position"], version=placement["version"]
        )


def fold(initial: State, operations: list[dict[str, Any]]) -> State:
    state = copy.deepcopy(initial)
    for operation in sorted(operations, key=lambda op: op["seq"]):
        apply(state, operation)
    return state


class OrderingClient:
    """Specification 4.6: apply only contiguous seqs, buffer the rest, drop duplicates."""

    def __init__(self, initial: State, version: int) -> None:
        self.state = copy.deepcopy(initial)
        self.version = version
        self.buffer: dict[int, dict[str, Any]] = {}

    def deliver(self, operation: dict[str, Any]) -> None:
        if operation["seq"] <= self.version:
            return
        self.buffer[operation["seq"]] = operation
        while self.version + 1 in self.buffer:
            apply(self.state, self.buffer.pop(self.version + 1))
            self.version += 1


class GapCrossingClient:
    """Wrong on purpose in one way only: deduplicates by seq, but applies across gaps."""

    def __init__(self, initial: State) -> None:
        self.state = copy.deepcopy(initial)
        self.seen: set[int] = set()
        self.broken = False

    def deliver(self, operation: dict[str, Any]) -> None:
        if operation["seq"] in self.seen:
            return
        self.seen.add(operation["seq"])
        try:
            apply(self.state, operation)
        except KeyError:
            self.broken = True


async def _workload(world: RealtimeWorld) -> list[dict[str, Any]]:
    writer, _ = await open_socket(world.editor, world.map)
    client_id = str(uuid.uuid4())
    sent = 0
    operations: list[dict[str, Any]] = []

    async def submit(kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        nonlocal sent
        sent += 1
        await send(
            writer,
            {
                "type": "op.submit",
                "client_id": client_id,
                "client_seq": sent,
                "kind": kind,
                "payload": payload,
            },
        )
        ack = await receive_type(writer, "op.ack")
        await receive_type(writer, "op.broadcast")
        operation: dict[str, Any] = ack["op"]
        operations.append(operation)
        return operation

    root = str(world.root.pk)
    low = await in_db(_low_id)(world)
    a, b, link = new_id(), new_id(), new_id()
    blank: dict[str, Any] = {"style": {}}
    created = await submit(
        "node.create",
        {"node_id": new_id(), "parent_id": root, "after_id": low, "text": "mid", **blank},
    )
    assert created["result"]["rebalanced"], "the workload must force a rebalance"
    await submit(
        "node.create", {"node_id": a, "parent_id": root, "after_id": None, "text": "a1", **blank}
    )
    await submit("node.update_text", {"node_id": a, "text": "a2", "prev_version": 1})
    await submit("node.update_style", {"node_id": a, "style_patch": {"color": "#112233"}})
    await submit(
        "node.create", {"node_id": b, "parent_id": root, "after_id": None, "text": "b1", **blank}
    )
    await submit("link.create", {"link_id": link, "source_id": a, "target_id": b, "label": "to b"})
    await submit("link.update", {"link_id": link, "label": "towards b", "prev_version": 1})
    await submit("map.update_settings", {"settings_patch": {"layout": "horizontal"}})
    moved = await submit("node.move", {"node_id": b, "parent_id": a, "after_id": None})
    deleted = await submit("node.delete", {"node_id": b, "base_seq": moved["seq"]})
    assert deleted["result"]["link_ids"] == [link]
    headers = await in_db(auth)(world.editor)
    undo = {"client_id": str(uuid.uuid4()), "client_seq": 1, "expected_target_seq": deleted["seq"]}
    restored = await in_db(APIClient().post)(f"/api/v1/maps/{world.map.pk}/undo/", undo, **headers)
    assert restored.status_code == 201, restored.content
    await receive_type(writer, "op.broadcast")
    operations.append(restored.json())
    version = restored.json()["result"]["nodes"][0]["version"]
    await submit("node.update_text", {"node_id": b, "text": "b3", "prev_version": version})
    await close(writer)
    return sorted(operations, key=lambda op: op["seq"])


def _low_id(world: RealtimeWorld) -> str:
    return str(Node.objects.values_list("id", flat=True).get(map=world.map, text="low"))


def _seed(world: RealtimeWorld) -> None:
    """Two siblings with keys at the length limit, so inserting between them rebalances."""
    add_node(world.root, "low", position="V" + "0" * 62 + "1")
    add_node(world.root, "high", position="V" + "0" * 62 + "2")


async def test_clients_converge_on_the_complete_state_whatever_the_order(
    world: RealtimeWorld,
) -> None:
    await in_db(_seed)(world)
    initial = await in_db(database_state)(world)
    observer, hello = await open_socket(world.viewer, world.map)
    canonical = await _workload(world)
    received = [await receive_type(observer, "op.broadcast") for _ in canonical]
    await close(observer)
    final = await in_db(database_state)(world)
    received = [{key: value for key, value in op.items() if key != "type"} for op in received]

    assert sorted(op["seq"] for op in received) == [op["seq"] for op in canonical]
    assert fold(initial, canonical) == final
    assert final["links"]
    assert final["settings"] == {"layout": "horizontal"}

    # The negative control is correct apart from gaps: ordered delivery with
    # duplicates converges, reordered dependent delivery does not.
    ordered = GapCrossingClient(initial)
    for operation in canonical:
        ordered.deliver(operation)
        ordered.deliver(operation)
    assert (ordered.broken, ordered.state) == (False, final)

    gap_failures = 0
    for seed in range(30):
        shuffled = list(received)
        random.Random(seed).shuffle(shuffled)  # noqa: S311 - a reproducible test order
        client = OrderingClient(initial, hello["version"])
        wrong = GapCrossingClient(initial)
        delivered: set[int] = set()
        for index, operation in enumerate(shuffled):
            client.deliver(operation)
            wrong.deliver(operation)
            if index % 3 == 0:
                client.deliver(operation)  # duplicates change nothing
                wrong.deliver(operation)
            delivered.add(operation["seq"])
            prefix = 0
            while prefix + 1 in delivered:
                prefix += 1
            assert client.version == prefix
            assert client.state == fold(initial, [op for op in canonical if op["seq"] <= prefix])
        assert client.buffer == {}
        assert client.state == final
        gap_failures += wrong.broken or wrong.state != final
    assert gap_failures > 0
