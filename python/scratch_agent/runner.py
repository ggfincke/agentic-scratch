# python/scratch_agent/runner.py
# stdlib client for the toolkit tape runner: deterministic runs, replay, interactive drive-observe & trace reading

from __future__ import annotations

import codecs
import hashlib
import json
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Self, TypedDict

RUNNER_SCRIPT = 'scripts/python/runner.ts'
NUL = '\u0000'
STOP_OPS = frozenset({'==', '!=', '<', '<=', '>', '>='})
RESOURCE_PROFILES = frozenset({'standard', 'large-project', 'compact-media'})
TRACE_VERSIONS = frozenset({1, 2})
CURRENT_TRACE_VERSION = 2
# * a control line holds at most this many utf-8 bytes before its newline, both ways (scripts/python/runner-wire.ts);
#   a longer message travels as <spool>/<sha256> & its line carries {id, ref: {sha256, bytes}}
MAX_CONTROL_LINE_BYTES = 16 * 1024
MAX_SPOOL_BYTES = 256 * 1024 * 1024
MAX_TRACE_LINE_BYTES = MAX_SPOOL_BYTES
STDERR_CHUNK_BYTES = 64 * 1024
_DIGEST = re.compile(r'[0-9a-f]{64}')
# a queued stdout line that passed the cap (a real line always ends in a newline)
_OVERFLOW = b''

type Scalar = int | float | str | bool
type StopCondition = tuple[str, str, int | float | str]


class RunnerError(Exception):
    """A refusal or failure the tape runner reported, by code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f'{code}: {message}')
        self.code = code
        self.message = message


class AdvanceResult(TypedDict):
    tick: int
    done: bool
    # the stop condition that ended the advance early, if any
    stopped: dict[str, Any] | None
    rows: list[dict[str, Any]]
    rowCount: int


# exact json: -0, NaN & the infinities travel as NUL-led tagged strings (packages/runner tape.ts exactJson)
def encode_exact(value: Any) -> Any:
    """Tags numbers plain json would lose & escapes strings that already start w/ NUL."""
    if isinstance(value, float) and (not math.isfinite(value) or (value == 0 and math.copysign(1, value) < 0)):
        if math.isnan(value):
            return NUL + '#NaN'
        if math.isinf(value):
            return NUL + ('#Infinity' if value > 0 else '#-Infinity')
        return NUL + '#-0'
    if isinstance(value, str):
        return NUL + value if value.startswith(NUL) else value
    if isinstance(value, Mapping):
        return {str(key): encode_exact(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [encode_exact(item) for item in value]
    return value


def decode_exact(value: Any) -> Any:
    """Restores the tagged numbers & escaped strings encode_exact wrote."""
    if isinstance(value, str):
        if not value.startswith(NUL):
            return value
        if value[1:2] == '#':
            return -0.0 if value == NUL + '#-0' else float(value[2:])
        return value[1:]
    if isinstance(value, dict):
        return {key: decode_exact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [decode_exact(item) for item in value]
    return value


def dumps_exact(value: Any) -> str:
    return json.dumps(encode_exact(value), allow_nan=False, separators=(',', ':'))


def loads_exact(text: str) -> Any:
    return decode_exact(json.loads(text))


@dataclass
class Tape:
    """A schema v1 input tape: key holds, stage-variable sets & pad events by 60 hz tape tick from 1."""

    ticks: int
    inputs: list[dict[str, Any]] = field(default_factory=list)
    local_storage: dict[str, Any] | None = None
    expect: dict[str, dict[str, int | float | str]] = field(default_factory=dict)

    @classmethod
    def from_json(cls, data: Mapping[str, Any]) -> Tape:
        if data.get('schemaVersion') != 1:
            raise ValueError('Tape needs schemaVersion 1')
        return cls(
            ticks=int(data['ticks']),
            inputs=[dict(entry) for entry in data.get('inputs', [])],
            local_storage=data.get('localStorage'),
            expect={str(tick): dict(names) for tick, names in data.get('expect', {}).items()},
        )

    @classmethod
    def load(cls, path: str | os.PathLike[str]) -> Tape:
        return cls.from_json(json.loads(Path(path).read_text(encoding='utf-8')))

    def hold(self, key: str, start: int, end: int) -> Self:
        """Presses key at tick start & releases it at tick end."""
        self.inputs.append({'key': key, 'from': start, 'to': end})
        return self

    def set(self, tick: int, **values: Scalar) -> Self:
        self.inputs.append({'tick': tick, 'set': values})
        return self

    def pad(
        self,
        tick: int,
        buttons: Mapping[int, bool | float] | None = None,
        axes: Mapping[int, float] | None = None,
    ) -> Self:
        """Changes the stub pad from tick on; buttons & axes are numbered from 1."""
        state = {
            'buttons': {str(index): value for index, value in (buttons or {}).items()},
            'axes': {str(index): value for index, value in (axes or {}).items()},
        }
        self.inputs.append({'tick': tick, 'pad': state})
        return self

    def expect_at(self, tick: int, **values: int | float | str) -> Self:
        self.expect.setdefault(str(tick), {}).update(values)
        return self

    def to_json(self) -> dict[str, Any]:
        data: dict[str, Any] = {'schemaVersion': 1, 'ticks': self.ticks, 'inputs': self.inputs}
        if self.local_storage is not None:
            data['localStorage'] = self.local_storage
        if self.expect:
            data['expect'] = self.expect
        return data

    def save(self, path: str | os.PathLike[str]) -> None:
        """Writes the tape exclusively (refusing to overwrite an existing file or symlink)."""
        target = _output_path(path)
        _write_exclusive_text(target, json.dumps(self.to_json(), indent=2) + '\n')


def _output_path(path: str | os.PathLike[str]) -> Path:
    raw = Path(os.path.abspath(os.fspath(path)))
    return raw if raw.parent == raw else raw.parent.resolve() / raw.name


def _write_exclusive_bytes(path: Path, data: bytes) -> None:
    with path.open('xb') as file:
        try:
            file.write(data)
        except BaseException:
            path.unlink(missing_ok=True)
            raise


def _write_exclusive_text(path: Path, text: str) -> None:
    _write_exclusive_bytes(path, text.encode('utf-8'))


def _aliases_input(output: Path, inputs: Iterable[str | os.PathLike[str] | None]) -> Path | None:
    output_resolved = output.resolve()
    for item in inputs:
        if item is None:
            continue
        candidate = _output_path(item)
        if os.path.lexists(output) and os.path.lexists(candidate):
            try:
                if os.path.samefile(output, candidate):
                    return candidate
            except OSError:
                pass
        if output_resolved == candidate.resolve():
            return candidate
    return None


def _require_exclusive_output(
    path: str | os.PathLike[str],
    inputs: Iterable[str | os.PathLike[str] | None] = (),
) -> Path:
    target = _output_path(path)
    aliased = _aliases_input(target, inputs)
    if aliased is not None:
        raise RunnerError('output_exists', f'Output path {target} aliases input {aliased}')
    if os.path.lexists(target):
        raise RunnerError('output_exists', f'Output path already exists: {target}')
    return target


def _tape_json(tape: Tape | Mapping[str, Any] | str | os.PathLike[str]) -> dict[str, Any]:
    if isinstance(tape, Tape):
        return tape.to_json()
    if isinstance(tape, Mapping):
        return dict(tape)
    return Tape.load(tape).to_json()


def _tape_path(tape: Tape | Mapping[str, Any] | str | os.PathLike[str] | None) -> Path | None:
    if tape is None or isinstance(tape, (Tape, Mapping)):
        return None
    return _output_path(tape)


def _stop_when(conditions: Sequence[StopCondition] | None) -> list[dict[str, Any]] | None:
    if conditions is None:
        return None
    parsed = []
    for name, op, value in conditions:
        if op not in STOP_OPS:
            raise ValueError(f'Stop op {op!r} is not one of {sorted(STOP_OPS)}')
        parsed.append({'name': name, 'op': op, 'value': value})
    return parsed


def _read_exact(file: Any, size: int) -> bytes:
    chunks: list[bytes] = []
    remaining = size
    while remaining > 0:
        chunk = file.read(remaining)
        if not chunk:
            raise ValueError('Trace file shrank while reading its final line')
        chunks.append(chunk)
        remaining -= len(chunk)
    return b''.join(chunks)


def _last_line(path: Path) -> str:
    """Finds the final non-empty line in bytes (honoring short reads & line cap) & decodes utf-8 once."""
    with path.open('rb') as file:
        file.seek(0, os.SEEK_END)
        end = file.tell()
        parts: list[bytes] = []
        retained = 0
        saw_content = False
        while end > 0:
            size = min(1 << 20, end)
            end -= size
            file.seek(end)
            chunk = _read_exact(file, size)
            if not saw_content:
                chunk = chunk.rstrip(b'\r\n')
                if not chunk:
                    continue
                saw_content = True
            at = chunk.rfind(b'\n')
            piece = chunk[at + 1 :] if at >= 0 else chunk
            retained += len(piece)
            if retained > MAX_TRACE_LINE_BYTES:
                raise ValueError(f'{path} final line exceeds {MAX_TRACE_LINE_BYTES} bytes')
            parts.append(piece)
            if at >= 0:
                break
        raw = b''.join(reversed(parts))
        if raw.endswith(b'\r'):
            raw = raw[:-1]
        return raw.decode('utf-8')


class TraceFile:
    """A streamed v1 or v2 trace (header line, row lines, end line); rows are read lazily."""

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)
        with self.path.open('rb') as file:
            first = file.readline(MAX_TRACE_LINE_BYTES + 1)
        if len(first) > MAX_TRACE_LINE_BYTES:
            raise ValueError(f'{self.path} header exceeds {MAX_TRACE_LINE_BYTES} bytes')
        if not first:
            raise ValueError(f'{self.path} is empty')
        self.header: dict[str, Any] = loads_exact(first.decode('utf-8'))
        if not isinstance(self.header, dict) or self.header.get('kind') != 'header':
            raise ValueError(f'{self.path} does not start w/ a trace header')
        version = self.header.get('version')
        if type(version) is not int or version not in TRACE_VERSIONS:
            raise ValueError(f'{self.path} has unsupported trace version {version!r} (expected 1 or 2)')
        self.version: int = version
        if version == 2 and not isinstance(self.header.get('identity'), dict):
            raise ValueError(f'{self.path} is trace version 2 but lacks an identity object in its header')
        last_text = _last_line(self.path)
        last = loads_exact(last_text) if last_text else None
        # an unfinished run (interrupted or still writing) has no end line
        self.end: dict[str, Any] | None = last if isinstance(last, dict) and last.get('kind') == 'end' else None
        if self.version == 2 and self.end is not None and (self.endpoint is None or self.endpoint < 0):
            raise ValueError(f'{self.path} is trace version 2 but its end record lacks a non-negative integer endpoint')

    @property
    def initial(self) -> dict[str, Any]:
        return self.header['initial']

    @property
    def identity(self) -> dict[str, Any] | None:
        value = self.header.get('identity')
        return value if isinstance(value, dict) else None

    @property
    def endpoint(self) -> int | None:
        if self.end is None:
            return None
        value = self.end.get('endpoint')
        return value if type(value) is int else None

    @property
    def realized_stop_tick(self) -> int | None:
        if self.endpoint is not None:
            return self.endpoint
        if self.end is not None and type(self.end.get('lastTick')) is int:
            return self.end['lastTick']
        return None

    def rows(self) -> Iterator[dict[str, Any]]:
        count, last_tick = 0, 0
        with self.path.open('rb') as file:
            file.readline(MAX_TRACE_LINE_BYTES + 1)
            while line := file.readline(MAX_TRACE_LINE_BYTES + 1):
                if len(line) > MAX_TRACE_LINE_BYTES:
                    raise ValueError(f'{self.path} has an oversized trace line')
                row = loads_exact(line.decode('utf-8'))
                if not isinstance(row, dict):
                    raise ValueError(f'{self.path} has a malformed trace row')
                if 'kind' in row:
                    if row.get('kind') != 'end' or self.end is None or file.read(1):
                        raise ValueError(f'{self.path} has an unexpected trace record')
                    if (type(row.get('rows')) is not int or row['rows'] != count
                            or type(row.get('lastTick')) is not int or row['lastTick'] != last_tick
                            or self.end.get('rows') != count or self.end.get('lastTick') != last_tick
                            or self.endpoint != row.get('endpoint')):
                        raise ValueError(f'{self.path} has inconsistent trace coverage')
                    return
                if type(row.get('t')) is not int or row['t'] < last_tick:
                    raise ValueError(f'{self.path} has a malformed trace tick')
                last_tick = row['t']
                count += 1
                yield row
        if self.end is not None:
            raise ValueError(f'{self.path} lost its end record')

    def states(self) -> Iterator[tuple[dict[str, Any], dict[str, Any]]]:
        """Each row w/ the full scalar state folded through it (one shared dict, copy to keep)."""
        state = dict(self.initial['vars'])
        for row in self.rows():
            state.update(row.get('v', {}))
            yield row, state

    def final_state(self) -> dict[str, Any]:
        state = dict(self.initial['vars'])
        for row in self.rows():
            state.update(row.get('v', {}))
        return state


def read_trace(path: str | os.PathLike[str]) -> TraceFile:
    return TraceFile(path)


def _state_difference(tick: int, left: Mapping[str, Any], right: Mapping[str, Any], kind: str) -> dict[str, Any] | None:
    for name in sorted(set(left) | set(right)):
        if (name in left) != (name in right) or dumps_exact(left.get(name)) != dumps_exact(right.get(name)):
            return {'tick': tick, 'kind': kind, 'name': name, 'a': left.get(name), 'b': right.get(name)}
    return None


_ROW_KINDS = {'r': 'render', 'p': 'picture', 's': 'snapshot'}


def _label_offline_diff(diff: dict[str, Any], left: TraceFile, right: TraceFile) -> dict[str, Any]:
    if left.version == 1 or right.version == 1:
        return {**diff, 'legacyTrace': True, 'traceVersions': [left.version, right.version]}
    return diff


def first_difference(left: TraceFile, right: TraceFile, *, shift: int = 0) -> dict[str, Any] | None:
    """Streams two traces in lockstep, failing on empty overlap or unmatched gaps/tails outside shift edges."""
    if type(shift) is not int or shift < 0:
        raise ValueError('shift must be a non-negative integer')
    if left.end is None or right.end is None:
        raise ValueError('Comparing traces needs finished traces')
    a_vars, a_lists = dict(left.initial['vars']), dict(left.initial['lists'])
    b_vars, b_lists = dict(right.initial['vars']), dict(right.initial['lists'])
    found = _state_difference(0, a_vars, b_vars, 'variable') or _state_difference(0, a_lists, b_lists, 'list')
    if found:
        return _label_offline_diff(found, left, right)
    b_rows = right.rows()
    pending = next(b_rows, None)
    b_last, b_stop = 0, right.realized_stop_tick
    compared, a_frames, b_frames = 0, 0, 0
    for row in left.rows():
        a_vars.update(row.get('v', {}))
        a_lists.update(row.get('l', {}))
        if 'm' in row:
            continue
        a_frames += 1
        tick, target = row['t'], row['t'] + shift
        while pending is not None and pending['t'] < target:
            b_vars.update(pending.get('v', {}))
            b_lists.update(pending.get('l', {}))
            b_last = pending['t']
            if 'm' not in pending:
                b_frames += 1
                if pending['t'] > shift:
                    gap = {
                        'tick': pending['t'] - shift, 'kind': 'alignment', 'reason': 'unmatched_gap',
                        'side': 'b', 'bTick': pending['t'], 'name': None, 'a': None, 'b': pending['t'],
                    }
                    return _label_offline_diff(gap, left, right)
            pending = next(b_rows, None)
        partner = None
        while pending is not None and pending['t'] == target:
            b_vars.update(pending.get('v', {}))
            b_lists.update(pending.get('l', {}))
            b_last = pending['t']
            if 'm' not in pending:
                b_frames += 1
                partner = pending
            pending = next(b_rows, None)
        if partner is None:
            if pending is not None:
                gap = {
                    'tick': tick, 'kind': 'alignment', 'reason': 'unmatched_gap',
                    'side': 'a', 'bTick': target, 'name': None, 'a': tick, 'b': None,
                }
                return _label_offline_diff(gap, left, right)
            b_end = max(b_last, b_stop) if b_stop is not None else b_last
            if shift > 0 and tick <= b_end < target:
                continue
            tail = {
                'tick': tick, 'kind': 'alignment', 'reason': 'unmatched_tail',
                'side': 'a', 'bTick': target, 'name': None, 'a': tick, 'b': None,
            }
            return _label_offline_diff(tail, left, right)
        compared += 1
        found = _state_difference(tick, a_vars, b_vars, 'variable') or _state_difference(tick, a_lists, b_lists, 'list')
        if found:
            return _label_offline_diff(found, left, right)
        for key, kind in _ROW_KINDS.items():
            if (key in row or key in partner) and row.get(key) != partner.get(key):
                diff = {'tick': tick, 'kind': kind, 'name': None, 'a': row.get(key), 'b': partner.get(key)}
                return _label_offline_diff(diff, left, right)
    while pending is not None:
        if 'm' not in pending:
            b_frames += 1
            if pending['t'] > shift:
                tail = {
                    'tick': pending['t'] - shift, 'kind': 'alignment', 'reason': 'unmatched_tail',
                    'side': 'b', 'bTick': pending['t'], 'name': None, 'a': None, 'b': pending['t'],
                }
                return _label_offline_diff(tail, left, right)
        pending = next(b_rows, None)
    if compared == 0:
        empty = {'tick': None, 'kind': 'coverage', 'reason': 'empty_overlap', 'name': None, 'a': a_frames, 'b': b_frames}
        return _label_offline_diff(empty, left, right)
    return None


def _default_node() -> str:
    node = os.environ.get('SCRATCH_AGENT_NODE') or shutil.which('node')
    if not node:
        raise RunnerError('no_node', 'No node on PATH; set SCRATCH_AGENT_NODE')
    return node


class TapeRunner:
    """One runner process (one headless chromium); sessions are browser contexts w/ their own storage.

    Without a profile module the runner uses the toolkit's Scratch profile: an archive w/o a TurboWarp
    settings comment runs at 480x360 & 30 fps, w/ the default keys & pad and no extensions or storage.
    """

    def __init__(
        self,
        toolkit: str | os.PathLike[str],
        profile: str | os.PathLike[str] | None = None,
        *,
        node: str | None = None,
        channel: str | None = None,
        headed: bool = False,
        timeout: float | None = None,
        log: Callable[[str], None] | None = None,
        resource_profile: str | None = None,
    ) -> None:
        if timeout is not None and (isinstance(timeout, bool) or not math.isfinite(timeout) or timeout <= 0):
            raise ValueError('timeout must be a positive finite number')
        if resource_profile is not None and resource_profile not in RESOURCE_PROFILES:
            raise ValueError(f'Unknown resource_profile {resource_profile!r}; expected one of {sorted(RESOURCE_PROFILES)}')
        self.toolkit = Path(toolkit).resolve()
        self.profile = Path(profile).resolve() if profile is not None else None
        self.resource_profile: str | None = resource_profile
        self.timeout = timeout
        self._log = log or (lambda line: print(line, file=sys.stderr))
        self._lock = threading.Lock()
        self._next_id = 1
        self._terminal: RunnerError | None = None
        self._closed = False
        self._lines: queue.Queue[bytes | None] = queue.Queue()
        node = node or _default_node()
        # private (0700) & removed on close; both sides write messages over the line cap here
        self._spool = Path(tempfile.mkdtemp(prefix='scratch-agent-runner-'))
        command = [node, '--import', 'tsx', RUNNER_SCRIPT, '--spool', str(self._spool)]
        if self.profile is not None:
            command += ['--profile', str(self.profile)]
        if resource_profile is not None:
            command += ['--resource-profile', resource_profile]
        if channel:
            command += ['--channel', channel]
        if headed:
            command.append('--headed')
        try:
            self._process = subprocess.Popen(
                command,
                cwd=self.toolkit,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
        except BaseException:
            shutil.rmtree(self._spool, ignore_errors=True)
            raise
        self._readers = (
            threading.Thread(target=self._read_stdout, daemon=True),
            threading.Thread(target=self._drain_stderr, daemon=True),
        )
        for reader in self._readers:
            reader.start()
        try:
            self.identity: dict[str, Any] = self._receive(None, startup=True)
        except BaseException:
            self.close()
            raise

    def _read_stdout(self) -> None:
        """Queues each stdout line; one over the cap is dropped to its newline & queued as _OVERFLOW."""
        stdout = self._process.stdout
        assert stdout
        limit = MAX_CONTROL_LINE_BYTES + 1
        while line := stdout.readline(limit):
            if len(line) == limit and not line.endswith(b'\n'):
                while (rest := stdout.readline(limit)) and not rest.endswith(b'\n'):
                    pass
                line = _OVERFLOW
            self._lines.put(line)
        self._lines.put(None)

    def _drain_stderr(self) -> None:
        stderr = self._process.stderr
        assert stderr
        # incremental decoder keeps multibyte utf-8 sequences intact across STDERR_CHUNK_BYTES reads
        decoder = codecs.getincrementaldecoder('utf-8')('replace')
        while chunk := stderr.readline(STDERR_CHUNK_BYTES):
            text = decoder.decode(chunk, final=False)
            if text:
                self._log(text.rstrip('\n'))
        tail = decoder.decode(b'', final=True)
        if tail:
            self._log(tail.rstrip('\n'))

    def _spill(self, data: bytes) -> dict[str, Any]:
        """Writes a message under its digest (exclusive temp file, then rename) & returns its ref."""
        if len(data) > MAX_SPOOL_BYTES:
            raise RunnerError('too_large', f'A message is at most {MAX_SPOOL_BYTES} bytes; this one is {len(data)}')
        digest = hashlib.sha256(data).hexdigest()
        path = self._spool / digest
        fd, tmp_name = tempfile.mkstemp(prefix=f'{digest}.', suffix='.tmp', dir=self._spool)
        temporary = Path(tmp_name)
        try:
            with os.fdopen(fd, 'wb') as file:
                file.write(data)
            os.replace(temporary, path)
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        return {'sha256': digest, 'bytes': len(data)}

    def _take(self, ref: Any) -> str:
        """Reads the message a ref names, checks its size & digest, then removes it."""
        if not (
            isinstance(ref, dict)
            and isinstance(ref.get('sha256'), str)
            and _DIGEST.fullmatch(ref['sha256'])
            and type(ref.get('bytes')) is int
            and 0 <= ref['bytes'] <= MAX_SPOOL_BYTES
        ):
            raise RunnerError('bad_ref', f'A ref is {{sha256: 64 hex, bytes: 0..{MAX_SPOOL_BYTES}}}')
        path = self._spool / ref['sha256']
        try:
            with path.open('rb') as file:
                data = file.read(ref['bytes'] + 1)
        except OSError as error:
            raise RunnerError('bad_ref', f'No spooled message {ref["sha256"]}: {error}') from None
        finally:
            path.unlink(missing_ok=True)
        if len(data) != ref['bytes'] or hashlib.sha256(data).hexdigest() != ref['sha256']:
            raise RunnerError('bad_ref', f'Spooled message {ref["sha256"]} does not match its size & digest')
        try:
            return data.decode('utf-8')
        except UnicodeDecodeError as error:
            raise RunnerError('protocol', f'Spooled message {ref["sha256"]} is not valid utf-8: {error}') from None

    def _terminate(self, error: RunnerError) -> None:
        """Marks the runner terminal & kills the process immediately so no stale reply reaches later calls."""
        if self._terminal is None:
            self._terminal = error
        self._closed = True
        process = self._process
        try:
            if process.stdin and not process.stdin.closed:
                process.stdin.close()
        except OSError:
            pass
        if process.poll() is None:
            try:
                process.kill()
                process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        self._release_transport()

    def _release_transport(self) -> None:
        for reader in self._readers:
            if reader is not threading.current_thread():
                reader.join(timeout=1)
        for stream in (self._process.stdin, self._process.stdout, self._process.stderr):
            if stream is not None and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    pass
        shutil.rmtree(self._spool, ignore_errors=True)

    def _parse_reply(self, line: bytes) -> dict[str, Any]:
        try:
            reply = loads_exact(line.decode('utf-8'))
        except (UnicodeDecodeError, ValueError) as exc:
            error = RunnerError('protocol', f'Malformed runner reply: {exc}')
            self._terminate(error)
            raise error from None
        if not isinstance(reply, dict):
            error = RunnerError('protocol', 'Runner reply must be a JSON object')
            self._terminate(error)
            raise error
        if 'ref' in reply:
            try:
                body = loads_exact(self._take(reply['ref']))
            except ValueError as exc:
                error = RunnerError('protocol', f'Malformed spooled reply: {exc}')
                self._terminate(error)
                raise error from None
            if not isinstance(body, dict) or body.get('id') != reply.get('id'):
                error = RunnerError('protocol', "A spooled reply does not repeat its line's id")
                self._terminate(error)
                raise error
            reply = body
        return reply

    def _receive(self, request_id: int | None, *, startup: bool = False) -> Any:
        timeout = 300.0 if startup and self.timeout is None else self.timeout
        deadline = None if timeout is None else time.monotonic() + timeout
        while True:
            remaining = None if deadline is None else deadline - time.monotonic()
            if remaining is not None and remaining <= 0:
                error = RunnerError('timeout', f'No runner reply within {timeout} s')
                self._terminate(error)
                raise error
            try:
                line = self._lines.get(timeout=remaining)
            except queue.Empty:
                error = RunnerError('timeout', f'No runner reply within {timeout} s')
                self._terminate(error)
                raise error from None
            if line is None:
                code = self._process.poll()
                error = RunnerError('runner_exited', f'The runner process exited (code {code})')
                self._terminate(error)
                raise error
            if line == _OVERFLOW:
                error = RunnerError('protocol', f'A runner line passed {MAX_CONTROL_LINE_BYTES} bytes')
                self._terminate(error)
                raise error
            reply = self._parse_reply(line)
            if reply.get('id') != request_id:
                if reply.get('id') is None and not reply.get('ok', True):
                    err = reply.get('error') or {}
                    error = RunnerError(str(err.get('code', 'failed')), str(err.get('message', 'Runner error')))
                    self._terminate(error)
                    raise error
                error = RunnerError('protocol', f'Unexpected reply id {reply.get("id")!r} for request {request_id!r}')
                self._terminate(error)
                raise error
            if not reply.get('ok'):
                err = reply.get('error') or {}
                raise RunnerError(str(err.get('code', 'failed')), str(err.get('message', 'Runner error')))
            return reply.get('result')

    def call(self, op: str, **params: Any) -> Any:
        """Sends one request & waits for its reply; one call at a time. Terminal after timeout."""
        with self._lock:
            if self._terminal is not None:
                raise RunnerError(
                    'runner_terminated',
                    f'Runner is terminal after {self._terminal.code}: {self._terminal.message}',
                )
            if self._closed:
                raise RunnerError('runner_closed', 'The runner has been closed')
            if self._process.poll() is not None:
                raise RunnerError('runner_exited', 'The runner process has exited')
            request_id = self._next_id
            self._next_id += 1
            payload = {key: value for key, value in params.items() if value is not None}
            data = dumps_exact({'id': request_id, 'op': op, **payload}).encode('utf-8')
            if len(data) > MAX_CONTROL_LINE_BYTES:
                data = dumps_exact({'id': request_id, 'op': op, 'ref': self._spill(data)}).encode('utf-8')
            assert self._process.stdin
            try:
                self._process.stdin.write(data + b'\n')
                self._process.stdin.flush()
            except OSError as exc:
                error = RunnerError('runner_exited', f'Failed writing to runner: {exc}')
                self._terminate(error)
                raise error from None
            return self._receive(request_id)

    def open(
        self,
        archive: str | os.PathLike[str],
        *,
        local_storage: Mapping[str, Any] | None = None,
        scale: float | None = None,
        allow_nondeterministic: bool = False,
    ) -> TapeSession:
        archive_path = Path(archive).resolve()
        info = self.call(
            'open',
            archive=str(archive_path),
            localStorage=dict(local_storage) if local_storage is not None else None,
            scale=scale,
            allowNondeterministic=allow_nondeterministic or None,
        )
        return TapeSession(self, info, archive_path=archive_path)

    def run(
        self,
        archive: str | os.PathLike[str],
        tape: Tape | Mapping[str, Any] | str | os.PathLike[str],
        out: str | os.PathLike[str] | None = None,
        *,
        local_storage: Mapping[str, Any] | None = None,
        scale: float | None = None,
        allow_nondeterministic: bool = False,
        **options: Any,
    ) -> dict[str, Any]:
        """Runs a whole tape on a fresh session, streaming its trace to out; options are TapeStartOptionsV1 keys."""
        archive_path = Path(archive).resolve()
        out_path = _require_exclusive_output(out, (archive_path, _tape_path(tape))) if out is not None else None
        return self.call(
            'run',
            archive=str(archive_path),
            tape=_tape_json(tape),
            out=str(out_path) if out_path is not None else None,
            localStorage=dict(local_storage) if local_storage is not None else None,
            scale=scale,
            allowNondeterministic=allow_nondeterministic or None,
            options=options or None,
        )

    def replay(
        self,
        trace: str | os.PathLike[str],
        *,
        archive: str | os.PathLike[str] | None = None,
        out: str | os.PathLike[str] | None = None,
        compare_archive: bool = False,
        full: bool = False,
        allow_nondeterministic: bool = False,
    ) -> dict[str, Any]:
        """Reruns a v2 trace's effective tape & reports the first row that differs (refuses exact v1 replay)."""
        trace_path = Path(trace).resolve()
        archive_path = Path(archive).resolve() if archive is not None else None
        out_path = _require_exclusive_output(out, (trace_path, archive_path)) if out is not None else None
        try:
            trace_file = TraceFile(trace_path)
        except (OSError, UnicodeDecodeError, ValueError) as exc:
            raise RunnerError('bad_trace', str(exc)) from None
        if trace_file.version == 1:
            raise RunnerError(
                'trace_version',
                'Exact replay requires trace version 2; version 1 traces support inspection and labeled offline '
                'comparisons only',
            )
        if trace_file.end is None:
            raise RunnerError('unfinished_trace', f'Trace {trace_path} has no end line; its run did not finish')
        return self.call(
            'replay',
            trace=str(trace_path),
            archive=str(archive_path) if archive_path is not None else None,
            out=str(out_path) if out_path is not None else None,
            compareArchive=compare_archive or None,
            full=full or None,
            allowNondeterministic=allow_nondeterministic or None,
        )

    def close(self) -> None:
        """Asks the runner to shut down, then waits up to 20 s before killing it."""
        self._closed = True
        if self._terminal is not None:
            return
        process = self._process
        if process.poll() is None:
            try:
                if process.stdin and not process.stdin.closed:
                    process.stdin.write((dumps_exact({'id': 0, 'op': 'shutdown'}) + '\n').encode('utf-8'))
                    process.stdin.flush()
                    process.stdin.close()
            except OSError:
                pass
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        self._release_transport()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


class TapeSession:
    """One archive in its own browser context, driven live; every input lands on a tape tick so it replays."""

    def __init__(self, runner: TapeRunner, info: Mapping[str, Any], *, archive_path: Path | None = None) -> None:
        self.runner = runner
        self.archive_path = archive_path
        self.id: str = info['session']
        self.clock: str = info['clock']
        self.settings: dict[str, Any] = info['settings']
        self.sha256: str = info['sha256']
        self.refusals: list[str] = info['refusals']

    def _call(self, op: str, **params: Any) -> Any:
        return self.runner.call(op, session=self.id, **params)

    def start(
        self,
        tape: Tape | Mapping[str, Any] | str | os.PathLike[str] | None = None,
        *,
        ticks: int | None = None,
        trace: str | os.PathLike[str] | None = None,
        **options: Any,
    ) -> dict[str, Any]:
        """Greens the flag under a tape (or an empty one of ticks), optionally streaming the trace to a file."""
        tape_source = _tape_path(tape)
        if tape is None:
            if ticks is None:
                raise ValueError('start needs a tape or ticks')
            tape = Tape(ticks)
        trace_path = _require_exclusive_output(trace, (self.archive_path, tape_source)) if trace is not None else None
        return self._call(
            'start',
            tape=_tape_json(tape),
            trace=str(trace_path) if trace_path is not None else None,
            options=options or None,
        )['initial']

    def inject(self, events: Sequence[Mapping[str, Any]], tick: int | None = None) -> int:
        """Adds raw events to a tick not yet applied (the next by default) & returns that tick."""
        return self._call('inject', events=[dict(event) for event in events], tick=tick)['tick']

    def press(self, key: str, tick: int | None = None) -> int:
        return self.inject([{'key': key, 'down': True}], tick)

    def release(self, key: str, tick: int | None = None) -> int:
        return self.inject([{'key': key, 'down': False}], tick)

    def hold(self, key: str, ticks: int, tick: int | None = None) -> tuple[int, int]:
        """Atomically presses key at the next (or given) tick & releases it ticks later."""
        if type(ticks) is not int or ticks < 1:
            raise ValueError('A hold lasts at least one tick')
        if tick is not None and (type(tick) is not int or tick < 1):
            raise ValueError('tick must be a positive integer')
        result = self._call('hold', key=key, ticks=ticks, tick=tick)
        if isinstance(result, Mapping):
            if 'from' in result and 'to' in result:
                return int(result['from']), int(result['to'])
            if 'start' in result and 'end' in result:
                return int(result['start']), int(result['end'])
            if 'tick' in result:
                start = int(result['tick'])
                end = result.get('releaseTick', result.get('end', result.get('to', start + ticks)))
                return start, int(end)
        if isinstance(result, list) and len(result) == 2:
            return int(result[0]), int(result[1])
        raise RunnerError('protocol', f'Unexpected hold reply: {result!r}')

    def set(self, tick: int | None = None, **values: Scalar) -> int:
        """Writes stage scalars before the next (or given) tick runs."""
        return self.inject([{'set': values}], tick)

    def pad(
        self,
        buttons: Mapping[int, bool | float] | None = None,
        axes: Mapping[int, float] | None = None,
        tick: int | None = None,
    ) -> int:
        state = {
            'buttons': {str(index): value for index, value in (buttons or {}).items()},
            'axes': {str(index): value for index, value in (axes or {}).items()},
        }
        return self.inject([{'pad': state}], tick)

    def advance(
        self,
        ticks: int | None = None,
        *,
        until: int | None = None,
        stop_when: Sequence[StopCondition] | None = None,
        collect: bool = True,
    ) -> AdvanceResult:
        """Runs ticks more tape ticks (or to until), stopping early when a condition holds after a row."""
        return self._call(
            'advance',
            ticks=ticks,
            until=until,
            stopWhen=_stop_when(stop_when),
            collect=None if collect else False,
        )

    def read(self, names: Sequence[str] | None = None) -> dict[str, Any]:
        return self._call('read', names=list(names) if names is not None else None)

    def ran(self) -> int:
        return self._call('ran')

    def storage(self) -> dict[str, Any] | None:
        return self._call('storage')

    def pad_state(self) -> dict[str, list[float]]:
        return self._call('padState')

    def render_rows(self, tick: int) -> list[str] | None:
        return self._call('renderRows', tick=tick)

    def picture_rows(self, tick: int) -> list[str] | None:
        return self._call('pictureRows', tick=tick)

    def pixels(self, tick: int) -> dict[str, Any] | None:
        return self._call('pixels', tick=tick)

    def release_rows(self, up_to: int) -> None:
        """Drops the page's held render rows & kept canvases up to tick up_to."""
        self._call('release', upTo=up_to)

    def screenshot(self, path: str | os.PathLike[str]) -> dict[str, Any]:
        """Writes the canvas the last step left as a png (exclusively, without overwriting)."""
        target = _require_exclusive_output(path, (self.archive_path,))
        return self._call('screenshot', path=str(target))

    def tape(self) -> Tape:
        """The tape this run has applied so far, live inputs included, as schema v1."""
        return Tape.from_json(self._call('tape')['tape'])

    def tape_events(self) -> dict[str, Any]:
        """The exact per-tick events the run applies (what a trace's end line records)."""
        return self._call('tape')['events']

    def finish(self) -> dict[str, Any]:
        return self._call('finish')

    def close(self) -> None:
        self._call('close')

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_exc: object) -> None:
        if self.runner._terminal is None and not self.runner._closed and self.runner._process.poll() is None:
            self.close()
