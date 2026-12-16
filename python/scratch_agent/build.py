# python/scratch_agent/build.py
# build a scratch-workspace.json through the toolkit authoring session & hand back its retained artifact

import errno
import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ._transport import CliSession, ToolkitError, read_bounded, sha256_file
from .evaluate import Evaluation
from .inspect import Inspection, inspect_artifact

STATE_DIRECTORY = '.scratch-agent'
OUTPUT_DIRECTORY = 'build'
MAX_HOST_CONFIG_BYTES = 64 * 1024
MAX_MANIFEST_BYTES = 10 * 1024 * 1024
COLLECTIONS = frozenset({
    'status', 'sources', 'assets', 'clips', 'plans', 'builds', 'evaluations',
    'exports', 'publications', 'artifacts', 'diff',
})
WORKSPACE_ID = re.compile(r'authoring-[a-f0-9]{32}')
BUILD_ID = re.compile(r'build-[a-f0-9]{32}')
SHA256_HEX = re.compile(r'[a-f0-9]{64}')


@dataclass(frozen=True)
class HostLayout:
    """The operator roots one authoring session runs under, & the pinned config granting them."""

    manifest_path: Path
    host_config: Path
    host_sha256: str
    source_roots: tuple[Path, ...]
    evidence_root: Path
    output_root: Path
    # full inspection reports, beside (never inside) the retention-managed evidence root
    inspection_root: Path


def _within(root: Path, path: Path) -> bool:
    return path == root or root in path.parents


def _real_directory(path: Path) -> Path:
    # create a private directory or reuse a real one; a symlink at the name is refused
    if path.is_symlink():
        raise ToolkitError('layout.unsafe_path', f'{path} is a symlink')
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not path.is_dir() or path.resolve() != path:
        raise ToolkitError('layout.unsafe_path', f'{path} does not resolve to itself')
    return path


def _manifest(manifest_path: Path | str) -> Path:
    try:
        path = Path(manifest_path).expanduser().resolve(strict=True)
    except OSError as error:
        raise ToolkitError('layout.manifest_missing', str(error)) from error
    if not path.is_file() or path.suffix != '.json':
        raise ToolkitError('layout.manifest_invalid', f'{path} is not a json manifest file')
    return path


def _read_regular_nofollow(
    path: Path,
    maximum: int,
    size_code: str,
    *,
    stage: str | None = None,
) -> bytes:
    if path.is_symlink():
        raise ToolkitError('layout.unsafe_path', f'{path} is a symlink', stage=stage)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    try:
        descriptor = os.open(path, flags)
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise ToolkitError('layout.unsafe_path', f'{path} is a symlink', stage=stage) from error
        raise ToolkitError('io.read_failed', f'{path}: {error}', stage=stage) from error
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ToolkitError('layout.unsafe_path', f'{path} is not a regular file', stage=stage)
        with os.fdopen(descriptor, 'rb') as handle:
            descriptor = -1
            data = handle.read(maximum + 1)
    except OSError as error:
        raise ToolkitError('io.read_failed', f'{path}: {error}', stage=stage) from error
    finally:
        if descriptor >= 0:
            os.close(descriptor)
    if len(data) > maximum:
        raise ToolkitError(size_code, f'{path} exceeds {maximum} bytes', stage=stage)
    return data


def layout_from_host_config(
    host_config: Path | str,
    manifest_path: Path | str,
    output_root: Path | str | None = None,
) -> HostLayout:
    """Pin an operator-owned host config & check the manifest & output root fall inside its grants."""
    manifest = _manifest(manifest_path)
    raw_config = Path(host_config).expanduser()
    if raw_config.is_symlink():
        raise ToolkitError('layout.unsafe_path', f'{raw_config} is a symlink')
    try:
        config = raw_config.resolve(strict=True)
    except OSError as error:
        raise ToolkitError('layout.host_config_missing', str(error)) from error
    data = _read_regular_nofollow(config, MAX_HOST_CONFIG_BYTES, 'layout.host_config_too_large')
    try:
        permissions = json.loads(data)['permissions']
        sources = tuple(Path(root) for root in permissions['sourceRoots'])
        outputs = tuple(Path(root) for root in permissions['outputRoots'])
        evidence = Path(permissions['evidenceRoot'])
    except (ValueError, KeyError, TypeError) as error:
        raise ToolkitError('layout.host_config_invalid', f'{config}: {error!r}') from error
    if not sources or not outputs or not all(root.is_absolute() for root in (*sources, *outputs, evidence)):
        raise ToolkitError('layout.host_config_invalid', f'{config} needs absolute roots')
    evidence = evidence.resolve()
    if not any(_within(root.resolve(), manifest) for root in sources) or _within(evidence, manifest):
        raise ToolkitError(
            'layout.manifest_outside_sources',
            f'{manifest} must sit inside a source root & outside {evidence}',
        )
    output = Path(output_root).expanduser().resolve() if output_root else outputs[0].resolve()
    if not any(_within(root.resolve(), output) for root in outputs) or _within(evidence, output):
        raise ToolkitError(
            'layout.output_outside_roots',
            f'{output} must sit inside an output root & outside {evidence}',
        )
    return HostLayout(
        manifest_path=manifest,
        host_config=config,
        host_sha256=hashlib.sha256(data).hexdigest(),
        source_roots=sources,
        evidence_root=evidence,
        output_root=output,
        inspection_root=evidence.parent / f'{evidence.name}-inspections',
    )


def default_host_layout(manifest_path: Path | str) -> HostLayout:
    """Grant the manifest's directory as the sole source root w/ private state under `.scratch-agent/`.

    Reuses an existing `.scratch-agent/host-config.json` only when it matches the synthesized defaults;
    pass `host_config` explicitly to customize grants.
    """
    manifest = _manifest(manifest_path)
    directory = manifest.parent
    state = _real_directory(directory / STATE_DIRECTORY)
    evidence = _real_directory(state / 'evidence')
    output = _real_directory(directory / OUTPUT_DIRECTORY)
    config = state / 'host-config.json'
    if config.is_symlink():
        raise ToolkitError('layout.unsafe_path', f'{config} is a symlink')
    payload = {
        'schemaVersion': 1,
        'permissions': {
            'sourceRoots': [str(directory)],
            'evidenceRoot': str(evidence),
            'outputRoots': [str(output)],
        },
    }
    expected = (json.dumps(payload, indent=2) + '\n').encode('utf-8')
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    try:
        descriptor = os.open(config, flags, 0o600)
    except FileExistsError:
        pass
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise ToolkitError('layout.unsafe_path', f'{config} is a symlink') from error
        raise ToolkitError('layout.host_config_invalid', f'{config}: {error}') from error
    else:
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(expected)
    actual = _read_regular_nofollow(config, MAX_HOST_CONFIG_BYTES, 'layout.host_config_too_large')
    if config.resolve() != config:
        raise ToolkitError('layout.unsafe_path', f'{config} does not resolve to itself')
    if actual != expected:
        raise ToolkitError(
            'layout.implicit_config_altered',
            f'{config} differs from synthesized default grants; pass host_config explicitly to customize',
        )
    return HostLayout(
        manifest_path=manifest,
        host_config=config,
        host_sha256=hashlib.sha256(actual).hexdigest(),
        source_roots=(directory,),
        evidence_root=evidence,
        output_root=output,
        inspection_root=evidence.parent / f'{evidence.name}-inspections',
    )


def _safe_name(name: str) -> tuple[str, ...]:
    parts = Path(name).parts if isinstance(name, str) and name else ()
    if (
        not parts
        or Path(name).is_absolute()
        or any(part in ('', '.', '..') or '\\' in part for part in parts)
        or not parts[-1].endswith('.sb3')
        or len(parts[-1]) <= len('.sb3')
    ):
        raise ToolkitError(
            'export.unsafe_name', f'{name!r} must be a relative .sb3 name w/o .. segments'
        )
    return parts


@dataclass(frozen=True)
class Export:
    """A published .sb3 under the output root, re-hashed after the toolkit wrote it."""

    path: Path
    sha256: str
    byte_length: int
    export_id: str | None
    status: str
    # an identical file already held the name, so no toolkit export ran
    preserved: bool
    result: dict[str, Any]


@dataclass(eq=False)
class Artifact:
    """One retained build candidate & the live authoring session that can evaluate, export & replay it."""

    session: 'AuthoringSession' = field(repr=False)
    # retained candidate inside the evidence root; read it, never write it
    path: Path
    sha256: str
    byte_length: int
    workspace_id: str
    plan_id: str
    build_id: str
    # retained complete-diff artifact ref (path, sha256, byteLength) of the plan
    diff: dict[str, Any] | None
    result: dict[str, Any] = field(repr=False)
    evaluation: Evaluation | None = None

    def evaluate(self) -> Evaluation:
        evaluation = self.session.evaluate(self.build_id)
        if evaluation.candidate_sha256 != self.sha256:
            raise ToolkitError(
                'evaluation.candidate_mismatch', 'evaluation names other bytes', stage='evaluate'
            )
        self.evaluation = evaluation
        return evaluation

    def export(self, name: str | None = None) -> Export:
        """Evaluate if needed, refuse unless accepted, then publish under the output root."""
        evaluation = self.evaluation or self.evaluate()
        if not evaluation.accepted:
            raise ToolkitError(
                'evaluation.rejected',
                f'evaluation disposition is {evaluation.disposition}; export needs accepted',
                stage='export',
                detail={'issues': list(evaluation.issues)},
            )
        return self.session.export(
            self.build_id, name or self.session.default_export_name(), expected_sha256=self.sha256
        )

    def replay(self) -> dict[str, Any]:
        return self.session.replay(self.build_id, expected_sha256=self.sha256)

    def inspect(self, *, baseline: 'Path | str | Artifact | None' = None, max_lines: int = 400) -> Inspection:
        return inspect_artifact(self, baseline=baseline, max_lines=max_lines)

    def close(self) -> None:
        self.session.close()

    def __enter__(self) -> 'Artifact':
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        _close_quietly_if_failing(self.session, exc)


def _close_quietly_if_failing(session: 'AuthoringSession', exc: BaseException | None) -> None:
    # a close failure after another failure must not mask the original one
    try:
        session.close()
    except Exception as cleanup_error:
        if exc is None:
            raise
        exc.add_note(f'cleanup failed: {type(cleanup_error).__name__}: {cleanup_error}')
        if isinstance(exc, ToolkitError):
            entry = (
                cleanup_error.to_dict()
                if isinstance(cleanup_error, ToolkitError)
                else {'type': type(cleanup_error).__name__, 'message': str(cleanup_error)}
            )
            exc.detail.setdefault('cleanupErrors', []).append(entry)


def _require(result: dict[str, Any], stage: str, *names: str) -> None:
    if result.get('artifactOnly'):
        raise ToolkitError(
            'transport.artifact_only',
            f'{stage} response exceeded the inline limit; read its retained artifacts',
            stage=stage,
            detail=result,
        )
    missing = [name for name in names if name not in result]
    if missing:
        raise ToolkitError(
            f'{stage}.invalid_response', f'{stage} response lacks {", ".join(missing)}',
            stage=stage, detail=result,
        )


class AuthoringSession:
    """Context manager over one authoring cli session process & one workspace it opened."""

    def __init__(
        self,
        manifest_path: Path | str,
        *,
        host_config: Path | str | None = None,
        output_root: Path | str | None = None,
        timeout: float | None = None,
    ) -> None:
        if host_config is None and output_root is not None:
            raise ToolkitError('layout.output_outside_roots', 'output_root needs a host_config')
        self.layout = (
            default_host_layout(manifest_path)
            if host_config is None
            else layout_from_host_config(host_config, manifest_path, output_root)
        )
        self.timeout = timeout
        self.workspace_id: str | None = None
        self._cli: CliSession | None = None
        self._closed = False

    def __enter__(self) -> 'AuthoringSession':
        try:
            self.open()
        except BaseException as error:
            _close_quietly_if_failing(self, error)
            raise
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        _close_quietly_if_failing(self, exc)

    def _call(self, stage: str, **options: str) -> dict[str, Any]:
        if self._closed:
            raise ToolkitError('session.closed', 'authoring session is closed', stage=stage)
        if self._cli is None:
            self._cli = CliSession(self.layout.host_config, self.layout.host_sha256)
        return self._cli.request(stage, timeout=self.timeout, **options)

    @property
    def profile_override(self) -> str | None:
        return self._cli.profile_override if self._cli is not None else None

    def _bound(self, stage: str, **options: str) -> dict[str, Any]:
        # * always name the workspace: given a manifest instead, the cli opens a second workspace
        if self.workspace_id is None:
            self.open()
        return self._call(stage, workspace=self.workspace_id, **options)

    def open(self) -> dict[str, Any]:
        if self.workspace_id is not None:
            raise ToolkitError('session.already_open', self.workspace_id, stage='open')
        opened = self._call('open', manifest=str(self.layout.manifest_path))
        _require(opened, 'open', 'workspaceId')
        if not isinstance(opened['workspaceId'], str) or not WORKSPACE_ID.fullmatch(opened['workspaceId']):
            raise ToolkitError('open.invalid_response', 'workspace identity is malformed', stage='open')
        self.workspace_id = opened['workspaceId']
        return opened

    def plan(self) -> dict[str, Any]:
        planned = self._bound('plan')
        _require(planned, 'plan', 'planId', 'candidateSha256')
        return planned

    def build(self, plan_id: str | None = None) -> Artifact:
        plan_id = plan_id or self.plan()['planId']
        built = self._bound('build', plan=plan_id)
        _require(built, 'build', 'buildId', 'candidateSha256', 'candidate')
        candidate = built['candidate']
        if (
            not isinstance(candidate, dict)
            or not isinstance(candidate.get('path'), str)
            or not BUILD_ID.fullmatch(str(built['buildId']))
        ):
            raise ToolkitError('build.invalid_response', 'build identity is malformed', stage='build')
        path = Path(candidate['path'])
        actual = sha256_file(path)
        if actual != built['candidateSha256'] or candidate.get('sha256') != actual:
            raise ToolkitError(
                'build.candidate_mismatch', f'{path} does not hold the built bytes', stage='build'
            )
        return Artifact(
            session=self,
            path=path,
            sha256=actual,
            byte_length=path.stat().st_size,
            workspace_id=str(self.workspace_id),
            plan_id=plan_id,
            build_id=built['buildId'],
            diff=built.get('diff') if isinstance(built.get('diff'), dict) else None,
            result=built,
        )

    def evaluate(self, build_id: str) -> Evaluation:
        return Evaluation.from_result(self._bound('evaluate', build=build_id))

    def default_export_name(self) -> str:
        # the manifest's own output recommendation when it is a safe relative name
        data = read_bounded(self.layout.manifest_path, MAX_MANIFEST_BYTES, 'layout.manifest_too_large')
        try:
            recommended = json.loads(data).get('output', {}).get('path')
            _safe_name(recommended)
            return recommended
        except (ValueError, AttributeError, ToolkitError):
            return f'{self.layout.manifest_path.parent.name or "project"}.sb3'

    def destination(self, name: str) -> Path:
        """Resolve a relative .sb3 name under the output root, refusing any escape."""
        parts = _safe_name(name)
        root = self.layout.output_root
        parent = root
        for part in parts[:-1]:
            parent = _real_directory(parent / part)
        if parent.resolve() != parent or not _within(root, parent) or _within(self.layout.evidence_root, parent):
            raise ToolkitError('export.unsafe_name', f'{name!r} escapes {root}', stage='export')
        return parent / parts[-1]

    def _check_export_pending(self, build_id: str, expected_sha256: str) -> bool:
        if not isinstance(build_id, str) or not BUILD_ID.fullmatch(build_id):
            raise ToolkitError(
                'export.invalid_build', f'invalid build identity {build_id!r}', stage='export'
            )
        if not isinstance(expected_sha256, str) or not SHA256_HEX.fullmatch(expected_sha256):
            raise ToolkitError(
                'export.invalid_digest',
                'expected_sha256 must be a 64-character lowercase hex digest',
                stage='export',
            )
        status = self.inspect_collection('status')['items'][0]
        if status.get('pendingPublication') is not None:
            return True
        try:
            verified = self._bound('verify-export', build=build_id)
        except ToolkitError as error:
            code = error.detail.get('code')
            if code in {'authoring.build_unavailable', 'authoring.evaluation_required', 'authoring.workspace_closed'}:
                raise ToolkitError(code, error.message, stage='export', detail=error.detail) from error
            raise
        if verified.get('buildId') != build_id or verified.get('candidateSha256') != expected_sha256:
            raise ToolkitError(
                'export.candidate_mismatch', f'{build_id} candidate hash differs from expected_sha256',
                stage='export', detail=verified,
            )
        return False

    def export(self, build_id: str, name: str, *, expected_sha256: str) -> Export:
        """Publish an accepted build; an identical existing file is kept, any other refuses."""
        _safe_name(name)
        pending = self._check_export_pending(build_id, expected_sha256)
        destination = self.destination(name)
        if destination.is_symlink() or (destination.exists() and not destination.is_file()):
            raise ToolkitError('export.destination_exists', f'{destination} is not a regular file', stage='export')
        if destination.exists():
            held = sha256_file(destination, stage='export')
            if held != expected_sha256:
                raise ToolkitError(
                    'export.destination_exists',
                    f'{destination} already holds other bytes; choose a new name',
                    stage='export',
                    detail={'sha256': held},
                )
            # a pending publication may be this very file; the toolkit's retry path reconciles it
            if not pending:
                return Export(destination, held, destination.stat().st_size, None, 'complete', True, {})
        exported = self._bound(
            'export',
            build=build_id,
            output=str(destination),
            **{'expected-sha256': expected_sha256},
        )
        if exported.get('status') == 'recovery-required' and exported.get('recoverable'):
            exported = self.recover(str(exported.get('exportId')))
        if exported.get('status') != 'complete' or exported.get('candidateSha256') != expected_sha256:
            raise ToolkitError(
                'export.incomplete', f'export status is {exported.get("status")}',
                stage='export', detail=exported,
            )
        actual = sha256_file(destination, stage='export')
        if actual != expected_sha256:
            raise ToolkitError('export.bytes_changed', f'{destination} differs from the build', stage='export')
        return Export(
            destination, actual, destination.stat().st_size,
            exported.get('exportId'), 'complete', False, exported,
        )

    def recover(self, export_id: str) -> dict[str, Any]:
        return self._bound('recover-export', export=export_id)

    def replay(self, build_id: str, *, expected_sha256: str | None = None) -> dict[str, Any]:
        replayed = self._bound('replay', build=build_id)
        if (
            replayed.get('disposition') != 'matched'
            or replayed.get('replayWrites') != 0
            or replayed.get('agents') != 0
            or (expected_sha256 is not None and replayed.get('candidateSha256') != expected_sha256)
        ):
            raise ToolkitError(
                'replay.diverged', 'exact replay did not match the build', stage='replay',
                detail=replayed,
            )
        return replayed

    def inspect_collection(
        self,
        collection: str,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        plan_id: str | None = None,
    ) -> dict[str, Any]:
        if collection not in COLLECTIONS:
            raise ToolkitError('inspect.invalid_collection', collection, stage='inspect')
        options = {'collection': collection}
        if cursor:
            options['cursor'] = cursor
        if limit is not None:
            options['limit'] = str(int(limit))
        if plan_id:
            options['plan'] = plan_id
        page = self._bound('inspect', **options)
        _require(page, 'inspect', 'items')
        return page

    def inspect_all(self, collection: str, *, plan_id: str | None = None, max_items: int = 4096) -> list[Any]:
        items: list[Any] = []
        cursor: str | None = None
        while True:
            page = self.inspect_collection(collection, cursor=cursor, plan_id=plan_id)
            items.extend(page['items'])
            cursor = page.get('nextCursor')
            if not cursor and len(items) <= max_items:
                return items
            if len(items) >= max_items:
                raise ToolkitError(
                    'inspect.too_many_items', f'{collection} exceeds {max_items} items', stage='inspect'
                )

    def close(self) -> dict[str, Any] | None:
        """Close the workspace (its evidence & builds stay), then end the session process."""
        if self._closed:
            return None
        failure: ToolkitError | None = None
        result: dict[str, Any] | None = None
        try:
            if self.workspace_id is not None and self._cli is not None and self._cli.alive:
                result = self._call('close', workspace=self.workspace_id)
                if result.get('closed') is not True:
                    failure = ToolkitError('close.incomplete', 'workspace did not close', detail=result)
        except ToolkitError as error:
            failure = error
        finally:
            self._closed = True
            if self._cli is not None:
                try:
                    self._cli.shutdown()
                except ToolkitError as error:
                    failure = failure or error
        if failure:
            raise failure
        return result


def build_workspace(
    manifest_path: Path | str,
    *,
    host_config: Path | str | None = None,
    timeout: float | None = None,
) -> Artifact:
    """Open, plan & build a workspace manifest; the artifact keeps the session open until closed.

    W/o `host_config`, a greenfield manifest builds under `default_host_layout` w/ no setup.
    """
    session = AuthoringSession(manifest_path, host_config=host_config, timeout=timeout)
    try:
        session.open()
        return session.build()
    except BaseException as error:
        _close_quietly_if_failing(session, error)
        raise
