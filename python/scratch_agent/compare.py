# python/scratch_agent/compare.py
# observe-style a/b comparison of tape runs: streamed state, render & canvas rows, pixel ties, expects & saved values

from __future__ import annotations

import base64
import copy
import json
import math
import os
import re
from collections import deque
from collections.abc import Callable, Iterable, Mapping, Sequence
from contextlib import ExitStack
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from itertools import batched
from pathlib import Path
from typing import Any, Protocol

from .runner import (
    Tape,
    TapeRunner,
    TraceFile,
    _aliases_input,
    _output_path,
    _write_exclusive_bytes,
    _write_exclusive_text,
)

IGNORE_KINDS = frozenset({'list', 'render', 'picture', 'snapshot', 'storage'})
RENAME_KINDS = ('variables', 'lists', 'targets', 'broadcasts', 'procedures')
NAME_LISTS = {'drop': ('variables', 'lists', 'targets'), 'fill': ('variables', 'lists')}
NEIGHBOURS = {
    4: ((0, -1), (-1, 0), (1, 0), (0, 1)),
    8: ((-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)),
}
_INDEX_KEY = re.compile(r'0|[1-9]\d*')
_DIFF_KIND_ORDER = {
    'alignment': 0,
    'coverage': 1,
    'expect': 2,
    'variable': 3,
    'list': 4,
    'render': 5,
    'picture': 6,
    'snapshot': 7,
    'snapshot-tie': 8,
    'snapshot-tie-cap': 9,
    'storage': 10,
}

type Row = dict[str, Any]
type State = dict[str, dict[str, Any]]


def _diff_sort_key(item: Mapping[str, Any]) -> tuple[Any, ...]:
    """Deterministic total ordering across all difference kinds before applying max_differences."""
    tick = item.get('tick')
    return (
        1 if tick is None else 0,
        0 if tick is None else tick,
        _DIFF_KIND_ORDER.get(str(item.get('kind', '')), 99),
        '' if item.get('name') is None else str(item.get('name')),
        -1 if item.get('layer') is None else int(item['layer']),
        '' if item.get('reason') is None else str(item.get('reason')),
        '' if item.get('side') is None else str(item.get('side')),
        '' if item.get('run') is None else str(item.get('run')),
        -1 if item.get('bTick') is None else int(item['bTick']),
    )


class CompareError(ValueError):
    """An option set or input observe would refuse."""


@dataclass(frozen=True)
class TieOptions:
    """The pixel tie test for differing canvas samples near a half-pixel camera (observe's --snapshot-tie-*)."""

    margin: float
    neighbours: int = 4
    match: float = 1.0
    tolerance: int = 0
    share: float = 0.1
    run: int = 12


@dataclass(frozen=True)
class CompareOptions:
    """What an a/b comparison compares; each field mirrors the observe flag of the same name."""

    ignore: Sequence[str] = ()
    # skipped at tick 0 only, so the first compared tick checks what the flag left in them
    ignore_initial: Sequence[str] = ()
    # python re dialect, searched like a js regex test
    ignore_pattern: str | None = None
    # any of list, render, picture, snapshot, storage
    ignore_kinds: Sequence[str] = ()
    target_groups: Sequence[Sequence[str]] = ()
    max_differences: int = 1
    # run b's tick k + shift lines up w/ run a's tick k
    shift: int = 0
    # observe's RenameMap, or a path to its json
    rename: Mapping[str, Any] | str | os.PathLike[str] | None = None
    tie: TieOptions | None = None
    check_expect: bool = True


@dataclass(frozen=True)
class RunOptions:
    """What each live run records & starts with (observe's run-shaping flags)."""

    ignore_targets: Sequence[str] = ()
    locals: Sequence[str] = ()
    sounds: Sequence[str] = ()
    snapshot: int = 0
    # writes <out>.a-T.png (& .b-) from the first row at or past this tick
    snapshot_dump: int | None = None
    scale: float | None = None
    refresh: float | None = None
    jitter: int | None = None
    # saved values a run starts w/ when its tape has no localStorage
    local_storage: Mapping[str, Any] | None = None


class Lookup(Protocol):
    """Detail rows & kept canvases for a run-a tick (run b's at tick + shift); None where a run no longer holds them."""

    def rows(self, kind: str, tick: int) -> tuple[list[str] | None, list[str] | None]: ...

    def canvases(self, tick: int) -> tuple[dict[str, Any] | None, dict[str, Any] | None]: ...


# js semantics the oracle compares with: Object.is, JSON.stringify, toFixed & Object.keys order


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def same_value(left: Any, right: Any) -> bool:
    """Object.is: -0 differs from 0, NaN equals NaN & 1 differs from '1'."""
    if _is_number(left) and _is_number(right):
        if left != left or right != right:
            return left != left and right != right
        return left == right and (left != 0 or math.copysign(1, left) == math.copysign(1, right))
    return type(left) is type(right) and left == right


def _js_plain(value: Any) -> Any:
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return int(value) if value.is_integer() else value
    if isinstance(value, Mapping):
        return {str(key): _js_plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_js_plain(item) for item in value]
    return value


def _js_json(value: Any) -> str:
    return json.dumps(_js_plain(value), separators=(',', ':'), ensure_ascii=False)


def _to_fixed4(value: float) -> int | float:
    """Number(value.toFixed(4)): ties round up on the exact binary value, unlike round()."""
    fixed = Decimal(value).quantize(Decimal('0.0001'), rounding=ROUND_HALF_UP)
    return int(fixed) if fixed == fixed.to_integral_value() else float(fixed)


def _js_keys(values: Iterable[str]) -> list[str]:
    """Object.keys order: array-index keys ascending first, then the rest as inserted."""
    keys = list(values)
    index = sorted((key for key in keys if _INDEX_KEY.fullmatch(key) and int(key) < 2**32 - 1), key=int)
    taken = set(index)
    return index + [key for key in keys if key not in taken]


# rename maps: run b's tape reads new names as its archive's old ones, its trace is renamed to the new ones


def load_rename(rename: Mapping[str, Any] | str | os.PathLike[str] | None) -> dict[str, Any] | None:
    """Loads & checks observe's RenameMap shape."""
    if rename is None:
        return None
    value = dict(rename) if isinstance(rename, Mapping) else json.loads(Path(rename).read_text(encoding='utf-8'))
    if not isinstance(value, dict):
        raise CompareError('A rename map is a JSON object')
    for kind, names in value.items():
        if kind in NAME_LISTS:
            ok = isinstance(names, dict) and all(
                key in NAME_LISTS[kind] and isinstance(items, list) and all(isinstance(item, str) for item in items)
                for key, items in names.items()
            )
        else:
            ok = kind in RENAME_KINDS and isinstance(names, dict)
            ok = ok and all(isinstance(item, str) for item in names.values())
        if not ok:
            raise CompareError(
                'A rename map takes {variables, lists, targets, broadcasts, procedures}, each an object of old name to '
                'new name, and optional drop {variables, lists, targets} & fill {variables, lists} lists of names'
            )
    return value


def archive_names(rename: Mapping[str, Any] | None) -> Callable[[str], str]:
    """Resolves a tape name to the one an archive older than the rename declares."""
    old: dict[str, str] = {}
    for before, after in ((rename or {}).get('variables') or {}).items():
        if after in old:
            raise CompareError(f'Rename map variables {old[after]} and {before} both become {after}')
        old[after] = before
    return lambda name: old.get(name, name)


def renamed_tape(tape: Mapping[str, Any], rename: Mapping[str, Any] | None) -> dict[str, Any]:
    """A schema v1 or per-tick tape w/ its set & expect names read as the older archive's.

    localStorage keys stay as written (the saving archive's names).
    """
    name = archive_names(rename)
    rekey = lambda values: {name(key): value for key, value in values.items()}
    data = copy.deepcopy(dict(tape))
    if 'inputs' in data:
        for entry in data['inputs']:
            if isinstance(entry.get('set'), dict):
                entry['set'] = rekey(entry['set'])
    for events in (data.get('events') or {}).values():
        for event in events:
            if isinstance(event.get('set'), dict):
                event['set'] = rekey(event['set'])
    if data.get('expect'):
        data['expect'] = {tick: rekey(names) for tick, names in data['expect'].items()}
    return data


def _renamed(names: Mapping[str, str], values: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if values is None:
        return None
    return {names.get(key, key): value for key, value in values.items()} if names else dict(values)


# the pixel tie test (observe's pixelTie), sparse over the differing pixels


def _close_colours(x: int, y: int, tolerance: int) -> bool:
    return x == y or all(abs(((x >> shift) & 255) - ((y >> shift) & 255)) <= tolerance for shift in (0, 8, 16, 24))


def pixel_tie(
    a: Mapping[str, Any] | None,
    b: Mapping[str, Any] | None,
    neighbours: int = 4,
    match: float = 1.0,
    tolerance: int = 0,
) -> dict[str, Any]:
    """A tie when at least match of the differing pixels equal a neighbour in the other canvas both ways.

    One way suffices on the border or beside a both-ways match; at names the first unmatched pixel (readPixels rows).
    """
    if not a or not b or a['width'] != b['width'] or a['height'] != b['height']:
        return {'tie': False, 'reason': 'canvases missing or of different sizes'}
    width, height = a['width'], a['height']
    pa = memoryview(base64.b64decode(a['data'])).cast('I')
    pb = memoryview(base64.b64decode(b['data'])).cast('I')
    offsets = NEIGHBOURS[neighbours]

    def on_canvas(x: int, y: int, deltas: Iterable[tuple[int, int]]) -> Iterable[int]:
        return ((y + dy) * width + x + dx for dx, dy in deltas if 0 <= x + dx < width and 0 <= y + dy < height)

    def near(image: memoryview, x: int, y: int, value: int) -> bool:
        return any(_close_colours(image[index], value, tolerance) for index in on_canvas(x, y, offsets))

    ways: dict[int, int] = {}
    for y in range(height):
        start = y * width
        if pa[start : start + width] == pb[start : start + width]:
            continue
        for x in range(width):
            i = start + x
            if pa[i] != pb[i]:
                ways[i] = 1 + near(pb, x, y, pa[i]) + near(pa, x, y, pb[i])
    unmatched, at = 0, None
    for i, way in ways.items():
        x, y = i % width, i // width
        if way == 3:
            continue
        if way == 2 and (
            x in (0, width - 1)
            or y in (0, height - 1)
            or any(ways.get(index) == 3 for index in on_canvas(x, y, NEIGHBOURS[4]))
        ):
            continue
        unmatched += 1
        at = at or [x, y]
    matched = 1 - unmatched / len(ways) if ways else 0
    verdict: dict[str, Any] = {'tie': bool(ways) and matched >= match, 'differing': len(ways)}
    if unmatched:
        verdict |= {'unmatched': unmatched, 'matched': _to_fixed4(matched), 'at': at}
    return verdict


def _actor(row: str) -> str:
    name = row.split('|', 1)[0]
    return name[:-1] if name.endswith('#') else name


def _first_mismatch(left: Sequence[str], right: Sequence[str]) -> int:
    return next((i for i, row in enumerate(left) if i >= len(right) or row != right[i]), -1)


@dataclass
class _Side:
    rows: deque[Row] = field(default_factory=deque)
    recorded: int = 0
    done: bool = False
    last: int = 0
    finals: dict[str, Any] = field(default_factory=dict)


class Comparison:
    """Observe's streaming comparison: push each run's rows as they arrive, step, then end once both runs finish.

    Full state is rebuilt at each tick both runs recorded; between them only touched names can diverge. Max 1 stops at
    the first difference, above 1 records up to max & counts each name's differing ticks.
    """

    def __init__(
        self,
        initial_a: Mapping[str, Any],
        initial_b: Mapping[str, Any],
        options: CompareOptions,
        *,
        sounds: Sequence[str] = (),
        tie_scale: float = 1.0,
        lookup: Lookup | None = None,
    ) -> None:
        rename = load_rename(options.rename) or {}
        drop, fill = rename.get('drop') or {}, rename.get('fill') or {}
        self.options, self.max, self.shift = options, options.max_differences, options.shift
        self._vars_b, self._lists_b = rename.get('variables') or {}, rename.get('lists') or {}
        self._ignored = {*options.ignore, *drop.get('variables', ()), *drop.get('lists', ())}
        # ordered like observe's set, since it seeds the first compared tick's names
        initial_only = [*options.ignore_initial, *fill.get('variables', ()), *fill.get('lists', ())]
        self._initial_only = dict.fromkeys(initial_only)
        self._pattern = re.compile(options.ignore_pattern) if options.ignore_pattern is not None else None
        self._skip = frozenset(options.ignore_kinds)
        chains = (sprite + '@soundChains' for sprite in sounds)
        self.sound_chains = list(dict.fromkeys(n for name in chains for n in (name, self._vars_b.get(name, name))))
        self._tie_scale, self._lookup = tie_scale, lookup
        self.found: list[dict[str, Any]] = []
        self.ties: list[dict[str, Any]] = []
        self.counts: dict[str, int] | None = {} if self.max > 1 else None
        self._differing: dict[str, None] = {}
        self._a, self._b = _Side(finals=dict(initial_a['vars'])), _Side(finals=dict(initial_b['vars']))
        self._sa: State = {'vars': dict(initial_a['vars']), 'lists': dict(initial_a['lists'])}
        self._sb: State = {
            'vars': _renamed(self._vars_b, initial_b['vars']) or {},
            'lists': _renamed(self._lists_b, initial_b['lists']) or {},
        }
        self._tally: dict[str, Any] = {
            'samples': 0, 'ties': 0, 'run': 0, 'longest': 0, 'longestEnd': None, 'camera': None,
        }
        self._touched: tuple[dict[str, Any], dict[str, Any]] = ({}, {})
        self.passed = 0
        self._compared_frames = 0
        self._frames_a = 0
        self._frames_b = 0
        self._midframes_a = 0
        self._midframes_b = 0
        self._first_tick_a: int | None = None
        self._last_tick_a: int | None = None
        self._shift_leading_b = 0
        self._shift_trailing_a = 0
        self._unmatched_gaps_a = 0
        self._unmatched_gaps_b = 0
        self._unmatched_tails_a = 0
        self._unmatched_tails_b = 0
        self._stopped_early = False
        # tick 0 compares every initial name & has no render row
        tick_found: list[dict[str, Any]] = []
        self._compare('variable', 0, self._sa['vars'], self._sb['vars'], self._names(self._sa['vars'], self._sb['vars'], 0), tick_found)
        if 'list' not in self._skip and (self.counts is not None or not tick_found):
            self._compare('list', 0, self._sa['lists'], self._sb['lists'], self._names(self._sa['lists'], self._sb['lists'], 0), tick_found)
        if tick_found:
            self._commit_found(tick_found)
        self._count_differing()
        # * a name skipped at tick 0 is compared at the first compared tick even when no run writes it
        for name in self._initial_only:
            for touched, kind in zip(self._touched, ('vars', 'lists')):
                if name in self._sa[kind] or name in self._sb[kind]:
                    touched[name] = True

    @property
    def stopped(self) -> bool:
        return self.counts is None and bool(self.found)

    def _can_collect_tick(self, tick: int) -> bool:
        if len(self.found) < self.max:
            return True
        last_tick = self.found[-1].get('tick')
        return last_tick is None or tick <= last_tick

    def _commit_found(self, items: Sequence[dict[str, Any]]) -> None:
        if not items:
            return
        merged = sorted([*self.found, *items], key=_diff_sort_key)
        self.found = merged[: self.max]

    def _coverage(self) -> dict[str, Any]:
        return {
            'comparedFrames': self._compared_frames,
            'framesA': self._frames_a,
            'framesB': self._frames_b,
            'midframesA': self._midframes_a,
            'midframesB': self._midframes_b,
            'firstTickA': self._first_tick_a,
            'lastTickA': self._last_tick_a,
            'shiftEdgeLeadingB': self._shift_leading_b,
            'shiftEdgeTrailingA': self._shift_trailing_a,
            'unmatchedGapsA': self._unmatched_gaps_a,
            'unmatchedGapsB': self._unmatched_gaps_b,
            'unmatchedTailsA': self._unmatched_tails_a,
            'unmatchedTailsB': self._unmatched_tails_b,
            'stoppedEarly': self._stopped_early,
        }

    def kept(self, name: str) -> bool:
        return name not in self._ignored and not (self._pattern and self._pattern.search(name))

    def _names(self, left: Mapping[str, Any], right: Mapping[str, Any], tick: int) -> list[str]:
        names = dict.fromkeys([*_js_keys(left), *_js_keys(right)])
        return [name for name in names if self.kept(name) and not (tick == 0 and name in self._initial_only)]

    def _mark(self, key: str, same: bool) -> None:
        if same:
            self._differing.pop(key, None)
        else:
            self._differing.setdefault(key)

    def _count_differing(self) -> None:
        if self.counts is not None:
            for key in self._differing:
                self.counts[key] = self.counts.get(key, 0) + 1

    def _compare(
        self,
        kind: str,
        tick: int,
        left: Mapping[str, Any],
        right: Mapping[str, Any],
        names: Iterable[str],
        bucket: list[dict[str, Any]],
    ) -> None:
        collect = self._can_collect_tick(tick)
        for name in names:
            if kind == 'variable' and name in self.sound_chains:
                continue
            a, b = left.get(name), right.get(name)
            same = (name in left) == (name in right) and same_value(a, b)
            if self.counts is not None:
                self._mark(name + ' (list)' if kind == 'list' else name, same)
            if not same and collect:
                bucket.append({'tick': tick, 'kind': kind, 'name': name, 'a': a, 'b': b})

    def push(self, run: int, rows: Sequence[Row], *, tick: int | None = None, done: bool = False) -> None:
        """Hands over run 0 (a) or 1 (b)'s next rows, the tick its page has recorded to & whether it has ended."""
        side = (self._a, self._b)[run]
        if self.stopped and rows:
            self._stopped_early = True
        for row in rows:
            if not self.stopped:
                side.rows.append(row)
            side.finals.update(row.get('v') or {})
            side.last = row['t']
        recorded = tick if tick is not None else side.last
        if recorded > side.recorded:
            side.recorded = recorded
        side.done = side.done or done

    def _fold(self, state: State, values: Mapping[str, Any] | None, lists: Mapping[str, Any] | None) -> None:
        state['vars'].update(values or {})
        state['lists'].update(lists or {})
        self._touched[0].update(values or {})
        self._touched[1].update(lists or {})

    def _record_alignment(self, tick: int, reason: str, side: str, b_tick: int) -> None:
        if self.counts is not None:
            self.counts['alignment'] = self.counts.get('alignment', 0) + 1
        if self._can_collect_tick(tick):
            record = {
                'tick': tick,
                'kind': 'alignment',
                'reason': reason,
                'side': side,
                'bTick': b_tick,
                'name': None,
                'a': tick if side == 'a' else None,
                'b': b_tick if side == 'b' else None,
            }
            self._commit_found([record])

    def _consume_unmatched_b(self, row_b: Row, reason: str) -> None:
        self._fold(self._sb, _renamed(self._vars_b, row_b.get('v')), _renamed(self._lists_b, row_b.get('l')))
        if 'm' in row_b:
            self._midframes_b += 1
            return
        self._frames_b += 1
        t_b = row_b['t']
        if t_b <= self.shift:
            self._shift_leading_b += 1
            return
        if reason == 'unmatched_gap':
            self._unmatched_gaps_b += 1
        else:
            self._unmatched_tails_b += 1
        self._record_alignment(t_b - self.shift, reason, 'b', t_b)

    def _handle_missing_partner_a(self, tick: int, target: int) -> None:
        b = self._b
        b_end = max(b.recorded, b.last)
        if b.rows or not b.done or target <= b_end:
            self._unmatched_gaps_a += 1
            self._record_alignment(tick, 'unmatched_gap', 'a', target)
            return
        if self.shift > 0 and tick <= b_end:
            self._shift_trailing_a += 1
            return
        self._unmatched_tails_a += 1
        self._record_alignment(tick, 'unmatched_tail', 'a', target)

    def step(self) -> None:
        """Streams aligned pairs & flags unmatched gaps/tails outside intentional shift edges."""
        a, b = self._a, self._b
        while a.rows and not self.stopped:
            row_a = a.rows[0]
            tick = row_a['t']
            if 'm' in row_a:
                a.rows.popleft()
                self._fold(self._sa, row_a.get('v'), row_a.get('l'))
                self._midframes_a += 1
                self.passed = tick
                continue
            target = tick + self.shift
            while b.rows and b.rows[0]['t'] < target and not self.stopped:
                self._consume_unmatched_b(b.rows.popleft(), 'unmatched_gap')
            if self.stopped:
                break
            if not b.done and b.recorded < target:
                return
            a.rows.popleft()
            self._fold(self._sa, row_a.get('v'), row_a.get('l'))
            self._frames_a += 1
            partner = None
            while b.rows and b.rows[0]['t'] == target:
                row_b = b.rows.popleft()
                self._fold(self._sb, _renamed(self._vars_b, row_b.get('v')), _renamed(self._lists_b, row_b.get('l')))
                if 'm' in row_b:
                    self._midframes_b += 1
                else:
                    self._frames_b += 1
                    partner = row_b
            if partner is not None:
                self._compared_frames += 1
                if self._first_tick_a is None:
                    self._first_tick_a = tick
                self._last_tick_a = tick
                self._compare_tick(row_a, partner, tick)
            else:
                self._handle_missing_partner_a(tick, target)
            self.passed = tick
        if a.done and not a.rows:
            while b.rows and not self.stopped:
                self._consume_unmatched_b(b.rows.popleft(), 'unmatched_tail')
        if self.stopped:
            if a.rows or b.rows or not (a.done and b.done):
                self._stopped_early = True
            a.rows.clear()
            b.rows.clear()

    def _compare_tick(self, row_a: Row, row_b: Row, tick: int) -> None:
        touched_vars, touched_lists = self._touched
        self._touched = ({}, {})
        tick_found: list[dict[str, Any]] = []
        still_open = lambda: self.counts is not None or not tick_found
        self._compare('variable', tick, self._sa['vars'], self._sb['vars'], self._names(touched_vars, {}, tick), tick_found)
        if 'list' not in self._skip and still_open():
            self._compare('list', tick, self._sa['lists'], self._sb['lists'], self._names(touched_lists, {}, tick), tick_found)
        for kind, key in (('render', 'r'), ('picture', 'p')):
            if kind not in self._skip and still_open():
                self._compare_rows(kind, key, row_a, row_b, tick, tick_found)
        self._compare_sample(row_a, row_b, tick, tick_found)
        if tick_found:
            self._commit_found(tick_found)
        self._count_differing()

    def _compare_rows(
        self, kind: str, key: str, row_a: Row, row_b: Row, tick: int, bucket: list[dict[str, Any]]
    ) -> None:
        """Render rows are the visible sprites; picture rows add the stamps under them."""
        same = row_a.get(key) == row_b.get(key)
        if self.counts is not None:
            self._mark(kind, same)
        if same or not self._can_collect_tick(tick):
            return
        rows_a, rows_b = self._lookup.rows(kind, tick) if self._lookup else (None, None)
        if rows_a is None or rows_b is None:
            # no detail rows held: the fingerprints stand in for the layer
            bucket.append({'tick': tick, 'kind': kind, 'layer': None, 'a': row_a.get(key), 'b': row_b.get(key)})
            return
        index = _first_mismatch(rows_a, rows_b)
        at = len(rows_a) if index < 0 else index
        record: dict[str, Any] = {
            'tick': tick, 'kind': kind, 'layer': at,
            'a': rows_a[at] if at < len(rows_a) else None, 'b': rows_b[at] if at < len(rows_b) else None,
        }
        if (index >= 0 or len(rows_a) != len(rows_b)) and self.options.target_groups:
            groups = self.options.target_groups
            record['projections'] = [self._projection(targets, rows_a, rows_b) for targets in groups]
        bucket.append(record)

    @staticmethod
    def _projection(targets: Sequence[str], rows_a: list[str], rows_b: list[str]) -> dict[str, Any]:
        """Whether the rows agree once a group's actors are left out (removing them keeps every other row's order)."""
        left = [row for row in rows_a if _actor(row) not in targets]
        right = [row for row in rows_b if _actor(row) not in targets]
        first = _first_mismatch(left, right)
        stray = left[first] if first >= 0 else (right[len(left)] if len(right) > len(left) else None)
        return {'targets': list(targets), 'stray': None if stray is None else _actor(stray)}

    def _compare_sample(
        self, row_a: Row, row_b: Row, tick: int, bucket: list[dict[str, Any]]
    ) -> None:
        """A sampled tick's canvas hashes; a differing sample may be a pixel tie instead of a difference."""
        if 'snapshot' in self._skip or not ('s' in row_a or 's' in row_b):
            if self.counts is not None:
                self._differing.pop('snapshot', None)
                self._differing.pop('snapshot-tie', None)
            return
        same = row_a.get('s') == row_b.get('s')
        verdict = self._tie_verdict(row_a, row_b, tick)
        tie = bool(verdict and verdict.get('tie'))
        self._tally_sample(row_a, row_b, tick, tie)
        if self.counts is not None:
            self._mark('snapshot', same or tie)
            self._mark('snapshot-tie', not tie)
        sample = {
            'tick': tick, 'name': 'canvas', 'a': row_a.get('s'), 'b': row_b.get('s'),
            'cameraA': row_a.get('c'), 'cameraB': row_b.get('c'), **({'pixels': verdict} if verdict else {}),
        }
        if tie:
            self.ties.append({'kind': 'snapshot-tie', **sample})
        elif not same and (self.counts is not None or not bucket) and self._can_collect_tick(tick):
            bucket.append({'kind': 'snapshot', **sample})

    def _tie_verdict(self, row_a: Row, row_b: Row, tick: int) -> dict[str, Any] | None:
        tie = self.options.tie
        if not (tie and tie.margin > 0 and row_a.get('s') != row_b.get('s')):
            return None
        scale = self._tie_scale
        fractions = [*(row_a.get('c') or []), *(row_b.get('c') or [])]
        if not any(f is not None and abs(math.fmod(f * scale, 1) - 0.5) <= tie.margin * scale for f in fractions):
            return None
        if not ('s' in row_a and 's' in row_b):
            return {'tie': False, 'reason': 'canvas not kept'}
        canvases = self._lookup.canvases(tick) if self._lookup else (None, None)
        return pixel_tie(*canvases, tie.neighbours, tie.match, tie.tolerance)

    def _tally_sample(self, row_a: Row, row_b: Row, tick: int, tie: bool) -> None:
        """A tie at the camera of the tie before it (a camera parked on a tie) leaves the run of ties as it is."""
        tally = self._tally
        tally['samples'] += 1
        camera = json.dumps([row_a.get('c'), row_b.get('c')])
        if not tie:
            tally['run'], tally['camera'] = 0, None
            return
        tally['ties'] += 1
        if camera != tally['camera']:
            tally['run'] += 1
        tally['camera'] = camera
        if tally['run'] > tally['longest']:
            tally['longest'], tally['longestEnd'] = tally['run'], tick

    def end(self, storage: Sequence[Mapping[str, Any] | None]) -> dict[str, Any]:
        """The end-of-run checks (coverage, sound chains, tie caps, saved values) ordered before capping."""
        self._a.done = True
        self._b.done = True
        self.step()
        extra: list[dict[str, Any]] = []
        if not self._stopped_early and self._compared_frames == 0:
            extra.append({
                'tick': None, 'kind': 'coverage', 'reason': 'empty_overlap',
                'name': None, 'a': self._frames_a, 'b': self._frames_b,
            })
        if self.sound_chains:
            self._check_sound_chains(self._a.finals, _renamed(self._vars_b, self._b.finals) or {}, extra)
        tie, tally = self.options.tie, self._tally
        raw = tally['ties'] / tally['samples'] if tally['samples'] else 0
        share = _to_fixed4(raw)
        # ties past either cap fail: the pixel gate must not go dark for a window
        if tie and tie.margin > 0 and (raw > tie.share or tally['longest'] > tie.run):
            extra.append({
                'tick': tally['longestEnd'], 'kind': 'snapshot-tie-cap', 'name': 'canvas',
                'a': share, 'b': tally['longest'],
            })
        if 'storage' not in self._skip:
            self._check_storage(*storage, extra)
        self._commit_found(extra)
        record = None
        if tie and tie.margin > 0:
            record = {
                'samples': tally['samples'], 'share': share,
                'longestRun': tally['longest'], 'longestRunEnd': tally['longestEnd'],
            }
        counts = dict(sorted(self.counts.items(), key=lambda item: -item[1])) if self.counts is not None else None
        return {
            'found': self.found, 'ties': self.ties, 'tieRecord': record,
            'differingTicks': counts, 'coverage': self._coverage(),
        }

    def _check_sound_chains(
        self, left: Mapping[str, Any], right: Mapping[str, Any], bucket: list[dict[str, Any]]
    ) -> None:
        for name in self.sound_chains:
            if not self.kept(name) or same_value(left.get(name), right.get(name)):
                continue
            if self.counts is not None:
                self.counts[name] = 1
            bucket.append({
                'kind': 'variable', 'name': name, 'atEnd': True, 'tick': self._a.last,
                'bTick': self._b.last, 'a': left.get(name), 'b': right.get(name),
            })

    def _check_storage(
        self,
        left: Mapping[str, Any] | None,
        right: Mapping[str, Any] | None,
        bucket: list[dict[str, Any]],
    ) -> None:
        """Saved values are never renamed: a rename that moves a saved key shows as a difference."""
        end = self._a.last
        if (left is None) != (right is None):
            bucket.append({'tick': end, 'kind': 'storage', 'name': None, 'a': left, 'b': right})
            return
        if left is None or right is None:
            return
        for name in dict.fromkeys([*_js_keys(left), *_js_keys(right)]):
            same = (name in left) == (name in right) and _js_json(left.get(name)) == _js_json(right.get(name))
            if self.kept(name) and not same:
                bucket.append({'tick': end, 'kind': 'storage', 'name': name, 'a': left.get(name), 'b': right.get(name)})


# drivers: live sessions on one runner, or two finished trace files


# a live comparison's lookup: both sessions' held rows & kept canvases, run b's at tick + shift
class _SessionLookup:
    def __init__(self, sessions: Sequence[Any], shift: int) -> None:
        self._sessions, self._offsets = sessions, (0, shift)

    def rows(self, kind: str, tick: int) -> tuple[list[str] | None, list[str] | None]:
        read = 'render_rows' if kind == 'render' else 'picture_rows'
        a, b = (getattr(session, read)(tick + offset) for session, offset in zip(self._sessions, self._offsets))
        return a, b

    def canvases(self, tick: int) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        a, b = (session.pixels(tick + offset) for session, offset in zip(self._sessions, self._offsets))
        return a, b


def _check_options(options: CompareOptions, comparing: bool, snapshot: int) -> None:
    if not (isinstance(options.max_differences, int) and options.max_differences >= 1):
        raise CompareError('max_differences must be a positive integer')
    if not (isinstance(options.shift, int) and options.shift >= 0):
        raise CompareError('shift must be a non-negative integer')
    if not set(options.ignore_kinds) <= IGNORE_KINDS:
        raise CompareError('ignore_kinds accepts list, render, picture, snapshot and storage')
    if not all(isinstance(name, str) for group in options.target_groups for name in group):
        raise CompareError('target_groups needs lists of sprite names')
    if options.rename is not None and not comparing:
        raise CompareError('A rename map needs a compared run')
    tie = options.tie
    if tie is not None:
        if not 0 <= tie.margin < 0.5:
            raise CompareError('The tie margin must be a number from 0 below 0.5')
        if tie.margin and not snapshot:
            raise CompareError('A tie margin needs snapshots')
        if tie.neighbours not in NEIGHBOURS or not 0 < tie.match <= 1:
            raise CompareError('Tie neighbours are 4 or 8 and match a share above 0 and up to 1')
        if not (isinstance(tie.tolerance, int) and 0 <= tie.tolerance <= 255):
            raise CompareError('The tie tolerance must be an integer from 0 to 255')
        if not 0 <= tie.share <= 1 or not (isinstance(tie.run, int) and tie.run >= 0):
            raise CompareError('The tie share cap is a share from 0 to 1 and the run cap a non-negative integer')
    # * both runs sample their own tape ticks, so a shifted comparison lines samples up only at a multiple
    if snapshot and comparing and options.shift % snapshot:
        raise CompareError('shift must be a multiple of the snapshot interval')


def _check_run(run: RunOptions, out: object) -> None:
    if not (isinstance(run.snapshot, int) and run.snapshot >= 0):
        raise CompareError('snapshot must be a non-negative integer')
    if (run.scale is not None or run.snapshot_dump is not None) and not run.snapshot:
        raise CompareError('scale and snapshot_dump need snapshot')
    if run.scale is not None and not run.scale > 0:
        raise CompareError('scale must be a positive number')
    dump = run.snapshot_dump
    if dump is not None and (not isinstance(dump, int) or dump < 1 or out is None):
        raise CompareError('snapshot_dump takes a tape tick of at least 1 and needs out')
    if run.refresh is not None and not 0 < run.refresh <= 1000:
        raise CompareError('refresh must be a frame rate above 0 and up to 1000')
    if run.jitter is not None and not isinstance(run.jitter, int):
        raise CompareError('jitter must be an integer seed')


def _tape_data(tape: Tape | Mapping[str, Any] | str | os.PathLike[str]) -> tuple[dict[str, Any], str | None]:
    if isinstance(tape, Tape):
        return tape.to_json(), None
    if isinstance(tape, Mapping):
        return dict(tape), None
    path = Path(tape).resolve()
    return json.loads(path.read_text(encoding='utf-8')), str(path)


@dataclass
class _Run:
    """One run's record for the summary: where it came from, its trace end line & its seed."""

    path: str | None
    sha256: str
    end: dict[str, Any]
    expect: Mapping[str, Any]
    storage_seed: str | None
    scale: float | None = None
    dump: str | None = None
    trace_version: int | None = None
    identity: dict[str, Any] | None = None
    endpoint: int | None = None


def _run_summary(run: _Run) -> dict[str, Any]:
    finish = run.end['finish']
    timing = ('refresh', 'jitter', 'frames') if finish['clock'] == 'tick' else ('ticksPerStep',)
    summary = {
        'path': run.path, 'sha256': run.sha256, 'traceSha256': run.end['traceSha256'], 'clock': finish['clock'],
        **{name: finish.get(name) for name in timing},
        'pen': finish['pen'], 'extensions': finish['extensions'], 'elapsedMs': finish['elapsedMs'],
        'storageSeed': run.storage_seed,
    }
    if run.trace_version is not None:
        summary['traceVersion'] = run.trace_version
    if run.identity is not None:
        summary['identity'] = run.identity
    if run.endpoint is not None:
        summary['endpoint'] = run.endpoint
    if finish.get('snapshot'):
        record = {key: value for key, value in finish['snapshot'].items() if key != 'dump'}
        summary['snapshot'] = {**record, 'scale': run.scale or 1, **({'dump': run.dump} if run.dump else {})}
    return summary


def _report(
    runs: Sequence[_Run],
    comparison: Comparison | None,
    options: CompareOptions,
    head: dict[str, Any],
    extras: dict[str, Any],
) -> dict[str, Any]:
    """Observe's summary (& differences w/ max above 1) from the runs' end lines & the finished comparison."""
    expected = [run.end['expect'] for run in runs] if options.check_expect else []
    mismatches = sorted(
        (
            {'tick': miss['tick'], 'kind': 'expect', 'name': miss['name'], 'run': 'ab'[i],
             'a': miss['expected'], 'b': miss['actual'], 'at': miss['at']}
            for i, result in enumerate(expected) for miss in result['mismatches']
        ),
        key=_diff_sort_key,
    )
    summary: dict[str, Any] = {
        **head, 'runs': [_run_summary(run) for run in runs], 'finalState': runs[0].end['finalState'],
        'externalRequests': max(run.end['externalRequests'] for run in runs),
        'localStorage': [run.end['storage'] for run in runs],
    }
    if any(run.expect for run in runs):
        checked = {'checked': [result['checked'] for result in expected], 'mismatches': mismatches}
        summary['expect'] = checked if options.check_expect else {'skipped': True}
    result: dict[str, Any] = {'summary': summary, 'exitCode': 1 if mismatches else 0}
    if comparison is None:
        return result
    summary['ignored'] = list(options.ignore)
    summary |= {key: value for key, value in extras.items() if value}
    ended = comparison.end([run.end['storage'] for run in runs])
    summary['coverage'] = ended['coverage']
    all_found = sorted([*ended['found'], *mismatches], key=_diff_sort_key)
    found = all_found[: options.max_differences]
    if options.tie and options.tie.margin:
        tie = options.tie
        summary['snapshotTies'] = {
            'margin': tie.margin, 'neighbours': tie.neighbours, 'match': tie.match, 'tolerance': tie.tolerance,
            'count': len(ended['ties']), **ended['tieRecord'], 'capShare': tie.share, 'capRun': tie.run,
            'ticks': [item['tick'] for item in ended['ties']],
        }
    summary['firstDifference'] = found[0] if found else None
    summary['identical'] = not all_found
    result['exitCode'] = 1 if all_found else 0
    if options.max_differences > 1:
        ties = sorted(ended['ties'], key=_diff_sort_key)[: options.max_differences]
        result['differences'] = sorted(found + ties, key=_diff_sort_key)
        result['differingTicks'] = ended['differingTicks']
    return result


def _comparison_extras(
    options: CompareOptions, ignored_targets: Sequence[str], compare_tape: str | None
) -> dict[str, Any]:
    """The summary's comparison settings; empty ones are left out, as observe leaves them."""
    fill = (load_rename(options.rename) or {}).get('fill') or {}
    initial_only = [*options.ignore_initial, *fill.get('variables', ()), *fill.get('lists', ())]
    rename = options.rename
    rename_ref = str(Path(rename).resolve()) if isinstance(rename, (str, os.PathLike)) else rename
    return {
        'ignoredInitial': list(dict.fromkeys(initial_only)),
        'ignoredPattern': options.ignore_pattern, 'ignoredKind': ','.join(options.ignore_kinds),
        'ignoredTargets': list(ignored_targets), 'compareTape': compare_tape, 'shift': options.shift,
        'renameMap': rename_ref,
    }


def _start_options(
    run: RunOptions, rename: Mapping[str, Any] | None, ignored_targets: list[str], keep: bool
) -> list[dict[str, Any]]:
    """Each live run's TapeStartOptionsV1; only run b reads its sprites & sprite locals under the new names."""
    base = {
        'ignoreTargets': ignored_targets, 'locals': list(run.locals), 'sounds': list(run.sounds), 'keep': keep,
        **({'snapshot': run.snapshot, 'dumpTick': run.snapshot_dump} if run.snapshot else {}),
        **{key: value for key, value in (('refresh', run.refresh), ('jitter', run.jitter)) if value is not None},
    }
    if not rename:
        return [base, base]
    renamed = {'targets': rename.get('targets') or {}, 'variables': rename.get('variables') or {}}
    return [base, {**base, 'rename': renamed}]


def _storage_seed(tape: Mapping[str, Any], run: RunOptions) -> tuple[str | None, Mapping[str, Any] | None]:
    """A run's saved values at the start: its tape's, else run.local_storage, else none."""
    if tape.get('localStorage') is not None:
        return 'tape', tape['localStorage']
    if run.local_storage is not None:
        return 'flag', run.local_storage
    return None, None


def _check_exclusive_outputs(
    outputs: Sequence[Path], inputs: Sequence[str | os.PathLike[str] | None]
) -> None:
    for target in outputs:
        aliased = _aliases_input(target, inputs)
        if aliased is not None:
            raise FileExistsError(f'Output path {target} aliases input {aliased}')
        if os.path.lexists(target):
            raise FileExistsError(f'Output path already exists: {target}')


def compare_runs(
    runner: TapeRunner,
    archive: str | os.PathLike[str],
    tape: Tape | Mapping[str, Any] | str | os.PathLike[str],
    *,
    compare: str | os.PathLike[str] | None = None,
    compare_tape: Tape | Mapping[str, Any] | str | os.PathLike[str] | None = None,
    options: CompareOptions = CompareOptions(),
    run: RunOptions = RunOptions(),
    out: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Plays a tape on archive (& compare) live & compares the runs as both stream, like tools/observe.mjs.

    Returns {summary, exitCode, traces[, differences, differingTicks]}; w/ out, each run's trace streams to
    <out>.a.trace.jsonl (& .b.) & the result json is written exclusively to out.
    """
    comparing = compare is not None
    rename = load_rename(options.rename)
    _check_options(options, comparing, run.snapshot)
    _check_run(run, out)
    tape_a, tape_path = _tape_data(tape)
    tape_b, compare_path = _tape_data(compare_tape) if compare_tape is not None else (tape_a, tape_path)
    tapes = [tape_a, renamed_tape(tape_b, rename)] if comparing else [tape_a]
    archives = [Path(path).resolve() for path in (archive, compare) if path is not None]
    ignored_targets = [*run.ignore_targets, *((rename or {}).get('drop') or {}).get('targets', ())]
    keep = bool(comparing and options.tie and options.tie.margin and 'snapshot' not in options.ignore_kinds)
    starts = _start_options(run, rename, ignored_targets, keep)
    out_path = _output_path(out) if out is not None else None
    trace_paths = [_output_path(f'{out_path}.{name}.trace.jsonl') for name in 'ab'[: len(tapes)]] if out_path else []
    if out_path is not None:
        dump_paths = (
            [_output_path(f'{out_path}.{name}-{run.snapshot_dump}.png') for name in 'ab'[: len(tapes)]]
            if run.snapshot_dump is not None
            else []
        )
        rename_path = options.rename if isinstance(options.rename, (str, os.PathLike)) else None
        _check_exclusive_outputs(
            [out_path, *trace_paths, *dump_paths],
            [*archives, tape_path, compare_path, rename_path],
        )
    traces = [str(path) for path in trace_paths]
    seeds = [_storage_seed(data, run) for data in tapes]
    with ExitStack() as stack:
        sessions = [
            stack.enter_context(runner.open(path, local_storage=seed, scale=run.scale))
            for path, (_, seed) in zip(archives, seeds)
        ]
        if (run.refresh is not None or run.jitter is not None) and all(session.clock != 'tick' for session in sessions):
            raise CompareError('refresh and jitter need a display-rate archive')
        initials = [
            session.start(data, trace=traces[i] if traces else None, **starts[i])
            for i, (session, data) in enumerate(zip(sessions, tapes))
        ]
        comparison = None
        if comparing:
            lookup = _SessionLookup(sessions, options.shift)
            comparison = Comparison(*initials, options, sounds=run.sounds, tie_scale=run.scale or 1, lookup=lookup)
        _drive(runner, sessions, comparison, options.shift, tape_a['ticks'])
        ends = [session.finish() for session in sessions]
    runs = [
        _Run(
            str(path), session.sha256, end, data.get('expect') or {}, seed_from, run.scale,
            endpoint=end.get('endpoint') if type(end.get('endpoint')) is int else None,
        )
        for path, session, end, data, (seed_from, _) in zip(archives, sessions, ends, tapes, seeds)
    ]
    if run.snapshot_dump is not None and out_path is not None:
        _write_dumps(runs, out_path, run.snapshot_dump)
    head = {'tape': tape_path, 'ticks': tape_a['ticks'], 'identity': runner.identity}
    other_tape = compare_path if compare_tape is not None and compare_path != tape_path else None
    result = _report(runs, comparison, options, head, _comparison_extras(options, ignored_targets, other_tape))
    result['traces'] = traces
    if out_path is not None:
        # js number semantics, so node reads the file as observe wrote its out (NaN -> null, -0 -> 0)
        _write_exclusive_text(out_path, json.dumps(_js_plain(result)) + '\n')
    return result


def _drive(runner: TapeRunner, sessions: Sequence[Any], comparison: Comparison | None, shift: int, ticks: int) -> None:
    """Steps every live run in half-windows (run b to tick + shift), handing rows to the comparison after each.

    * the runner drops rows & kept canvases a window behind each advance, so half a window keeps lagging ticks held
    """
    if comparison is None:
        sessions[0].advance(until=ticks, collect=False)
        return
    step = max(1, runner.call('hello')['profileConfig']['windowTicks'] // 2)
    offsets, done, until = (0, shift), [False, False], 0
    while not all(done):
        until += step
        for i, session in enumerate(sessions):
            if done[i]:
                continue
            advanced = session.advance(until=until + offsets[i])
            done[i] = advanced['done']
            comparison.push(i, advanced['rows'], tick=advanced['tick'], done=advanced['done'])
        comparison.step()


def _write_dumps(runs: Sequence[_Run], out: Path, tick: int) -> None:
    """Writes each run's dumped canvas exclusively beside out as <out>.a-T.png (& .b-)."""
    written: list[Path] = []
    try:
        for name, record in zip('ab', runs):
            dump = (record.end['finish'].get('snapshot') or {}).get('dump')
            if not dump:
                raise CompareError(f'Tape ended before snapshot_dump tick {tick}')
            target = _output_path(f'{out}.{name}-{tick}.png')
            _write_exclusive_bytes(target, base64.b64decode(dump[dump.index(',') + 1 :]))
            written.append(target)
            record.dump = str(target)
    except BaseException:
        for created in written:
            created.unlink(missing_ok=True)
        raise


def compare_traces(
    trace_a: TraceFile | str | os.PathLike[str],
    trace_b: TraceFile | str | os.PathLike[str],
    options: CompareOptions = CompareOptions(),
    *,
    lookup: Lookup | None = None,
    batch: int = 512,
) -> dict[str, Any]:
    """Compares two finished runner traces as observe compares live runs, reading both files as streams.

    Supports v2 traces & labeled offline comparisons for v1 traces (exact replay refuses v1). W/o a lookup,
    render & picture differences name no layer & tie candidates find no canvases.
    """
    left = trace_a if isinstance(trace_a, TraceFile) else TraceFile(trace_a)
    right = trace_b if isinstance(trace_b, TraceFile) else TraceFile(trace_b)
    if left.end is None or right.end is None:
        raise CompareError('Comparing traces needs finished traces (an end line)')
    header = left.header
    _check_options(options, True, header['options'].get('snapshot') or 0)
    sounds, scale = header['options'].get('sounds') or (), header.get('scale') or 1
    comparison = Comparison(left.initial, right.initial, options, sounds=sounds, tie_scale=scale, lookup=lookup)
    left_stop, right_stop = left.realized_stop_tick, right.realized_stop_tick
    rows_b = right.rows()
    b_last, b_done = 0, False
    for chunk in batched(left.rows(), batch):
        comparison.push(0, chunk)
        target_end = chunk[-1]['t'] + options.shift
        while not b_done and b_last <= target_end:
            row = next(rows_b, None)
            if row is None:
                b_done = True
                comparison.push(1, [], tick=right_stop, done=True)
            else:
                b_last = row['t']
                comparison.push(1, [row], tick=b_last)
        comparison.step()
        if comparison.stopped and not sounds:
            break
    if not comparison.stopped or sounds:
        comparison.push(0, [], tick=left_stop, done=True)
        comparison.step()
        if not b_done:
            for chunk in batched(rows_b, batch):
                comparison.push(1, chunk)
                comparison.step()
                if comparison.stopped and not sounds:
                    break
        comparison.push(1, [], tick=right_stop, done=True)
        comparison.step()
    runs = [_trace_run(trace) for trace in (left, right)]
    versions = [left.version, right.version]
    legacy = any(version == 1 for version in versions)
    head: dict[str, Any] = {
        'tape': None,
        'ticks': header['tape']['ticks'],
        'identity': left.identity if left.identity is not None else {'profile': header.get('profile')},
        'traceVersions': versions,
        'comparisonMode': 'legacy-v1-offline' if legacy else 'offline',
    }
    if legacy:
        head['legacyTrace'] = True
        head['warnings'] = [
            'Offline comparison includes legacy v1 trace(s) without v2 runtime identity or realized stop metadata; '
            'exact replay is unsupported'
        ]
    extras = _comparison_extras(options, header['options'].get('ignoreTargets') or (), None)
    return _report(runs, comparison, options, head, extras)


def _trace_run(trace: TraceFile) -> _Run:
    header, tape = trace.header, trace.header['tape']
    seed = 'tape' if tape.get('localStorage') is not None else None
    seed = seed or ('flag' if header.get('localStorage') is not None else None)
    archive = header['archive']
    expect = tape.get('expect') or {}
    return _Run(
        archive['path'], archive['sha256'], trace.end or {}, expect, seed, header.get('scale'),
        trace_version=trace.version, identity=trace.identity, endpoint=trace.endpoint,
    )
