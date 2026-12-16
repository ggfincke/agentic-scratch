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

from ._transport import ToolkitError, _StderrTail, node_executable, sha256_file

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

    def __init__(
        self,
        code: str,
        message: str,
        *,
        stage: str | None = None,
        detail: dict[str, Any] | None = None,
        export_receipt: dict[str, Any] | None = None,
    ) -> None:
        merged = dict(detail or {})
        if export_receipt is not None:
            merged['exportReceipt'] = export_receipt
        super().__init__(code, message, stage=stage, detail=merged)
        self.export_receipt = export_receipt


def _attach_cleanup_errors(primary: BaseException, errors: list[BaseException]) -> None:
    for error in errors:
        primary.add_note(f'cleanup error: {type(error).__name__}: {error}')
    if isinstance(primary, ToolkitError):
        entries = primary.detail.setdefault('cleanupErrors', [])
        for error in errors:
            entries.append(
                error.to_dict()
                if isinstance(error, ToolkitError)
                else {'type': type(error).__name__, 'message': str(error)}
            )


def _edit_sha256(path: Path, stage: str) -> str:
    try:
        return sha256_file(path, stage=stage)
    except ToolkitError as error:
        cause = error.__cause__ or error
        raise EditError(error.code, error.message, stage=stage) from cause


@dataclass(frozen=True)
class RenameSprite:
    """Rename the one sprite currently named `target` to `new_name`."""

    target: str
    new_name: str

    def to_wire(self) -> dict[str, str]:
        return {'kind': 'renameSprite', 'target': self.target, 'newName': self.new_name}


class _Bridge:
    """One node child running the edit bridge, w/ bounded jsonl over its pipes."""

    def __init__(
        self,
        session_root: Path,
        profile: str,
        *,
        readonly: bool = False,
        stage: str = 'host',
    ) -> None:
        if profile not in ('standard', 'large-project', 'compact-media'):
            raise EditRefusal('host', 'python.invalid_profile', f'unknown resource profile {profile!r}')
        if not (TOOLKIT_ROOT / BRIDGE_SCRIPT).is_file():
            raise EditBridgeError(
                'edit_bridge.missing', f'{TOOLKIT_ROOT / BRIDGE_SCRIPT} is absent', stage=stage
            )
        try:
            node = node_executable()
        except ToolkitError as error:
            raise EditBridgeError(error.code, error.message, stage=stage) from error
        self._stderr: Any = None
        self.log_path: Path | None = None
        if readonly:
            stderr_target: Any = subprocess.PIPE
        else:
            log_path = session_root / STDERR_FILE
            try:
                self._stderr = open(log_path, 'ab')
            except OSError as error:
                raise EditError('io.write_failed', f'{log_path}: {error}', stage=stage) from error
            self.log_path = log_path
            stderr_target = self._stderr
        try:
            self._process = subprocess.Popen(
                [node, '--import', 'tsx', BRIDGE_SCRIPT, profile],
                cwd=TOOLKIT_ROOT,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=stderr_target,
                start_new_session=True,
            )
        except OSError as error:
            if self._stderr is not None:
                self._stderr.close()
            raise EditBridgeError('edit_bridge.spawn_failed', str(error), stage=stage) from error
        except BaseException:
            if self._stderr is not None:
                self._stderr.close()
            raise
        self._stderr_tail: _StderrTail | None = (
            _StderrTail(self._process.stderr) if readonly else None
        )
        self._selector = selectors.DefaultSelector()
        self._selector.register(self._process.stdout, selectors.EVENT_READ)
        self._pending = bytearray()
        self._released = False
        self._next_id = 1

    @property
    def alive(self) -> bool:
        return self._process.poll() is None

    def _stderr_text(self) -> str:
        return self._stderr_tail.text() if self._stderr_tail is not None else ''

    def _fail(self, code: str, message: str, op: str) -> EditBridgeError:
        self.kill()
        if self.log_path is not None:
            return EditBridgeError(code, f'{message}; see {self.log_path}', stage=op)
        return EditBridgeError(code, message, stage=op, stderr_tail=self._stderr_text())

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
            if self.log_path is not None:
                raise EditBridgeError(
                    'edit_bridge.exited', f'bridge is not running; see {self.log_path}', stage=op
                )
            raise EditBridgeError(
                'edit_bridge.exited',
                'bridge is not running',
                stage=op,
                stderr_tail=self._stderr_text(),
            )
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
        raise EditHostError(
            'edit_host.failed',
            f"{error.get('name')}: {error.get('message')}",
            stage=op,
            stderr_tail=self._stderr_text(),
        )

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
        if self._stderr_tail is not None:
            self._stderr_tail.join(1.0)
        for stream in (self._process.stdin, self._process.stdout, self._process.stderr):
            if stream and not stream.closed:
                try:
                    stream.close()
                except OSError:
                    pass
        if self._stderr is not None and not self._stderr.closed:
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
        self.export_receipt: dict[str, Any] | None = None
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
        try:
            source = Path(source).resolve(strict=True)
            is_file = source.is_file()
        except FileNotFoundError as error:
            raise EditError('edit.source_missing', f'{source}: {error}', stage='open') from error
        except OSError as error:
            raise EditError('edit.source_unavailable', f'{source}: {error}', stage='open') from error
        if not is_file or source.suffix != '.sb3':
            raise EditRefusal('open', 'python.source_invalid', f'{source} is not an .sb3 file')
        try:
            root = Path(session_root).resolve()
            root.mkdir(parents=True, exist_ok=True, mode=0o700)
            has_entries = any(root.iterdir())
        except OSError as error:
            raise EditError(
                'edit.session_root_unavailable', f'{session_root}: {error}', stage='open'
            ) from error
        if has_entries:
            raise EditRefusal('open', 'python.session_root_not_empty', f'{root} must be new or empty')
        source_sha256 = _edit_sha256(source, 'open')
        bridge = _Bridge(root, resource_profile, stage='open')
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
            drift = EditSourceChanged(
                'edit.source_changed',
                f'{source} changed while the session opened',
                stage='open',
                detail={
                    'sourcePath': str(source),
                    'expectedSha256': source_sha256,
                    'actualSha256': session.source_sha256,
                },
            )
            try:
                session.shutdown()
            except Exception as cleanup_error:
                session._bridge.kill()
                _attach_cleanup_errors(drift, [cleanup_error])
            raise drift
        return session

    @staticmethod
    def report(session_root: Path, timeout_s: float = 600.0, *, resource_profile: str = 'standard') -> dict[str, Any]:
        """Exactly replay a session root's retained sessions read-only, w/o starting an edit host.

        Use it after a crash: the toolkit host cannot resume a session it did not close, so this
        reports the retained head, certificates and publication, and whether the source is intact.
        """
        try:
            root = Path(session_root).resolve(strict=True)
            has_state = (root / STATE_FILE).is_file()
        except FileNotFoundError as error:
            raise EditError(
                'edit.session_root_missing', f'{session_root}: {error}', stage='report'
            ) from error
        except OSError as error:
            raise EditError(
                'edit.session_root_unavailable', f'{session_root}: {error}', stage='report'
            ) from error
        if not has_state:
            raise EditRefusal('report', 'python.session_root_invalid', f'{root} holds no edit session')
        bridge = _Bridge(root, resource_profile, readonly=True, stage='report')
        try:
            result = bridge.call('report', {'sessionRoot': str(root)}, timeout_s)
            bridge.call('shutdown', {}, timeout_s)
            bridge.wait_exit()
        finally:
            bridge.kill()
        source = Path(result['sourcePath'])
        try:
            source_is_file = source.is_file()
        except OSError as error:
            raise EditError('io.read_failed', f'{source}: {error}', stage='report') from error
        if not source_is_file:
            result['sourceUnchanged'] = False
        else:
            try:
                result['sourceUnchanged'] = sha256_file(source, stage='report') == result['sourceSha256']
            except ToolkitError as error:
                if isinstance(error.__cause__, FileNotFoundError):
                    result['sourceUnchanged'] = False
                else:
                    cause = error.__cause__ or error
                    raise EditError(error.code, error.message, stage='report') from cause
        return result

    def _call(self, op: str, **args: Any) -> Any:
        return self._bridge.call(op, args, self.timeout_s)

    def _check_source(
        self,
        stage: str,
        *,
        export_receipt: dict[str, Any] | None = None,
    ) -> None:
        when = (
            f'after {stage} completed'
            if export_receipt is not None
            else (f'before {stage}' if stage == 'export' else f'during {stage}')
        )
        try:
            actual = sha256_file(self.source_path, stage=stage)
        except ToolkitError as error:
            cause = error.__cause__ or error
            if isinstance(cause, FileNotFoundError):
                detail: dict[str, Any] = {
                    'sourcePath': str(self.source_path),
                    'expectedSha256': self.source_sha256,
                }
                if export_receipt is not None:
                    detail['published'] = True
                raise EditSourceChanged(
                    'edit.source_missing',
                    f'{self.source_path} is missing {when}',
                    stage=stage,
                    detail=detail,
                    export_receipt=export_receipt,
                ) from cause
            io_detail: dict[str, Any] = {'sourcePath': str(self.source_path)}
            if export_receipt is not None:
                io_detail['published'] = True
                io_detail['exportReceipt'] = export_receipt
            raise EditError(error.code, error.message, stage=stage, detail=io_detail) from cause
        if actual != self.source_sha256:
            drift_detail: dict[str, Any] = {
                'sourcePath': str(self.source_path),
                'expectedSha256': self.source_sha256,
                'actualSha256': actual,
            }
            if export_receipt is not None:
                drift_detail['published'] = True
            raise EditSourceChanged(
                'edit.source_changed',
                f'{self.source_path} changed {when}',
                stage=stage,
                detail=drift_detail,
                export_receipt=export_receipt,
            )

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
        self._check_source('export')
        result = self._call('export')
        self._terminal = True
        self.exported_path = Path(result['publishedPath'])
        receipt: dict[str, Any] = {
            'publishedPath': str(self.exported_path),
            'publishedSha256': result.get('publishedSha256'),
            'publishedByteLength': result.get('publishedByteLength'),
            'result': result,
        }
        self.export_receipt = receipt
        self._check_source('export', export_receipt=receipt)
        return self.exported_path

    def close(self, reason: str = 'closed from python') -> dict[str, Any]:
        result = self._call('close', reason=reason)
        self._terminal = True
        self._bridge.wait_exit()
        self._check_source('close', export_receipt=self.export_receipt)
        return result

    def shutdown(self) -> None:
        """Close an unexported session (the host only stops cleanly w/ every session closed), then stop the bridge."""
        if self._bridge.alive:
            try:
                self._bridge.call('shutdown', {}, self.timeout_s)
            except EditError:
                self._bridge.kill()
                raise
        self._bridge.wait_exit()

    def __enter__(self) -> 'EditSession':
        return self

    def __exit__(self, exc_type: Any, exc: BaseException | None, traceback: Any) -> None:
        primary: BaseException | None = exc
        cleanup_errors: list[BaseException] = []
        try:
            if not self._terminal and self._bridge.alive:
                try:
                    self.close()
                except Exception as error:
                    if primary is None:
                        primary = error
                    else:
                        cleanup_errors.append(error)
        finally:
            try:
                self.shutdown()
            except Exception as error:
                self._bridge.kill()
                if primary is None:
                    primary = error
                else:
                    cleanup_errors.append(error)
        if primary is not None and cleanup_errors:
            _attach_cleanup_errors(primary, cleanup_errors)
        if exc is None and primary is not None:
            raise primary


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
