# python/scratch_agent/edit.py
# local certified semantic editing of an existing .sb3 through the toolkit's production edit host

import argparse
import json
import os
import selectors
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ._transport import ToolkitError, node_executable, sha256_file

TOOLKIT_ROOT = Path(__file__).resolve().parents[2]
BRIDGE_SCRIPT = 'scripts/python/edit.ts'
STATE_FILE = 'bridge-state.json'
STDERR_FILE = 'bridge-stderr.log'
# * the bridge refuses request lines over 16 KiB & answers w/ lines of at most 8 MiB
MAX_REQUEST_BYTES = 16 * 1024
MAX_RESPONSE_BYTES = 8 * 1024 * 1024
# the toolkit's stdio driver caps one MCP call at ten minutes
MAX_CALL_TIMEOUT_MS = 600_000
STOP_SECONDS = 20.0


class EditError(ToolkitError):
    """Base class for every failure raised by `scratch_agent.edit`."""


class EditRefusal(EditError):
    """The toolkit refused a call; `code` is its exact `edit.*`, `project.*` or `python.*` code."""

    def __init__(self, tool: str, code: str, message: str) -> None:
        super().__init__(code, message, stage=tool)
        self.tool = tool


class EditBridgeError(EditError):
    """The bridge process died, timed out, or broke protocol; it has been stopped."""


class EditHostError(EditError):
    """The live bridge or its edit host failed a call outside any toolkit refusal code."""


class EditSourceChanged(EditError):
    """The original .sb3 no longer matches the hash recorded when the session opened."""


@dataclass(frozen=True)
class RenameSprite:
    """Rename the one sprite currently named `target` to `new_name`."""

    target: str
    new_name: str

    def to_wire(self) -> dict[str, str]:
        return {'kind': 'renameSprite', 'target': self.target, 'newName': self.new_name}


class _Bridge:
    """One node child running the edit bridge, w/ bounded jsonl over its pipes."""

    def __init__(self, session_root: Path, profile: str) -> None:
        if profile not in ('standard', 'large-project', 'compact-media'):
            raise EditRefusal('host', 'python.invalid_profile', f'unknown resource profile {profile!r}')
        if not (TOOLKIT_ROOT / BRIDGE_SCRIPT).is_file():
            raise EditBridgeError('edit_bridge.missing', f'{TOOLKIT_ROOT / BRIDGE_SCRIPT} is absent')
        self._stderr = open(session_root / STDERR_FILE, 'ab')
        try:
            self._process = subprocess.Popen(
                [node_executable(), '--import', 'tsx', BRIDGE_SCRIPT, profile],
                cwd=TOOLKIT_ROOT,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=self._stderr,
                start_new_session=True,
            )
        except BaseException:
            self._stderr.close()
            raise
        self._selector = selectors.DefaultSelector()
        self._selector.register(self._process.stdout, selectors.EVENT_READ)
        self._pending = bytearray()
        self._released = False
        self._next_id = 1
        self.log_path = session_root / STDERR_FILE

    @property
    def alive(self) -> bool:
        return self._process.poll() is None

    def _fail(self, code: str, message: str, op: str) -> EditBridgeError:
        self.kill()
        return EditBridgeError(code, f'{message}; see {self.log_path}', stage=op)

    def _read_line(self, deadline: float, op: str) -> bytes:
        fd = self._process.stdout.fileno()
        while (newline := self._pending.find(b'\n')) == -1:
            if len(self._pending) > MAX_RESPONSE_BYTES:
                raise self._fail('edit_bridge.response_too_large', 'bridge response exceeds its cap', op)
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise self._fail('edit_bridge.timeout', f'{op} did not answer in time', op)
            if not self._selector.select(remaining):
                continue
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                raise self._fail('edit_bridge.exited', f'bridge exited during {op}', op)
            self._pending += chunk
        line = bytes(self._pending[:newline])
        del self._pending[: newline + 1]
        return line

    def call(self, op: str, args: dict[str, Any], timeout_s: float) -> Any:
        if not self.alive:
            raise EditBridgeError('edit_bridge.exited', f'bridge is not running; see {self.log_path}', stage=op)
        request_id = self._next_id
        self._next_id += 1
        line = json.dumps({'id': request_id, 'op': op, 'args': args}, separators=(',', ':')).encode()
        if len(line) >= MAX_REQUEST_BYTES:
            raise EditRefusal(op, 'python.request_too_large', f'request exceeds {MAX_REQUEST_BYTES} bytes')
        try:
            self._process.stdin.write(line + b'\n')
            self._process.stdin.flush()
        except OSError as error:
            raise self._fail('edit_bridge.exited', f'bridge closed its input: {error}', op) from error
        response = self._decode(self._read_line(time.monotonic() + timeout_s, op), op)
        if response.get('id') != request_id:
            raise self._fail('edit_bridge.protocol', 'bridge answered another request', op)
        if response.get('ok') is True:
            return response.get('result')
        error = response.get('error') or {}
        if error.get('kind') == 'refusal':
            raise EditRefusal(str(error.get('tool')), str(error.get('code')), str(error.get('message')))
        raise EditHostError('edit_host.failed', f"{error.get('name')}: {error.get('message')}", stage=op)

    def _decode(self, line: bytes, op: str) -> dict[str, Any]:
        try:
            response = json.loads(line)
        except ValueError as error:
            raise self._fail('edit_bridge.protocol', 'bridge wrote a non-json line', op) from error
        if not isinstance(response, dict):
            raise self._fail('edit_bridge.protocol', 'bridge wrote a non-object line', op)
        return response

    def wait_exit(self) -> None:
        try:
            self._process.wait(STOP_SECONDS)
        except subprocess.TimeoutExpired:
            self.kill()
        self._release()

    def kill(self) -> None:
        # the bridge leads its own process group, so this also stops its mcp host child
        if self.alive:
            try:
                os.killpg(self._process.pid, signal.SIGTERM)
                self._process.wait(STOP_SECONDS)
            except (ProcessLookupError, subprocess.TimeoutExpired):
                try:
                    os.killpg(self._process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self._process.wait()
        self._release()

    def _release(self) -> None:
        if self._released:
            return
        self._released = True
        self._selector.close()
        for stream in (self._process.stdin, self._process.stdout):
            if stream and not stream.closed:
                stream.close()
        if not self._stderr.closed:
            self._stderr.close()


def _call_timeout_ms(timeout_s: float) -> int:
    return max(1_000, min(MAX_CALL_TIMEOUT_MS, int(timeout_s * 1000)))


class EditSession:
    """A certified edit of one immutable .sb3, contracted to one declared change.

    The session lives as long as its bridge; `report()` replays what a root retained afterwards.
    Use it as a context manager: exit closes an unexported session and always stops the bridge.
    """

    def __init__(self, bridge: _Bridge, session_root: Path, timeout_s: float, described: dict[str, Any]) -> None:
        self._bridge = bridge
        self.session_root = session_root
        self.timeout_s = timeout_s
        self.source_path = Path(described['sourcePath'])
        self.source_sha256 = str(described['sourceSha256'])
        self.session_id = str(described['sessionId'])
        self.exported_path: Path | None = None
        self._terminal = described.get('exported') is not None

    @classmethod
    def open(
        cls,
        source: Path,
        session_root: Path,
        change: RenameSprite,
        output_basename: str = 'edited.sb3',
        scenario_ticks: int = 30,
        timeout_s: float = 600.0,
        *,
        resource_profile: str = 'standard',
    ) -> 'EditSession':
        source = Path(source).resolve(strict=True)
        if not source.is_file() or source.suffix != '.sb3':
            raise EditRefusal('open', 'python.source_invalid', f'{source} is not an .sb3 file')
        root = Path(session_root).resolve()
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        if any(root.iterdir()):
            raise EditRefusal('open', 'python.session_root_not_empty', f'{root} must be new or empty')
        source_sha256 = sha256_file(source)
        bridge = _Bridge(root, resource_profile)
        try:
            described = bridge.call(
                'open',
                {
                    'sourcePath': str(source),
                    'sessionRoot': str(root),
                    'change': change.to_wire(),
                    'outputBasename': output_basename,
                    'scenarioTicks': scenario_ticks,
                    'callTimeoutMs': _call_timeout_ms(timeout_s),
                },
                timeout_s * 3,
            )
        except BaseException:
            bridge.kill()
            raise
        session = cls(bridge, root, timeout_s, described)
        if session.source_sha256 != source_sha256:
            session.shutdown()
            raise EditSourceChanged('edit.source_changed', f'{source} changed while the session opened')
        return session

    @staticmethod
    def report(session_root: Path, timeout_s: float = 600.0, *, resource_profile: str = 'standard') -> dict[str, Any]:
        """Exactly replay a session root's retained sessions read-only, w/o starting an edit host.

        Use it after a crash: the toolkit host cannot resume a session it did not close, so this
        reports the retained head, certificates and publication, and whether the source is intact.
        """
        root = Path(session_root).resolve(strict=True)
        if not (root / STATE_FILE).is_file():
            raise EditRefusal('report', 'python.session_root_invalid', f'{root} holds no edit session')
        bridge = _Bridge(root, resource_profile)
        try:
            result = bridge.call('report', {'sessionRoot': str(root)}, timeout_s)
            bridge.call('shutdown', {}, timeout_s)
        finally:
            bridge.kill()
        source = Path(result['sourcePath'])
        result['sourceUnchanged'] = source.is_file() and sha256_file(source) == result['sourceSha256']
        return result

    def _call(self, op: str, **args: Any) -> Any:
        return self._bridge.call(op, args, self.timeout_s)

    def _check_source(self) -> None:
        if sha256_file(self.source_path) != self.source_sha256:
            raise EditSourceChanged('edit.source_changed', f'{self.source_path} changed during the session')

    @property
    def head(self) -> dict[str, Any]:
        """The current toolkit `HeadProjectionV1` of the session."""
        return self._call('describe')['head']

    def status(self) -> dict[str, Any]:
        return self._call('status')

    def inspect(self, kind: str = 'summary', **query: Any) -> list[dict[str, Any]]:
        """Page an `edit_inspect` query at the current head, e.g. `inspect('targets')`."""
        return self._call('inspect', query={'kind': kind, **query})

    def preview(self) -> dict[str, Any]:
        """Plan the contracted change at the current head and record its preview."""
        return self._call('preview')

    def apply(self, preview: dict[str, Any] | None = None) -> dict[str, Any]:
        return self._call('apply', preview=preview)

    def checkpoint(self, label: str, note: str | None = None) -> dict[str, Any]:
        return self._call('checkpoint', label=label, note=note)

    def undo(self) -> dict[str, Any]:
        return self._call('undo')

    def rollback(self, checkpoint: dict[str, Any]) -> dict[str, Any]:
        return self._call('rollback', checkpoint=checkpoint)

    def evaluate(self) -> dict[str, Any]:
        """Run the contract's evaluation plan; a `passed` certificate unlocks `export()`."""
        return self._call('evaluate')

    def export(self) -> Path:
        """Publish the evaluated head and return the published .sb3's absolute path."""
        result = self._call('export')
        self._terminal = True
        self.exported_path = Path(result['publishedPath'])
        self._check_source()
        return self.exported_path

    def close(self, reason: str = 'closed from python') -> dict[str, Any]:
        result = self._call('close', reason=reason)
        self._terminal = True
        self._bridge.wait_exit()
        self._check_source()
        return result

    def shutdown(self) -> None:
        """Close an unexported session (the host only stops cleanly w/ every session closed), then stop the bridge."""
        if self._bridge.alive:
            try:
                self._bridge.call('shutdown', {}, self.timeout_s)
            except EditError:
                self._bridge.kill()
                return
        self._bridge.wait_exit()

    def __enter__(self) -> 'EditSession':
        return self

    def __exit__(self, *exc: object) -> None:
        try:
            if not self._terminal and self._bridge.alive:
                self.close()
        finally:
            self.shutdown()


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog='python -m scratch_agent.edit')
    commands = parser.add_subparsers(dest='command', required=True)
    rename = commands.add_parser('rename', help='rename one sprite, evaluate & export')
    rename.add_argument('--source', type=Path, required=True)
    rename.add_argument('--root', type=Path, required=True)
    rename.add_argument('--target', required=True)
    rename.add_argument('--new-name', required=True)
    rename.add_argument('--output', default='edited.sb3')
    rename.add_argument('--ticks', type=int, default=30)
    rename.add_argument('--timeout', type=float, default=600.0)
    options = parser.parse_args(argv)
    try:
        with EditSession.open(
            options.source,
            options.root,
            RenameSprite(options.target, options.new_name),
            output_basename=options.output,
            scenario_ticks=options.ticks,
            timeout_s=options.timeout,
        ) as session:
            session.apply(session.preview())
            certificate = session.evaluate().get('certificate', {})
            if certificate.get('status') != 'passed':
                print(json.dumps({'error': 'evaluation did not pass', 'certificate': certificate}))
                return 1
            exported = session.export()
    except EditError as error:
        print(json.dumps({'error': error.to_dict()}))
        return 1
    print(json.dumps({'exported': str(exported), 'sessionRoot': str(session.session_root)}))
    return 0


if __name__ == '__main__':
    sys.exit(_main())
