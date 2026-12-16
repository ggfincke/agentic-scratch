# tests/python/test_tape.py
# live starter runs: early stops & restarts replay exactly, refusals change nothing, comparisons need overlap

import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any

from scratch_agent.compare import CompareOptions, compare_traces
from scratch_agent.runner import (RunnerError, Tape, TapeRunner, TraceFile, dumps_exact, first_difference,
                                  loads_exact)

TOOLKIT = Path(__file__).resolve().parents[2]
STARTER = TOOLKIT / 'examples' / 'python-starter' / 'starter.py'
TIMEOUT_S = 180.0
HORIZON = 12
# the flag script sets speed to 4 in its first step, so the seed lands well after it
SEED_TICK = 5
SEED = 42
# a scratch-profile twin whose only change is a small event budget
BUDGET = 4
BUDGET_PROFILE = (
    "export default { id: 'tape-budget', settingsMarker: ' // _twconfig_', "
    "defaultSettings: { width: 480, height: 360, framerate: 30 }, maxEvents: %d }\n" % BUDGET
)


def _starter_archive(root: Path) -> Path:
    spec = importlib.util.spec_from_file_location('python_starter', STARTER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with module.build_project().build(root / 'workspace', timeout=TIMEOUT_S) as artifact:
        return artifact.export('tape-starter.sb3').path


def _records(path: Path) -> list[dict[str, Any]]:
    return [loads_exact(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]


def _write_records(path: Path, records: list[dict[str, Any]]) -> None:
    path.write_text(''.join(dumps_exact(record) + '\n' for record in records), encoding='utf-8')


def _as_v1(source: Path, target: Path) -> None:
    """Rewrites a v2 trace as a legacy v1 one: no runtime identity & no realized endpoint."""
    records = _records(source)
    header, end = dict(records[0]), dict(records[-1])
    header['version'] = 1
    header.pop('identity', None)
    end.pop('endpoint', None)
    _write_records(target, [header, *records[1:-1], end])


class TapeReplayTest(unittest.TestCase):
    root: Path
    archive: Path
    runner: TapeRunner

    @classmethod
    def setUpClass(cls) -> None:
        scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(scratch.cleanup)
        cls.root = Path(scratch.name)
        cls.archive = _starter_archive(cls.root)
        cls.runner = TapeRunner(TOOLKIT, timeout=TIMEOUT_S)
        cls.addClassCleanup(cls.runner.close)

    def _work(self) -> Path:
        return Path(tempfile.mkdtemp(dir=self.root))

    def _seeded(self) -> Tape:
        return Tape(HORIZON).set(SEED_TICK, speed=SEED)

    def test_early_finish_replays_to_its_realized_endpoint(self) -> None:
        work = self._work()
        early, empty, full = work / 'early.jsonl', work / 'empty.jsonl', work / 'full.jsonl'
        with self.runner.open(self.archive) as session:
            initial = session.start(ticks=HORIZON, trace=early)
            self.assertIn('speed', initial['vars'], 'the starter needs a stage scalar to seed')
            # scheduled past the stop, so it stays in the planned tape but never applies
            session.set(SEED_TICK, speed=SEED)
            self.assertEqual(session.advance(until=4)['tick'], 4)
            end = session.finish()
        self.assertEqual((end['endpoint'], end['lastTick']), (4, 4))
        trace = TraceFile(early)
        self.assertEqual((trace.version, trace.endpoint, trace.header['tape']['ticks']), (2, 4, HORIZON))
        assert trace.end is not None
        self.assertIn(str(SEED_TICK), trace.end['tape']['events'])
        self.assertTrue(all(row['t'] <= 4 for row in trace.rows()))
        replay = self.runner.replay(early)
        self.assertTrue(replay['identical'], replay)
        self.assertIsNone(replay['firstDifference'])
        self.assertEqual((replay['recorded']['endpoint'], replay['summary']['endpoint']), (4, 4))

        # a finish before any step is an endpoint of 0, & replays as one
        with self.runner.open(self.archive) as session:
            session.start(ticks=HORIZON, trace=empty)
            self.assertEqual(session.finish()['endpoint'], 0)
        self.assertTrue(self.runner.replay(empty)['identical'])

        # a two-tick frame crosses an odd horizon
        odd = work / 'odd.jsonl'
        self.runner.run(self.archive, Tape(5), out=odd)
        self.assertEqual(TraceFile(odd).endpoint, 6)
        self.assertTrue(self.runner.replay(odd)['identical'])

        # the same tape run to its horizon is not the early run: its tail has no partner
        self.runner.run(self.archive, self._seeded(), out=full)
        tail = first_difference(TraceFile(early), TraceFile(full))
        assert tail is not None
        self.assertEqual((tail['kind'], tail['reason'], tail['side']), ('alignment', 'unmatched_tail', 'b'))
        self.assertFalse(compare_traces(early, full)['summary']['identical'])

    def test_restart_is_fresh_and_invalid_replacement_keeps_the_live_run(self) -> None:
        work = self._work()
        first, second = work / 'first.jsonl', work / 'second.jsonl'
        with self.runner.open(self.archive) as fresh:
            baseline = fresh.start(ticks=6)
        with self.runner.open(self.archive) as session:
            session.start(ticks=HORIZON, trace=first)
            session.set(SEED_TICK, speed=SEED)
            session.advance(until=6)
            self.assertEqual(session.read(['speed']), {'speed': SEED})
            # one tape fails validation, the other only once a fresh page has opened for it
            invalid = {'malformed': Tape(6).hold('right', 4, 2), 'unseeded storage': Tape(6, local_storage={'k': 1})}
            for label, tape in invalid.items():
                refused = work / f'{label}.jsonl'
                with self.subTest(label), self.assertRaises(RunnerError):
                    session.start(tape, trace=refused)
                self.assertFalse(os.path.lexists(refused), label)
                self.assertEqual(session.ran(), 6, label)
                self.assertEqual(session.read(['speed']), {'speed': SEED}, label)
            self.assertEqual(session.advance(until=8)['tick'], 8)
            self.assertEqual(session.finish()['endpoint'], 8)

            # a second start on the same session begins from the archive, not from the 42 the first run left
            restarted = session.start(ticks=6, trace=second)
            self.assertEqual(dumps_exact(restarted), dumps_exact(baseline))
            self.assertNotEqual(restarted['vars']['speed'], SEED)
            session.advance(until=6)
            session.finish()
        for trace in (first, second):
            replay = self.runner.replay(trace)
            self.assertTrue(replay['identical'], (trace.name, replay))

    def test_refused_hold_changes_nothing(self) -> None:
        work = self._work()
        idle = self.runner.run(self.archive, Tape(HORIZON), out=work / 'idle.jsonl')
        with self.runner.open(self.archive) as session:
            session.start(ticks=HORIZON, trace=work / 'refused.jsonl')
            before = session.tape_events()
            # its release would land on tick 13, past the tape, so the press must not land either
            with self.assertRaises(RunnerError):
                session.hold('right', HORIZON)
            self.assertEqual(session.tape_events(), before)
            self.assertEqual(session.tape().inputs, [])
            session.advance(until=HORIZON)
            refused = session.finish()
        self.assertEqual(refused['traceSha256'], idle['traceSha256'])

        with self.runner.open(self.archive) as session:
            session.start(ticks=HORIZON, trace=work / 'held.jsonl')
            start, stop = session.hold('right', 6)
            self.assertEqual(stop - start, 6)
            session.advance(until=HORIZON)
            held = session.finish()
        self.assertNotEqual(held['traceSha256'], idle['traceSha256'])

    def test_shifted_empty_overlap_never_compares_identical(self) -> None:
        work = self._work()
        a, a2, b = work / 'a.jsonl', work / 'a2.jsonl', work / 'b.jsonl'
        self.runner.run(self.archive, Tape(HORIZON), out=a)
        self.runner.run(self.archive, Tape(HORIZON), out=a2)
        self.runner.run(self.archive, self._seeded(), out=b)

        # aligned controls: equal runs compare identical over real frames, the seeded run differs on speed
        same = compare_traces(a, a2)
        self.assertTrue(same['summary']['identical'], same['summary']['firstDifference'])
        self.assertEqual(same['exitCode'], 0)
        self.assertGreater(same['summary']['coverage']['comparedFrames'], 0)
        self.assertIsNone(first_difference(TraceFile(a), TraceFile(a2)))
        unequal = compare_traces(a, b)['summary']['firstDifference']
        self.assertEqual((unequal['kind'], unequal['name']), ('variable', 'speed'))
        offline = first_difference(TraceFile(a), TraceFile(b))
        assert offline is not None
        self.assertEqual((offline['kind'], offline['name']), ('variable', 'speed'))

        # every row lands on an even tick, so shift 2 still pairs frames but shift 1 pairs none; that is never a pass
        self.assertTrue(all(row['t'] % 2 == 0 for row in TraceFile(a).rows()))
        paired = compare_traces(a, a2, CompareOptions(shift=2))
        self.assertGreater(paired['summary']['coverage']['comparedFrames'], 0)
        for right in (a2, b):
            shifted = compare_traces(a, right, CompareOptions(shift=1))
            summary = shifted['summary']
            self.assertFalse(summary['identical'], right.name)
            self.assertEqual(shifted['exitCode'], 1, right.name)
            self.assertEqual(summary['coverage']['comparedFrames'], 0, right.name)
            self.assertIn(summary['firstDifference']['kind'], {'alignment', 'coverage'}, right.name)
            self.assertIsNotNone(first_difference(TraceFile(a), TraceFile(right), shift=1), right.name)

        # a shift to the horizon trims every pair as an edge, leaving an explicit empty overlap
        beyond = compare_traces(a, a2, CompareOptions(shift=HORIZON))
        self.assertFalse(beyond['summary']['identical'])
        self.assertEqual(beyond['summary']['coverage']['comparedFrames'], 0)
        empty = first_difference(TraceFile(a), TraceFile(a2), shift=HORIZON)
        assert empty is not None
        self.assertEqual((empty['kind'], empty['reason']), ('coverage', 'empty_overlap'))

    def test_partial_evidence_cannot_compare_equal(self) -> None:
        trace = self._work() / 'run.jsonl'
        self.runner.run(self.archive, Tape(HORIZON), out=trace)
        rows = _records(trace)
        for body in [rows[:3] + [{'kind': 'end'}] + rows[3:], rows[:3] + rows[-1:]]:
            _write_records(trace, body)
            with self.assertRaises(ValueError):
                first_difference(TraceFile(trace), TraceFile(trace))
            with self.assertRaises(ValueError):
                compare_traces(trace, trace)

    def test_v1_trace_inspects_and_compares_labeled_but_never_replays(self) -> None:
        work = self._work()
        a, b, legacy = work / 'a.jsonl', work / 'b.jsonl', work / 'legacy.jsonl'
        self.runner.run(self.archive, Tape(HORIZON), out=a)
        self.runner.run(self.archive, self._seeded(), out=b)
        _as_v1(a, legacy)

        old, new = TraceFile(legacy), TraceFile(a)
        self.assertEqual((old.version, old.identity, old.endpoint), (1, None, None))
        self.assertEqual(old.realized_stop_tick, new.end['lastTick'])
        self.assertEqual(list(old.rows()), list(new.rows()))
        self.assertEqual(old.final_state(), new.final_state())

        same = compare_traces(legacy, a)['summary']
        self.assertEqual((same['comparisonMode'], same['traceVersions']), ('legacy-v1-offline', [1, 2]))
        self.assertTrue(same['legacyTrace'])
        self.assertTrue(same['warnings'])
        self.assertTrue(same['identical'])
        differ = compare_traces(legacy, b)['summary']
        self.assertTrue(differ['legacyTrace'])
        self.assertEqual(differ['firstDifference']['name'], 'speed')
        labeled = first_difference(old, TraceFile(b))
        assert labeled is not None
        self.assertEqual((labeled['name'], labeled['legacyTrace'], labeled['traceVersions']), ('speed', True, [1, 2]))

        # the client & the runner each refuse exact replay of a v1 trace
        with self.assertRaises(RunnerError) as client:
            self.runner.replay(legacy)
        self.assertEqual(client.exception.code, 'trace_version')
        with self.assertRaises(RunnerError) as host:
            self.runner.call('replay', trace=str(legacy), archive=str(self.archive))
        self.assertEqual(host.exception.code, 'trace_version')

    def test_every_tape_entry_point_charges_one_event_budget(self) -> None:
        work = self._work()
        profile = work / 'budget-profile.mjs'
        profile.write_text(BUDGET_PROFILE, encoding='utf-8')
        # two holds expand to 4 events (at the bound); one set more passes it
        at_limit = Tape(HORIZON).hold('right', 2, 4).hold('left', 5, 7)
        over = Tape(HORIZON).hold('right', 2, 4).hold('left', 5, 7).set(8, speed=1)
        over_per_tick = {'ticks': HORIZON, 'events': {
            '2': [{'key': 'right', 'down': True}], '4': [{'key': 'right', 'down': False}],
            '5': [{'key': 'left', 'down': True}], '7': [{'key': 'left', 'down': False}],
            '8': [{'set': {'speed': 1}}],
        }}
        with TapeRunner(TOOLKIT, profile, timeout=TIMEOUT_S) as runner:
            for label, tape in {'schema v1': over, 'per tick': over_per_tick}.items():
                out = work / f'over {label}.jsonl'
                with self.subTest(label), self.assertRaisesRegex(RunnerError, f'more than {BUDGET} events'):
                    runner.run(self.archive, tape, out=out)
                self.assertFalse(os.path.lexists(out), label)
            limit = work / 'limit.jsonl'
            runner.run(self.archive, at_limit, out=limit)
            self.assertTrue(runner.replay(limit)['identical'])

            # live: 3 events at start, so a hold's pair is refused whole & a single press fills the budget
            live = work / 'live.jsonl'
            with runner.open(self.archive) as session:
                session.start(Tape(HORIZON).hold('right', 2, 4).set(6, speed=1), trace=live)
                before = session.tape_events()
                with self.assertRaises(RunnerError) as hold:
                    session.hold('left', 2)
                self.assertEqual(hold.exception.code, 'over_budget')
                self.assertEqual(session.tape_events(), before)
                session.press('left')
                with self.assertRaises(RunnerError) as release:
                    session.release('left')
                self.assertEqual(release.exception.code, 'over_budget')
                session.advance(until=HORIZON)
                session.finish()
            self.assertTrue(runner.replay(live)['identical'])

            # replay re-charges a trace's effective tape: one more scheduled event is refused before any page opens
            records = _records(live)
            end = records[-1]
            end['tape']['events'].setdefault('10', []).append({'set': {'speed': 2}})
            tampered = work / 'tampered.jsonl'
            _write_records(tampered, records)
            with self.assertRaisesRegex(RunnerError, f'more than {BUDGET} events'):
                runner.replay(tampered, archive=self.archive)


if __name__ == '__main__':
    unittest.main()
