# python/scratch_agent/runner.py
# stdlib client for the toolkit tape runner: deterministic runs, replay, interactive drive-observe & trace reading

from __future__ import annotations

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
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Self, TypedDict

RUNNER_SCRIPT = 'scripts/python/runner.ts'
NUL = '\u0000'
STOP_OPS = frozenset({'==', '!=', '<', '<=', '>', '>='})
# * a control line holds at most this many utf-8 bytes before its newline, both ways (scripts/python/runner-wire.ts);
#   a longer message travels as <spool>/<sha256> & its line carries {id, ref: {sha256, bytes}}
MAX_CONTROL_LINE_BYTES = 16 * 1024
MAX_SPOOL_BYTES = 256 * 1024 * 1024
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
        Path(path).write_text(json.dumps(self.to_json(), indent=2) + '\n', encoding='utf-8')


def _tape_json(tape: Tape | Mapping[str, Any] | str | os.PathLike[str]) -> dict[str, Any]:
    if isinstance(tape, Tape):
        return tape.to_json()
    if isinstance(tape, Mapping):
        return dict(tape)
    return Tape.load(tape).to_json()


def _stop_when(conditions: Sequence[StopCondition] | None) -> list[dict[str, Any]] | None:
    if conditions is None:
        return None
    parsed = []
    for name, op, value in conditions:
        if op not in STOP_OPS:
            raise ValueError(f'Stop op {op!r} is not one of {sorted(STOP_OPS)}')
        parsed.append({'name': name, 'op': op, 'value': value})
    return parsed


def _last_line(path: Path) -> str:
    with path.open('rb') as file:
        file.seek(0, os.SEEK_END)
        end = file.tell()
        tail = b''
        while end > 0:
            size = min(1 << 20, end)
            end -= size
            file.seek(end)
            tail = file.read(size) + tail
            trimmed = tail.rstrip(b'\n')
            at = trimmed.rfind(b'\n')
            if at >= 0:
                return trimmed[at + 1 :].decode('utf-8')
        return tail.rstrip(b'\n').decode('utf-8')


class TraceFile:
    """A streamed trace (header line, row lines, end line); rows are read lazily."""

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)
        with self.path.open('r', encoding='utf-8') as file:
            self.header: dict[str, Any] = loads_exact(file.readline())
        if self.header.get('kind') != 'header' or self.header.get('version') != 1:
            raise ValueError(f'{self.path} does not start w/ a version 1 trace header')
        last = loads_exact(_last_line(self.path))
        # an unfinished run (interrupted or still writing) has no end line
        self.end: dict[str, Any] | None = last if last.get('kind') == 'end' else None

    @property
    def initial(self) -> dict[str, Any]:
        return self.header['initial']

    def rows(self) -> Iterator[dict[str, Any]]:
        with self.path.open('r', encoding='utf-8') as file:
            file.readline()
            for line in file:
                row = loads_exact(line)
                if 'kind' in row:
                    return
                yield row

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
        if dumps_exact(left.get(name)) != dumps_exact(right.get(name)):
            return {'tick': tick, 'kind': kind, 'name': name, 'a': left.get(name), 'b': right.get(name)}
    return None


_ROW_KINDS = {'r': 'render', 'p': 'picture', 's': 'snapshot'}


def first_difference(left: TraceFile, right: TraceFile, *, shift: int = 0) -> dict[str, Any] | None:

    a_vars, a_lists = dict(left.initial['vars']), dict(left.initial['lists'])
    b_vars, b_lists = dict(right.initial['vars']), dict(right.initial['lists'])
    found = _state_difference(0, a_vars, b_vars, 'variable') or _state_difference(0, a_lists, b_lists, 'list')
    if found:
        return found
    b_rows = right.rows()
    pending = next(b_rows, None)
    for row in left.rows():
        a_vars.update(row.get('v', {}))
        a_lists.update(row.get('l', {}))
        target = row['t'] + shift
        partner = None
        while pending is not None and pending['t'] <= target:
            b_vars.update(pending.get('v', {}))
            b_lists.update(pending.get('l', {}))
            partner = pending if pending['t'] == target else None
            pending = next(b_rows, None)
        if partner is None:
            continue
        found = _state_difference(row['t'], a_vars, b_vars, 'variable') or _state_difference(
            row['t'], a_lists, b_lists, 'list'
        )
        if found:
            return found
        for key, kind in _ROW_KINDS.items():
            if (key in row or key in partner) and row.get(key) != partner.get(key):
                return {'tick': row['t'], 'kind': kind, 'name': None, 'a': row.get(key), 'b': partner.get(key)}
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
    ) -> None:
        self.toolkit = Path(toolkit).resolve()
        self.profile = Path(profile).resolve() if profile is not None else None
        self.timeout = timeout
        self._log = log or (lambda line: print(line, file=sys.stderr))
        self._lock = threading.Lock()
        self._next_id = 1
        self._lines: queue.Queue[bytes | None] = queue.Queue()
        node = node or _default_node()
        # private (0700) & removed on close; both sides write messages over the line cap here
        self._spool = Path(tempfile.mkdtemp(prefix='scratch-agent-runner-'))
        command = [node, '--import', 'tsx', RUNNER_SCRIPT, '--spool', str(self._spool)]
        if self.profile is not None:
            command += ['--profile', str(self.profile)]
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
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._drain_stderr, daemon=True).start()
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
        while chunk := stderr.readline(STDERR_CHUNK_BYTES):
            self._log(chunk.decode('utf-8', 'replace').rstrip('\n'))

    def _spill(self, data: bytes) -> dict[str, Any]:
        """Writes a message under its digest (temp file, then rename) & returns its ref."""
        if len(data) > MAX_SPOOL_BYTES:
            raise RunnerError('too_large', f'A message is at most {MAX_SPOOL_BYTES} bytes; this one is {len(data)}')
        digest = hashlib.sha256(data).hexdigest()
        path = self._spool / digest
        temporary = self._spool / f'{digest}.{os.getpid()}.tmp'
        temporary.write_bytes(data)
        os.replace(temporary, path)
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
        return data.decode('utf-8')

    def _receive(self, request_id: int | None, *, startup: bool = False) -> Any:
        timeout = 300.0 if startup and self.timeout is None else self.timeout
        while True:
            try:
                line = self._lines.get(timeout=timeout)
            except queue.Empty:
                raise RunnerError('timeout', f'No runner reply within {timeout} s') from None
            if line is None:
                code = self._process.poll()
                raise RunnerError('runner_exited', f'The runner process exited (code {code})')
            if line == _OVERFLOW:
                raise RunnerError('protocol', f'A runner line passed {MAX_CONTROL_LINE_BYTES} bytes')
            reply = loads_exact(line.decode('utf-8'))
            if 'ref' in reply:
                body = loads_exact(self._take(reply['ref']))
                if not isinstance(body, dict) or body.get('id') != reply.get('id'):
                    raise RunnerError('protocol', "A spooled reply does not repeat its line's id")
                reply = body
            if reply.get('id') != request_id:
                if not reply.get('ok', True):
                    raise RunnerError(reply['error']['code'], reply['error']['message'])
                continue
            if not reply.get('ok'):
                raise RunnerError(reply['error']['code'], reply['error']['message'])
            return reply.get('result')

    def call(self, op: str, **params: Any) -> Any:
        """Sends one request & waits for its reply; one call at a time."""
        with self._lock:
            if self._process.poll() is not None:
                raise RunnerError('runner_exited', 'The runner process has exited')
            request_id = self._next_id
            self._next_id += 1
            payload = {key: value for key, value in params.items() if value is not None}
            data = dumps_exact({'id': request_id, 'op': op, **payload}).encode('utf-8')
            if len(data) > MAX_CONTROL_LINE_BYTES:
                data = dumps_exact({'id': request_id, 'op': op, 'ref': self._spill(data)}).encode('utf-8')
            assert self._process.stdin
            self._process.stdin.write(data + b'\n')
            self._process.stdin.flush()
            return self._receive(request_id)

    def open(
        self,
        archive: str | os.PathLike[str],
        *,
        local_storage: Mapping[str, Any] | None = None,
        scale: float | None = None,
        allow_nondeterministic: bool = False,
    ) -> TapeSession:
        info = self.call(
            'open',
            archive=str(Path(archive).resolve()),
            localStorage=dict(local_storage) if local_storage is not None else None,
            scale=scale,
            allowNondeterministic=allow_nondeterministic or None,
        )
        return TapeSession(self, info)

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
        return self.call(
            'run',
            archive=str(Path(archive).resolve()),
            tape=_tape_json(tape),
            out=str(Path(out).resolve()) if out is not None else None,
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
        """Reruns a trace's effective tape & reports the first row that differs (identical when none)."""
        return self.call(
            'replay',
            trace=str(Path(trace).resolve()),
            archive=str(Path(archive).resolve()) if archive is not None else None,
            out=str(Path(out).resolve()) if out is not None else None,
            compareArchive=compare_archive or None,
            full=full or None,
            allowNondeterministic=allow_nondeterministic or None,
        )

    def close(self) -> None:
        """Asks the runner to shut down, then waits up to 20 s before killing it."""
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
        shutil.rmtree(self._spool, ignore_errors=True)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


class TapeSession:
    """One archive in its own browser context, driven live; every input lands on a tape tick so it replays."""

    def __init__(self, runner: TapeRunner, info: Mapping[str, Any]) -> None:
        self.runner = runner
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
        if tape is None:
            if ticks is None:
                raise ValueError('start needs a tape or ticks')
            tape = Tape(ticks)
        return self._call(
            'start',
            tape=_tape_json(tape),
            trace=str(Path(trace).resolve()) if trace is not None else None,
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
        """Presses key at the next (or given) tick & releases it ticks later."""
        if ticks < 1:
            raise ValueError('A hold lasts at least one tick')
        start = self.press(key, tick)
        return start, self.release(key, start + ticks)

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
        """Writes the canvas the last step left as a png."""
        return self._call('screenshot', path=str(Path(path).resolve()))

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
        if self.runner._process.poll() is None:
            self.close()
