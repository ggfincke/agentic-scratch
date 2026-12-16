# Python 3.14 SDK (`scratch_agent`)

The `scratch-agent` package (`python/scratch_agent/`) is a fully local,
stdlib-only Python 3.14 client for `agentic-scratch`. It lets Python code
author typed Workspace v2 projects, synthesize pixel art and WAV audio, validate
against the generated block catalog, compile and evaluate `.sb3` artifacts,
inspect scratchblocks and diagnostics, run certified semantic edits with
checkpoints and rollback, drive deterministic browser tape runs, compare runs
A/B, and compose multi-module definition trees.

## TypeScript boundary and architecture

Python never compiles `.sb3` archives, edits raw `project.json`, or runs Scratch
directly. All authoritative operations stay in the built TypeScript workspace
packages (`packages/*/dist`).

| Layer                   | Owned by Python (`python/scratch_agent/`)                                                                      | Owned by TypeScript (`packages/*`, `scripts/`)                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Authoring source        | `Project`, `Stage`, `Sprite`, `blocks`, `procedures`, `media`, `composition`, `js_compat`                      | Deterministic Workspace v2 lowerer, block IDs, shadows, mutations, and `.sb3` packer (`@scratch-agent/ir`, `@scratch-agent/sb3`)     |
| Validation              | Local shape, opcode, placement, field/input, and procedure-scope pre-checks (`catalog.py`)                     | Authoritative semantic validation, entity/fingerprint resolution, resource budgets, and asset pipeline                               |
| Build and export        | `AuthoringSession`, `Artifact`, `Export`, `Evaluation`, `HostLayout` (`build.py`, `evaluate.py`)               | `scripts/authoring/cli.ts session`, directory locking (`fs-ext`), immutable plans, acceptance evaluation, atomic export and recovery |
| Inspection              | `inspect_sb3`, `inspect_artifact`, `Inspection` (`inspect.py`)                                                 | `scripts/python/inspect.ts` over `@scratch-agent/ir`, `@scratch-agent/validate`, `@scratch-agent/static`                             |
| Certified edit          | `EditSession`, `RenameSprite`, `EditSession.report` (`edit.py`)                                                | `scripts/python/edit.ts`, `edit-session.ts`, `edit-contract.ts`, production `project-edit` MCP host (`packages/mcp`)                 |
| Tape runner and compare | `TapeRunner`, `TapeSession`, `Tape`, `TraceFile`, `compare_runs`, `compare_traces` (`runner.py`, `compare.py`) | `scripts/python/runner.ts`, `TapeHost`, in-memory esbuild page bundle (`tape-page-entry.ts`), Playwright Chromium + TurboWarp        |

### Generated contract files

`scripts/python/catalog.ts` generates two files from built `@scratch-agent/ir`
declarations and asserts the pinned standard and TurboWarp authority hashes.

- `python/scratch_agent/_catalog.json` holds the standard authoring descriptors,
  connection policy, special selector tokens, parameter types, and opt-in
  extension profiles with a `contentSha256` digest.
- `python/scratch_agent/_types.py` holds generated Python 3.14 `TypedDict` and
  `type` aliases for the authored Workspace v2 surface.

Regenerate or check drift after rebuilding `packages/ir`.

```bash
npm run python:catalog
npm run python:catalog -- --check
```

### Runtime and process boundary

- `TOOLKIT_ROOT` resolves to the repository checkout root
  (`Path(__file__).resolve().parents[2]`). `scratch_agent` must live inside a
  built toolkit checkout with `node_modules/tsx` and `packages/*/dist` present.
- Node is resolved from `SCRATCH_AGENT_NODE` (must be an absolute executable
  path when set), falling back to `node` on `PATH`.
- Each bridge spawns `node --import tsx <script>` with `cwd = TOOLKIT_ROOT` and
  exchanges bounded JSONL messages over stdin and stdout.
- Never run `python/scratch_agent/inspect.py` as a top-level script because its
  directory on `sys.path[0]` would shadow the standard library `inspect` module.
  Always import `scratch_agent` as a package.

## Installation and verification

See [installation.md](installation.md) for full prerequisites and
troubleshooting. From the toolkit root, sync the local Python 3.14 editable
environment and build the TypeScript packages.

```bash
npm ci
uv sync --locked
npx playwright install chromium
npm run build:authoritative
npm run doctor
npm run python:check
```

`pyproject.toml` pins `requires-python = ">=3.14,<3.15"` with zero runtime
dependencies. Run scripts inside the synced environment with
`uv run --locked python -B <script.py>`. To run offline without `.venv`, add
`<toolkit>/python` to `PYTHONPATH` (or `sys.path`) and use
`uv run --no-project --offline python -B <script.py>`.

### Top-level exports vs submodule imports

`import scratch_agent` eagerly exports `Costume`, `CostumeSheet`, `Project`,
`Sound`, `Sprite`, `Stage`, `WorkspaceError`, `declaration_row`, `pixel_art`,
`png_bytes`, `tone`, and `wav_bytes`. It lazily exports `variable`, `list_ref`,
`message`, `define`, `number_param`, `text_param`, `boolean_param`,
`AuthoringSession`, `Artifact`, `Export`, `HostLayout`, `build_workspace`,
`default_host_layout`, `Evaluation`, `Inspection`, `inspect_artifact`,
`inspect_sb3`, `ToolkitError`, and `TOOLKIT_ROOT`.

Import `layout_from_host_config`, `scratch_agent.evaluate.evaluate`, block
constructors (`scratch_agent.blocks`), catalog validators
(`scratch_agent.catalog`), semantic editing (`scratch_agent.edit`), tape running
(`scratch_agent.runner`), A/B comparison (`scratch_agent.compare`), composition
(`scratch_agent.composition`), and JS compatibility (`scratch_agent.js_compat`)
from their submodules. Top-level `scratch_agent.evaluate` refers to the
submodule rather than the function, so call `artifact.evaluate()` or import
`from scratch_agent.evaluate import evaluate`.

## Authoring projects, blocks, and procedures

### `scratch_agent.project`

`Project`, `Stage`, and `Sprite` assemble a checked Workspace v2 manifest
(`scratch-workspace.json`) and its referenced script, procedure, media, and
baseline files.

```python
from pathlib import Path
from scratch_agent import Project, Sprite, Stage, WorkspaceError, declaration_row

project = Project(
    name: str,
    *,
    runtime_targets=None,          # defaults to scratch-official / deterministic / 30 Hz
    extension_profile: str | None = None,
    extension_storage: dict | None = None,
    output: str | None = None,     # defaults to f'{slug(name)}.sb3'
)
```

Opening an existing `.sb3` as an immutable `selectedProject` baseline binds the
stage and any existing sprites by their toolkit semantic fingerprints.

```python
project = Project.open(
    source,                        # Path, str, or Artifact with .path (and optional .sha256)
    *,
    host_config=None,              # inspection defaults to the artifact's pinned host, or standard for paths
    fingerprints: dict[str, str] | None = None,  # target name -> sha256; computed via inspect_sb3 if omitted
    name: str | None = None,
    **options,                     # forwarded to Project(...)
)
existing_sprite = project.sprite(name: str, *, logic_mode: str = 'append')
```

Key methods on `Project`, `Stage`, and `Sprite`

- `Sprite(name, *, id=None, existing=None, logic_mode=None, current_costume=None, **properties)`
  accepts sprite properties `x`, `y`, `size`, `direction`, `visible`,
  `draggable`, `rotation_style` (`'all around'`, `'left-right'`,
  `"don't rotate"`), and `volume`. `logic_mode` is `None`, `'append'`, or
  `'replace'`.
- `Stage(*, existing=None, name='Stage', **options)` is created automatically as
  `project.stage` (id `'stage'`) and accepts `volume`, `tempo`,
  `video_transparency`, and `video_state` (`'on'`, `'off'`, `'on-flipped'`).
- `target.add(*items) -> target` appends scripts, procedures, `Costume`,
  `CostumeSheet`, or `Sound` objects in order. Scripts may be `{'id', 'file'}`
  entries, bare script or procedure files, script roots, lone hat blocks, or
  statement lists (auto-assigned `<target>.s<n>` or `<target>.p<n>` IDs). New
  sprites with no costumes receive `default_costume()` automatically because
  compiled targets require at least one costume.
- `target.declare(*items) -> target` registers explicit variable, list, or
  broadcast declarations on that target (`project.declare(*items)` delegates to
  `project.stage.declare(*items)`). Broadcasts must be declared on the stage.
- `project.add(*sprites) -> project` appends `Sprite` instances.
- `project.scenario(id: str, scenario: dict) -> project` records a deterministic
  evaluation scenario (`{'seed', 'maxTicks', 'steps'}`).
- `project.expect(scenario_id: str, assertion: dict) -> project` binds an
  assertion (`{'at', 'probe', 'match'}`) to a declared scenario.
- `project.workspace() -> tuple[dict, dict[str, bytes]]` assembles and checks
  the manifest and file map in memory without writing to disk.
- `project.write(directory: Path | str | None = None) -> Path` writes changed
  files and `scratch-workspace.json` (default `.scratch-agent/<slug>/`) and
  returns the resolved manifest path.
- `project.validate(directory=None) -> Path` writes the workspace, runs
  `catalog.validate_workspace`, and raises `WorkspaceError` on any issue.
- `project.build(directory=None, *, host_config=None, timeout=None) -> Artifact`
  validates and compiles through `build_workspace`. Always close the returned
  `Artifact` or use it as a context manager.

Declaration rules enforced during assembly

- Explicit `declare()` rows take precedence. Sprite declarations are local to
  that sprite and cannot be referenced from another target.
- Variable and list reporters or statements (`variable(...)`, `V.name`,
  `list_ref(...)`, `L.name`, `.set_value(...)`, `.change(...)`) carry their
  declaration row automatically and are placed on the stage unless explicitly
  declared on a target.
- Two carried rows with the same ID must match; if defaults differ (for example
  mixing `V.hp` with `variable('hp', 3)`), add an explicit `declare()`.
- Messages (`message('go')`) are not carried by `broadcast('go')` and must be
  declared on the project with `project.declare(message('go'))`.
- Script, procedure, declaration, and asset IDs must be unique across the whole
  workspace. Procedure calls must resolve to procedures defined on the same
  target.

### Editor notes and managed settings

Pass `comment=` to a procedure or event builder for a note on its definition or
hat. Use a logical block alias for a specific statement. These operations make
a copy so sharing a reporter cannot attach notes to other scripts.

```python
from scratch_agent import Project, Sprite
from scratch_agent.blocks import move, note_block, when_green_flag

step = note_block(move(4), 'Walk four steps', alias='first-step')
guide = Sprite('Guide').add(when_green_flag([step], comment='Begin here'))
guide.section('Movement', x=0, y=-260)
project = Project('Notes').add(guide)
```

A section is detached and needs explicit coordinates. Call
`project.turbowarp(settings, layout=layout)` for a managed stage comment.
The optional layout controls its position. Notes, sections or settings cause the
workspace writer to declare `editorSourcePath` in the manifest. The compiler
resolves anchors by target, source ID and block alias before compaction.
An unknown anchor or more than one note per block fails validation.
`artifact.inspect().source_map` exposes the hash-checked retained mapping.
An independently opened archive has no retained build mapping.

### `scratch_agent.blocks`

`blocks.py` constructs plain `dict` subclasses (`Block`) matching Workspace v2
JSON key order, bound to a `BooleanPolicy`. Module-level functions are bound to
`CATALOG = Builder(CATALOG_BOOLEANS)`, whose policy comes directly from
`_catalog.json`.

- `Builder(booleans=CATALOG_BOOLEANS, *, implicit_declarations=True)` supports
  custom policies and exposes `.V` (`_Variables`), `.L` (`_Lists`), `.gamepad`,
  `.storage`, `.clipping`, `.block(opcode, inputs=None, fields=None)`,
  `.node(node_type, opcode, inputs=None, fields=None)`, `.adopt(node)`, and
  `.boolean_value(value)`.
- Variables and lists support `variable(name, initial=0, *, id=None)`, `V.name`,
  `V['odd id']`, `v.set(val)` / `v.set_value(val)`, `v.change(by)`,
  `set_(id, val)` / `set_value(id, val)`, `change(id, by)`,
  `list_ref(name, items=(), *, id=None)`, `L.name`, `L['id']`, `lst[i]`,
  `lst.length`, `lst.append(v)`, `lst.insert(i, v)`, `lst.replace(i, v)`,
  `lst.remove(i)`, `lst.clear()`, `lst.index_of(v)`, `lst.contains(v)`, and
  their ID-based functions (`item`, `replace`, `append`, `insert`, `remove`,
  `clear`, `length`, `index_of`, `list_contains`).
- Operators support `+`, `-`, `*`, `/`, `%`, `<`, `>`, `&`, `|`, `~`, `.eq(x)`,
  plus `add`, `sub`, `mul`, `div`, `mod`, `eq`, `lt`, `gt`, `and_`, `or_`,
  `not_`, `math(op, n)`, `floor(n)`, `round_(n)`, `random(lo, hi)`, `join(a, b)`,
  `letter_of(i, text)`, `text_length(text)`, and `contains(text, part)`.
- Control and events support `iff(cond, yes, no=None)`,
  `when(cond, yes, *, else_=None)`, `repeat(n, body)`, `forever(body)`,
  `until(cond, body)`, `wait(secs)`, `wait_until(cond)`, `stop(option)`,
  `nest_and_ifs(statements)`, `message(name, *, id=None)`,
  `broadcast(id, wait=False)`, `script(id, hat, body)`, `flag(id, body)`,
  `when_green_flag(id=None, body=None)`, `receive(id, msg, body)` /
  `when_received(id, msg, body)`, and `when_key_pressed(id, key, body)`.
- Motion, looks, pen, and sensing cover `go` / `go_to_xy`, `move`, `turn_right`,
  `turn_left`, `point_in_direction`, `change_x`, `set_x`, `change_y`, `set_y`,
  `x_position`, `y_position`, `direction`, `costume`, `next_costume`, `say`,
  `think`, `show`, `hide`, `set_size`, `change_size`, `set_effect`,
  `change_effect`, `clear_effects`, `stamp`, `erase`, `key`, `mouse_down`,
  `mouse_x`, `mouse_y`, `timer`, and `reset_timer`.
- TurboWarp extension helpers (valid only when `extension_profile='turbowarp-v1'`
  and all runtime targets are `turbowarp`) include `gamepad.connected(pad)`,
  `gamepad.button(b, i='any')`, `gamepad.axis(b, i='any')`,
  `storage.namespace(id)`, `storage.get(key)`, `storage.set(key, value)`,
  `clipping.box(x1, y1, x2, y2)`, and `clipping.clear()`.
- Raw escape hatches include `block(opcode, inputs=None, fields=None)`,
  `entity(entity_kind, id)`, `input_(value)`, and `sequence(blocks)`.

Important `Block` caveats

- `==` and `!=` on `Block` test object identity. Use `.eq(other)` to emit
  `operator_equals`.
- `bool(block)` raises `TypeError` so Python `if` or `and`/`or` never silently
  consume a block.
- Passing a Python `bool` as a block input raises `TypeError`. Pass `1` or `0`
  or a boolean block instead.
- Non-boolean reporters placed in a boolean socket are wrapped automatically as
  `operator_equals(value, 1)`.
- Bitwise `&`, `|`, and `~` bind tighter than `<` and `>`, so wrap comparisons
  in parentheses such as `(x > 0) & ~flag`. A literal on the left of `<` or `>`
  reflects operands (`3 < x` builds `gt(x, 3)`).
- Arithmetic rejects non-numeric strings (`TypeError`). Use `join(a, b)` for
  text concatenation.
- Lists and tuples in statement bodies flatten recursively and drop falsy
  entries. Empty `iff`/`when` branches drop automatically so the toolkit never
  receives an empty substack.

### `scratch_agent.procedures`

Custom blocks support both label-only procedures and typed signatures with
lexically scoped parameter reporters.

```python
from scratch_agent.procedures import (
    Procedure, Parameter, ParameterReporter,
    define, number_param, text_param, boolean_param, procedure, call,
)

walk = define(
    'walk',
    ['walk', number_param('steps', 4), 'fast?', boolean_param('fast', False)],
    lambda steps, fast: [move(steps)],
    warp=True,
)
stmt = walk.call(10, key('space'))
```

- `number_param(name, default=0, *, key=None)`,
  `text_param(name, default='', *, key=None)` (`stringOrNumber`), and
  `boolean_param(name, default=False, *, key=None)` build typed `Parameter`
  parts. Names and labels cannot contain `%` or `\`.
- `define(id, parts, body=None, *, warp=True, comment=None, builder=CATALOG) -> Procedure`
  accepts a statement list or a callable receiving one `ParameterReporter` per
  parameter in signature order. Leave `body=None` and call `proc.set_body(fn)`
  later when the body calls `proc.call(...)` recursively.
- `ParameterReporter` instances belong only to their defining procedure. Using
  one inside another procedure raises `TypeError` in `define`/`set_body`.
- `proc.call(*args, **by_name)` requires every parameter to be supplied.
  Boolean parameters accept a boolean reporter (non-boolean reporters wrap as
  `= 1`) or `None` for an empty socket.
- Untyped helpers `procedure(id, body, warp=True, *, label=None, comment=None)`
  and `call(id)` emit label-only procedures and zero-argument calls.
- `Project.workspace()` writes procedure notes to the editor source file and
  declares its path in the manifest. The procedure itself stays in its own file.

## Media assets and synthesis (`scratch_agent.media`)

Media classes accept a filesystem path (`Path | str`) or in-memory `bytes` and
write deduplicated files into the workspace at `media/<sha256[:16]>.<ext>` with
pinned `expectedSha256`.

```python
from scratch_agent.media import (
    Costume, CostumeSheet, Sound,
    png_bytes, pixel_art, wav_bytes, tone, default_costume, media_file,
)
```

- `Costume(name, source, id=None, pivot=None, slice=None, transforms=[])`
  declares a single PNG costume. `pivot` is `{'x': float, 'y': float}` in
  source pixels (top-left origin; centered by the pipeline when omitted). `slice`
  is `{'x', 'y', 'width', 'height'}`. `transforms` is an ordered list of
  `crop`, `resizeNearest`, `flip`, or `paletteMap` objects matching
  `PngTransformV2`. Use `costume.ref` inside costume inputs.
- `CostumeSheet(name, source, slicing, names, id=None, edits=None)` slices one
  PNG into named costumes via
  `{'kind': 'grid', 'cellWidth', 'cellHeight', 'columns', 'rows', ...}`
  (optional `startX`, `startY`, `spacingX`, `spacingY`) or
  `{'kind': 'rectangles', 'rectangles': [...]}`. Frame IDs are `<id>.<i>`; pass
  `sheet.ref(i)` to costume inputs. Optional `edits` aligns with `names` for
  per-frame `{'pivot', 'transforms'}`.
- `Sound(name, source, id=None, format='wav', sample_rate=None, channels=None)`
  declares a `'wav'` or `'mp3'` asset. Use `sound.ref` inside `SOUND_MENU`
  inputs. Leave `sample_rate` and `channels` as `None` on PCM16 WAV inputs to
  decode natively via `native-pcm-v1` without FFmpeg. MP3 decoding, IMA-ADPCM
  WAV decoding, and sample-rate or channel resampling require an operator host
  config with `permissions.ffmpeg.executablePath`.
- Stdlib synthesis helpers require no Pillow or NumPy.
  - `png_bytes(width: int, height: int, rgba: bytes) -> bytes` writes an 8-bit
    RGBA PNG (filter 0, zlib level 9).
  - `pixel_art(rows: list[str], palette: dict[str, tuple[int, ...]], *, scale: int = 1) -> bytes`
    renders a character grid to RGBA PNG (`'.'` is transparent; palette values
    are 3-tuple RGB or 4-tuple RGBA).
  - `wav_bytes(samples: list[int], *, rate: int = 22050, channels: int = 1) -> bytes`
    writes signed 16-bit PCM WAV (8,000 to 96,000 Hz, 1 or 2 channels).
  - `tone(frequency: float, duration_ms: int, *, sweep_to: float | None = None, volume: float = 0.4, rate: int = 22050) -> bytes`
    synthesizes a decaying mono square-wave WAV blip.

## Host profiles, runtime targets, and extensions

### Authoring host layout and configuration

Every build runs under an operator-owned host configuration whose SHA-256 is
pinned when spawning `scripts/authoring/cli.ts session`.

```python
from scratch_agent.build import HostLayout, default_host_layout, layout_from_host_config

layout = default_host_layout(manifest_path: Path | str) -> HostLayout
layout = layout_from_host_config(
    host_config: Path | str,
    manifest_path: Path | str,
    output_root: Path | str | None = None,
) -> HostLayout
```

`default_host_layout(manifest_path)` creates a zero-config local layout beside
`<dir>/scratch-workspace.json`.

| Role               | Path                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| Source root        | `<dir>`                                                                                                                              |
| Host config        | `<dir>/.scratch-agent/host-config.json` (created `0600` with `O_EXCL` and `O_NOFOLLOW`; reuse requires matching default permissions) |
| Evidence root      | `<dir>/.scratch-agent/evidence`                                                                                                      |
| Inspection reports | `<dir>/.scratch-agent/evidence-inspections` (always beside, never inside, the retention-managed evidence root)                       |
| Output root        | `<dir>/build`                                                                                                                        |

Pass `host_config` explicitly for custom permissions or a custom decoder.
A workspace cannot grant itself additional access through its local config.

Operator configs follow `AuthoringHostConfigurationV1` (`schemaVersion: 1`,
`permissions`, and optional top-level `resourceProfile`). `permissions` grants
`sourceRoots` (1 to 16 absolute directories), `evidenceRoot`, `outputRoots` (1
to 16 absolute directories), and optional limit overrides (`limits`,
`archiveLimits`, `editLimits`, `preprocessingLimits`, `audioLimits`, `ffmpeg`).

```json
{
  "schemaVersion": 1,
  "resourceProfile": "large-project",
  "permissions": {
    "sourceRoots": ["/absolute/project/source"],
    "evidenceRoot": "/absolute/project/private-evidence",
    "outputRoots": ["/absolute/project/builds"]
  }
}
```

### Resource profiles (`ResourceProfileNameV1`)

The TypeScript authority defines three host-only resource profiles. Project
manifests and requests can never select or raise a profile.

| Profile         | Defaults                      | Notable ceilings                                                                                                                  |
| --------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `standard`      | Standard defaults (unchanged) | `HARD_EDIT_ADMISSION_LIMITS` and `HARD_SB3_LIMITS` (512 MiB `.sb3`, 128 MiB `project.json`, 1 GiB assets, 150,000 items per list) |
| `large-project` | Equal to its ceilings         | `HARD_*` with 10M scalar slots, 2 GiB decoded RGBA, 256 MiB project JSON, 1M blocks, 2M indexed records and 32M JSON nodes        |
| `compact-media` | Equal to its ceilings         | `HARD_*` with `maxPngDecodedRgbaBytes` 4,294,967,292 and `maxPngReferencePixels` 1,073,741,823                                    |

Both elevated profiles use the hard workspace source limits and an 8 GiB
retention budget by default to cover worker
reservations. A lower operator limit still applies and can prevent preparation.
The standard profile retains its 1 GiB default. The host config and
`SCRATCH_AGENT_RESOURCE_PROFILE` must agree if both select a profile. Build
and inspection reject unknown names and conflicting selections.

Python edit scenarios use the selected observation ceiling and the reserved
evaluation matrix. Standard permits 25,000 items per list and 250,000 scalar
slots. Elevated profiles permit 150,000 items per list. The snapshot and
trace byte limits can bind first.

The elevated profiles allow ten minutes to load and prepare a browser project.
The two-minute scenario deadline starts once the browser is ready. Standard
evaluation keeps a single two-minute deadline covering both stages.

Shape limits across all profiles cap manifests at 512 targets, 16,384
declarations per target, 8,192 scripts and procedures per target, 150,000
initial list items, and 256 blocks per statement sequence
(`MAX_STATEMENT_SEQUENCE_BLOCKS_V2`).

Limitation. Elevated resource profiles apply across admission, workspace
compilation, and worker compilation, while several standalone observation paths
in `@scratch-agent/runner`, `@scratch-agent/eval`, and `@scratch-agent/mcp`
still clamp observation caps to the `standard` ceiling unless a host ceiling is
passed explicitly.

### Runtime targets and `turbowarp-v1` extensions

`Project(..., runtime_targets=[...])` accepts `WorkspaceRuntimeTargetV2` rows
with `schemaVersion: 1`, `runtime` (`'scratch-official'` or `'turbowarp'`),
`scheduler` (`'deterministic'` or `'natural'`), and `tickRate` (`30` or `60`).

Setting `extension_profile='turbowarp-v1'` enables the three allowlisted
vendored TurboWarp extensions (`Gamepad`, `localstorage`, and
`xeltallivclipblend`) and optional `extension_storage` (scalar key-value maps
keyed by allowlisted extension ID, capped at 4,096 bytes). The profile is
refused unless every runtime target uses `runtime: 'turbowarp'`.

## Build, evaluate, replay, export, and inspect

### `scratch_agent.build` and `scratch_agent.evaluate`

```python
from scratch_agent.build import (
    AuthoringSession, Artifact, Export, HostLayout,
    build_workspace, default_host_layout, layout_from_host_config,
)
from scratch_agent.evaluate import Evaluation, evaluate
from scratch_agent._transport import ToolkitError
```

`build_workspace(manifest_path, *, host_config=None, timeout=None) -> Artifact`
opens an `AuthoringSession`, plans, and builds. Because `evaluate`, `export`,
and `replay` run against the live session, always wrap `Artifact` (or
`Project.build(...)`) in a `with` block or call `artifact.close()`.

```python
with project.build(workspace_dir) as artifact:
    inspection = artifact.inspect(max_lines=400)
    evaluation = artifact.evaluate()          # Evaluation(disposition, accepted, issues, ...)
    exported = artifact.export('game.sb3')    # Export(path, sha256, byte_length, preserved, ...)
    replayed = artifact.replay()              # enforces disposition == 'matched', 0 writes, 0 agents
```

`AuthoringSession(manifest_path, *, host_config=None, output_root=None, timeout=None)`
exposes the lower-level lifecycle when you need direct control over multiple
plans, collection paging, or export recovery.

- `open() -> dict` opens the workspace and binds `workspace_id`.
- `plan() -> dict` creates an immutable build plan (`planId`, `candidateSha256`).
- `build(plan_id: str | None = None) -> Artifact` compiles the plan, verifies
  the retained candidate SHA-256 on disk, and returns an `Artifact`.
- `evaluate(build_id: str) -> Evaluation` runs scenarios and assertions across
  all declared runtime targets.
- `export(build_id: str, name: str, *, expected_sha256: str) -> Export` resolves
  `name` safely under `output_root` (relative `.sb3` paths only, refusing `..`
  and symlinks). The retained build must be accepted and match
  `expected_sha256`. If the destination already exists with identical bytes and no
  pending publication, it returns `Export(..., preserved=True)` without
  overwriting. If differing bytes exist, it raises
  `ToolkitError('export.destination_exists')`. If the toolkit reports
  `recovery-required` and `recoverable`, `export()` reconciles it automatically
  via `recover(export_id)`. `artifact.export(name=None)` evaluates first if
  needed, refuses unless `evaluation.accepted` is true, and defaults `name` to
  `session.default_export_name()`.
- `recover(export_id: str) -> dict` runs `recover-export` explicitly.
- `replay(build_id: str, *, expected_sha256: str | None = None) -> dict` runs
  zero-write exact build replay and raises `ToolkitError('replay.diverged')` on
  mismatch.
- `inspect_collection(collection, *, cursor=None, limit=None, plan_id=None)` and
  `inspect_all(collection, *, plan_id=None, max_items=4096)` read retained
  collections (`status`, `sources`, `assets`, `clips`, `plans`, `builds`,
  `evaluations`, `exports`, `publications`, `artifacts`, `diff`).
- `close() -> dict | None` closes the workspace and shuts down the CLI process
  (20 s shutdown wait, killing on timeout).

Transport limits and error handling

- `ToolkitError(code, message, *, stage=None, detail=None, stderr_tail='')` has
  `.to_dict()` and covers `toolkit.*`, `layout.*`, `transport.*`, `io.*`,
  `session.*`, `authoring.<stage>_refused`, `build.*`, `evaluation.*`,
  `export.*`, `replay.*`, and `inspect.*`.
- Control lines sent to `cli.ts session` are capped at 16 KiB, response lines at
  64 MiB, and retained stderr tails at 64 KiB.
- Limitation. `scripts/authoring/cli.ts session` returns `{ok: false, message}`
  without the underlying `AuthoringWorkspaceErrorV1.code`, so refusals surface
  as `code='authoring.<stage>_refused'` with the toolkit's verbatim message.
- Limitation. Writable authoring requires `fs-ext@2.1.1` on a local macOS or
  Linux filesystem.

### Read-only `.sb3` and artifact inspection (`scratch_agent.inspect`)

```python
from scratch_agent.inspect import Inspection, inspect_sb3, inspect_artifact

report = inspect_sb3(
    path: Path | str,
    *,
    report_dir: Path | str,
    baseline: Path | str | None = None,
    host_config: Path | str | HostLayout | None = None,
    max_lines: int = 400,
    timeout: float | None = None,
) -> Inspection

report = inspect_artifact(
    artifact: Artifact,
    *,
    baseline: Path | str | Artifact | None = None,
    max_lines: int = 400,
    timeout: float | None = None,
) -> Inspection
```

`inspect.ts` admits both archives under the standard defaults unless a local
operator supplies `host_config`. An artifact reuses the pinned configuration of
its authoring session. The report records the resolved archive and edit limits
under `admission`. Inspection leaves both archives unchanged, writes a
complete JSON report (`report_dir/<sha12>-<uuid>.json`, mode `0600`) with zero
truncation, and prints one control line (capped at 16 KiB). Python verifies the
report hash (up to 1 GiB) and confirms the input `.sb3` did not change.

`Inspection` fields

- `report_path`, `report_sha256`, `project_sha256`, `report` (complete parsed
  JSON)
- `target_fingerprints` (`dict[str, str]` mapping target name to semantic
  fingerprint SHA-256, directly usable with `Project.open(..., fingerprints=...)`)
- `summary` (full `summarizeProject` output)
- `scratchblocks` (whole scripts across targets within `max_lines`) plus
  `scratchblocks_omitted` (`tuple[(target_name, script_index, line_count)]`) and
  `scratchblocks_truncated` (every script remains in
  `report['scratchblocks']['targets']`)
- `diagnostics` (all `validate` and `static` findings, each tagged with
  `'layer'`) and `diagnostic_counts` (`{'validate': ..., 'static': ...}`)
- `metrics` (static complexity and size metrics)
- `delta` (complete `computeProjectDelta` plus `baselineSha256` when `baseline`
  is provided)
- `authoring_diff` (verified retained plan `diff.json` when called via
  `inspect_artifact` or `artifact.inspect()`)

## Certified semantic editing and rollback (`scratch_agent.edit`)

`scratch_agent.edit` drives the production `project-edit` MCP host locally
through `scripts/python/edit.ts` with no agent, no network, and no mutation of
the source `.sb3`.

```python
from pathlib import Path
from scratch_agent.edit import (
    EditSession, RenameSprite,
    EditError, EditRefusal, EditBridgeError, EditHostError, EditSourceChanged,
)

with EditSession.open(
    source=Path('/abs/game.sb3'),
    session_root=Path('/abs/private/edit-001'),  # must be new or empty
    change=RenameSprite(target='Walker', new_name='Hero'),
    output_basename='game-hero.sb3',             # default 'edited.sb3'
    scenario_ticks=30,                           # 1..595
    resource_profile="standard",
    timeout_s=600.0,
) as session:
    preview = session.preview()
    session.apply(preview)
    cp = session.checkpoint('renamed', note='before eval')
    session.undo()                               # reverts last apply
    session.rollback(cp)                         # restores checkpoint
    cert = session.evaluate()                    # requires cert['certificate']['status'] == 'passed'
    exported_path = session.export()             # returns absolute Path under session_root
```

Session attributes and methods

- Attributes `session_root`, `source_path`, `source_sha256`, `session_id`,
  `exported_path`, and `timeout_s`.
- `head` property returns the current `HeadProjectionV1` dict.
- `status()`, `inspect(kind='summary', **query)`, `preview()`,
  `apply(preview=None)`, `checkpoint(label, note=None)`, `undo()`,
  `rollback(checkpoint)`, `evaluate()`, `export() -> Path`,
  `close(reason='closed from python')`, and `shutdown()`.
- `EditSession.report(session_root: Path, timeout_s: float = 600.0, *, resource_profile="standard") -> dict`
  replays retained evidence read-only without starting an edit host and sets
  `sourceUnchanged`. Use it after a crash or on any finished run.
  Select the same resource profile when opening and reporting a session.
  The local host sets this ceiling at launch. Neither project content nor
  a JSONL request can select a higher ceiling.
- CLI entry point

```bash
uv run --locked python -B -m scratch_agent.edit rename \
  --source /abs/game.sb3 --root /abs/private/edit-001 \
  --target Walker --new-name Hero --output game-hero.sb3
```

Error hierarchy (all subclass `EditError(ToolkitError)`)

- `EditRefusal(tool, code, message)` carries exact toolkit `edit.*` or
  `project.*` codes or wrapper `python.*` codes (`python.source_invalid`,
  `python.session_root_not_empty`, `python.change_invalid`,
  `python.preview_missing`, `python.checkpoint_invalid`,
  `python.certificate_missing`, `python.inspect_too_large`,
  `python.request_too_large`, `python.response_too_large`).
- `EditHostError` indicates a live host failure outside a toolkit refusal code.
- `EditBridgeError` indicates the bridge exited, timed out, or broke protocol
  (its process group is terminated; inspect `<session_root>/bridge-stderr.log`
  and `EditSession.report(session_root)`).
- `EditSourceChanged` indicates the source `.sb3` SHA-256 changed during `open`,
  `export`, or `close`.

Current semantic-edit limitations

- Version 1 contracts support `RenameSprite(target, new_name)` only, matching
  exactly one sprite by current name.
- The compiled evaluation scenario is fixed (seed 7, green flag, wait
  `scenario_ticks` between 1 and 595, snapshot) and runs `projectPreflight` and
  `officialHeadless` lanes. Export requires a `passed` certificate.
- `edit_inspect` responses are capped at 65,536 bytes by the host and 2,000 rows
  by the bridge (`python.inspect_too_large`). Large projects should narrow the
  query (for example `inspect('targets')` instead of `inspect('summary')`).
- After `apply()`, `inspect()` reads the current revision. Obtain fresh handles
  when the head changes. To verify retained evidence from the command line,
  use `npm run semantic-edit-replay -- --run /absolute/run --resource-profile large-project`
  with the profile used to open the edit. Omitting the flag selects `standard`.
- Unclosed sessions cannot be resumed across hosts. After an interruption, read
  retained state with `EditSession.report(session_root)` and open a fresh
  `session_root` to retry.
- Keep `session_root` outside tracked toolkit source files (or git-ignored) so
  it does not affect checkout authority hashes. Request lines cap at 16 KiB and
  response lines at 8 MiB.

## Pre-compile catalog diagnostics (`scratch_agent.catalog`)

Validate manifests, scripts, and procedures in pure Python before invoking the
TypeScript build session.

```python
from pathlib import Path
from scratch_agent.catalog import (
    Catalog, Issue, ProcedureRef, WorkspaceReport,
    load_catalog, check_catalog, procedure_ref,
    validate_manifest, validate_script, validate_procedure, validate_workspace,
)

check_catalog()
catalog = load_catalog()
descriptor = catalog.descriptor('Gamepad_buttonDown', 'turbowarp-v1')
report = validate_workspace(Path('scratch-workspace.json'), scan_unreferenced=True)
```

CLI usage

```bash
uv run --locked python -B -m scratch_agent.catalog --check --unreferenced --limit 50 path/to/scratch-workspace.json
```

`validate_workspace` collects `Issue(file, path, code, message)` entries without
raising and checks strict JSON (no duplicate keys or non-finite numbers),
manifest schema, ID syntax, relative paths without traversal, duplicate IDs,
exactly one stage, `extensionProfile` requiring all-TurboWarp runtime targets,
authorable opcodes, owner target kind, placement shapes, terminal blocks
(`control_stop` continues only for `'other scripts in sprite'`), required and
allowed fields/inputs, enum choices, entity/special admissibility, boolean and
substack sockets, tree depth up to 64 nested inputs, procedure signatures,
same-target calls, and scoped parameter reporters. Entity resolution,
fingerprints, numeric/string/array budgets, property ranges, sensing property
semantics, and media preparation stay in TypeScript.

## Tape runner and A/B comparison (`scratch_agent.runner`, `scratch_agent.compare`)

### Replay profiles (`ReplayProfileV1`)

`TapeRunner(toolkit)` uses the built-in Scratch profile for ordinary projects.
Its defaults are 480 × 360 and 30 fps, without storage or external extensions.
A trace must be replayed with the profile that recorded it. The runner keeps
JSONL commands and replies within 16 KiB. Larger payloads travel through a
private, temporary directory and are checked by byte length and SHA-256.
The maximum file payload is 256 MiB. A trace streams directly to disk.

Replay profiles are trusted executable code. Only load a module you control.
To supply a project-specific clock or probes, pass a TypeScript module exporting
`default` or `replayProfile` conforming to `ReplayProfileV1`
(`packages/runner/src/browser/tape-profile.ts`), validated by
`validateReplayProfile`. Required keys are `id` and `settingsMarker`. Optional
keys configure `defaultSettings`, `tickRate` (default 60), `viewport`, vendored `extensions`
(`id`, `url`, `/route`, `file`, `sha256`), `storageKey`, `randomSeed`, `pad`,
`keys`, `displayClock` (`tick`, `frame`, `frameTicks`, `timerProcedures` for
framerate-0 HFR archives), `cameraVariables`, `summaryVariables`,
`maxIdleFrames`, `maxTicks`, `maxEvents`, and `windowTicks`.
`scripts/python/runner-page.ts` bundles `tape-page-entry.ts` in memory with
`esbuild` on startup without writing to `dist/`.

### `scratch_agent.runner`

```python
from scratch_agent.runner import (
    TapeRunner, TapeSession, Tape, TraceFile, AdvanceResult, RunnerError,
    read_trace, first_difference, encode_exact, decode_exact, dumps_exact, loads_exact,
)

with TapeRunner(
    toolkit='/abs/agentic-scratch',
    profile='/abs/replay-profile.ts',
    resource_profile='standard',
    node=None,         # defaults to SCRATCH_AGENT_NODE or PATH node
    channel=None,      # e.g. 'chrome'
    headed=False,
    timeout=600.0,
    log=None,          # stderr line callback
) as runner:
    tape = Tape(ticks=300).hold('right', 10, 100).set(1, speed=4).expect_at(100, x=120)
    summary = runner.run('/abs/game.sb3', tape, out='/tmp/run.trace.jsonl', snapshot=0)
    verdict = runner.replay('/tmp/run.trace.jsonl')

    with runner.open('/abs/game.sb3', local_storage={'save': 1}, scale=None, allow_nondeterministic=False) as s:
        initial = s.start(ticks=600, trace='/tmp/drive.trace.jsonl', refresh=60)
        s.hold('right', 90)
        s.set(player_x=100)
        s.pad(buttons={1: True}, axes={1: -0.5})
        step = s.advance(120, stop_when=[('grounded', '==', 1)])
        values = s.read(['player_x', 'grounded'])
        s.screenshot('/tmp/frame.png')
        recorded_tape = s.tape()
        end = s.finish()
```

Additional `TapeSession` methods include `inject(events, tick=None)`,
`press(key, tick=None)`, `release(key, tick=None)`, `ran()`, `storage()`,
`pad_state()`, `render_rows(tick)`, `picture_rows(tick)`, `pixels(tick)`,
`release_rows(up_to)`, `tape_events()`, and `close()`. Start options
(`TapeStartOptionsV1`) accept `ignoreTargets`, `locals`, `sounds`, `snapshot`,
`dumpTick`, `keep`, `refresh`, `jitter`, `midframe`, `rename`, and
`randomSeed`.

`TraceFile` (`read_trace(path)`) reads streamed exact-JSONL traces lazily
(`.header`, `.initial`, `.end`, `.rows()`, `.states()`, `.final_state()`).
`encode_exact`/`decode_exact`/`dumps_exact`/`loads_exact` preserve `-0.0`,
`NaN`, and `+/-Infinity` via NUL-prefixed tags. `first_difference(left, right, *, shift=0)`
finds the first scalar, list, render, picture, or snapshot divergence between
two traces. Runner failures raise `RunnerError(code, message)`.

### `scratch_agent.compare`

`compare.py` provides observe-style streaming A/B comparisons over live runner
sessions or finished trace files.

```python
from scratch_agent.compare import (
    compare_runs, compare_traces, Comparison,
    CompareOptions, RunOptions, TieOptions, Lookup, CompareError,
    pixel_tie, renamed_tape, load_rename, same_value,
)

options = CompareOptions(
    ignore=(), ignore_initial=(), ignore_pattern=None, ignore_kinds=(),
    target_groups=(), max_differences=1, shift=0, rename=None, tie=None, check_expect=True,
)
run = RunOptions(
    ignore_targets=(), locals=(), sounds=(), snapshot=0, snapshot_dump=None,
    scale=None, refresh=None, jitter=None, local_storage=None,
)
result = compare_runs(runner, '/abs/a.sb3', tape, compare='/abs/b.sb3', options=options, run=run, out='/tmp/cmp.json')
offline = compare_traces('/tmp/cmp.json.a.trace.jsonl', '/tmp/cmp.json.b.trace.jsonl', options)
```

`compare_runs` returns `{'summary', 'exitCode', 'traces'}` (plus `differences`
and `differingTicks` when `max_differences > 1`), streams traces to
`<out>.a.trace.jsonl` and `<out>.b.trace.jsonl`, and writes optional snapshot
dumps to `<out>.a-<tick>.png` and `<out>.b-<tick>.png`. `TieOptions(margin, neighbours=4, match=1.0, tolerance=0, share=0.1, run=12)`
runs `pixel_tie` near half-pixel camera positions with share and consecutive-run
caps. `same_value` implements JavaScript `Object.is`.

Runner and comparison limitations

- Record to a new path. Existing trace, report and snapshot destinations
  are protected. A runner can replay its own completed recording directly.
  Starting again uses a fresh context and requires the original archive bytes.
  A failed replacement leaves the current run available.
  For an imported trace, supply `runner.replay(trace, archive=path)` to select
  the archive independently of any file path in the recording.
- Version 2 traces bind the effective replay settings, extension pins, page
  and browser identity. Replay stops at the actual end of the recording,
  even if the tape scheduled later events. Version 1 remains readable for
  inspection and offline comparison labeled `legacy-v1-offline`. Record again
  for exact replay. Use offline comparison to compare different runtimes.
- A comparison needs aligned frames. A shift trims only the edges it
  accounts for. Empty overlap or missing frames cannot establish equality.
  Check the coverage and the first difference before interpreting the result.
- After a command timeout, open a fresh runner. The previous command may
  already have changed the session.
- `session.tape()` converts per-tick events back to schema v1 `Tape` on a
  best-effort basis (duplicate key-downs and unpaired key-ups drop); exact
  replay uses the per-tick events stored in the trace end line instead.
- Midframe rows (`m`) fold scalar and list updates only and carry no render or
  canvas frame.
- `compare_runs` advances both sessions sequentially on one browser process
  rather than in parallel and does not maintain a trace cache. `externalRequests`
  is cumulative across sessions on one `TapeRunner`.
- `compare_traces` expects run B to have already been recorded with
  `renamed_tape` and the `rename` start option. Without a `Lookup`, render and
  picture mismatches report fingerprints only (`layer: None`) and pixel ties
  report missing canvases.
- `ignore_pattern` uses Python `re.search` rather than JavaScript `RegExp`.

## Multi-module composition and JS compatibility

### `scratch_agent.composition`

Pure-Python utilities for composing multiple modules' Workspace v2 definition
trees with deterministic IDs, conflict detection, and content-addressed files.

- Tree traversal and rewriting. `iter_nodes(tree, *, into_entities=True)`
  (iterative pre-order, mutation-safe), `blocks_with(tree, opcodes)`,
  `called_procedures(tree)`, `references(tree) -> tuple[set[str], set[str]]`,
  `field_declarations(tree, opcodes, field)`, and
  `rewrite_references(tree, *, declarations=None, procedures=None)` (separate
  keyspaces, in place).
- Namespacing, merging, and ordering. `Namespace(prefix, label)` (`.id`,
  `.name`, `.owns`; rejects empty prefixes or prefixes containing `':'`),
  `check_unique(entries, what)`, `union_declarations(groups, names)`,
  `union_records(groups, key, encode)`, and `interleave(orders, shared)`.
- Reference checking. `Unit(owner, id, tree)`, `Unresolved(unit, kind, ref)`,
  and `unresolved(units, defined, declared)`.
- Structural plans and content-addressed storage. `ref(*path)` (`{'$ref': [...]}`),
  `resolve_refs(plan, root)` (resolves live object identity without copying),
  `ModuleRef`, `sha256_text(text)`, and
  `ModuleStore(folder, base, dumps, loads)` (`.write`, `.text`, `.read` with
  SHA-256 verification). Conflicts and hash mismatches raise
  `CompositionError(ValueError)`.

### `scratch_agent.js_compat`

Helpers matching JavaScript serialization, object key ordering, and arithmetic
when Python and Node exchange byte-exact JSON or hashes.

- JSON and text. `js_number_text(n)`, `js_string(value)`, `js_entries(d)`
  (canonical array-index keys ascending first, then insertion order),
  `js_dumps(value, *, negative_zero=False, default=None)`, and `js_loads(text)`
  (preserves `-0.0`).
- Arithmetic, sets, and paths. `js_round(x)`, `js_mod(a, b)`, `int32(x)`,
  `uint32(x)`, `js_shr(a, b)`, `js_and(a, b)`, `ordered_unique(values)`,
  `js_truthy(value)`, `flatten_truthy(values)`, `node_path_join(*parts)`,
  `node_resolve(root, name)`, `coalesce(value, default)`, and
  `keyed(mapping, key)`.
