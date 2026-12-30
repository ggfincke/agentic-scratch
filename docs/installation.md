# Installation

Set up a local `agentic-scratch` checkout with deterministic TypeScript builds,
the local Python 3.14 authoring client, and Playwright Chromium for rendered
evaluation lanes. See the [Python SDK guide](python.md) for the Python API and
the [authoring and development guide](authoring-development.md) for the
workbench CLI and MCP workflows.

## Prerequisites

- **Node.js 24.15 or later in the 24 line** (pinned in `.nvmrc`) with its bundled `npm`.
- **uv** with **Python 3.14** (pinned in `.python-version`, `pyproject.toml`,
  and `uv.lock`) for the local editable `scratch-agent` Python package.
- **Native C/C++ build tools** (macOS Xcode Command Line Tools or Linux
  `build-essential` and `node-gyp` prerequisites) so `npm ci` can build the
  optional native locking addon `fs-ext@2.1.1` on a local filesystem.
- **Optional host media tools**
  - `ffmpeg` on `PATH` (or `FFMPEG_PATH`) enables MP3, IMA-ADPCM WAV, and
    sample-rate or channel conversion when configured through
    `ffmpeg.executablePath`. Integer PCM WAV decoding is built in and works
    without FFmpeg.
  - `flac` on `PATH` enables lossless FLAC encoding and deterministic FLAC pin
    verification for TurboWarp archives.

If Node 24 is installed outside your default `PATH`, export `SCRATCH_AGENT_NODE`
with the absolute path to that `node` binary before calling the Python SDK.

## Standard setup

Run these commands from the repository root.

```bash
npm ci
uv sync --locked
npx playwright install chromium
npm run build:authoritative
```

On Linux, install Playwright's OS libraries if Chromium fails to launch.

```bash
npx playwright install-deps chromium
```

### Automated setup script

`scripts/tools/setup.ts` runs the same sequence (`npm ci`, `uv sync --locked`,
`npx playwright install chromium`, `npm run build:authoritative`, and a final
`doctor` check). It uses only Node built-ins so it can run on Node 24 before
`npm ci` installs `tsx`.

```bash
npm run setup -- --dry-run
npm run setup
```

You can also run the script directly without npm.

```bash
node --experimental-strip-types scripts/tools/setup.ts --dry-run
node --experimental-strip-types scripts/tools/setup.ts
```

Available flags

- `--dry-run` prints planned commands without executing them.
- `--skip-npm`, `--skip-uv`, `--skip-browser`, `--skip-build`, and
  `--skip-doctor` omit individual steps. Use `--skip-uv` on a synchronized host.
  Pair it with `--skip-doctor` for a partial Node-only setup without uv.
- `--json` emits a structured JSON summary on stdout. Failed steps include
  bounded, sanitized `stderrTail` and `stdoutTail` diagnostics.
- `--root <dir>` targets another toolkit checkout path.

## Verifying the install (`doctor` and Python checks)

Run the doctor check after setup or after switching commits.

```bash
npm run doctor
npm run doctor -- --json
npm run doctor -- --strict
```

Run the Python catalog check, Python unit tests, and starter smoke script with
one command.

```bash
npm run python:check
```

To check only whether `python/scratch_agent/_catalog.json` and
`python/scratch_agent/_types.py` match the built `@scratch-agent/ir` package,
run the catalog generator check.

```bash
npm run python:catalog -- --check
```

`npm run doctor` exit codes

- `0` means all required checks passed (and with `--strict`, zero optional
  warnings).
- `1` means one or more required checks failed, warnings were present under
  `--strict`, or `--stamp` refused.
- `2` means invalid CLI arguments.

### Checks

| Check id               | Required | What it verifies                                                                                                                                                                                                                                                             |
| ---------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node`                 | yes      | Active Node major matches `.nvmrc` (`24`).                                                                                                                                                                                                                                   |
| `npm`                  | yes      | `npm` is runnable, all required workspace and root dependencies are installed, and installed versions match `package-lock.json`.                                                                                                                                             |
| `uv-python`            | yes      | `uv` is runnable, local Python 3.14 is available without downloading, and `.venv` uses Python 3.14 with editable `scratch-agent` installed from `python/scratch_agent/`.                                                                                                     |
| `build-stamp`          | yes      | `.tmp/authoritative-build-stamp.json` exists, parses under schema v1, and matches the live revision, sources, dist outputs, declarations, dependencies, and locks.                                                                                                           |
| `playwright-browser`   | yes      | `playwright` resolves, its headless Chromium launches and closes, and all six browser IIFE bundles exist under `packages/runner/dist/`.                                                                                                                                      |
| `turbowarp-extensions` | yes      | Loaded `TURBOWARP_EXTENSION_ALLOWLIST_V1` from `@scratch-agent/sb3` matches `packages/runner/vendor/turbowarp-extensions/SOURCES.json`, every vendored script file matches its pinned SHA-256 and byte length, and any listed upstream reference matches its pinned SHA-256. |
| `fs-ext`               | no       | Pinned `fs-ext@2.1.1` native addon loads with `flockSync` on a lock-capable local macOS or Linux filesystem. When absent, writable authoring is unavailable while read-only inspection stays available.                                                                      |
| `ffmpeg`               | no       | `ffmpeg -version` (or `FFMPEG_PATH`) reports an `ffmpeg version ...` banner.                                                                                                                                                                                                 |
| `flac`                 | no       | `flac --version` reports a `flac ...` banner.                                                                                                                                                                                                                                |

### Capabilities

`npm run doctor -- --json` reports a boolean `capabilities` object derived from
the live checks.

- `authoritativeBuild` is true when the build stamp is present and fresh.
- `tsCompilerAndPacker` is true when Node 24, synced npm dependencies, and
  complete workspace `dist/` outputs are present.
- `vmLane` requires `tsCompilerAndPacker` plus `@scratch/scratch-vm`.
- `browserLane` requires `vmLane` plus a successful headless Chromium launch and close and browser
  bundles.
- `turbowarpExtensions` requires `browserLane` plus verified vendored extension
  hashes.
- `writableAuthoring` requires `tsCompilerAndPacker` plus working
  `fs-ext@2.1.1` native directory locking on a local filesystem.
- `pythonAuthoring` requires `uv`, Python 3.14, and synced `.venv` with
  editable `scratch-agent`.
- `nativePcmAudioDecode` matches `tsCompilerAndPacker` (built-in PCM WAV
  decoder).
- `ffmpegAudioDecode` is true when an FFmpeg binary is detected.
- `flacAudioEncode` is true when a FLAC binary is detected.

## Authoritative build stamp and stale-install invalidation

Both `npm run build` and `npm run build:authoritative` compile workspace
packages, typecheck browser and script targets, bundle the six browser pages,
and write the build stamp. `build:authoritative` passes `--force` to `tsc -b`
for a clean full compile. You can also invoke the stamp step directly.

```bash
npm run doctor -- --stamp
```

The stamp is written atomically to `.tmp/authoritative-build-stamp.json`
(git-ignored and removed by `npm run clean`). For a custom `--stamp-path`, use
an ignored output directory or a location outside the checkout. Tracked files
and destinations that would invalidate their own stamp are refused.

The stamp records four groups of state.

- **Revision** records git `HEAD` commit and a deterministic `dirtyDigest` over
  tracked diffs and non-ignored untracked files. Revision status distinguishes
  `ok` and `non-git` from `error`. A Git inspection error prevents stamping
  and verification.
- **Build configuration and package sources** cover `tsconfig.base.json`,
  `tsconfig.json`, `tsconfig.scripts.json`, `scripts/build/build-browser.mjs`,
  every workspace `packages/*/package.json` and `tsconfig*.json`, all files
  under `packages/*/src/` (including source `.d.ts` declarations), and all
  files under `packages/*/vendor/`.
- **Actual dist output and declarations** cover all emitted `.js`, `.mjs`, and
  `.cjs` files (including the six browser IIFE bundles) and all emitted `.d.ts`
  declarations under `packages/*/dist/`, plus verification that every package's
  `main`, `types`, and `exports` targets exist on disk.
- **Dependencies and locks** cover root `package.json`, `package-lock.json`,
  `node_modules/.package-lock.json` (when present), `pyproject.toml` and
  `uv.lock` (when present), and resolved installed versions for every declared
  required and optional dependency.

### Skipped files and optional independence

Runtime-generated and machine-local paths are skipped so they never dirty or
invalidate a stamp. Skipped paths include `.tmp/`, `runs/`, `review/`,
`dev-docs/`, `.venv/`, `venv/`, `__pycache__/`, `*.egg-info/`, `*.tsbuildinfo`,
`*.pyc`, `*.pyo`, `node_modules/`, Playwright report directories, `.eslintcache`,
`.DS_Store`, `*.log`, `AGENTS.md`, `CLAUDE.md`, `skills-lock.json`, `.agents/`,
`.claude/`, and starter outputs under `examples/python-starter/`.

Stamping has no dependence on optional files or host binaries. Missing `fs-ext`,
`ffmpeg`, `flac`, Playwright Chromium, `pyproject.toml`, `uv.lock`, or
`node_modules/.package-lock.json` never block `--stamp`. Stamping also refuses
when required dependencies, package `dist/` JS or declaration outputs, or
required browser bundles are missing.

### Recovering from a stale install

Any change to git `HEAD`, uncommitted non-runtime edits, package sources,
`dist/` JS or `.d.ts` files, `package.json`, `package-lock.json`, installed
`node_modules`, `pyproject.toml`, or `uv.lock` invalidates the stamp with
explicit reasons in `npm run doctor`. Refresh the checkout with these commands.

```bash
npm ci
uv sync --locked
npm run build:authoritative
npm run doctor
```

For a full reset, clear build outputs first.

```bash
npm run clean
npm ci
uv sync --locked
npm run build:authoritative
```

## Troubleshooting

- **Install scripts (`allowScripts`)** in `package.json` explicitly approve
  install scripts for `esbuild@0.28.2` and `fs-ext@2.1.1`. If `fs-ext` fails to
  compile, verify native build tools are installed and re-run `npm ci`.
- **Node major version changes** break ABI-specific native addons like `fs-ext`.
  After switching to Node 24, run `npm ci` and `npm run build:authoritative`.
- **Network filesystems (NFS or SMB)** do not support the native `flock`
  directory locking required by writable authoring. Keep writable authoring
  roots on a local macOS or Linux mount. Read-only inspection continues to work
  otherwise.
