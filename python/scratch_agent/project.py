# python/scratch_agent/project.py
# projects, stage & sprites, declarations & typed workspace v2 output that the toolkit compiles

import functools
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from ._ids import encode_id_segment
from .js_compat import js_dumps
from .media import Costume, CostumeSheet, Sound, check_id, default_costume, media_file, sha256, slug

MANIFEST_NAME = 'scratch-workspace.json'
# the toolkit's WORKSPACE_EDITOR_SOURCE_PATH_V2; the manifest names it as editorSourcePath when written
EDITOR_SOURCE_NAME = 'workspace-editor.json'
DEFAULT_RUNTIME_TARGETS = ({'schemaVersion': 1, 'runtime': 'scratch-official', 'scheduler': 'deterministic',
                            'tickRate': 30},)

# a declaration slot's name says which kind of declaration its entity names
_SLOT_KINDS = {'VARIABLE': 'variable', 'LIST': 'list', 'BROADCAST_INPUT': 'broadcast', 'BROADCAST_OPTION': 'broadcast'}
_DECLARATION_KEYS = {'variable': {'id', 'kind', 'name', 'initialValue', 'existing'},
                     'list': {'id', 'kind', 'name', 'initialItems', 'existing'},
                     'broadcast': {'id', 'kind', 'name', 'existing'}}
# sprite & stage property keywords -> manifest property names (packages/ir/src/authoring/workspace-validation.ts)
_SPRITE_PROPERTIES = {'x': 'x', 'y': 'y', 'size': 'size', 'direction': 'direction', 'visible': 'visible',
                      'draggable': 'draggable', 'rotation_style': 'rotationStyle', 'volume': 'volume'}
_STAGE_PROPERTIES = {'volume': 'volume', 'tempo': 'tempo', 'video_transparency': 'videoTransparency',
                     'video_state': 'videoState'}


class WorkspaceError(ValueError):
    """A project that cannot become a valid workspace, named by the target & source responsible."""


def declaration_row(item) -> dict:
    """The manifest row of a declaration: a variable reporter or list ref (their `.declaration`), or a row dict.

    A row may hold `existing: {'expectedSemanticFingerprintSha256'}` to bind one already in a selected project.
    """
    row = getattr(item, 'declaration', item)
    if not isinstance(row, dict) or row.get('kind') not in _DECLARATION_KEYS:
        raise TypeError(f'expected a variable, list_ref or message declaration, not {type(item).__name__}')
    unknown = set(row) - _DECLARATION_KEYS[row['kind']]
    if unknown:
        raise WorkspaceError(f'{row["kind"]} {row.get("name")!r} has unknown keys {sorted(unknown)}')
    check_id(row.get('id'), row['kind'])
    if not isinstance(row.get('name'), str) or not row['name']:
        raise WorkspaceError(f'{row["kind"]} {row["id"]!r} needs a nonempty name')
    return dict(row)


@dataclass
class _Source:
    """One script or procedure file of a target, w/ its logical id & the editor notes its entry carries."""

    id: str
    kind: str
    file: dict
    # an entry's editorComment (the root note) & its partial editorCommentLayout
    comment: str | None = None
    comment_layout: dict | None = None
    # an entry's editorAnchoredComments: [{'anchor', 'text', 'layout'?}], each anchor a localAlias in the body
    anchored: tuple = ()


# * catalog hat opcodes cover core & permitted extension hats; profile authorization stays in validation
@functools.cache
def _hat_opcodes() -> frozenset[str]:
    from .catalog import load_catalog
    catalog = load_catalog()
    rows = [row for table in (catalog.standard, *catalog.profiles.values()) for row in table.values()]
    return frozenset(
        row['opcode'] for row in rows
        if row['shape'] == 'hat' and row['availability'] == 'supported' and row['safeBuilderKind'] == 'ordinaryBlock'
    )


def _is_hat(opcode: object) -> bool:
    return isinstance(opcode, str) and opcode in _hat_opcodes()


def _duplicates(values) -> list:
    return sorted(value for value, count in Counter(values).items() if count > 1)


def _script(root: dict) -> dict:
    return {'schemaVersion': 2, 'kind': 'script', 'root': root}


# an {'id', 'file'} entry (scripts & procedures from blocks / procedures), a bare source file, a root, or blocks
def _source_of(item, owner_id: str, index: int) -> _Source:
    entry_id, file, notes = None, None, {}
    if isinstance(item, dict) and 'file' in item:
        entry_id, file = item.get('id'), item['file']
        notes = {'comment': item.get('editorComment'), 'comment_layout': item.get('editorCommentLayout'),
                 'anchored': tuple(item.get('editorAnchoredComments') or ())}
    elif isinstance(item, dict) and item.get('schemaVersion') == 2 and item.get('kind') in ('script', 'procedure'):
        file = item
    elif isinstance(item, dict) and 'rootKind' in item:
        file = _script(item)
    elif isinstance(item, dict) and item.get('nodeKind') == 'ordinary' and _is_hat(item.get('opcode')):
        file = _script({'rootKind': 'eventScript', 'hat': item})
    elif isinstance(item, dict) and 'nodeKind' in item:
        file = _script({'rootKind': 'statementSequence', 'value': {'blocks': [item]}})
    elif isinstance(item, (list, tuple)):
        file = _script({'rootKind': 'statementSequence', 'value': {'blocks': list(item)}})
    if not isinstance(file, dict) or file.get('kind') not in ('script', 'procedure'):
        raise TypeError(f'cannot add {type(item).__name__} as a script, procedure, costume or sound')
    if entry_id is None:
        entry_id = f'{owner_id}.{"p" if file["kind"] == "procedure" else "s"}{index}'
    return _Source(check_id(str(entry_id), file['kind']), file['kind'], file, **notes)


class Target:
    """The shared shape of the stage & sprites: media, own declarations, scripts and procedures."""

    kind = 'sprite'
    _property_names = _SPRITE_PROPERTIES

    def __init__(self, name: str, *, id: str | None = None, existing: str | None = None,
                 logic_mode: str | None = None, current_costume: str | None = None, **properties):
        self.name = name
        self.id = check_id(id or slug(name), 'target')
        self.existing = existing
        if logic_mode not in (None, 'append', 'replace'):
            raise ValueError("logic_mode must be 'append' or 'replace'")
        self.logic_mode = logic_mode
        self.current_costume = current_costume
        unknown = set(properties) - set(self._property_names)
        if unknown:
            raise TypeError(f'{self.kind} {name!r} has no properties {sorted(unknown)}')
        self.properties = {self._property_names[key]: value for key, value in properties.items() if value is not None}
        self.costumes: list[Costume | CostumeSheet] = []
        self.sounds: list[Sound] = []
        self.declarations: list[dict] = []
        self.sources: list[_Source] = []
        # detached editor notes: (text, layout w/ x & y)
        self.sections: list[tuple[str, dict]] = []

    def add(self, *items):
        """Add scripts, procedures, costumes, costume sheets or sounds, in order; returns self."""
        for item in items:
            if isinstance(item, (Costume, CostumeSheet)):
                self.costumes.append(item)
            elif isinstance(item, Sound):
                self.sounds.append(item)
            else:
                self.sources.append(_source_of(item, self.id, len(self.sources) + 1))
        return self

    def declare(self, *items):
        """Own these declarations on this target (sprite-local, or stage-wide on the stage); returns self."""
        self.declarations.extend(declaration_row(item) for item in items)
        return self

    def section(self, text: str, *, x: float, y: float, width: float | None = None, height: float | None = None,
                minimized: bool | None = None):
        """Add a detached editor note, such as a section heading, at x, y on this target's workspace; returns self."""
        layout = {'x': x, 'y': y, 'width': width, 'height': height, 'minimized': minimized}
        self.sections.append((text, {key: value for key, value in layout.items() if value is not None}))
        return self


class Sprite(Target):
    """A sprite: Sprite('Player', x=0, y=0, size=100, ...); project.sprite(name) binds an existing one."""


class Stage(Target):
    """The project's one stage, reached as project.stage."""

    kind = 'stage'
    _property_names = _STAGE_PROPERTIES

    def __init__(self, *, existing: str | None = None, name: str = 'Stage', **options):
        super().__init__(name, id='stage', existing=existing, **options)


@dataclass
class _Refs:
    """What one source's tree carries & names: carried declaration rows, used ids, procedure calls & block notes."""

    carried: list = field(default_factory=list)
    used: list = field(default_factory=list)
    calls: list = field(default_factory=list)
    notes: list = field(default_factory=list)


# * a field or input row ({'name' | 'parameterId', 'value'}) names the slot its entity fills; other dicts keep it
def _walk(value, refs: _Refs, slot=None):
    if isinstance(value, dict):
        carried = getattr(value, 'declaration', None)
        if isinstance(carried, dict):
            refs.carried.append(carried)
        note = getattr(value, 'editor_note', None)
        if note is not None:
            refs.notes.append(note)
        if value.get('nodeKind') == 'procedureCall':
            refs.calls.append(value.get('procedureId'))
        if value.get('entityKind') == 'declaration':
            refs.used.append((value.get('id'), _SLOT_KINDS.get(slot)))
        if 'value' in value and ('name' in value or 'parameterId' in value):
            slot = value.get('name') if isinstance(value.get('name'), str) else None
        for child in value.values():
            _walk(child, refs, slot)
    elif isinstance(value, (list, tuple)):
        for child in value:
            _walk(child, refs, slot)


# ' (target owner)' for an issue path inside a sidecar note or section row, so an editor issue names its source
def _row_name(editor: dict, path: str) -> str:
    parts = path.split('/')
    if len(parts) < 3 or parts[1] not in ('notes', 'sections') or not parts[2].isdigit():
        return ''
    row = editor[parts[1]][int(parts[2])]
    owner = f'{row["ownerKind"]} {row["ownerId"]}' if 'ownerKind' in row else 'section'
    return f' ({row["targetId"]} {owner})'


# a sidecar row's optional layout member
def _placed(layout) -> dict:
    return {} if layout is None else {'layout': layout}


def _json_bytes(value, where: str) -> bytes:
    try:
        return js_dumps(value).encode()
    except TypeError as error:
        raise WorkspaceError(f'{where}: {error}; pass a block, reporter or .ref instead') from None


class Project:
    """A Scratch project made of a stage & sprites, compiled through the toolkit's typed workspace v2.

    Project('name') starts greenfield; Project.open(sb3, fingerprints=...) edits a selected project, binding
    existing targets by their semantic fingerprints.
    """

    def __init__(self, name: str, *, runtime_targets=None, extension_profile: str | None = None,
                 extension_storage: dict | None = None, output: str | None = None):
        self.name = name
        self.slug = slug(name)
        self.stage = Stage()
        self.sprites: list[Sprite] = []
        self.baseline: tuple[str, bytes] | None = None
        self.fingerprints: dict[str, str] = {}
        self.runtime_targets = [dict(row) for row in (runtime_targets or DEFAULT_RUNTIME_TARGETS)]
        self.extension_profile = extension_profile
        self.extension_storage = extension_storage
        self.output = output or f'{self.slug}.sb3'
        self.scenarios: list[dict] = []
        self.assertions: list[dict] = []
        self.turbowarp_settings: dict | None = None
        self.turbowarp_layout: dict | None = None

    @classmethod
    def open(cls, source, *, host_config=None, fingerprints: dict[str, str] | None = None, name: str | None = None, **options):
        """Edit a selected .sb3 (a path, or a built artifact w/ .path) as this project's baseline.

        fingerprints map target names, 'Stage' included, to toolkit semantic fingerprints (sha-256 hex).
        """
        path = Path(getattr(source, 'path', source))
        data = path.read_bytes()
        digest = sha256(data)
        if digest != getattr(source, 'sha256', digest):
            raise WorkspaceError(f'selected archive changed: {path}')
        if fingerprints is None:
            from tempfile import TemporaryDirectory
            from .inspect import inspect_sb3
            with TemporaryDirectory() as reports:
                if host_config is None:
                    host_config = getattr(getattr(source, 'session', None), 'layout', None)
                inspection = inspect_sb3(path, report_dir=reports, max_lines=0, host_config=host_config)
                if inspection.project_sha256 != digest:
                    raise WorkspaceError(f'selected archive changed: {path}')
                fingerprints = inspection.target_fingerprints
        prints = dict(fingerprints)
        if 'Stage' not in prints:
            raise WorkspaceError(f'editing {path.name} needs the Stage semantic fingerprint')
        project = cls(name or path.stem, **options)
        project.baseline = (f'baseline/{digest[:16]}.sb3', data)
        project.fingerprints = prints
        project.stage = Stage(existing=prints['Stage'], logic_mode='append')
        return project

    def sprite(self, name: str, *, logic_mode: str = 'append') -> Sprite:
        """Bind (once) & return an existing sprite of the selected project, to add scripts or media to it."""
        for sprite in self.sprites:
            if sprite.name == name and sprite.existing is not None:
                return sprite
        if name not in self.fingerprints:
            raise WorkspaceError(f'{name!r} has no semantic fingerprint in the selected project')
        sprite = Sprite(name, existing=self.fingerprints[name], logic_mode=logic_mode)
        self.sprites.append(sprite)
        return sprite

    def add(self, *sprites: Sprite):
        for sprite in sprites:
            if not isinstance(sprite, Sprite):
                raise TypeError(f'project.add takes sprites, not {type(sprite).__name__}; use project.stage.add')
            self.sprites.append(sprite)
        return self

    def declare(self, *items):
        """Declare stage-wide variables, lists or messages, e.g. those no block carries; returns self."""
        self.stage.declare(*items)
        return self

    def turbowarp(self, settings: dict, *, layout: dict | None = None):
        """Manage turbowarp's stage settings comment ({'framerate', 'hq', ...}, key order kept); returns self.

        The compiler writes it from the workspace-editor sidecar, w/ the editor notes.
        """
        self.turbowarp_settings, self.turbowarp_layout = settings, layout
        return self

    def scenario(self, id: str, scenario: dict):
        """Record a deterministic evaluation scenario ({'seed', 'maxTicks', 'steps'}) for the build to run."""
        self.scenarios.append({'id': check_id(id, 'scenario'), 'scenario': scenario})
        return self

    def expect(self, scenario_id: str, assertion: dict):
        """Record an assertion ({'at', 'probe', 'match'}) on a declared scenario's snapshot."""
        if all(row['id'] != scenario_id for row in self.scenarios):
            raise WorkspaceError(f'assertion names undeclared scenario {scenario_id!r}')
        self.assertions.append({'scenarioId': scenario_id, 'assertion': assertion})
        return self

    @property
    def targets(self) -> list[Target]:
        return [self.stage, *self.sprites]

    def workspace(self) -> tuple[dict, dict[str, bytes]]:
        """Return the workspace manifest & its files ({relative path: bytes}), checked but not yet written."""
        return _Assembly(self).run()

    def write(self, directory: Path | str | None = None) -> Path:
        """Write the workspace (default .scratch-agent/<slug>) & return its absolute manifest path."""
        root = Path(directory) if directory is not None else Path('.scratch-agent') / self.slug
        manifest, files = self.workspace()
        manifest_bytes = _json_bytes(manifest, MANIFEST_NAME)
        root.mkdir(parents=True, exist_ok=True)
        for relative, data in files.items():
            path = root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists() or path.read_bytes() != data:
                path.write_bytes(data)
        manifest_path = root / MANIFEST_NAME
        manifest_path.write_bytes(manifest_bytes)
        return manifest_path.resolve()

    def validate(self, directory: Path | str | None = None):
        """Write the workspace & check it against the toolkit catalog; raises WorkspaceError on any issue."""
        from .catalog import validate_workspace
        manifest_path = self.write(directory)
        report = validate_workspace(manifest_path)
        if not report.ok:
            lines = [f'{issue.file} {issue.path}: {issue.code} {issue.message}' for issue in report.issues[:20]]
            raise WorkspaceError(f'{manifest_path} has {len(report.issues)} catalog issues:\n' + '\n'.join(lines))
        return manifest_path

    def build(self, directory: Path | str | None = None, *, host_config: Path | None = None,
              timeout: float | None = None):
        """Write, validate & compile the workspace; returns the toolkit build's Artifact (close it when done)."""
        from .build import build_workspace
        return build_workspace(self.validate(directory), host_config=host_config, timeout=timeout)


class _Assembly:
    """One pass from a Project to manifest rows & files, failing by target & source name."""

    def __init__(self, project: Project):
        self.project = project
        self.files: dict[str, bytes] = {}
        self.assets: dict[str, dict] = {}
        # declaration id -> (row, owning target, declared explicitly)
        self.owners: dict[str, tuple[dict, Target, bool]] = {}
        self.source_ids: dict[str, str] = {}

    def run(self) -> tuple[dict, dict[str, bytes]]:
        project = self.project
        for label, values in (('name', (t.name for t in project.targets)), ('id', (t.id for t in project.targets))):
            repeated = _duplicates(values)
            if repeated:
                raise WorkspaceError(f'targets repeat the {label}s {repeated}')
        for sprite in project.sprites:
            if sprite.existing is None and sprite.name in project.fingerprints:
                raise WorkspaceError(f'new sprite {sprite.name!r} collides w/ a baseline target; '
                                     'use project.sprite(name) to edit it')
        sources = {target.id: self._sources(target) for target in project.targets}
        self._place_declarations(sources)
        targets = [self._target_row(target, sources[target.id]) for target in project.targets]
        manifest = {'schemaVersion': 2, 'baseline': {'kind': 'greenfield'}}
        if project.baseline is not None:
            path, data = project.baseline
            self._file(path, data)
            manifest['baseline'] = {'kind': 'selectedProject', 'path': path, 'expectedArtifactSha256': sha256(data)}
        manifest['targets'] = targets
        if self.assets:
            manifest['assets'] = list(self.assets.values())
        manifest['runtimeTargets'] = project.runtime_targets
        if project.extension_profile is not None:
            manifest['extensionProfile'] = project.extension_profile
        if project.extension_storage is not None:
            manifest['extensionStorage'] = project.extension_storage
        editor = self._editor(sources)
        if editor is not None:
            self._file(EDITOR_SOURCE_NAME, editor)
            manifest['editorSourcePath'] = EDITOR_SOURCE_NAME
        manifest['scenarios'] = project.scenarios
        manifest['assertions'] = project.assertions
        manifest['output'] = {'path': project.output}
        return manifest, self.files

    def _file(self, path: str, data: bytes):
        if self.files.get(path, data) != data:
            raise WorkspaceError(f'two workspace files want the path {path}')
        self.files[path] = data

    # every source walked once; ids are workspace-wide & calls resolve on the same target, as Scratch's do
    def _sources(self, target: Target) -> list[tuple[_Source, _Refs]]:
        walked = []
        for source in target.sources:
            if source.id in self.source_ids:
                owner = self.source_ids[source.id]
                raise WorkspaceError(f'{source.kind} id {source.id!r} is used twice ({owner!r}, {target.name!r}); '
                                     'logical ids are workspace-wide, so give each its own id')
            self.source_ids[source.id] = target.name
            refs = _Refs()
            _walk(source.file, refs)
            walked.append((source, refs))
        procedures = {source.id for source, _ in walked if source.kind == 'procedure'}
        for source, refs in walked:
            missing = sorted({str(call) for call in refs.calls if call not in procedures})
            if missing:
                raise WorkspaceError(f'{target.name!r} {source.kind} {source.id!r} calls procedures {missing} that '
                                     'this target does not define; add them to it')
        return walked

    # the sidecar bytes: managed settings, notes (per target scripts then procedures, each root note, entry anchors &
    # block notes) & sections, in that order; None when the project has none
    def _editor(self, sources: dict[str, list[tuple[_Source, _Refs]]]) -> bytes | None:
        from .catalog import validate_editor_source
        project = self.project
        notes, sections, owners = [], [], {}
        for target in project.targets:
            owners[target.id] = {}
            for kind in ('script', 'procedure'):
                for source, refs in sources[target.id]:
                    if source.kind == kind:
                        notes += self._source_notes(target, source, refs, owners[target.id])
            sections += [{'targetId': target.id, 'text': text, 'layout': layout} for text, layout in target.sections]
        if project.turbowarp_settings is None and not notes and not sections:
            return None
        editor = {'schemaVersion': 1, 'kind': 'workspace-editor'}
        if project.turbowarp_settings is not None:
            layout = {} if project.turbowarp_layout is None else {'layout': project.turbowarp_layout}
            editor['turboWarpSettings'] = {'settings': project.turbowarp_settings, **layout}
        editor.update((key, rows) for key, rows in (('notes', notes), ('sections', sections)) if rows)
        issues = validate_editor_source(editor, file=EDITOR_SOURCE_NAME, owners=owners)
        if issues:
            lines = [f'{issue.path}{_row_name(editor, issue.path)}: {issue.message}' for issue in issues[:20]]
            raise WorkspaceError(f'{len(issues)} editor note or settings issues:\n' + '\n'.join(lines))
        # * the trailing newline matches MSIS3's tools/layout.mjs editorSource bytes
        return _json_bytes(editor, EDITOR_SOURCE_NAME) + b'\n'

    def _source_notes(self, target: Target, source: _Source, refs: _Refs, owners: dict) -> list[dict]:
        from .catalog import editor_owner, local_aliases
        owner = {'targetId': target.id, 'ownerKind': source.kind, 'ownerId': source.id}
        rows = [] if source.comment is None else [{**owner, 'text': source.comment, **_placed(source.comment_layout)}]
        for row in source.anchored:
            if not isinstance(row, dict) or 'anchor' not in row or set(row) - {'anchor', 'text', 'layout'}:
                raise WorkspaceError(f'{target.name!r} {source.kind} {source.id!r} editorAnchoredComments rows are '
                                     f"{{'anchor', 'text', 'layout'?}}, not {row!r}")
            rows.append({**owner, 'anchor': row['anchor'], 'text': row.get('text'), **_placed(row.get('layout'))})
        rows += [{**owner, 'anchor': note.alias, 'text': note.text, **_placed(note.layout)} for note in refs.notes]
        if rows:
            repeated = _duplicates(local_aliases(source.file))
            if repeated:
                raise WorkspaceError(f'{target.name!r} {source.kind} {source.id!r} repeats the local aliases '
                                     f'{repeated}; an aliased block can sit in one place only')
            owners[(source.kind, source.id)] = editor_owner(source.file)
        return rows

    def _place(self, row: dict, target: Target, explicit: bool):
        held = self.owners.get(row['id'])
        if held is None:
            self.owners[row['id']] = (row, target, explicit)
            return
        other, owner, was_explicit = held
        if was_explicit and not explicit:
            if other['kind'] != row['kind']:
                raise WorkspaceError(f'{row["id"]!r} is declared as a {other["kind"]} but used as a {row["kind"]}')
            return
        if other != row:
            hint = '' if explicit else '; declare one of them explicitly to settle it'
            raise WorkspaceError(f'two different declarations share the id {row["id"]!r}: {other} & {row}{hint}')
        if owner is not target:
            raise WorkspaceError(f'{row["kind"]} {row["name"]!r} is declared on both {owner.name!r} '
                                 f'and {target.name!r}')

    # explicit declarations first, then those reporters carry (stage-wide), then every named id must resolve
    def _place_declarations(self, sources: dict[str, list[tuple[_Source, _Refs]]]):
        project = self.project
        for target in project.targets:
            for row in target.declarations:
                if row['kind'] == 'broadcast' and target is not project.stage:
                    raise WorkspaceError(f'message {row["name"]!r} must be stage-wide, not on {target.name!r}')
                self._place(row, target, True)
        for target in project.targets:
            for _, refs in sources[target.id]:
                for carried in refs.carried:
                    self._place(declaration_row(carried), project.stage, False)
        for target in project.targets:
            for source, refs in sources[target.id]:
                for declaration_id, kind in refs.used:
                    self._check_use(target, source, declaration_id, kind)

    def _check_use(self, target: Target, source: _Source, declaration_id, kind):
        where = f'{target.name!r} {source.kind} {source.id!r}'
        if not isinstance(declaration_id, str):
            raise WorkspaceError(f'{where} names a declaration by {declaration_id!r}; entity ids are text')
        held = self.owners.get(declaration_id)
        if held is None:
            raise WorkspaceError(f'{where} names {kind or "declaration"} {declaration_id!r}, which nothing declares; '
                                 'declare it w/ project.declare(...) or on its sprite')
        row, owner, _ = held
        if kind is not None and row['kind'] != kind:
            raise WorkspaceError(f'{where} uses {row["kind"]} {row["name"]!r} where a {kind} belongs')
        if owner is not self.project.stage and owner is not target:
            raise WorkspaceError(f'{where} names {row["name"]!r}, which is local to {owner.name!r}')

    def _media(self, target: Target, media) -> None:
        path, data = media_file(media)
        self._file(path, data)
        row = media.asset_row(path, data)
        if self.assets.setdefault(row['id'], row) != row:
            raise WorkspaceError(f'{target.name!r} binds asset id {row["id"]!r}, which another asset already uses')

    def _media_rows(self, target: Target) -> tuple[list[dict], list[dict]]:
        costumes = list(target.costumes)
        if not costumes and isinstance(target, Sprite) and target.existing is None:
            costumes = [default_costume()]
        costume_rows, sound_rows = [], []
        for costume in costumes:
            self._media(target, costume)
            costume_rows.extend({'assetId': frame_id, 'name': name} for frame_id, name in costume.frames())
        for sound in target.sounds:
            self._media(target, sound)
            sound_rows.append({'assetId': sound.id, 'name': sound.name})
        for label, rows in (('costume', costume_rows), ('sound', sound_rows)):
            repeated = _duplicates(row['name'] for row in rows)
            if repeated:
                raise WorkspaceError(f'{target.name!r} repeats the {label} names {repeated}')
        own = [row['name'] for row in costume_rows]
        if target.current_costume is not None and target.existing is None and target.current_costume not in own:
            raise WorkspaceError(f'{target.name!r} current costume {target.current_costume!r} is not one of its own')
        return costume_rows, sound_rows

    def _source_entries(self, target: Target, sources, kind: str, key: str) -> list[dict]:
        entries = []
        target_segment = encode_id_segment(target.id)
        for source, _ in sources:
            if source.kind == kind:
                path = f'{key}/{target_segment}/{encode_id_segment(source.id)}.json'
                self._file(path, _json_bytes(source.file, f'{target.name!r} {kind} {source.id!r}'))
                entries.append({'id': source.id, 'path': path})
        return entries

    def _target_row(self, target: Target, sources: list[tuple[_Source, _Refs]]) -> dict:
        row = {'id': target.id, 'kind': target.kind, 'name': target.name}
        if target.existing is not None:
            row['existing'] = {'expectedSemanticFingerprintSha256': target.existing}
        if target.logic_mode is not None:
            row['logicMode'] = target.logic_mode
        costumes, sounds = self._media_rows(target)
        optional = {
            'declarations': [declaration for declaration, owner, _ in self.owners.values() if owner is target],
            'costumes': costumes,
            'sounds': sounds,
            'procedures': self._source_entries(target, sources, 'procedure', 'procedures'),
            'scripts': self._source_entries(target, sources, 'script', 'scripts'),
            'properties': dict(target.properties),
        }
        row.update((key, value) for key, value in optional.items() if value)
        if target.current_costume is not None:
            row['currentCostume'] = target.current_costume
        return row
