"""Fractional sibling-order keys (specification 2.3, "Sibling order").

A key is a non-empty string over the 62-character alphabet ``0-9``, ``A-Z``, ``a-z``
(:data:`ALPHABET`), read as the base-62 fraction ``0.<digits>``. The alphabet
is in ASCII order, so byte-wise string comparison, PostgreSQL ``COLLATE "C"``
and JavaScript's ``<`` on these strings all agree with numeric order.

Keys are canonical: they never end in ``0``. For canonical keys string order
equals numeric order, and there is always a key before, after and between any
two keys. Keys are at most :data:`MAX_KEY_LENGTH` characters; when a new key
would be longer, the sibling list is rebalanced (:func:`spread`) inside the
same transaction.

This module is pure: it never touches the database. ``apps.maps.services``
reads the sibling keys under the map lock and writes the results.
"""

from __future__ import annotations

import itertools
import string
from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Hashable, Mapping, Sequence

ALPHABET = string.digits + string.ascii_uppercase + string.ascii_lowercase
BASE = len(ALPHABET)
MAX_KEY_LENGTH = 64
# The middle digit: the first key of an empty sibling list leaves room on both sides.
FIRST_KEY = ALPHABET[BASE // 2]
# SQL and JavaScript form of the canonical-key rule (the database checks it too).
KEY_PATTERN = r"^[0-9A-Za-z]*[1-9A-Za-z]$"

_DIGIT = {char: value for value, char in enumerate(ALPHABET)}
_ZERO = ALPHABET[0]
_ONE = ALPHABET[1]
_TOP = ALPHABET[-1]
_TEMP_COUNTER_DIGITS = 8


class InvalidKeyError(ValueError):
    """A key is not canonical, or keys are not in strictly ascending order."""


class KeyTooLongError(Exception):
    """The generated key would exceed the length limit; rebalance the siblings."""


def is_valid_key(key: object, *, max_length: int = MAX_KEY_LENGTH) -> bool:
    """Return whether ``key`` is a canonical key of at most ``max_length`` characters."""
    return (
        isinstance(key, str)
        and 0 < len(key) <= max_length
        and all(char in _DIGIT for char in key)
        and key[-1] != _ZERO
    )


def _check(key: str) -> None:
    # Inputs may already be at the length limit; only the output is bounded.
    if not is_valid_key(key, max_length=len(key) or 1):
        msg = "not a canonical order key"
        raise InvalidKeyError(msg)


def key_after(lower: str) -> str:
    """Return a short key greater than ``lower`` (append at the end of a list).

    The first digit that is not the top digit is incremented and the rest is
    dropped, so repeated appends grow the key by one character only every
    ~60 appends.
    """
    _check(lower)
    for index, char in enumerate(lower):
        if char != _TOP:
            return lower[:index] + ALPHABET[_DIGIT[char] + 1]
    return lower + _ONE


def key_before(upper: str) -> str:
    """Return a short key smaller than ``upper`` (insert at the start of a list)."""
    _check(upper)
    index = next(i for i, char in enumerate(upper) if char != _ZERO)
    digit = _DIGIT[upper[index]]
    if digit > 1:
        return upper[:index] + ALPHABET[digit - 1]
    if index < len(upper) - 1:
        return upper[: index + 1]
    return upper[:index] + _ZERO + _TOP


def _midpoint(lower: str, upper: str) -> str:
    """Return a key strictly between canonical ``lower`` < ``upper``."""
    out: list[str] = []
    bounded: str | None = upper
    while True:
        if bounded is not None:
            # Skip the common prefix (``lower`` padded with zeros).
            n = 0
            while (lower[n] if n < len(lower) else _ZERO) == bounded[n]:
                n += 1
            out.append(bounded[:n])
            lower, bounded = lower[n:], bounded[n:]
        low = _DIGIT[lower[0]] if lower else 0
        high = _DIGIT[bounded[0]] if bounded is not None else BASE
        if high - low > 1:
            out.append(ALPHABET[(low + high) // 2])
            return "".join(out)
        if bounded is not None and len(bounded) > 1:
            out.append(bounded[0])
            return "".join(out)
        # Adjacent digits: keep ``lower``'s digit and continue below the open end.
        out.append(ALPHABET[low])
        lower, bounded = lower[1:], None


def key_between(lower: str | None, upper: str | None, *, max_length: int = MAX_KEY_LENGTH) -> str:
    """Return a key strictly between ``lower`` and ``upper`` (``None`` = open end).

    Raises :class:`InvalidKeyError` for non-canonical or unordered input and
    :class:`KeyTooLongError` when the result would exceed ``max_length``.
    """
    if lower is None:
        key = FIRST_KEY if upper is None else key_before(upper)
    elif upper is None:
        key = key_after(lower)
    else:
        _check(lower)
        _check(upper)
        if not lower < upper:
            msg = "lower must sort before upper"
            raise InvalidKeyError(msg)
        key = _midpoint(lower, upper)
    if len(key) > max_length:
        raise KeyTooLongError
    return key


def _encode(value: int, width: int) -> str:
    digits = []
    for _ in range(width):
        value, digit = divmod(value, BASE)
        digits.append(ALPHABET[digit])
    return "".join(reversed(digits))


def spread(count: int) -> list[str]:
    """Return ``count`` ascending keys, evenly spaced and as short as possible.

    Every key has at most ``L`` characters, where ``L`` is the smallest length
    with ``62**L > count``: three characters cover 238 327 siblings.
    """
    if count < 0:
        msg = "count must not be negative"
        raise ValueError(msg)
    width = 1
    while BASE**width < count + 1:
        width += 1
    space = BASE**width
    return [_encode((i + 1) * space // (count + 1), width).rstrip(_ZERO) for i in range(count)]


@dataclass(frozen=True, slots=True)
class Placement:
    """Where a node goes in a sibling list.

    ``key`` is the new node's key. ``rebalanced`` is empty when the existing
    siblings keep their keys; otherwise it holds their new keys, in the same
    order as the ``siblings`` passed to :func:`place`.
    """

    key: str
    rebalanced: tuple[str, ...] = ()


def place(siblings: Sequence[str], index: int, *, max_length: int = MAX_KEY_LENGTH) -> Placement:
    """Return the key for a node inserted at ``index`` into ascending ``siblings``.

    ``index`` is the number of siblings that stay before the node (``0`` is
    the first position). When the key between the neighbours would be too
    long, the whole list is rebalanced with :func:`spread`.
    """
    if not 0 <= index <= len(siblings):
        msg = "index out of range"
        raise IndexError(msg)
    for key in siblings:
        _check(key)
    if any(a >= b for a, b in itertools.pairwise(siblings)):
        msg = "siblings must be strictly ascending"
        raise InvalidKeyError(msg)
    lower = siblings[index - 1] if index > 0 else None
    upper = siblings[index] if index < len(siblings) else None
    try:
        return Placement(key=key_between(lower, upper, max_length=max_length))
    except KeyTooLongError:
        keys = spread(len(siblings) + 1)
        return Placement(key=keys[index], rebalanced=(*keys[:index], *keys[index + 1 :]))


def rewrite_phases[K: Hashable](
    current: Mapping[K, str], target: Mapping[K, str], *, max_length: int = MAX_KEY_LENGTH
) -> list[dict[K, str]]:
    """Plan position updates that never collide with a live key mid-way.

    ``current`` maps every live row of one sibling list to its key and
    ``target`` gives new keys for some of those rows. PostgreSQL checks a
    non-deferrable unique index row by row, so writing ``target`` directly can
    briefly duplicate a key that another row still holds. When that can happen
    the rows are first moved to temporary keys of ``max_length`` characters
    that collide with nothing, then to their targets. Each returned phase is
    one batch of updates; rows are written in any order within a phase.
    """
    unknown = set(target) - set(current)
    if unknown:
        msg = "target names rows that are not in the sibling list"
        raise ValueError(msg)
    final = {**current, **target}
    if len(set(final.values())) != len(final):
        msg = "target keys collide"
        raise ValueError(msg)
    for key in target.values():
        if not is_valid_key(key, max_length=max_length):
            raise InvalidKeyError(key)
    changes = {row: key for row, key in target.items() if current[row] != key}
    if not changes:
        return []
    old_of_changed = {current[row] for row in changes}
    if old_of_changed.isdisjoint(changes.values()):
        return [changes]
    taken = set(current.values()) | set(final.values())
    prefix = _TOP * (max_length - _TEMP_COUNTER_DIGITS)
    temporary: dict[K, str] = {}
    candidates = (prefix + _encode(n, _TEMP_COUNTER_DIGITS) for n in itertools.count(1))
    free = (key for key in candidates if key[-1] != _ZERO and key not in taken)
    for row in changes:
        temporary[row] = next(free)
    return [temporary, changes]
