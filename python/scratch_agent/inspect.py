# python/scratch_agent/inspect.py
# read a built .sb3 back as summary, scratchblocks, diagnostics & deltas through the toolkit's public apis

import dataclasses
import hashlib
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ._transport import INSPECT_SCRIPT, ToolkitError, read_bounded, run_script, sha256_file

if TYPE_CHECKING:
    from .build import Artifact, HostLayout

MAX_REPORT_BYTES = 1024 * 1024 * 1024
MAX_DIFF_BYTES = 256 * 1024 * 1024


@dataclass(frozen=True)
class Inspection:
    """One read-only inspection; `report` (also at `report_path`) holds every script, diagnostic & delta."""

    report_path: Path
    report_sha256: str
    project_sha256: str
    target_fingerprints: dict[str, str]
    summary: str
    # [{name, scripts: [scratchblocks text]}] within the `max_lines` budget, in target order
    scratchblocks: list[dict[str, Any]]
    # (target name, script index, line count) of each script the budget left out; all stay in `report`
    scratchblocks_omitted: tuple[tuple[str, int, int], ...]
    # validate & static findings, each tagged w/ its layer
    diagnostics: list[dict[str, Any]]
    # {validate: {error, warning, info}, static: {...}}
    diagnostic_counts: dict[str, dict[str, int]]
    metrics: dict[str, Any]
    # complete computeProjectDelta against the baseline, plus baselineSha256
    delta: dict[str, Any] | None
    # the build's retained complete authoring diff (plan diff.json)
    authoring_diff: Any | None
    report: dict[str, Any]
    source_map: dict[str, Any] | None = None

    @property
    def scratchblocks_truncated(self) -> bool:
        return bool(self.scratchblocks_omitted)


def _sb3(path: 'Path | str', role: str) -> Path:
    try:
        resolved = Path(path).expanduser().resolve(strict=True)
    except OSError as error:
        raise ToolkitError('inspect.input_missing', f'{role}: {error}', stage='inspect') from error
    if not resolved.is_file() or resolved.suffix != '.sb3':
        raise ToolkitError('inspect.input_invalid', f'{role} {resolved} is not an .sb3 file', stage='inspect')
    return resolved


def _budgeted(targets: list[dict[str, Any]], max_lines: int):
    # whole scripts within one line budget across targets; the rest are named, never dropped silently
    budget = max_lines
    shown: list[dict[str, Any]] = []
    omitted: list[tuple[str, int, int]] = []
    for target in targets:
        scripts = []
        for index, script in enumerate(target['scripts']):
            lines = script.count('\n') + 1
            if lines <= budget:
                budget -= lines
                scripts.append(script)
            else:
                omitted.append((target['name'], index, lines))
        shown.append({'name': target['name'], 'scripts': scripts})
    return shown, tuple(omitted)


def _load_report(control: dict[str, Any], directory: Path, source: Path) -> dict[str, Any]:
    report_path = Path(str(control.get('report', '')))
    if report_path.parent != directory or not report_path.is_file():
        raise ToolkitError('inspect.invalid_response', 'report path escapes its directory', stage='inspect')
    data = read_bounded(report_path, MAX_REPORT_BYTES, 'inspect.report_too_large')
    if hashlib.sha256(data).hexdigest() != control.get('reportSha256'):
        raise ToolkitError('inspect.report_changed', f'{report_path} differs from its hash', stage='inspect')
    try:
        report = json.loads(data)
    except ValueError as error:
        raise ToolkitError('inspect.invalid_report', f'{report_path}: {error}', stage='inspect') from error
    if not isinstance(report, dict) or report.get('sha256') != sha256_file(source):
        raise ToolkitError('inspect.input_changed', f'{source} changed during inspection', stage='inspect')
    return report


def inspect_sb3(
    path: 'Path | str',
    *,
    report_dir: 'Path | str',
    baseline: 'Path | str | None' = None,
    host_config: 'Path | str | HostLayout | None' = None,
    _environment: dict[str, str] | None = None,
    max_lines: int = 400,
    timeout: float | None = None,
) -> Inspection:
    """Inspect one .sb3 (optionally against a baseline .sb3), writing a new complete report under `report_dir`."""
    source = _sb3(path, 'input')
    directory = Path(report_dir).expanduser()
    if directory.is_symlink():
        raise ToolkitError('inspect.unsafe_path', f'{directory} is a symlink', stage='inspect')
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = directory.resolve()
    args = ['--input', str(source), '--report-dir', str(directory)]
    if host_config is not None:
        from .build import HostLayout, MAX_HOST_CONFIG_BYTES, _read_regular_nofollow

        if isinstance(host_config, HostLayout):
            config, digest = host_config.host_config, host_config.host_sha256
        else:
            config = Path(host_config).expanduser().absolute()
            data = _read_regular_nofollow(config, MAX_HOST_CONFIG_BYTES, 'layout.host_config_too_large', stage='inspect')
            digest = hashlib.sha256(data).hexdigest()
        args += ['--host-config', str(config), '--host-sha256', digest]
    if baseline is not None:
        args += ['--baseline', str(_sb3(baseline, 'baseline'))]
    control = run_script(INSPECT_SCRIPT, args, timeout=timeout, stage='inspect', environment=_environment)
    report = _load_report(control, directory, source)
    try:
        shown, omitted = _budgeted(report['scratchblocks']['targets'], max_lines)
        return Inspection(
            report_path=Path(control['report']),
            report_sha256=control['reportSha256'],
            project_sha256=report['sha256'],
            target_fingerprints=report['targetFingerprints'],
            summary=report['summary'],
            scratchblocks=shown,
            scratchblocks_omitted=omitted,
            diagnostics=report['diagnostics'],
            diagnostic_counts=report['diagnosticCounts'],
            metrics=report['metrics'],
            delta=report.get('delta'),
            authoring_diff=None,
            report=report,
        )
    except (KeyError, TypeError) as error:
        raise ToolkitError('inspect.invalid_report', f'report lacks {error}', stage='inspect') from error


def _retained_json(ref: dict[str, Any], kind: str = 'diff') -> Any:
    # a retained artifact ref names its own path & hash; read it only if both still agree
    if not isinstance(ref.get('path'), str) or not Path(ref['path']).is_absolute():
        raise ToolkitError(f'inspect.invalid_{kind}', f'retained {kind} ref has no absolute path', stage='inspect')
    path = Path(ref['path'])
    data = read_bounded(path, MAX_DIFF_BYTES, f'inspect.{kind}_too_large')
    if hashlib.sha256(data).hexdigest() != ref.get('sha256'):
        raise ToolkitError(f'inspect.{kind}_changed', f'{path} differs from its retained hash', stage='inspect')
    try:
        return json.loads(data)
    except ValueError as error:
        raise ToolkitError(f'inspect.invalid_{kind}', f'{path}: {error}', stage='inspect') from error


def inspect_artifact(
    artifact: 'Artifact',
    *,
    baseline: 'Path | str | Artifact | None' = None,
    max_lines: int = 400,
    timeout: float | None = None,
) -> Inspection:
    """Inspect a built artifact & attach its retained complete authoring diff."""
    baseline_path = getattr(baseline, 'path', baseline)
    # bind inspection to the environment used to launch the build, including an absent override
    environment = os.environ.copy()
    environment.pop('SCRATCH_AGENT_RESOURCE_PROFILE', None)
    if artifact.session.profile_override is not None:
        environment['SCRATCH_AGENT_RESOURCE_PROFILE'] = artifact.session.profile_override
    inspection = inspect_sb3(
        artifact.path,
        _environment=environment,
        report_dir=artifact.session.layout.inspection_root,
        baseline=baseline_path,
        host_config=artifact.session.layout,
        max_lines=max_lines,
        timeout=timeout,
    )
    if hasattr(baseline, 'sha256') and (inspection.delta or {}).get('baselineSha256') != baseline.sha256:
        raise ToolkitError('inspect.baseline_changed', 'selected baseline changed', stage='inspect')
    if inspection.project_sha256 != artifact.sha256:
        raise ToolkitError('inspect.input_changed', 'retained candidate changed', stage='inspect')
    diff = _retained_json(artifact.diff) if artifact.diff else None
    ref = artifact.result.get('sourceMap')
    source_map = _retained_json(ref, 'source_map') if ref else None
    if source_map is not None and (source_map.get('kind') != 'scratch-workspace-source-map'
                                   or source_map.get('candidateSha256') != artifact.sha256):
        raise ToolkitError('inspect.invalid_source_map', 'mapping belongs to another artifact', stage='inspect')
    return dataclasses.replace(inspection, authoring_diff=diff, source_map=source_map)
