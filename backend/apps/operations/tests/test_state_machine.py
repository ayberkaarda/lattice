"""Long random operation sequences, then the stored inverses folded in reverse (specification 7).

:class:`OperationMachine` applies random valid operations of every client
kind by two actors through the operation service. At the end every stored
operation is reverted, newest first, by applying its stored inverse at the
service level (the path undo uses). The logical content (live node ids,
parents, sibling order, text, style, live links, settings) must equal the
content before the first operation. Versions, stamps, keys, tombstones and
history are not compared. :class:`LongOperationMachine` applies a batch per
step and at least 500 operations in one run.

:class:`UndoRedoMachine` mixes random operations with user-facing undo and
redo by one actor, which must never conflict, and then undoes everything
that is still undoable: the content must again equal the original. (Folding
raw inverses over a history that contains undo and redo is not meaningful:
a redo re-deletes with a new marker, so older restore references stop
matching by design, specification 2.3.)

:class:`CollaborativeMachine` lets two actors mix operations with
user-facing undo and redo. A successful undo or redo may change only the rows
and settings keys its target operation touched, and must leave the relative
order of every other sibling alone; a rejected one changes nothing. So no
actor loses another actor's work except through an explicit conflict.

Every test also asserts that every operation kind it can produce occurred.
That is guaranteed by construction, not by chance: each run starts with a
fixed warm-up that applies every client kind once (and, for the machines that
use undo, undoes the delete of a node and of a link, which yields the
server-only restore kinds). The random steps then act on top of that.

Each step draws one seed; the operation is derived from it and the current
rows, so a long run stays within Hypothesis' per-example budget. Runs are
derandomized (fixed seed) and use no example database, so CI is
deterministic.
"""

from __future__ import annotations

import random
import uuid
from typing import Any, ClassVar

import pytest
from django.db import transaction
from hypothesis import HealthCheck, settings
from hypothesis import strategies as st
from hypothesis.stateful import (
    RuleBasedStateMachine,
    invariant,
    rule,
    run_state_machine_as_test,
)

from apps.accounts.tests.factories import UserFactory
from apps.maps import selectors as map_selectors
from apps.maps.models import Link, Map, Node
from apps.maps.services import lock_map
from apps.maps.tests.factories import add_link, add_node, make_map, root_of
from apps.operations import selectors, services
from apps.operations.errors import NothingToUndo, UndoConflict
from apps.operations.models import Operation
from apps.operations.schemas import CLIENT_KINDS, OPERATION_KINDS
from apps.operations.tests.helpers import logical_content, redo, submit, undo
from apps.workspaces.models import Role
from apps.workspaces.permissions import Action
from apps.workspaces.tests.factories import MembershipFactory, WorkspaceFactory

SEEDS = st.integers(min_value=0, max_value=2**32 - 1)
# Weighted: creations keep the tree growing while moves and deletes reshape it.
KINDS = (
    ("node.create", 5),
    ("node.update_text", 2),
    ("node.update_style", 2),
    ("node.move", 3),
    ("node.delete", 2),
    ("link.create", 2),
    ("link.update", 1),
    ("link.delete", 1),
    ("map.update_settings", 1),
)
# Letters, digits, punctuation, accents, CJK and an emoji (no NUL, no surrogates).
ALPHABET = "abcXYZ019 .,-_!?éßøλжあ字😀"


def _text(rng: random.Random, *, empty: bool = True) -> str:
    size = rng.randint(0 if empty else 1, 12)
    return "".join(rng.choice(ALPHABET) for _ in range(size))


def _patch(rng: random.Random, options: dict[str, list[str]]) -> dict[str, str | None]:
    keys = rng.sample(sorted(options), rng.randint(1, len(options)))
    return {key: rng.choice([None, *options[key]]) for key in keys}


STYLES = {"color": ["#000000", "#ff0000", "#00aa88"], "icon": ["star", "flag", "idea"]}
SETTINGS = {"layout": ["radial", "horizontal"], "theme": ["clay", "moss", "iris"]}


class OperationMachine(RuleBasedStateMachine):
    """Random valid operations on one map, folded back at the end."""

    min_operations: ClassVar[int] = 0
    batch: ClassVar[int] = 1
    kinds: ClassVar[tuple[tuple[str, int], ...]] = KINDS
    #: Kinds that occurred in any run of this machine class (checked by the tests).
    kinds_seen: ClassVar[set[str]]
    #: Whether the warm-up also undoes its deletes (a run with user-facing undo).
    warm_up_undo: ClassVar[bool] = False
    #: Whether runs start with the fixed warm-up (see the module docstring).
    warm_up: ClassVar[bool] = True

    def __init__(self) -> None:
        super().__init__()
        owner = UserFactory.create()
        workspace = WorkspaceFactory.create(owner=owner)
        self.actors = [
            MembershipFactory.create(workspace=workspace, role=Role.EDITOR).user for _ in range(2)
        ]
        self.map = make_map(workspace, created_by=owner, title="Machine")
        root = root_of(self.map)
        # A starting tree and link that the operations may change or delete.
        branch = add_node(root, "branch", style={"icon": "star"})
        leaf = add_node(branch, "leaf")
        add_node(root, "side")
        link = add_link(leaf, root, label="up")
        self.original = logical_content(self.map)
        if self.warm_up:
            self._warm_up(root, branch, leaf, link)

    def _submit(self, user: Any, kind: str, payload: dict[str, Any]) -> None:  # noqa: ANN401
        submit(self.map, user, kind, payload)

    def _undo_latest(self) -> None:
        undo(self.map, self.actors[0], selectors.undo_target(self.map.pk, self.actors[0]).seq)  # type: ignore[union-attr]

    def _warm_up(self, root: Node, branch: Node, leaf: Node, link: Link) -> None:
        """Apply every client kind once, in a fixed order (coverage by construction)."""
        user = self.actors[0]
        extra, other = str(uuid.uuid7()), str(uuid.uuid7())
        pair = str(uuid.uuid7())
        steps: list[tuple[str, dict[str, Any]]] = [
            ("node.update_style", {"node_id": str(branch.pk), "style_patch": {"color": "#ff0000"}}),
            (
                "node.update_text",
                {"node_id": str(leaf.pk), "text": "warm", "prev_version": leaf.version},
            ),
            (
                "node.create",
                {
                    "node_id": extra,
                    "parent_id": str(root.pk),
                    "after_id": None,
                    "text": "extra",
                    "style": {},
                },
            ),
            (
                "node.create",
                {
                    "node_id": other,
                    "parent_id": str(root.pk),
                    "after_id": extra,
                    "text": "other",
                    "style": {},
                },
            ),
            ("node.move", {"node_id": extra, "parent_id": str(branch.pk), "after_id": None}),
            (
                "link.create",
                {"link_id": pair, "source_id": extra, "target_id": other, "label": None},
            ),
            ("link.update", {"link_id": pair, "label": "warm", "prev_version": 1}),
            ("map.update_settings", {"settings_patch": {"theme": "moss"}}),
            ("link.delete", {"link_id": str(link.pk)}),
        ]
        for kind, payload in steps:
            self._submit(user, kind, payload)
        self._submit(user, "node.delete", {"node_id": extra, "base_seq": self._version()})
        if self.warm_up_undo:
            self._undo_latest()  # node.restore
            self._undo_latest()  # link.restore

    # ---------------------------------------------------------------- state

    def _live(self) -> list[tuple[uuid.UUID, uuid.UUID | None, int]]:
        return list(
            Node.objects.filter(map=self.map, deleted_at__isnull=True)
            .order_by("id")
            .values_list("id", "parent_id", "version")
        )

    def _links(self) -> list[tuple[uuid.UUID, uuid.UUID, uuid.UUID, int]]:
        return list(
            Link.objects.filter(map=self.map, deleted_at__isnull=True)
            .order_by("id")
            .values_list("id", "source_id", "target_id", "version")
        )

    def _version(self) -> int:
        return Map.objects.values_list("version", flat=True).get(pk=self.map.pk)

    @staticmethod
    def _anchor(
        rng: random.Random,
        live: list[tuple[uuid.UUID, uuid.UUID | None, int]],
        parent: uuid.UUID,
        exclude: uuid.UUID | None,
    ) -> str | None:
        siblings = [str(row[0]) for row in live if row[1] == parent and row[0] != exclude]
        return rng.choice([None, *siblings])

    # ---------------------------------------------------------------- payloads

    def _payload(self, rng: random.Random) -> tuple[str, dict[str, Any]]:  # noqa: PLR0911
        """Return a valid operation for the current rows (a create when nothing else fits)."""
        kinds, weights = zip(*self.kinds, strict=True)
        kind = rng.choices(kinds, weights)[0]
        live = self._live()
        movable = [row for row in live if row[1] is not None]
        links = self._links()
        if kind == "node.move" and movable:
            node_id = rng.choice(movable)[0]
            below = map_selectors.descendant_ids(self.map.pk, node_id)
            parent = rng.choice([row[0] for row in live if row[0] not in below])
            after = self._anchor(rng, live, parent, node_id)
            return kind, {"node_id": str(node_id), "parent_id": str(parent), "after_id": after}
        if kind == "node.delete" and movable and self._version() > 0:
            node_id = rng.choice(movable)[0]
            return kind, {"node_id": str(node_id), "base_seq": self._version()}
        if kind == "node.update_text":
            node_id, _, node_version = rng.choice(live)
            text = _text(rng)
            return kind, {"node_id": str(node_id), "text": text, "prev_version": node_version}
        if kind == "node.update_style":
            node_id = rng.choice(live)[0]
            return kind, {"node_id": str(node_id), "style_patch": _patch(rng, STYLES)}
        if kind == "map.update_settings":
            return kind, {"settings_patch": _patch(rng, SETTINGS)}
        if kind in {"link.update", "link.delete"} and links:
            link_id, _, _, link_version = rng.choice(links)
            if kind == "link.delete":
                return kind, {"link_id": str(link_id)}
            label = rng.choice([None, _text(rng, empty=False)])
            return kind, {"link_id": str(link_id), "label": label, "prev_version": link_version}
        if kind == "link.create":
            taken = {(source, target) for _, source, target, _ in links}
            ids = [row[0] for row in live]
            pairs = [(s, t) for s in ids for t in ids if s != t and (s, t) not in taken]
            if pairs:
                source, target = rng.choice(pairs)
                return kind, {
                    "link_id": str(uuid.uuid7()),
                    "source_id": str(source),
                    "target_id": str(target),
                    "label": rng.choice([None, _text(rng, empty=False)]),
                }
        parent = rng.choice(live)[0]
        style = {k: v for k, v in _patch(rng, STYLES).items() if v is not None}
        return "node.create", {
            "node_id": str(uuid.uuid7()),
            "parent_id": str(parent),
            "after_id": self._anchor(rng, live, parent, None),
            "text": _text(rng),
            "style": style,
        }

    # ---------------------------------------------------------------- rules

    @rule(seed=SEEDS)
    def operate(self, seed: int) -> None:
        """Apply ``batch`` random valid client operations by random actors."""
        rng = random.Random(seed)  # noqa: S311 - reproducible test data
        for _ in range(self.batch):
            kind, payload = self._payload(rng)
            submit(self.map, rng.choice(self.actors), kind, payload)

    @invariant()
    def version_is_the_latest_seq(self) -> None:
        """``Map.version`` equals the latest seq and the log has no gaps."""
        seqs = list(Operation.objects.filter(map=self.map).values_list("seq", flat=True))
        assert self._version() == len(seqs) == max(seqs, default=0)

    # ---------------------------------------------------------------- fold

    def _record_kinds(self) -> set[str]:
        kinds = set(Operation.objects.filter(map=self.map).values_list("kind", flat=True))
        type(self).kinds_seen |= kinds
        return kinds

    def teardown(self) -> None:
        """Revert every operation, newest first, and compare the logical content."""
        self._record_kinds()
        operations = list(
            Operation.objects.filter(map=self.map).select_related("actor").order_by("-seq")
        )
        assert len(operations) >= self.min_operations
        for target in operations:
            with transaction.atomic():
                locked = lock_map(map_id=self.map.pk, actor=target.actor, action=Action.SUBMIT_OPS)
                origin = services.Origin(
                    actor=target.actor, restore=target.preimage["stamps"]["before"]
                )
                services.apply_inverse(locked.map, target, origin)
        assert logical_content(self.map) == self.original


class LongOperationMachine(OperationMachine):
    """One long run: ten operations per step, at least 500 before the fold."""

    min_operations = 500
    batch = 10

    def teardown(self) -> None:
        """Every client kind occurs in the long run itself, then fold as usual."""
        assert self._record_kinds() >= CLIENT_KINDS
        super().teardown()


class UndoRedoMachine(OperationMachine):
    """One actor: random operations, undo and redo; then undo everything."""

    warm_up_undo = True

    @rule(seed=SEEDS)
    def operate(self, seed: int) -> None:
        """Apply one random valid operation as the single actor."""
        kind, payload = self._payload(random.Random(seed))  # noqa: S311
        submit(self.map, self.actors[0], kind, payload)

    @rule(redoing=st.booleans())
    def undo_or_redo(self, redoing: bool) -> None:  # noqa: FBT001
        """Undo or redo the latest eligible entry; one actor never conflicts with itself."""
        user = self.actors[0]
        target = (selectors.redo_target if redoing else selectors.undo_target)(self.map.pk, user)
        if target is not None:
            (redo if redoing else undo)(self.map, user, target.seq)

    def teardown(self) -> None:
        """Undo until nothing is left (the run stays within the 100-entry window)."""
        self._record_kinds()
        user = self.actors[0]
        while (target := selectors.undo_target(self.map.pk, user)) is not None:
            undo(self.map, user, target.seq)
        with pytest.raises(NothingToUndo):
            undo(self.map, user, 1)
        assert logical_content(self.map) == self.original


def _footprint(target: Operation | dict[str, Any]) -> tuple[set[str], set[str], set[str]]:
    """Node ids, link ids and settings keys an operation touched (payload and result)."""
    if isinstance(target, Operation):
        payload, result = target.payload, target.result
    else:
        payload, result = target["payload"], target["result"]
    nodes = {payload["node_id"]} if "node_id" in payload else set()
    links = {payload["link_id"]} if "link_id" in payload else set()
    nodes |= set(result.get("node_ids", []))
    nodes |= {row["id"] for row in result.get("nodes", [])}
    links |= set(result.get("link_ids", []))
    links |= {row["id"] for row in result.get("links", [])}
    if "node" in result:
        nodes.add(result["node"]["id"])
    if "link" in result:
        links.add(result["link"]["id"])
    return nodes, links, set(payload.get("settings_patch", {}))


def _links_of(target: Map) -> dict[str, tuple[str, str, str | None]]:
    rows = Link.objects.filter(map=target, deleted_at__isnull=True).values_list(
        "id", "source_id", "target_id", "label"
    )
    return {str(i): (str(s), str(t), label) for i, s, t, label in rows}


def _depends_on(target: Map, op: Operation) -> set[str]:
    """Rows an undo or redo of ``op`` reads or writes (judged from the log and rows).

    Its footprint, plus structure only where the inverse needs it: the
    previous parent of a move, the parent of a created / deleted / restored
    subtree root, and the endpoints of a link.
    """
    nodes, links, keys = _footprint(op)
    depends = nodes | links | {f"setting:{key}" for key in keys}
    if op.kind == "node.move":
        depends |= {op.payload["parent_id"], op.inverse["payload"]["parent_id"]}
    elif op.kind in {"node.create", "node.delete", "node.restore"}:
        parent = Node.objects.filter(map=target, pk=op.payload["node_id"]).values_list(
            "parent_id", flat=True
        )
        depends |= {str(p) for p in parent if p is not None}
    elif op.kind.startswith("link."):
        for source, dest in Link.objects.filter(map=target, pk__in=links).values_list(
            "source_id", "target_id"
        ):
            depends |= {str(source), str(dest)}
    return depends


def _touches(op: Operation) -> set[str]:
    """Rows a later operation changed, or attached something to."""
    nodes, links, keys = _footprint(op)
    touched = nodes | links | {f"setting:{key}" for key in keys}
    if op.kind in {"node.create", "node.move"}:
        touched.add(op.payload["parent_id"])
    if op.kind in {"link.create", "link.restore"}:
        link = op.result.get("link", {})
        touched |= {op.payload.get("source_id"), link.get("source_id")} - {None}
        touched |= {op.payload.get("target_id"), link.get("target_id")} - {None}
    touched |= {row["parent_id"] for row in op.result.get("nodes", []) if row.get("parent_id")}
    # Links brought back or removed with a subtree attach to their endpoints too.
    for row in op.result.get("links", []):
        touched |= {row.get("source_id"), row.get("target_id")} - {None}
    return touched


def _touched_since(target: Map, op: Operation) -> bool:
    """Whether a later operation that was not undone touched what ``op``'s inverse needs.

    An operation and its own undo cancel out (both are skipped); a redo
    re-applies an effect and counts. Judged from the log alone, independently
    of the server's stamps and ownership checks.
    """
    later = list(Operation.objects.filter(map=target, seq__gt=op.seq).order_by("seq"))
    cancelled = {row.undo_of_seq for row in later if row.undo_of_seq is not None}
    cancelled = {seq for seq in cancelled if seq > op.seq}
    needed = _depends_on(target, op)
    for row in later:
        if row.seq in cancelled or (row.undo_of_seq is not None and row.undo_of_seq in cancelled):
            continue
        if _touches(row) & needed:
            return True
    return False


def _rows_state(
    target: Map, footprint: tuple[set[str], set[str], set[str]]
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Liveness and logical fields of the given rows, and the given settings keys."""
    nodes, links, keys = footprint
    node_rows = {
        str(i): (deleted is None, str(parent), text, style)
        for i, deleted, parent, text, style in Node.objects.filter(
            map=target, pk__in=nodes
        ).values_list("id", "deleted_at", "parent_id", "text", "style")
    }
    link_rows = {
        str(i): (deleted is None, str(source), str(dest), label)
        for i, deleted, source, dest, label in Link.objects.filter(
            map=target, pk__in=links
        ).values_list("id", "deleted_at", "source_id", "target_id", "label")
    }
    settings_now = Map.objects.values_list("settings", flat=True).get(pk=target.pk)
    return node_rows, link_rows, {key: settings_now.get(key) for key in keys}


def _written(kind: str, payload: dict[str, Any], state: Any) -> Any:  # noqa: ANN401
    """Project a footprint state onto the fields an operation of ``kind`` wrote.

    Field edits own only their field (per style key for styles); creates,
    deletes and restores own the whole row.
    """
    nodes, links, keys = state
    if kind == "node.update_text":
        nodes = {i: row[2] for i, row in nodes.items()}
    elif kind == "node.update_style":
        nodes = {i: {k: row[3].get(k) for k in payload["style_patch"]} for i, row in nodes.items()}
    elif kind == "node.move":
        nodes = {i: row[1] for i, row in nodes.items()}
    elif kind == "link.update":
        links = {i: row[3] for i, row in links.items()}
    return nodes, links, keys


class CollaborativeMachine(OperationMachine):
    """Two actors, operations mixed with undo and redo; no collateral damage."""

    # Deletes and link changes weigh more: overlapping deletes and restores of
    # two actors are where ownership matters.
    kinds = (
        ("node.create", 5),
        ("node.update_text", 1),
        ("node.update_style", 1),
        ("node.move", 2),
        ("node.delete", 5),
        ("link.create", 3),
        ("link.update", 1),
        ("link.delete", 2),
        ("map.update_settings", 1),
    )

    warm_up_undo = True

    def __init__(self) -> None:
        # seq -> state of that operation's rows right after it was applied.
        self.post: dict[int, Any] = {}
        super().__init__()

    def _undo_latest(self) -> None:
        self._checked(self.actors[0], redoing=False)

    def _submit(self, user: Any, kind: str, payload: dict[str, Any]) -> None:  # noqa: ANN401
        self._remember(submit(self.map, user, kind, payload))

    def _remember(self, operation: dict[str, Any]) -> None:
        self.post[operation["seq"]] = _rows_state(self.map, _footprint(operation))

    @rule(seed=SEEDS)
    def operate(self, seed: int) -> None:
        """Apply one random valid operation by a random actor."""
        rng = random.Random(seed)  # noqa: S311 - reproducible test data
        kind, payload = self._payload(rng)
        self._submit(rng.choice(self.actors), kind, payload)

    @rule(actor=st.integers(0, 1), redoing=st.booleans())
    def undo_or_redo(self, actor: int, redoing: bool) -> None:  # noqa: FBT001
        """Undo or redo the actor's latest eligible entry."""
        self._checked(self.actors[actor], redoing=redoing)

    @rule(seed=SEEDS)
    def overlapping_deletes(self, seed: int) -> None:
        """Play an overlap of two actors on random rows (the review's sequences).

        Y deletes a node P after X deleted a child or an incident link of P (or
        X edits P's subtree after Y's undo); Y undoes, X undoes, Y redoes.
        """
        rng = random.Random(seed)  # noqa: S311 - reproducible test data
        x, y = rng.sample(self.actors, 2)
        links = self._links()
        if links and rng.random() < 1 / 3:
            # Y deletes a link and undoes; X edits it; Y redoes the delete.
            link_id = rng.choice(links)[0]
            self._submit(y, "link.delete", {"link_id": str(link_id)})
            self._checked(y, redoing=False)
            version = Link.objects.values_list("version", flat=True).get(pk=link_id)
            label = rng.choice(["x", "y", None])
            self._submit(
                x,
                "link.update",
                {"link_id": str(link_id), "label": label, "prev_version": version},
            )
            self._checked(y, redoing=True)
            return
        live = self._live()
        parents = [row for row in live if row[1] is not None]
        if not parents:
            return
        parent = rng.choice(parents)[0]
        children = [row[0] for row in live if row[1] == parent]
        touching = [row[0] for row in self._links() if parent in (row[1], row[2])]
        if children and rng.random() < 0.5:
            self._submit(
                x,
                "node.delete",
                {"node_id": str(rng.choice(children)), "base_seq": self._version()},
            )
        elif touching:
            self._submit(x, "link.delete", {"link_id": str(rng.choice(touching))})
        self._submit(y, "node.delete", {"node_id": str(parent), "base_seq": self._version()})
        self._checked(y, redoing=False)
        self._checked(x, redoing=False)
        self._checked(y, redoing=True)

    def _checked(self, user: Any, *, redoing: bool) -> None:  # noqa: ANN401
        """Undo or redo; only the target's rows may change, or nothing on conflict."""
        target = (selectors.redo_target if redoing else selectors.undo_target)(self.map.pk, user)
        if target is None:
            return
        before, links_before = logical_content(self.map), _links_of(self.map)
        log_before = (self._version(), Operation.objects.filter(map=self.map).count())
        # Whether the target's rows are exactly as the target left them.
        recorded = self.post.get(target.seq)
        current = _rows_state(self.map, _footprint(target))
        intact = recorded is not None and _written(
            target.kind, target.payload, current
        ) == _written(target.kind, target.payload, recorded)
        try:
            applied = (redo if redoing else undo)(self.map, user, target.seq)
        except UndoConflict as conflict:
            detail = conflict.detail
            assert (logical_content(self.map), _links_of(self.map)) == (before, links_before)
            assert (self._version(), Operation.objects.filter(map=self.map).count()) == log_before
            # The oracle: a conflict needs a later, not undone operation that
            # touched the target's rows or their structural neighbours.
            justified = _touched_since(self.map, target)
            assert justified, ("unjustified", target.kind, detail)
            return
        # Applying an inverse over rows someone else changed would lose their work.
        assert intact, (target.kind, target.seq)
        self._remember(applied)
        after, links_after = logical_content(self.map), _links_of(self.map)
        nodes, links, keys = _footprint(target)
        for node_id in before["nodes"].keys() | after["nodes"].keys():
            if before["nodes"].get(node_id) != after["nodes"].get(node_id):
                assert node_id in nodes, (target.kind, node_id)
        for parent in before["children"].keys() | after["children"].keys():
            kept = [c for c in before["children"].get(parent, []) if c not in nodes]
            assert kept == [c for c in after["children"].get(parent, []) if c not in nodes]
        for link_id in links_before.keys() | links_after.keys():
            if links_before.get(link_id) != links_after.get(link_id):
                assert link_id in links, (target.kind, link_id)
        for key in before["settings"].keys() | after["settings"].keys():
            if before["settings"].get(key) != after["settings"].get(key):
                assert key in keys

    def teardown(self) -> None:
        """Only record the kinds; the per-step checks are the property."""
        self._record_kinds()


def _run(machine: type[OperationMachine], *, examples: int, steps: int) -> None:
    run_state_machine_as_test(
        machine,
        settings=settings(
            max_examples=examples,
            stateful_step_count=steps,
            derandomize=True,
            database=None,
            deadline=None,
            suppress_health_check=[HealthCheck.too_slow],
        ),
    )


@pytest.mark.django_db
def test_many_short_sequences_fold_back() -> None:
    OperationMachine.kinds_seen = set()
    _run(OperationMachine, examples=10, steps=40)
    assert OperationMachine.kinds_seen >= CLIENT_KINDS


@pytest.mark.django_db
def test_undo_and_redo_by_one_actor_return_to_the_original() -> None:
    UndoRedoMachine.kinds_seen = set()
    _run(UndoRedoMachine, examples=10, steps=60)
    assert UndoRedoMachine.kinds_seen == set(OPERATION_KINDS)


@pytest.mark.django_db
def test_a_long_sequence_of_at_least_500_operations_folds_back() -> None:
    LongOperationMachine.kinds_seen = set()
    _run(LongOperationMachine, examples=1, steps=60)
    assert LongOperationMachine.kinds_seen >= CLIENT_KINDS


@pytest.mark.django_db
def test_two_actors_with_undo_and_redo_never_lose_each_others_work() -> None:
    CollaborativeMachine.kinds_seen = set()
    _run(CollaborativeMachine, examples=40, steps=60)
    assert CollaborativeMachine.kinds_seen == set(OPERATION_KINDS)
