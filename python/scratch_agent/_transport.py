# python/scratch_agent/_transport.py
# spawn toolkit node entry points & trade bounded json lines w/ the authoring cli session

import hashlib
import json
import os
import queue
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any

TOOLKIT_ROOT = Path(__file__).resolve().parents[2]
CLI_SCRIPT = 'scripts/authoring/cli.ts'
INSPECT_SCRIPT = 'scripts/python/inspect.ts'
# * the cli refuses a command line over 16 KiB, so python refuses it first w/ a typed error
MAX_CONTROL_LINE_BYTES = 16 * 1024
# responses may exceed the control cap (inline results reach 40 KiB, replay is uncapped)
MAX_RESPONSE_LINE_BYTES = 64 * 1024 * 1024
STDERR_TAIL_BYTES = 64 * 1024
# the cli gives its own cleanup 15 s before it exits nonzero
SHUTDOWN_SECONDS = 20.0


class ToolkitError(Exception):
    """A typed failure from the toolkit, its transport, or a python-side guard.

    `code` is a dotted identifier such as `transport.timeout` or `authoring.export_refused`;
    `message` keeps the toolkit's own text verbatim when it supplied one.
    """

    def __init__(
        self,
        code: str,
        message: str,
        *,
        stage: str | None = None,
        detail: dict[str, Any] | None = None,
        stderr_tail: str = '',
    ) -> None:
        super().__init__(f'{code}: {message}')
        self.code = code
        self.message = message
        self.stage = stage
        self.detail = detail or {}
        self.stderr_tail = stderr_tail

    def to_dict(self) -> dict[str, Any]:
        return {
            'code': self.code,
            'message': self.message,
            'stage': self.stage,
            'detail': self.detail,
            'stderrTail': self.stderr_tail,
        }


def toolkit_root() -> Path:
    if not (TOOLKIT_ROOT / CLI_SCRIPT).is_file():
        raise ToolkitError(
            'toolkit.root_invalid',
            f'{TOOLKIT_ROOT} has no {CLI_SCRIPT}; scratch_agent must stay inside the toolkit checkout',
        )
    if not (TOOLKIT_ROOT / 'node_modules' / 'tsx').is_dir():
        raise ToolkitError(
            'toolkit.dependencies_missing',
            f'{TOOLKIT_ROOT} has no node_modules/tsx; run npm ci & npm run build there',
        )
    return TOOLKIT_ROOT


def node_executable() -> str:
    configured = os.environ.get('SCRATCH_AGENT_NODE')
    if configured:
        path = Path(configured)
        if not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
            raise ToolkitError(
                'toolkit.node_missing', 'SCRATCH_AGENT_NODE must name an absolute executable'
            )
        return str(path)
    found = shutil.which('node')
    if not found:
        raise ToolkitError(
            'toolkit.node_missing', 'node is not on PATH; set SCRATCH_AGENT_NODE'
        )
    return found


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    try:
        with open(path, 'rb') as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b''):
                digest.update(chunk)
    except OSError as error:
        raise ToolkitError('io.read_failed', f'{path}: {error}') from error
    return digest.hexdigest()


def read_bounded(path: Path, maximum: int, code: str) -> bytes:
    try:
        with open(path, 'rb') as handle:
            data = handle.read(maximum + 1)
    except OSError as error:
        raise ToolkitError('io.read_failed', f'{path}: {error}') from error
    if len(data) > maximum:
        raise ToolkitError(code, f'{path} exceeds {maximum} bytes')
    return data


def encode_control_line(payload: dict[str, Any]) -> bytes:
    text = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    encoded = text.encode('utf-8')
    if len(encoded) > MAX_CONTROL_LINE_BYTES:
        raise ToolkitError(
            'transport.control_line_too_large',
            f'control line is {len(encoded)} bytes; the limit is {MAX_CONTROL_LINE_BYTES}',
            stage=str(payload.get('command')),
        )
    return encoded + b'\n'


class _StderrTail:
    """Drain a child's stderr on a thread and keep only its last bytes."""

    def __init__(self, stream: Any) -> None:
        self._buffer = bytearray()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._drain, args=(stream,), daemon=True)
        self._thread.start()

    def _drain(self, stream: Any) -> None:
        for chunk in iter(lambda: stream.read1(64 * 1024), b''):
            with self._lock:
                self._buffer += chunk
                del self._buffer[: max(0, len(self._buffer) - STDERR_TAIL_BYTES)]

    def text(self) -> str:
        with self._lock:
            return self._buffer.decode('utf-8', 'replace')

    def join(self, timeout: float) -> None:
        self._thread.join(timeout)


def _read_lines(stream: Any, sink: 'queue.Queue[bytes | None]') -> None:
    # one bounded line per put; an overlong line arrives w/o its newline & ends the reader
    while True:
        line = stream.readline(MAX_RESPONSE_LINE_BYTES + 1)
        if not line:
            sink.put(None)
            return
        sink.put(line)
        if not line.endswith(b'\n'):
            sink.put(None)
            return


def _spawn(script: str, args: list[str]) -> subprocess.Popen[bytes]:
    root = toolkit_root()
    try:
        return subprocess.Popen(
            [node_executable(), '--import', 'tsx', script, *args],
            cwd=root,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
    except OSError as error:
        raise ToolkitError('toolkit.spawn_failed', str(error)) from error


class CliSession:
    """One `scripts/authoring/cli.ts session` process answering one json line per command."""

    def __init__(self, host_config: Path, host_sha256: str) -> None:
        self.host_config = host_config
        self.host_sha256 = host_sha256
        self._process: subprocess.Popen[bytes] | None = None
        self._responses: queue.Queue[bytes | None] = queue.Queue()
        self._stderr: _StderrTail | None = None
        self._lock = threading.Lock()
        self._broken: ToolkitError | None = None

    def start(self) -> None:
        if self._process is not None:
            return
        self._process = _spawn(
            CLI_SCRIPT,
            ['session', '--host-config', str(self.host_config), '--host-sha256', self.host_sha256],
        )
        self._stderr = _StderrTail(self._process.stderr)
        threading.Thread(
            target=_read_lines, args=(self._process.stdout, self._responses), daemon=True
        ).start()

    def stderr_tail(self) -> str:
        return self._stderr.text() if self._stderr else ''

    @property
    def alive(self) -> bool:
        return self._process is not None and self._process.poll() is None and not self._broken

    def _fail(self, code: str, message: str, stage: str) -> ToolkitError:
        # a session that lost line alignment can't be trusted for another command
        self.kill()
        self._broken = ToolkitError(code, message, stage=stage, stderr_tail=self.stderr_tail())
        return self._broken

    def request(self, stage: str, *, timeout: float | None = None, **options: str) -> dict[str, Any]:
        if any(not isinstance(value, str) or not value for value in options.values()):
            raise ToolkitError(
                'transport.invalid_option', 'session options must be nonempty text', stage=stage
            )
        line = encode_control_line({'command': stage, **options})
        with self._lock:
            if self._broken:
                raise self._broken
            self.start()
            process = self._process
            assert process is not None and process.stdin is not None
            try:
                process.stdin.write(line)
                process.stdin.flush()
            except OSError as error:
                raise self._fail(
                    'transport.session_exited', f'authoring session refused input ({error})', stage
                ) from error
            try:
                raw = self._responses.get(timeout=timeout)
            except queue.Empty:
                raise self._fail(
                    'transport.timeout', f'{stage} gave no response within {timeout} s', stage
                ) from None
            if raw is None:
                code = process.poll()
                raise self._fail(
                    'transport.session_exited', f'authoring session ended (exit {code})', stage
                )
            if not raw.endswith(b'\n'):
                raise self._fail(
                    'transport.response_too_large',
                    f'{stage} response exceeds {MAX_RESPONSE_LINE_BYTES} bytes',
                    stage,
                )
            try:
                result = json.loads(raw)
            except ValueError:
                raise self._fail(
                    'transport.invalid_response', f'{stage} response is not json', stage
                ) from None
            if not isinstance(result, dict):
                raise self._fail(
                    'transport.invalid_response', f'{stage} response is not an object', stage
                )
        if result.get('ok') is False:
            raise ToolkitError(
                f'authoring.{stage.replace("-", "_")}_refused',
                str(result.get('message', 'refused without a message')),
                stage=stage,
                detail=result,
                stderr_tail=self.stderr_tail(),
            )
        return result

    def kill(self) -> None:
        if self._process is not None and self._process.poll() is None:
            self._process.kill()
            self._process.wait()

    def shutdown(self) -> int | None:
        """End stdin, wait out the cli's own cleanup, then kill; a nonzero exit raises."""
        process = self._process
        if process is None:
            return None
        with self._lock:
            try:
                if process.stdin and not process.stdin.closed:
                    process.stdin.close()
            except OSError:
                pass
            try:
                code = process.wait(SHUTDOWN_SECONDS)
            except subprocess.TimeoutExpired:
                self.kill()
                code = process.returncode
                if self._stderr:
                    self._stderr.join(1.0)
                raise ToolkitError(
                    'transport.shutdown_timeout',
                    f'authoring session did not exit within {SHUTDOWN_SECONDS} s',
                    stderr_tail=self.stderr_tail(),
                ) from None
            if self._stderr:
                self._stderr.join(1.0)
        if code != 0 and not self._broken:
            raise ToolkitError(
                'transport.unclean_exit',
                f'authoring session exited {code}',
                stderr_tail=self.stderr_tail(),
            )
        return code


def run_script(
    script: str,
    args: list[str],
    *,
    timeout: float | None = None,
    stage: str = 'script',
) -> dict[str, Any]:
    """Run a one-shot toolkit script that prints one bounded json control line."""
    process = _spawn(script, args)
    assert process.stdin is not None
    process.stdin.close()
    stderr = _StderrTail(process.stderr)
    lines: queue.Queue[bytes | None] = queue.Queue()
    reader = threading.Thread(target=_read_lines, args=(process.stdout, lines), daemon=True)
    reader.start()
    try:
        code = process.wait(timeout)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        raise ToolkitError(
            'transport.timeout', f'{script} exceeded {timeout} s', stage=stage,
            stderr_tail=stderr.text(),
        ) from None
    reader.join(5.0)
    stderr.join(1.0)
    output: list[bytes] = []
    while not lines.empty() and (line := lines.get_nowait()) is not None:
        output.append(line)
    if code != 0:
        raise ToolkitError(
            f'{stage}.failed', f'{script} exited {code}', stage=stage, stderr_tail=stderr.text()
        )
    if len(output) != 1 or not output[0].endswith(b'\n') or len(output[0]) > MAX_CONTROL_LINE_BYTES + 1:
        raise ToolkitError(
            'transport.invalid_response',
            f'{script} must print one control line of at most {MAX_CONTROL_LINE_BYTES} bytes',
            stage=stage,
            stderr_tail=stderr.text(),
        )
    try:
        result = json.loads(output[0])
    except ValueError:
        raise ToolkitError(
            'transport.invalid_response', f'{script} printed non-json', stage=stage
        ) from None
    if not isinstance(result, dict):
        raise ToolkitError('transport.invalid_response', f'{script} printed a non-object', stage=stage)
    return result
