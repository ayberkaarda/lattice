"""Fractional order keys: generation, bounds, rebalance and safe rewrites."""

from __future__ import annotations

import random
import string

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from apps.maps import ordering
from apps.maps.ordering import (
    ALPHABET,
    FIRST_KEY,
    MAX_KEY_LENGTH,
    InvalidKeyError,
    KeyTooLongError,
    is_valid_key,
    key_after,
    key_before,
    key_between,
    place,
    rewrite_phases,
    spread,
)

# Deterministic in CI and locally: no example database, derandomized search.
DETERMINISTIC = settings(derandomize=True, database=None, deadline=None, max_examples=300)

keys = st.builds(
    lambda body, last: body + last,
    st.text(alphabet=ALPHABET, max_size=12),
    st.sampled_from(ALPHABET[1:]),
)


def test_alphabet_is_ascii_ordered_base62() -> None:
    assert len(ALPHABET) == 62
    assert list(ALPHABET) == sorted(ALPHABET)
    assert string.digits + string.ascii_uppercase + string.ascii_lowercase == ALPHABET
    assert all(ord(char) < 128 for char in ALPHABET)
    assert FIRST_KEY == "V"


@pytest.mark.parametrize(
    ("key", "valid"),
    [
        ("V", True),
        ("0V", True),
        ("z" * MAX_KEY_LENGTH, True),
        ("z" * (MAX_KEY_LENGTH + 1), False),
        ("", False),
        ("V0", False),
        ("0", False),
        ("a-b", False),
        ("ä", False),
        (None, False),
        (7, False),
    ],
)
def test_is_valid_key(key: object, *, valid: bool) -> None:
    assert is_valid_key(key) is valid


def test_first_key_of_an_empty_list() -> None:
    assert key_between(None, None) == FIRST_KEY


@pytest.mark.parametrize(
    ("lower", "upper", "expected"),
    [
        ("V", None, "W"),
        ("z", None, "z1"),
        ("zz", None, "zz1"),
        ("Vz", None, "W"),
        (None, "V", "U"),
        (None, "1", "0z"),
        (None, "01", "00z"),
        (None, "12", "1"),
        ("A", "C", "B"),
        ("A", "B", "AV"),
        ("A", "A1", "A0V"),
        ("Az", "B", "AzV"),
        ("A1", "B", "AV"),
    ],
)
def test_known_keys(lower: str | None, upper: str | None, expected: str) -> None:
    key = key_between(lower, upper)

    assert key == expected
    assert lower is None or lower < key
    assert upper is None or key < upper


@pytest.mark.parametrize(
    ("lower", "upper"),
    [("B", "A"), ("A", "A"), ("A0", "B"), ("A", "B0"), ("", "B"), ("A", "-")],
)
def test_invalid_bounds_are_rejected(lower: str, upper: str) -> None:
    with pytest.raises(InvalidKeyError):
        key_between(lower, upper)


@pytest.mark.parametrize("bad", ["", "V0", "!"])
def test_open_ended_bounds_must_be_canonical(bad: str) -> None:
    with pytest.raises(InvalidKeyError):
        key_after(bad)
    with pytest.raises(InvalidKeyError):
        key_before(bad)


def test_length_limit_is_reported() -> None:
    lower = "A" * 63 + "1"
    upper = "A" * 63 + "2"

    with pytest.raises(KeyTooLongError):
        key_between(lower, upper)
    assert key_between(lower, upper, max_length=65) == "A" * 63 + "1V"


def test_repeated_appends_and_prepends_stay_short() -> None:
    tail = head = FIRST_KEY
    for _ in range(2000):
        tail = key_between(tail, None)
        head = key_between(None, head)

    assert len(tail) <= 40
    assert len(head) <= 40


@DETERMINISTIC
@given(st.lists(keys, min_size=2, max_size=2, unique=True))
def test_between_is_strictly_between(pair: list[str]) -> None:
    lower, upper = sorted(pair)

    key = key_between(lower, upper, max_length=100)

    assert lower < key < upper
    assert is_valid_key(key, max_length=100)
    assert len(key) <= max(len(lower), len(upper)) + 1


@DETERMINISTIC
@given(keys)
def test_open_ends(key: str) -> None:
    after = key_after(key)
    before = key_before(key)

    assert before < key < after
    assert is_valid_key(after, max_length=100)
    assert is_valid_key(before, max_length=100)
    assert len(after) <= len(key) + 1
    assert len(before) <= len(key) + 1


@DETERMINISTIC
@given(st.integers(min_value=0, max_value=4_000))
def test_spread(count: int) -> None:
    spread_keys = spread(count)

    assert spread_keys == sorted(set(spread_keys))
    assert all(is_valid_key(key) for key in spread_keys)
    width = 1
    while 62**width < count + 1:
        width += 1
    assert all(len(key) <= width for key in spread_keys)


def test_spread_rejects_negative_counts() -> None:
    with pytest.raises(ValueError, match="negative"):
        spread(-1)


def test_spread_of_ten_thousand_uses_three_characters() -> None:
    result = spread(10_000)

    assert len(result) == 10_000
    assert result == sorted(set(result))
    assert max(len(key) for key in result) == 3


@DETERMINISTIC
@given(
    inserts=st.lists(st.integers(min_value=0), min_size=1, max_size=120),
    max_length=st.sampled_from([2, 3, 4, MAX_KEY_LENGTH]),
)
def test_arbitrary_insert_sequences_keep_order(inserts: list[int], max_length: int) -> None:
    """Model check: inserting at arbitrary positions keeps the intended order."""
    names: list[int] = []
    sibling_keys: list[str] = []
    rebalances = 0
    for name, raw_index in enumerate(inserts):
        index = raw_index % (len(names) + 1)
        placement = place(sibling_keys, index, max_length=max_length)
        if placement.rebalanced:
            rebalances += 1
            assert len(placement.rebalanced) == len(sibling_keys)
            sibling_keys = list(placement.rebalanced)
        sibling_keys.insert(index, placement.key)
        names.insert(index, name)

        assert sibling_keys == sorted(sibling_keys)
        assert len(set(sibling_keys)) == len(sibling_keys)
        assert all(is_valid_key(key, max_length=max(max_length, 3)) for key in sibling_keys)
    if max_length == MAX_KEY_LENGTH:
        assert rebalances == 0
    # Sorting by key reproduces the model's order exactly.
    assert [name for _, name in sorted(zip(sibling_keys, names, strict=True))] == names


def test_rebalance_when_the_gap_is_exhausted() -> None:
    siblings = ["A" * 63 + "1", "A" * 63 + "2", "B"]

    placement = place(siblings, 1)

    assert len(placement.rebalanced) == 3
    new_order = [placement.rebalanced[0], placement.key, *placement.rebalanced[1:]]
    assert new_order == sorted(new_order)
    assert new_order == spread(4)


def test_place_validates_its_input() -> None:
    with pytest.raises(IndexError):
        place(["A"], 2)
    with pytest.raises(InvalidKeyError):
        place(["B", "A"], 0)
    with pytest.raises(InvalidKeyError):
        place(["A0"], 0)


def _simulate(current: dict[int, str], phases: list[dict[int, str]], seed: int) -> dict[int, str]:
    """Apply phases row by row in a shuffled order, checking uniqueness after each row."""
    state = dict(current)
    rng = random.Random(seed)  # noqa: S311 - a seeded shuffle, not a secret
    for phase in phases:
        rows = list(phase.items())
        rng.shuffle(rows)
        for row, key in rows:
            state[row] = key
            assert len(set(state.values())) == len(state), "transient duplicate key"
    return state


@DETERMINISTIC
@given(
    current_keys=st.lists(keys, min_size=1, max_size=30, unique=True),
    data=st.data(),
)
def test_rewrite_phases_never_collide(current_keys: list[str], data: st.DataObject) -> None:
    current = dict(enumerate(current_keys))
    rows = data.draw(st.lists(st.sampled_from(sorted(current)), unique=True))
    unchanged = {current[row] for row in current if row not in rows}
    new_keys = data.draw(
        st.lists(
            keys.filter(lambda key: key not in unchanged),
            min_size=len(rows),
            max_size=len(rows),
            unique=True,
        )
    )
    target = dict(zip(rows, new_keys, strict=True))

    phases = rewrite_phases(current, target)

    assert len(phases) <= 2
    assert _simulate(current, phases, seed=len(rows)) == {**current, **target}


def test_rewrite_phases_swaps_keys_through_temporary_ones() -> None:
    current = {1: "A", 2: "B"}

    phases = rewrite_phases(current, {1: "B", 2: "A"})

    assert len(phases) == 2
    assert all(len(key) == MAX_KEY_LENGTH for key in phases[0].values())
    assert phases[1] == {1: "B", 2: "A"}


def test_rewrite_phases_skips_temporary_keys_already_taken() -> None:
    first_temp = "z" * (MAX_KEY_LENGTH - 8) + "00000001"
    current = {1: "A", 2: "B", 3: first_temp}

    phases = rewrite_phases(current, {1: "B", 2: "A"})

    assert first_temp not in phases[0].values()


def test_rewrite_phases_single_phase_and_no_op() -> None:
    assert rewrite_phases({1: "A", 2: "B"}, {1: "C"}) == [{1: "C"}]
    assert rewrite_phases({1: "A"}, {1: "A"}) == []
    assert rewrite_phases({1: "A"}, {}) == []


@pytest.mark.parametrize(
    ("current", "target", "error"),
    [
        ({1: "A"}, {2: "B"}, ValueError),
        ({1: "A", 2: "B"}, {1: "B"}, ValueError),
        ({1: "A"}, {1: "B0"}, InvalidKeyError),
    ],
)
def test_rewrite_phases_rejects_bad_targets(
    current: dict[int, str], target: dict[int, str], error: type[Exception]
) -> None:
    with pytest.raises(error):
        ordering.rewrite_phases(current, target)
