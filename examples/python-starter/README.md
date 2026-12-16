# Python starter

A walking sprite authored entirely in Python with a typed custom block,
arrow-key movement, hand-drawn pixel costumes, and a synthesized chime.
`starter.py` builds the project through the toolkit, prints the inspection
summary and scratchblocks, evaluates the `walk-in` scenario, exports
`python-starter.sb3`, verifies exact build replay, records and replays a 60-tick
arrow-key tape in Chromium, renames `Walker` to `Hero`
through a certified semantic edit session, and inspects the delta against the
exported baseline.

Run from the toolkit root after installing dependencies and building (see
[installation.md](../../docs/installation.md) and
[python.md](../../docs/python.md)).

```bash
npm run build
uv sync --locked
uv run --locked python -B examples/python-starter/starter.py
```

If `.venv` is not synced, `starter.py` falls back to adding `python/` to
`sys.path`, so it also runs offline without a project environment.

```bash
uv run --no-project --offline python -B examples/python-starter/starter.py
```

To run the catalog check, Python unit tests, and this starter together, use
`npm run python:check`.

Everything `starter.py` writes goes under `examples/python-starter/runs/`
(git-ignored).
