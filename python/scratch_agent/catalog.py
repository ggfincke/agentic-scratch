# python/scratch_agent/catalog.py
# load the generated block catalog & check workspace v2 sources before the typescript compiler sees them

import argparse
import functools
import hashlib
import json
import math
import re
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path

from ._ids import is_logical_id

# * shape rules mirror packages/ir/src/authoring/workspace-validation.ts; budgets & entity resolution stay in TS
_CATALOG_PATH = Path(__file__).with_name('_catalog.json')
_SHA256 = re.compile(r'[a-f0-9]{64}')
_COLOR = re.compile(r'#[0-9a-fA-F]{6}')
_STAGE_PROPERTIES = frozenset({'volume', 'tempo', 'videoTransparency', 'videoState'})
_SPRITE_PROPERTIES = frozenset({'volume', 'visible', 'x', 'y', 'size', 'direction', 'draggable', 'rotationStyle'})
_PROPERTY_CHOICES = {
    'visible': (True, False),
    'draggable': (True, False),
    'rotationStyle': ('all around', 'left-right', "don't rotate"),
    'videoState': ('on', 'off', 'on-flipped'),
}
_FIELD_SCALAR = {'text': str, 'enum': str, 'boolean': bool}


class Catalog:
    """The generated standard descriptors plus each opt-in extension profile, keyed by opcode."""

    def __init__(self, data: dict) -> None:
        self.data = data
        self.content_sha256: str = data['contentSha256']
        self.standard_authority_sha256: str = data['standard']['authoritySha256']
        self.special_tokens: dict[str, list[str]] = data['workspace']['specialTokens']
        self.parameter_types: list[str] = data['workspace']['parameterTypes']
        self.connection_policy: dict[str, list[str]] = data['standard']['connectionPolicy']
        self.standard = {row['opcode']: row for row in data['standard']['descriptors']}
        self.profiles = {
            name: {row['opcode']: row for row in profile['descriptors']}
            for name, profile in data['extensionProfiles'].items()
        }

    def extension_profile_sha256(self, profile: str) -> str:
        return self.data['extensionProfiles'][profile]['profileSha256']

    def extension_ids(self, profile: str) -> list[str]:
        return self.data['extensionProfiles'][profile]['extensionIds']

    def descriptor(self, opcode: str, extension_profile: str | None = None) -> dict | None:
        """Look up the standard row first, then the opted-in extension profile, like the TS lowerer."""
        if not isinstance(opcode, str):
            return None
        row = self.standard.get(opcode)
        if row is None and isinstance(extension_profile, str):
            row = self.profiles.get(extension_profile, {}).get(opcode)
        return row

    def authorable(self, opcode: str, extension_profile: str | None = None) -> bool:
        row = self.descriptor(opcode, extension_profile)
        return row is not None and row['availability'] == 'supported' and row['safeBuilderKind'] == 'ordinaryBlock'

    def fits(self, shape: str, placement: str) -> bool:
        return placement == 'any' or shape in self.connection_policy[placement]


def _canonical_sha256(value: object) -> str:
    text = json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()


@functools.cache
def load_catalog() -> Catalog:
    return Catalog(json.loads(_CATALOG_PATH.read_text(encoding='utf-8')))


def check_catalog() -> None:
    """Raise ValueError when _catalog.json was edited by hand or lost rows since generation."""
    catalog = load_catalog()
    body = {key: value for key, value in catalog.data.items() if key != 'contentSha256'}
    if _canonical_sha256(body) != catalog.content_sha256:
        raise ValueError('_catalog.json content differs from its contentSha256; rerun scripts/python/catalog.ts')
    standard = catalog.data['standard']
    public = len(standard['publicCoreOpcodes']) + len(standard['publicExtensionOpcodes'])
    supported = sum(catalog.authorable(opcode) for opcode in catalog.standard)
    if len(catalog.standard) != len(standard['descriptors']) or supported != public:
        raise ValueError('standard descriptors differ from the public opcode inventory')
    for name, profile in catalog.data['extensionProfiles'].items():
        rows = catalog.profiles[name]
        if sum(row['availability'] == 'supported' for row in rows.values()) != profile['publicOpcodeCount']:
            raise ValueError(f'{name} descriptors differ from its public opcode count')
        if set(rows) & set(catalog.standard):
            raise ValueError(f'{name} redefines a standard opcode')


@dataclass(frozen=True)
class Issue:
    file: str
    path: str
    code: str
    message: str

    def __str__(self) -> str:
        return f'{self.file}: {self.path}: [{self.code}] {self.message}'


@dataclass(frozen=True)
class ProcedureRef:
    """What a call site needs from a procedure: its owning target and each parameter's type by local key."""

    target_id: str
    parameters: Mapping[str, str]
    # false when the loaded procedure or signature was malformed, so callers keep checking without cascading noise
    valid: bool = True


def procedure_ref(target_id: str | None, procedure: object) -> ProcedureRef:
    """Read the parameter types out of an already-loaded procedure file; malformed shapes yield an invalid ref."""
    owner = target_id if isinstance(target_id, str) else ''
    if not isinstance(procedure, dict):
        return ProcedureRef(owner, {}, valid=False)
    signature = procedure.get('signature')
    parts = signature.get('parts') if isinstance(signature, dict) else None
    if not isinstance(parts, list):
        return ProcedureRef(owner, {}, valid=False)
    parameters: dict[str, str] = {}
    valid = True
    for part in parts:
        if not isinstance(part, dict):
            valid = False
            continue
        kind = part.get('kind')
        if kind == 'label':
            continue
        if kind != 'parameter':
            valid = False
            continue
        local_key, param_type = part.get('localKey'), part.get('parameterType')
        if is_logical_id(local_key) and isinstance(param_type, str):
            parameters[local_key] = param_type
        else:
            valid = False
    return ProcedureRef(owner, parameters, valid=valid)


@dataclass
class WorkspaceReport:
    manifest: Path
    issues: list[Issue] = field(default_factory=list)
    files_checked: int = 0
    unreferenced_json: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.issues


@dataclass(frozen=True)
class _Scope:
    target_id: str
    target_kind: str
    procedures: Mapping[str, ProcedureRef]
    extension_profile: str | None
    owner: ProcedureRef | None = None


def _number(value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    # the strict workspace parser refuses unsafe integer literals before lowering
    return abs(value) < 2**53 and math.isfinite(value)


def _integer(value: object) -> bool:
    return _number(value) and float(value).is_integer()


def _scalar(value: object) -> bool:
    return isinstance(value, (str, bool)) or _number(value)


class _Checker:
    """Collects issues for one source file; every helper records & returns instead of raising."""

    def __init__(self, file: str) -> None:
        self.file = file
        self.issues: list[Issue] = []
        self.catalog = load_catalog()
        self.aliases: set[str] = set()

    def issue(self, path: str, code: str, message: str) -> None:
        self.issues.append(Issue(self.file, path, code, message))

    def object(self, value: object, path: str, keys: frozenset[str] | set[str] | tuple[str, ...]) -> dict | None:
        if not isinstance(value, dict):
            self.issue(path, 'shape', 'expected an object')
            return None
        for key in value:
            if key not in keys:
                self.issue(path, 'shape', f'unknown property {key}')
        return value

    def array(self, value: object, path: str) -> list:
        if not isinstance(value, list):
            self.issue(path, 'shape', 'expected an array')
            return []
        return value

    def text(self, value: object, path: str) -> bool:
        if not isinstance(value, str) or not value or '\0' in value:
            self.issue(path, 'shape', 'expected a nonempty string')
            return False
        return True

    def identity(self, value: object, path: str) -> bool:
        if not is_logical_id(value):
            self.issue(path, 'identity', 'logical IDs must use letters, digits, dots, colons, dashes or underscores')
            return False
        return True

    def choice(self, value: object, path: str, choices: tuple | list) -> bool:
        # * `True in (1, 2)` holds in python, so booleans only ever match booleans
        if not any(value == c and isinstance(value, bool) == isinstance(c, bool) for c in choices):
            self.issue(path, 'shape', f'expected one of {", ".join(map(str, choices))}')
            return False
        return True

    def number(self, value: object, path: str) -> None:
        if not _number(value):
            self.issue(path, 'shape', 'expected a finite number within the safe integer range')

    def scalar(self, value: object, path: str) -> None:
        if not _scalar(value):
            self.issue(path, 'shape', 'expected a string, finite number within the safe integer range or boolean')

    def sha256(self, value: object, path: str) -> None:
        if not isinstance(value, str) or not _SHA256.fullmatch(value):
            self.issue(path, 'shape', 'expected a lowercase SHA-256')

    def relative_path(self, value: object, path: str) -> bool:
        if not self.text(value, path):
            return False
        segments = value.split('/')
        if value.startswith('/') or '\\' in value or re.match(r'[A-Za-z]:', value) or any(
                s in ('', '.', '..') for s in segments):
            self.issue(path, 'shape', 'expected a normalized relative path without traversal')
            return False
        return True

    def point(self, value: object, path: str) -> None:
        if (v := self.object(value, path, ('x', 'y'))) is not None:
            self.number(v.get('x'), f'{path}/x')
            self.number(v.get('y'), f'{path}/y')

    def binding(self, value: object, path: str) -> None:
        if (v := self.object(value, path, ('expectedSemanticFingerprintSha256',))) is not None:
            self.sha256(v.get('expectedSemanticFingerprintSha256'), f'{path}/expectedSemanticFingerprintSha256')

    def unique(self, rows: list, path: str, seen: set[str]) -> None:
        for row in rows:
            key = row.get('id') if isinstance(row, dict) else None
            if isinstance(key, str):
                if key in seen:
                    self.issue(path, 'duplicate-id', f'duplicate logical ID {key}')
                seen.add(key)


# ---- manifest shape


def _rectangle(c: _Checker, value: object, path: str) -> None:
    if (v := c.object(value, path, ('x', 'y', 'width', 'height'))) is not None:
        for key in ('x', 'y', 'width', 'height'):
            if not _integer(v.get(key)):
                c.issue(f'{path}/{key}', 'shape', 'expected an integer')


def _transforms(c: _Checker, value: object, path: str) -> None:
    shapes = {'crop': ('kind', 'x', 'y', 'width', 'height'), 'resizeNearest': ('kind', 'width', 'height'),
              'flip': ('kind', 'horizontal', 'vertical'), 'paletteMap': ('kind', 'mappings')}
    for i, item in enumerate(c.array(value, path)):
        p = f'{path}/{i}'
        kind = item.get('kind') if isinstance(item, dict) else None
        if not isinstance(kind, str) or kind not in shapes:
            c.issue(p, 'shape', 'unsupported PNG transform')
            continue
        v = c.object(item, p, shapes[kind])
        if kind == 'crop':
            _rectangle(c, {k: x for k, x in v.items() if k != 'kind'}, p)
        elif kind == 'resizeNearest':
            _rectangle(c, {'x': 0, 'y': 0, 'width': v.get('width'), 'height': v.get('height')}, p)
        elif kind == 'flip':
            c.choice(v.get('horizontal'), f'{p}/horizontal', (True, False))
            c.choice(v.get('vertical'), f'{p}/vertical', (True, False))
        else:
            for j, row in enumerate(c.array(v.get('mappings'), f'{p}/mappings')):
                if (m := c.object(row, f'{p}/mappings/{j}', ('from', 'to'))) is not None:
                    for key in ('from', 'to'):
                        rgb = c.array(m.get(key), f'{p}/mappings/{j}/{key}')
                        if len(rgb) != 3 or not all(_integer(x) for x in rgb):
                            c.issue(f'{p}/mappings/{j}/{key}', 'shape', 'palette entries need three integer channels')


def _asset(c: _Checker, value: object, path: str) -> None:
    shapes = {'costume': ('id', 'kind', 'source', 'slice', 'pivot', 'transforms'),
              'costumeSheet': ('id', 'kind', 'source', 'slicing', 'frames'),
              'sound': ('id', 'kind', 'source', 'format', 'sampleRate', 'channels')}
    kind = value.get('kind') if isinstance(value, dict) else None
    if not isinstance(kind, str) or kind not in shapes:
        c.issue(path, 'shape', 'unsupported asset kind')
        return
    v = c.object(value, path, shapes[kind])
    c.identity(v.get('id'), f'{path}/id')
    if (source := c.object(v.get('source'), f'{path}/source', ('path', 'expectedSha256'))) is not None:
        c.relative_path(source.get('path'), f'{path}/source/path')
        if 'expectedSha256' in source:
            c.sha256(source['expectedSha256'], f'{path}/source/expectedSha256')
    if kind == 'costume':
        if 'slice' in v:
            _rectangle(c, v['slice'], f'{path}/slice')
        if 'pivot' in v:
            c.point(v['pivot'], f'{path}/pivot')
        if 'transforms' in v:
            _transforms(c, v['transforms'], f'{path}/transforms')
    elif kind == 'costumeSheet':
        slicing = v.get('slicing')
        if isinstance(slicing, dict) and slicing.get('kind') == 'rectangles':
            c.object(slicing, f'{path}/slicing', ('kind', 'rectangles'))
            for i, row in enumerate(c.array(slicing.get('rectangles'), f'{path}/slicing/rectangles')):
                _rectangle(c, row, f'{path}/slicing/rectangles/{i}')
        elif isinstance(slicing, dict) and slicing.get('kind') == 'grid':
            optional = ('startX', 'startY', 'spacingX', 'spacingY')
            c.object(slicing, f'{path}/slicing', ('kind', 'cellWidth', 'cellHeight', 'columns', 'rows', *optional))
            for key in ('cellWidth', 'cellHeight', 'columns', 'rows', *optional):
                if key in slicing or key not in optional:
                    if not _integer(slicing.get(key)):
                        c.issue(f'{path}/slicing/{key}', 'shape', 'expected an integer')
        else:
            c.issue(f'{path}/slicing', 'shape', 'unsupported sheet slicing')
        frames = c.array(v.get('frames'), f'{path}/frames')
        if not frames:
            c.issue(f'{path}/frames', 'shape', 'sheet must declare its frames')
        for i, frame in enumerate(frames):
            if (f := c.object(frame, f'{path}/frames/{i}', ('id', 'pivot', 'transforms'))) is not None:
                c.identity(f.get('id'), f'{path}/frames/{i}/id')
                if 'pivot' in f:
                    c.point(f['pivot'], f'{path}/frames/{i}/pivot')
                if 'transforms' in f:
                    _transforms(c, f['transforms'], f'{path}/frames/{i}/transforms')
    else:
        c.choice(v.get('format'), f'{path}/format', ('wav', 'mp3'))
        if 'sampleRate' in v and not _integer(v['sampleRate']):
            c.issue(f'{path}/sampleRate', 'shape', 'expected an integer')
        if 'channels' in v:
            c.choice(v['channels'], f'{path}/channels', (1, 2))


def _assets(c: _Checker, rows: list, path: str) -> None:
    seen: set[str] = set()
    for i, row in enumerate(rows):
        _asset(c, row, f'{path}/{i}')
        if not isinstance(row, dict):
            continue
        frames = row.get('frames') if row.get('kind') == 'costumeSheet' else None
        ids = [row.get('id'), *(f.get('id') for f in frames if isinstance(f, dict))] if isinstance(frames, list) \
            else [row.get('id')]
        for key in ids:
            if isinstance(key, str):
                if key in seen:
                    c.issue(path, 'duplicate-id', f'duplicate asset or sheet frame ID {key}')
                seen.add(key)


def _clip(c: _Checker, value: object, path: str) -> None:
    if (v := c.object(value, path, ('targetId', 'id', 'name', 'loop', 'frames'))) is None:
        return
    c.identity(v.get('targetId'), f'{path}/targetId')
    c.identity(v.get('id'), f'{path}/id')
    c.text(v.get('name'), f'{path}/name')
    c.choice(v.get('loop'), f'{path}/loop', (True, False))
    frames = c.array(v.get('frames'), f'{path}/frames')
    if not frames:
        c.issue(path, 'shape', 'clip must have frames')
    for i, frame in enumerate(frames):
        if (f := c.object(frame, f'{path}/frames/{i}', ('logicalAssetId', 'durationMs'))) is not None:
            c.identity(f.get('logicalAssetId'), f'{path}/frames/{i}/logicalAssetId')
            if not _integer(f.get('durationMs')):
                c.issue(f'{path}/frames/{i}/durationMs', 'shape', 'expected an integer')


def _declarations(c: _Checker, rows: list, path: str, seen: set[str]) -> None:
    shapes = {'variable': ('id', 'kind', 'name', 'initialValue', 'existing'),
              'list': ('id', 'kind', 'name', 'initialItems', 'existing'),
              'broadcast': ('id', 'kind', 'name', 'existing')}
    for j, row in enumerate(rows):
        p = f'{path}/{j}'
        kind = row.get('kind') if isinstance(row, dict) else None
        if not c.choice(kind, f'{p}/kind', tuple(shapes)):
            continue
        d = c.object(row, p, shapes[kind])
        c.identity(d.get('id'), f'{p}/id')
        c.text(d.get('name'), f'{p}/name')
        if 'existing' in d:
            c.binding(d['existing'], f'{p}/existing')
        if 'initialValue' in d:
            c.scalar(d['initialValue'], f'{p}/initialValue')
        for k, item in enumerate(c.array(d.get('initialItems', []), f'{p}/initialItems')):
            c.scalar(item, f'{p}/initialItems/{k}')
    c.unique(rows, path, seen)


def _properties(c: _Checker, value: object, path: str, kind: object) -> None:
    allowed = _STAGE_PROPERTIES if kind == 'stage' else _SPRITE_PROPERTIES
    if (properties := c.object(value, path, allowed)) is None:
        return
    for key, prop in properties.items():
        if key in allowed and key in _PROPERTY_CHOICES:
            c.choice(prop, f'{path}/{key}', _PROPERTY_CHOICES[key])
        elif key in allowed:
            c.number(prop, f'{path}/{key}')


def _target(c: _Checker, target: object, path: str, seen: dict[str, set[str]]) -> None:
    keys = ('id', 'kind', 'name', 'existing', 'logicMode', 'declarations', 'costumes', 'sounds', 'procedures',
            'scripts', 'properties', 'currentCostume')
    if (t := c.object(target, path, keys)) is None:
        return
    c.identity(t.get('id'), f'{path}/id')
    c.choice(t.get('kind'), f'{path}/kind', ('stage', 'sprite'))
    c.text(t.get('name'), f'{path}/name')
    if 'existing' in t:
        c.binding(t['existing'], f'{path}/existing')
    if 'logicMode' in t:
        c.choice(t['logicMode'], f'{path}/logicMode', ('append', 'replace'))
    _declarations(c, c.array(t.get('declarations', []), f'{path}/declarations'), f'{path}/declarations',
                  seen['declarations'])
    for key, member_keys in (('costumes', ('assetId', 'name', 'pivot')), ('sounds', ('assetId', 'name'))):
        for j, entry in enumerate(c.array(t.get(key, []), f'{path}/{key}')):
            if (m := c.object(entry, f'{path}/{key}/{j}', member_keys)) is not None:
                c.identity(m.get('assetId'), f'{path}/{key}/{j}/assetId')
                c.text(m.get('name'), f'{path}/{key}/{j}/name')
                if 'pivot' in m:
                    c.point(m['pivot'], f'{path}/{key}/{j}/pivot')
    for key in ('procedures', 'scripts'):
        rows = c.array(t.get(key, []), f'{path}/{key}')
        for j, row in enumerate(rows):
            if (r := c.object(row, f'{path}/{key}/{j}', ('id', 'path'))) is not None:
                c.identity(r.get('id'), f'{path}/{key}/{j}/id')
                c.relative_path(r.get('path'), f'{path}/{key}/{j}/path')
        c.unique(rows, f'{path}/{key}', seen[key])
    if 'currentCostume' in t:
        c.text(t['currentCostume'], f'{path}/currentCostume')
    if 'properties' in t:
        _properties(c, t['properties'], f'{path}/properties', t.get('kind'))


def _runtime_and_extensions(c: _Checker, v: dict) -> None:
    runtimes = c.array(v.get('runtimeTargets', []), 'workspace/runtimeTargets')
    seen: set[str] = set()
    for i, row in enumerate(runtimes):
        p = f'workspace/runtimeTargets/{i}'
        if (r := c.object(row, p, ('schemaVersion', 'runtime', 'scheduler', 'tickRate'))) is None:
            continue
        c.choice(r.get('schemaVersion'), f'{p}/schemaVersion', (1,))
        c.choice(r.get('runtime'), f'{p}/runtime', ('scratch-official', 'turbowarp'))
        c.choice(r.get('scheduler'), f'{p}/scheduler', ('deterministic', 'natural'))
        c.choice(r.get('tickRate'), f'{p}/tickRate', (30, 60))
        key = _canonical_sha256(r)
        if key in seen:
            c.issue('workspace/runtimeTargets', 'duplicate', 'duplicate runtime profile')
        seen.add(key)
    profiles = tuple(c.catalog.profiles)
    if 'extensionProfile' in v:
        c.choice(v['extensionProfile'], 'workspace/extensionProfile', profiles)
        # * fail closed: an official Scratch target can never load these extensions
        if not runtimes or any(not isinstance(r, dict) or r.get('runtime') != 'turbowarp' for r in runtimes):
            c.issue('workspace/extensionProfile', 'extension-profile',
                    'the TurboWarp extension profile requires every runtime target to be turbowarp')
    if 'extensionStorage' in v:
        path = 'workspace/extensionStorage'
        profile = v.get('extensionProfile')
        if profile not in profiles:
            c.issue(path, 'extension-profile', 'extension storage requires extensionProfile')
            return
        if (storage := c.object(v['extensionStorage'], path, c.catalog.extension_ids(profile))) is None:
            return
        for ext, entry in storage.items():
            if not isinstance(entry, dict):
                c.issue(f'{path}/{ext}', 'shape', 'expected an object')
                continue
            for key, value in entry.items():
                c.text(key, f'{path}/{ext}')
                c.scalar(value, f'{path}/{ext}/{key}')


def validate_manifest(manifest: object, *, file: str = 'scratch-workspace.json') -> list[Issue]:
    """Check one loaded workspace manifest's shape; it never reads the files it names."""
    c = _Checker(file)
    keys = ('schemaVersion', 'baseline', 'targets', 'assets', 'clips', 'assetManifestPaths', 'clipManifestPaths',
            'runtimeTargets', 'extensionProfile', 'extensionStorage', 'editorSourcePath', 'scenarios', 'assertions',
            'output')
    if (v := c.object(manifest, 'workspace', keys)) is None:
        return c.issues
    c.choice(v.get('schemaVersion'), 'workspace/schemaVersion', (2,))
    baseline = v.get('baseline')
    if isinstance(baseline, dict) and baseline.get('kind') == 'greenfield':
        c.object(baseline, 'workspace/baseline', ('kind',))
    elif isinstance(baseline, dict) and baseline.get('kind') == 'selectedProject':
        c.object(baseline, 'workspace/baseline', ('kind', 'path', 'expectedArtifactSha256'))
        c.relative_path(baseline.get('path'), 'workspace/baseline/path')
        c.sha256(baseline.get('expectedArtifactSha256'), 'workspace/baseline/expectedArtifactSha256')
    else:
        c.issue('workspace/baseline', 'shape', 'unsupported baseline kind')
    targets = c.array(v.get('targets'), 'workspace/targets')
    seen: dict[str, set[str]] = {'declarations': set(), 'procedures': set(), 'scripts': set()}
    for i, target in enumerate(targets):
        _target(c, target, f'workspace/targets/{i}', seen)
    c.unique(targets, 'workspace/targets', set())
    if sum(isinstance(t, dict) and t.get('kind') == 'stage' for t in targets) != 1:
        c.issue('workspace/targets', 'stage', 'declare exactly one stage')
    _assets(c, c.array(v.get('assets', []), 'workspace/assets'), 'workspace/assets')
    for i, clip in enumerate(c.array(v.get('clips', []), 'workspace/clips')):
        _clip(c, clip, f'workspace/clips/{i}')
    for key in ('assetManifestPaths', 'clipManifestPaths'):
        paths = c.array(v.get(key, []), f'workspace/{key}')
        for i, p in enumerate(paths):
            c.relative_path(p, f'workspace/{key}/{i}')
        if len({p for p in paths if isinstance(p, str)}) != len(paths):
            c.issue(f'workspace/{key}', 'duplicate', 'duplicate manifest path')
    _runtime_and_extensions(c, v)
    if 'editorSourcePath' in v:
        c.relative_path(v['editorSourcePath'], 'workspace/editorSourcePath')
    scenarios = c.array(v.get('scenarios', []), 'workspace/scenarios')
    for i, row in enumerate(scenarios):
        if (s := c.object(row, f'workspace/scenarios/{i}', ('id', 'scenario'))) is not None:
            c.identity(s.get('id'), f'workspace/scenarios/{i}/id')
            if 'scenario' not in s:
                c.issue(f'workspace/scenarios/{i}', 'shape', 'scenario is required')
    c.unique(scenarios, 'workspace/scenarios', set())
    scenario_ids = {s.get('id') for s in scenarios if isinstance(s, dict) and isinstance(s.get('id'), str)}
    for i, row in enumerate(c.array(v.get('assertions', []), 'workspace/assertions')):
        if (a := c.object(row, f'workspace/assertions/{i}', ('scenarioId', 'assertion'))) is not None:
            if not isinstance(a.get('scenarioId'), str) or a['scenarioId'] not in scenario_ids or 'assertion' not in a:
                c.issue(f'workspace/assertions/{i}', 'shape', 'assertion must bind a declared scenario')
    if 'output' in v and (out := c.object(v['output'], 'workspace/output', ('path',))) is not None:
        c.relative_path(out.get('path'), 'workspace/output/path')
    return c.issues


def _validate_side_manifest(value: object, kind: str, file: str) -> list[Issue]:
    c = _Checker(file)
    root = 'assetManifest' if kind == 'assets' else 'clipManifest'
    if (v := c.object(value, root, ('schemaVersion', 'kind', kind))) is None:
        return c.issues
    c.choice(v.get('schemaVersion'), f'{root}/schemaVersion', (2,))
    c.choice(v.get('kind'), f'{root}/kind', (kind,))
    rows = c.array(v.get(kind), f'{root}/{kind}')
    if kind == 'assets':
        _assets(c, rows, f'{root}/assets')
    else:
        for i, row in enumerate(rows):
            _clip(c, row, f'{root}/clips/{i}')
    return c.issues


# ---- editor sidecar (packages/ir/src/authoring/workspace-editor.ts)

# the edit contract's comment bound, in UTF-16 code units as javascript counts a string's length
_EDITOR_TEXT_LIMIT = 4096
_EDITOR_ROWS = 8192
_LAYOUT_KEYS = ('x', 'y', 'width', 'height', 'minimized')
_SETTINGS_KEYS = ('framerate', 'turbo', 'interpolation', 'hq', 'width', 'height', 'runtimeOptions')
_RUNTIME_OPTION_KEYS = ('maxClones', 'miscLimits', 'fencing')


@dataclass(frozen=True)
class EditorOwner:
    """What sidecar notes may name in one script or procedure: its local aliases & its root block's alias."""

    aliases: frozenset[str]
    # a script's hat (or first block) alias names the same block a root note takes
    root_alias: str | None = None


def local_aliases(value: object) -> list[str]:
    """Every localAlias in a loaded script or procedure file, in walk order (repeats kept)."""
    found: list[str] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            if 'nodeKind' in node and isinstance(node.get('localAlias'), str):
                found.append(node['localAlias'])
            for child in node.values():
                walk(child)
        elif isinstance(node, (list, tuple)):
            for child in node:
                walk(child)

    walk(value)
    return found


def editor_owner(source: object) -> EditorOwner:
    """The aliases a loaded script or procedure file offers sidecar notes."""
    root = source.get('root') if isinstance(source, dict) else None
    kind = root.get('rootKind') if isinstance(root, dict) else None
    top = root.get('hat') if kind == 'eventScript' else root.get('value') if kind else None
    if kind == 'statementSequence':
        blocks = top.get('blocks') if isinstance(top, dict) else None
        top = blocks[0] if isinstance(blocks, list) and blocks else None
    alias = top.get('localAlias') if isinstance(top, dict) else None
    return EditorOwner(frozenset(local_aliases(source)), alias if isinstance(alias, str) else None)


def _bounded(c: _Checker, value: object, path: str, low: float, high: float, integer: bool = False) -> None:
    if not _number(value) or not low <= value <= high or (integer and not float(value).is_integer()):
        c.issue(path, 'shape', f'expected a number from {low} to {high}')


def _flag(c: _Checker, value: object, path: str) -> None:
    if not isinstance(value, bool):
        c.issue(path, 'shape', 'expected a boolean')


def _comment_text(c: _Checker, value: object, path: str) -> None:
    if not isinstance(value, str) or not value or '\0' in value or \
            len(value.encode('utf-16-le', 'surrogatepass')) // 2 > _EDITOR_TEXT_LIMIT:
        c.issue(path, 'shape', f'expected a nonempty string of at most {_EDITOR_TEXT_LIMIT} characters')
    elif any(line.endswith(' // _twconfig_') for line in value.replace('\r\n', '\n').split('\n')):
        c.issue(path, 'shape', 'ordinary comment text cannot end a line with the TurboWarp settings marker')


# placed: a detached note has no block to sit beside, so it needs x & y
def _partial_layout(c: _Checker, value: object, path: str, placed: bool = False) -> None:
    if (v := c.object(value, path, _LAYOUT_KEYS)) is None:
        return
    if placed and ('x' not in v or 'y' not in v):
        c.issue(path, 'shape', 'a detached note needs x & y')
    for key in ('x', 'y'):
        if key in v:
            _bounded(c, v[key], f'{path}/{key}', -1_000_000, 1_000_000)
    for key in ('width', 'height'):
        if key in v:
            _bounded(c, v[key], f'{path}/{key}', 1, 100_000)
    if 'minimized' in v:
        _flag(c, v['minimized'], f'{path}/minimized')


def _settings(c: _Checker, value: object, path: str) -> None:
    if (v := c.object(value, path, _SETTINGS_KEYS)) is None:
        return
    if 'framerate' in v:
        _bounded(c, v['framerate'], f'{path}/framerate', 0, 1000, True)
    for key in ('turbo', 'interpolation', 'hq'):
        if key in v:
            _flag(c, v[key], f'{path}/{key}')
    for key in ('width', 'height'):
        if key in v:
            _bounded(c, v[key], f'{path}/{key}', 1, 4096, True)
    options = v.get('runtimeOptions')
    if 'runtimeOptions' in v and (o := c.object(options, f'{path}/runtimeOptions', _RUNTIME_OPTION_KEYS)) is not None:
        if 'maxClones' in o:
            _bounded(c, o['maxClones'], f'{path}/runtimeOptions/maxClones', 0, 2**53 - 1, True)
        for key in ('miscLimits', 'fencing'):
            if key in o:
                _flag(c, o[key], f'{path}/runtimeOptions/{key}')


def _editor_rows(c: _Checker, value: object, path: str) -> list:
    if not isinstance(value, list) or len(value) > _EDITOR_ROWS:
        c.issue(path, 'shape', f'expected an array with at most {_EDITOR_ROWS} entries')
        return []
    return value


# owners: target id -> (ownerKind, ownerId) -> EditorOwner; claimed holds the blocks already noted
def _editor_note(c: _Checker, row: object, path: str, owners, claimed: set) -> None:
    if (n := c.object(row, path, ('targetId', 'ownerKind', 'ownerId', 'anchor', 'text', 'layout'))) is None:
        return
    named = c.identity(n.get('targetId'), f'{path}/targetId')
    named = c.choice(n.get('ownerKind'), f'{path}/ownerKind', ('procedure', 'script')) and named
    named = c.identity(n.get('ownerId'), f'{path}/ownerId') and named
    anchor = n.get('anchor')
    if 'anchor' in n:
        named = c.identity(anchor, f'{path}/anchor') and named
    _comment_text(c, n.get('text'), f'{path}/text')
    if 'layout' in n:
        _partial_layout(c, n['layout'], f'{path}/layout')
    if owners is None or not named:
        return
    owner = owners.get(n['targetId'], {}).get((n['ownerKind'], n['ownerId']))
    if owner is None:
        c.issue(path, 'editor-owner', f'{n["ownerKind"]} {n["ownerId"]} is not on target {n["targetId"]}')
        return
    if 'anchor' in n and anchor not in owner.aliases:
        c.issue(f'{path}/anchor', 'editor-anchor', f'anchor {anchor} is not a localAlias in {n["ownerId"]}')
        return
    block = (n['targetId'], n['ownerKind'], n['ownerId'], None if anchor == owner.root_alias else anchor)
    if block in claimed:
        c.issue(path, 'editor-claimed', 'a block takes one comment')
    claimed.add(block)


def validate_editor_source(source: object, *, file: str = 'workspace-editor.json',
                           owners: Mapping[str, Mapping[tuple[str, str], EditorOwner]] | None = None) -> list[Issue]:
    """Check a workspace-editor sidecar's shape, like the TS parser.

    With owners (target id -> (ownerKind, ownerId) -> EditorOwner), also check what each note & section names and
    that no block takes two notes.
    """
    c = _Checker(file)
    keys = ('schemaVersion', 'kind', 'turboWarpSettings', 'notes', 'sections')
    if (v := c.object(source, 'editor', keys)) is None:
        return c.issues
    c.choice(v.get('schemaVersion'), 'editor/schemaVersion', (1,))
    c.choice(v.get('kind'), 'editor/kind', ('workspace-editor',))
    settings = v.get('turboWarpSettings')
    tw = c.object(settings, 'editor/turboWarpSettings', ('settings', 'layout')) if 'turboWarpSettings' in v else None
    if tw is not None:
        _settings(c, tw.get('settings'), 'editor/turboWarpSettings/settings')
        if 'layout' in tw:
            _partial_layout(c, tw['layout'], 'editor/turboWarpSettings/layout')
    claimed: set = set()
    for i, row in enumerate(_editor_rows(c, v.get('notes', []), 'editor/notes')):
        _editor_note(c, row, f'editor/notes/{i}', owners, claimed)
    for i, row in enumerate(_editor_rows(c, v.get('sections', []), 'editor/sections')):
        path = f'editor/sections/{i}'
        if (section := c.object(row, path, ('targetId', 'text', 'layout'))) is None:
            continue
        target = section.get('targetId')
        if c.identity(target, f'{path}/targetId') and owners is not None and target not in owners:
            c.issue(f'{path}/targetId', 'editor-owner', f'target {target} is absent')
        _comment_text(c, section.get('text'), f'{path}/text')
        _partial_layout(c, section.get('layout'), f'{path}/layout', placed=True)
    return c.issues


# ---- script & procedure graphs


class _GraphChecker(_Checker):
    """Walks one script or procedure body w/ catalog descriptors, placement shapes & procedure scope."""

    def __init__(self, file: str, scope: _Scope) -> None:
        super().__init__(file)
        self.scope = scope
        self.depth = 0

    def sequence(self, value: object, path: str) -> None:
        if (v := self.object(value, path, ('blocks',))) is None:
            return
        blocks = self.array(v.get('blocks'), f'{path}/blocks')
        if not blocks:
            self.issue(path, 'shape', 'statement sequence must not be empty')
        for i, node in enumerate(blocks):
            self.block(node, f'{path}/blocks/{i}', 'statement')
            if i == len(blocks) - 1 or not isinstance(node, dict) or node.get('nodeKind') != 'ordinary':
                continue
            row = self.catalog.descriptor(node.get('opcode'), self.scope.extension_profile)
            continuing = node.get('opcode') == 'control_stop' and any(
                isinstance(f, dict) and f.get('name') == 'STOP_OPTION' and isinstance(f.get('value'), dict)
                and f['value'].get('value') == 'other scripts in sprite' for f in _rows(node.get('fields')))
            if row is not None and row['context']['mustTerminateSequence'] and not continuing:
                self.issue(f'{path}/blocks/{i}', 'sequence-terminal', 'terminal block must end its sequence')

    def block(self, node: object, path: str, placement: str) -> None:
        if self.depth > 64:
            self.issue(path, 'tree-budget', 'semantic tree exceeds depth budget')
            return
        kind = node.get('nodeKind') if isinstance(node, dict) else None
        if kind not in ('ordinary', 'procedureCall', 'parameterReporter'):
            self.issue(path, 'shape', 'unsupported block kind')
            return
        alias = node.get('localAlias')
        if alias is not None and self.identity(alias, f'{path}/localAlias'):
            if alias in self.aliases:
                self.issue(f'{path}/localAlias', 'duplicate-alias', 'local alias must be unique in the closure')
            self.aliases.add(alias)
        if kind == 'ordinary':
            self.ordinary(node, path, placement)
        elif kind == 'procedureCall':
            self.call(node, path, placement)
        else:
            self.parameter_reporter(node, path, placement)

    def ordinary(self, node: dict, path: str, placement: str) -> None:
        self.object(node, path, ('nodeKind', 'opcode', 'localAlias', 'fields', 'inputs'))
        opcode = node.get('opcode')
        row = None
        if self.text(opcode, f'{path}/opcode'):
            profile = self.scope.extension_profile
            row = self.catalog.descriptor(opcode, profile)
            if not self.catalog.authorable(opcode, profile):
                hint = ' (needs extensionProfile)' if any(opcode in p for p in self.catalog.profiles.values()) else ''
                self.issue(f'{path}/opcode', 'unsupported-opcode',
                           f'{opcode} is not public ordinary standard authoring{hint}')
                row = None
        if row is not None:
            if not self.catalog.fits(row['shape'], placement):
                self.issue(path, 'node-placement', f'{row["shape"]} block cannot sit in a {placement} slot')
            if self.scope.target_kind not in row['context']['ownerTargets']:
                self.issue(path, 'target-owner', f'{opcode} cannot belong to a {self.scope.target_kind}')
        self.fields(node.get('fields'), f'{path}/fields', row)
        self.inputs(node.get('inputs'), f'{path}/inputs', row)

    def fields(self, value: object, path: str, row: dict | None) -> None:
        names: set[str] = set()
        known = {f['name']: f for f in row['requiredFields']} if row else {}
        for i, entry in enumerate(self.array(value, path)):
            p = f'{path}/{i}'
            if (e := self.object(entry, p, ('name', 'value'))) is None or not self.text(e.get('name'), f'{p}/name'):
                continue
            v = self.object(e.get('value'), f'{p}/value', ('valueKind', 'value'))
            if v is None:
                continue
            kind = v.get('valueKind')
            if kind == 'entity':
                self.reference(v.get('value'), f'{p}/value/value')
            elif self.choice(kind, f'{p}/value/valueKind', ('text', 'number', 'boolean', 'enum')):
                self.scalar(v.get('value'), f'{p}/value/value')
                expected = _FIELD_SCALAR.get(kind)
                if (kind == 'number' and not _number(v.get('value'))) or (
                        expected is not None and not isinstance(v.get('value'), expected)):
                    self.issue(p, 'field-value', 'field scalar type differs from its value kind')
            if row is None:
                continue
            name = e['name']
            descriptor = known.get(name)
            if name in names or descriptor is None:
                self.issue(p, 'field-name', f'field {name} is unknown or duplicated')
            names.add(name)
            if descriptor is None:
                continue
            if descriptor['kind'] in ('declaration', 'media'):
                if kind != 'entity':
                    self.issue(p, 'field-reference', f'field {name} requires an entity reference')
            elif descriptor['kind'] == 'sensingProperty' and kind == 'entity':
                continue
            elif kind == 'entity' or (descriptor['choices'] and (
                    kind not in ('enum', 'text') or v.get('value') not in descriptor['choices'])):
                self.issue(p, 'field-value', f'field {name} requires one of its allowed values')
        for name in known:
            if row is not None and name not in names:
                self.issue(path, 'field-missing', f'required field {name} is absent')

    def inputs(self, value: object, path: str, row: dict | None) -> None:
        names: set[str] = set()
        known = {i['name']: i for i in row['requiredInputs'] + row['optionalInputs']} if row else {}
        for i, entry in enumerate(self.array(value, path)):
            p = f'{path}/{i}'
            if (e := self.object(entry, p, ('name', 'value'))) is None or not self.text(e.get('name'), f'{p}/name'):
                continue
            descriptor = known.get(e['name'])
            if row is not None and (e['name'] in names or descriptor is None):
                self.issue(p, 'input-name', f'input {e["name"]} is unknown or duplicated')
            names.add(e['name'])
            self.input(e.get('value'), f'{p}/value', descriptor)
        if row is not None:
            for entry in row['requiredInputs']:
                if entry['name'] not in names:
                    self.issue(path, 'input-missing', f'required input {entry["name"]} is absent')

    def reference(self, value: object, path: str) -> None:
        if (v := self.object(value, path, ('entityKind', 'id'))) is not None:
            self.choice(v.get('entityKind'), f'{path}/entityKind', ('target', 'declaration', 'media'))
            self.identity(v.get('id'), f'{path}/id')

    def input(self, value: object, path: str, descriptor: dict | None) -> None:
        """Check one input value; a None descriptor (unknown opcode or input) still walks its shape."""
        if (v := self.object(value, path, ('valueKind', 'value'))) is None:
            return
        kind = v.get('valueKind')
        connection = descriptor['connection'] if descriptor else None
        if kind == 'empty':
            self.object(v, path, ('valueKind',))
            if connection not in (None, 'boolean', 'substack'):
                self.issue(path, 'input-empty', 'required input cannot be empty')
            return
        if kind not in ('literal', 'entity', 'special', 'block', 'statementSequence'):
            self.issue(path, 'shape', 'unsupported input value kind')
            return
        if connection == 'substack' and kind != 'statementSequence':
            self.issue(path, 'input-shape', 'substack requires a statement sequence')
        elif connection not in (None, 'substack') and kind == 'statementSequence':
            self.issue(path, 'input-shape', 'expression input cannot contain a statement sequence')
        elif connection == 'boolean' and kind != 'block':
            self.issue(path, 'input-shape', 'boolean socket requires a boolean reporter or empty value')
        if kind in ('statementSequence', 'block'):
            # * each nested input is one level of the TS depth budget
            self.depth += 1
            if kind == 'statementSequence':
                self.sequence(v.get('value'), f'{path}/value')
            else:
                placement = {None: 'any', 'boolean': 'boolean', 'substack': 'any'}.get(connection, 'reporter')
                self.block(v.get('value'), f'{path}/value', placement)
            self.depth -= 1
        elif kind == 'literal':
            self.scalar(v.get('value'), f'{path}/value')
            if descriptor and descriptor['semanticDomain'] == 'color' and not (
                    isinstance(v.get('value'), str) and _COLOR.fullmatch(v['value'])):
                self.issue(path, 'input-color', 'color literal must be an exact six-digit hex color')
        elif kind == 'entity':
            self.reference(v.get('value'), f'{path}/value')
            if descriptor and descriptor['referenceDomain'] is None:
                self.issue(path, 'input-reference', 'input does not admit an entity reference')
        else:
            self.special(v.get('value'), f'{path}/value', descriptor)

    def special(self, value: object, path: str, descriptor: dict | None) -> None:
        if (s := self.object(value, path, ('domain', 'token'))) is None:
            return
        tokens = self.catalog.special_tokens
        if self.choice(s.get('domain'), f'{path}/domain', list(tokens)):
            self.choice(s.get('token'), f'{path}/token', tokens[s['domain']])
        if descriptor is not None and s.get('token') not in descriptor['specialTokens']:
            self.issue(path, 'input-special', 'special selector is not valid at this input')

    def call(self, node: dict, path: str, placement: str) -> None:
        self.object(node, path, ('nodeKind', 'procedureId', 'localAlias', 'arguments'))
        callee = None
        if self.identity(node.get('procedureId'), f'{path}/procedureId'):
            callee = self.scope.procedures.get(node['procedureId'])
            if callee is None:
                self.issue(f'{path}/procedureId', 'procedure-unknown', f'unknown procedure ID {node["procedureId"]}')
            elif callee.target_id != self.scope.target_id:
                self.issue(f'{path}/procedureId', 'procedure-target',
                           f'procedure belongs to target {callee.target_id}, not {self.scope.target_id}')
                callee = None
        if not self.catalog.fits('stack', placement):
            self.issue(path, 'node-placement', 'procedure call requires statement placement')
        seen: set[str] = set()
        for i, entry in enumerate(self.array(node.get('arguments'), f'{path}/arguments')):
            p = f'{path}/arguments/{i}'
            if (a := self.object(entry, p, ('parameterId', 'value'))) is None:
                continue
            key = a.get('parameterId')
            descriptor = None
            if self.identity(key, f'{p}/parameterId'):
                if key in seen:
                    self.issue(p, 'duplicate-argument', f'argument {key} appears more than once')
                seen.add(key)
                if callee is not None and callee.valid:
                    kind = callee.parameters.get(key)
                    if kind is None:
                        self.issue(f'{p}/parameterId', 'parameter-scope', f'{key} is not a parameter of the callee')
                    else:
                        descriptor = {'connection': kind if kind == 'boolean' else 'number' if kind == 'number'
                                      else 'stringOrNumber', 'semanticDomain': 'procedure-argument',
                                      'referenceDomain': None, 'specialTokens': []}
            self.input(a.get('value'), f'{p}/value', descriptor)

    def parameter_reporter(self, node: dict, path: str, placement: str) -> None:
        self.object(node, path, ('nodeKind', 'parameterId', 'localAlias'))
        if not self.identity(node.get('parameterId'), f'{path}/parameterId'):
            return
        owner = self.scope.owner
        kind = owner.parameters.get(node['parameterId']) if owner else None
        if kind is None and (owner is None or owner.valid):
            self.issue(path, 'parameter-scope', 'parameter ID does not belong to the owning definition')
        if placement in ('statement', 'eventHat') or (
                kind is not None and not self.catalog.fits('boolean' if kind == 'boolean' else 'reporter', placement)):
            self.issue(path, 'node-placement',
                       f'{kind or "unknown"} parameter reporter cannot sit in a {placement} slot')


def _signature(c: _Checker, value: object, path: str, parameter_types: list[str]) -> None:
    if (s := c.object(value, path, ('parts', 'warp'))) is None:
        return
    c.choice(s.get('warp'), f'{path}/warp', (True, False))
    parts = c.array(s.get('parts'), f'{path}/parts')
    if not parts:
        c.issue(path, 'shape', 'procedure signature requires at least one component')
    keys: set[str] = set()
    for i, part in enumerate(parts):
        p = f'{path}/parts/{i}'
        kind = part.get('kind') if isinstance(part, dict) else None
        if kind == 'label':
            c.object(part, p, ('kind', 'text'))
            if c.text(part.get('text'), f'{p}/text') and re.search(r'[%\\]', part['text']):
                c.issue(f'{p}/text', 'signature', 'labels cannot contain percent or backslash')
            continue
        if kind != 'parameter':
            c.issue(p, 'shape', 'unsupported signature part')
            continue
        c.object(part, p, ('kind', 'localKey', 'name', 'parameterType', 'defaultValue'))
        if c.identity(part.get('localKey'), f'{p}/localKey'):
            if part['localKey'] in keys:
                c.issue(f'{p}/localKey', 'signature', f'parameter local key {part["localKey"]} is duplicated')
            keys.add(part['localKey'])
        if c.text(part.get('name'), f'{p}/name') and re.search(r'[%\\]', part['name']):
            c.issue(f'{p}/name', 'signature', 'parameter names cannot contain percent or backslash')
        kind = part.get('parameterType')
        default = part.get('defaultValue')
        c.scalar(default, f'{p}/defaultValue')
        if c.choice(kind, f'{p}/parameterType', parameter_types) and not (
                (kind == 'boolean' and isinstance(default, bool)) or (kind == 'number' and _number(default))
                or (kind == 'stringOrNumber' and (isinstance(default, str) or _number(default)))):
            c.issue(f'{p}/defaultValue', 'signature', f'default value differs from parameter type {kind}')


def validate_script(script: object, *, target_id: str, target_kind: str, procedures: Mapping[str, ProcedureRef],
                    extension_profile: str | None = None, file: str = '<script>') -> list[Issue]:
    """Check one loaded script file against the catalog, its target kind & the workspace procedure table."""
    c = _GraphChecker(file, _Scope(target_id, target_kind, procedures, extension_profile))
    if (v := c.object(script, 'script', ('schemaVersion', 'kind', 'root', 'workspace'))) is None:
        return c.issues
    c.choice(v.get('schemaVersion'), 'script/schemaVersion', (2,))
    c.choice(v.get('kind'), 'script/kind', ('script',))
    root = v.get('root')
    kind = root.get('rootKind') if isinstance(root, dict) else None
    if kind == 'eventScript':
        c.object(root, 'script/root', ('rootKind', 'hat', 'body'))
        c.block(root.get('hat'), 'script/root/hat', 'eventHat')
        if 'body' in root:
            c.sequence(root['body'], 'script/root/body')
    elif kind == 'statementSequence':
        c.object(root, 'script/root', ('rootKind', 'value'))
        c.sequence(root.get('value'), 'script/root/value')
    elif kind == 'expression':
        c.object(root, 'script/root', ('rootKind', 'value'))
        c.block(root.get('value'), 'script/root/value', 'reporter')
    else:
        c.issue('script/root', 'shape', 'unsupported root kind')
    if 'workspace' in v:
        c.point(v['workspace'], 'script/workspace')
    return c.issues


def validate_procedure(procedure: object, *, procedure_id: str, target_id: str, target_kind: str,
                       procedures: Mapping[str, ProcedureRef], extension_profile: str | None = None,
                       file: str = '<procedure>') -> list[Issue]:
    """Check one loaded procedure file; its own signature scopes the parameter reporters in its body."""
    owner = procedure_ref(target_id, procedure)
    scope = _Scope(target_id, target_kind, {**procedures, procedure_id: owner}, extension_profile, owner)
    c = _GraphChecker(file, scope)
    if (v := c.object(procedure, 'procedure', ('schemaVersion', 'kind', 'signature', 'body', 'workspace'))) is None:
        return c.issues
    c.choice(v.get('schemaVersion'), 'procedure/schemaVersion', (2,))
    c.choice(v.get('kind'), 'procedure/kind', ('procedure',))
    _signature(c, v.get('signature'), 'procedure/signature', c.catalog.parameter_types)
    if 'body' in v:
        c.sequence(v['body'], 'procedure/body')
    if 'workspace' in v:
        c.point(v['workspace'], 'procedure/workspace')
    return c.issues


def _strict_constant(name: str) -> None:
    raise ValueError(f'non-finite number {name}')


def _unique_pairs(pairs: list[tuple[str, object]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('duplicate object key')
    return result


_LOAD_FAILED = object()


def _load(path: Path, file: str, issues: list[Issue]) -> object:
    try:
        return json.loads(path.read_bytes(), parse_constant=_strict_constant, object_pairs_hook=_unique_pairs)
    except FileNotFoundError:
        issues.append(Issue(file, '', 'source-missing', 'declared source is absent'))
    except OSError as error:
        issues.append(Issue(file, '', 'source-unreadable', str(error)))
    except (ValueError, UnicodeDecodeError, RecursionError) as error:
        issues.append(Issue(file, '', 'json', str(error)))
    return _LOAD_FAILED


def _rows(value: object) -> list:
    return value if isinstance(value, list) else []


# only paths the manifest rule admits are opened; the manifest issues already name the rest
def _followable(rel: object) -> bool:
    return _Checker('').relative_path(rel, '')


def validate_workspace(manifest_path: Path, *, scan_unreferenced: bool = False) -> WorkspaceReport:
    """Check a workspace manifest & every source it names; nothing is written.

    With scan_unreferenced, also list the JSON files under the manifest's folder that it never names.
    """
    manifest_path = Path(manifest_path)
    root = manifest_path.parent
    report = WorkspaceReport(manifest_path)
    manifest = _load(manifest_path, manifest_path.name, report.issues)
    if manifest is _LOAD_FAILED:
        return report
    report.issues += validate_manifest(manifest, file=manifest_path.name)
    report.files_checked = 1
    if not isinstance(manifest, dict):
        return report
    referenced = {manifest_path.resolve()}
    for key, kind in (('assetManifestPaths', 'assets'), ('clipManifestPaths', 'clips')):
        for rel in filter(_followable, _rows(manifest.get(key))):
            referenced.add((root / rel).resolve())
            loaded = _load(root / rel, rel, report.issues)
            if loaded is not _LOAD_FAILED:
                report.issues += _validate_side_manifest(loaded, kind, rel)
                report.files_checked += 1
    profile = manifest.get('extensionProfile') if isinstance(manifest.get('extensionProfile'), str) else None
    targets = [t for t in _rows(manifest.get('targets')) if isinstance(t, dict)]
    sources: list[tuple[str, dict, dict, object]] = []
    procedures: dict[str, ProcedureRef] = {}
    for target in targets:
        target_id = target.get('id') if isinstance(target.get('id'), str) else ''
        for key in ('procedures', 'scripts'):
            for ref in _rows(target.get(key)):
                if not (isinstance(ref, dict) and isinstance(ref.get('id'), str) and _followable(ref.get('path'))):
                    continue
                referenced.add((root / ref['path']).resolve())
                loaded = _load(root / ref['path'], ref['path'], report.issues)
                if loaded is _LOAD_FAILED:
                    continue
                sources.append((key, target, ref, loaded))
                if key == 'procedures':
                    procedures[ref['id']] = procedure_ref(target_id, loaded)
    for key, target, ref, loaded in sources:
        target_id = target.get('id') if isinstance(target.get('id'), str) else ''
        common = {'target_id': target_id, 'target_kind': target.get('kind'), 'procedures': procedures,
                  'extension_profile': profile, 'file': ref['path']}
        if key == 'procedures':
            report.issues += validate_procedure(loaded, procedure_id=ref['id'], **common)
        else:
            report.issues += validate_script(loaded, **common)
        report.files_checked += 1
    editor = manifest.get('editorSourcePath')
    if _followable(editor):
        referenced.add((root / editor).resolve())
        loaded = _load(root / editor, editor, report.issues)
        if loaded is not _LOAD_FAILED:
            owners: dict[str, dict[tuple[str, str], EditorOwner]] = {
                t['id']: {} for t in targets if isinstance(t.get('id'), str)}
            for key, target, ref, source in sources:
                target_id = target.get('id')
                if isinstance(target_id, str):
                    kind = 'procedure' if key == 'procedures' else 'script'
                    owners.get(target_id, {})[(kind, ref['id'])] = editor_owner(source)
            report.issues += validate_editor_source(loaded, file=editor, owners=owners)
            report.files_checked += 1
    if scan_unreferenced:
        report.unreferenced_json = sorted(
            p.relative_to(root).as_posix() for p in root.rglob('*.json') if p.resolve() not in referenced)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog='python -m scratch_agent.catalog',
                                     description='check workspace v2 sources against the generated catalog')
    parser.add_argument('--check', action='store_true', help='verify _catalog.json against its content hash')
    parser.add_argument('--limit', type=int, default=50, help='issues printed per manifest')
    parser.add_argument('--unreferenced', action='store_true', help='also count JSON files the manifest never names')
    parser.add_argument('manifests', nargs='*', type=Path)
    args = parser.parse_args(argv)
    if args.check:
        check_catalog()
        catalog = load_catalog()
        print(f'catalog ok: standard {catalog.standard_authority_sha256}, '
              + ', '.join(f'{name} {catalog.extension_profile_sha256(name)}' for name in catalog.profiles))
    failed = False
    for manifest in args.manifests:
        report = validate_workspace(manifest, scan_unreferenced=args.unreferenced)
        for item in report.issues[:args.limit]:
            print(item)
        print(f'{manifest}: {len(report.issues)} issues, {report.files_checked} files checked, '
              f'{len(report.unreferenced_json)} unreferenced json')
        failed = failed or not report.ok
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
