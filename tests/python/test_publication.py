# tests/python/test_publication.py
# low-level export identity & edit drift/receipt preservation

import hashlib
import json
import os
import shutil
import signal
import tempfile
import unittest
import zipfile
from pathlib import Path
from typing import Any
from unittest.mock import patch

from scratch_agent import Costume, Project, Sprite, pixel_art
from scratch_agent._transport import ToolkitError
from scratch_agent.blocks import go, when_green_flag
from scratch_agent.build import AuthoringSession
from scratch_agent.edit import EditSession, EditSourceChanged, RenameSprite

TOOLKIT_ROOT = Path(__file__).resolve().parents[2]
FIXTURE = TOOLKIT_ROOT / 'fixtures' / 'fixture.sb3'
DRIFT_FIXTURE = TOOLKIT_ROOT / 'fixtures' / 'comments.sb3'
TIMEOUT_S = 180.0


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _kill_group(session: EditSession) -> None:
    # SIGKILL simulates an abrupt post-publication crash w/o clean shutdown
    process = session._bridge._process
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(30)
    session._bridge.kill()


def _published_sb3s(root: Path) -> list[Path]:
    return sorted(
        path for path in root.rglob('*.sb3') if 'output' in path.relative_to(root).parts
    )


def _minimal_project() -> Project:
    backdrop = Costume('backdrop', pixel_art(['s' * 16] * 12, {'s': (240, 240, 240)}, scale=30))
    sprite = Sprite('Sprite1').add(when_green_flag('start', [go(10, 0)]))
    project = Project('Publication Check', output='published.sb3').add(sprite)
    project.stage.add(backdrop)
    project.stage.current_costume = 'backdrop'
    project.scenario(
        'boot',
        {
            'seed': 0,
            'maxTicks': 2,
            'steps': [
                {'do': 'greenFlag'},
                {'do': 'wait', 'ticks': 1},
                {'do': 'snapshot', 'label': 'done'},
            ],
        },
    )
    project.expect(
        'boot',
        {
            'at': 'done',
            'probe': {'on': 'prop', 'sprite': 'Sprite1', 'prop': 'x'},
            'match': {'kind': 'equals', 'value': 10},
        },
    )
    return project


class PublicationPreservationTest(unittest.TestCase):
    def test_low_level_export_checks_accepted_build_and_digest_before_shortcut(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            manifest = _minimal_project().validate(scratch / 'workspace')

            with AuthoringSession(manifest, timeout=TIMEOUT_S) as session:
                occupied = session.destination('occupied.sb3')
                shutil.copyfile(FIXTURE, occupied)
                fixture_hash = _sha256(occupied)
                missing_build_id = 'build-' + '0' * 32

                # pre-existing bytes must never trigger the shortcut for invalid or missing builds
                with self.assertRaises(ToolkitError) as invalid_build:
                    session.export('nonexistent', 'occupied.sb3', expected_sha256=fixture_hash)
                self.assertEqual(invalid_build.exception.code, 'export.invalid_build')
                self.assertEqual(_sha256(occupied), fixture_hash)

                with self.assertRaises(ToolkitError) as unavailable_existing:
                    session.export(missing_build_id, 'occupied.sb3', expected_sha256=fixture_hash)
                self.assertEqual(unavailable_existing.exception.code, 'authoring.build_unavailable')
                self.assertEqual(_sha256(occupied), fixture_hash)

                fresh_missing = session.destination('fresh-missing.sb3')
                with self.assertRaises(ToolkitError) as unavailable_fresh:
                    session.export(missing_build_id, 'fresh-missing.sb3', expected_sha256=fixture_hash)
                self.assertEqual(unavailable_fresh.exception.code, 'authoring.build_unavailable')
                self.assertFalse(fresh_missing.exists())

                artifact = session.build()
                self.assertNotEqual(artifact.sha256, fixture_hash)

                # unevaluated build refuses even when exact candidate bytes already occupy destination
                unaccepted = session.destination('unaccepted.sb3')
                shutil.copyfile(artifact.path, unaccepted)
                with self.assertRaises(ToolkitError) as eval_required_existing:
                    session.export(artifact.build_id, 'unaccepted.sb3', expected_sha256=artifact.sha256)
                self.assertEqual(eval_required_existing.exception.code, 'authoring.evaluation_required')
                self.assertEqual(_sha256(unaccepted), artifact.sha256)

                unaccepted_fresh = session.destination('unaccepted-fresh.sb3')
                with self.assertRaises(ToolkitError) as eval_required_fresh:
                    session.export(artifact.build_id, 'unaccepted-fresh.sb3', expected_sha256=artifact.sha256)
                self.assertEqual(eval_required_fresh.exception.code, 'authoring.evaluation_required')
                self.assertFalse(unaccepted_fresh.exists())

                evaluation = artifact.evaluate()
                self.assertTrue(evaluation.accepted)

                # wrong expected digest refuses on both existing & fresh destinations w/o publishing
                with self.assertRaises(ToolkitError) as digest_existing:
                    session.export(artifact.build_id, 'occupied.sb3', expected_sha256=fixture_hash)
                self.assertEqual(digest_existing.exception.code, 'export.candidate_mismatch')
                self.assertEqual(_sha256(occupied), fixture_hash)

                wrong_digest_fresh = session.destination('wrong-digest.sb3')
                with self.assertRaises(ToolkitError) as digest_fresh:
                    session.export(artifact.build_id, 'wrong-digest.sb3', expected_sha256=fixture_hash)
                self.assertEqual(digest_fresh.exception.code, 'export.candidate_mismatch')
                self.assertFalse(wrong_digest_fresh.exists())

                # host-level export also binds expected-sha256 before publishing
                host_mismatch = session.destination('host-mismatch.sb3')
                with self.assertRaises(ToolkitError) as host_refused:
                    session._bound(
                        'export',
                        build=artifact.build_id,
                        output=str(host_mismatch),
                        **{'expected-sha256': fixture_hash},
                    )
                self.assertEqual(host_refused.exception.code, 'authoring.export_refused')
                self.assertIn('expectedCandidateSha256', host_refused.exception.message)
                self.assertFalse(host_mismatch.exists())

                with self.assertRaises(ToolkitError) as dest_exists:
                    session.export(artifact.build_id, 'occupied.sb3', expected_sha256=artifact.sha256)
                self.assertEqual(dest_exists.exception.code, 'export.destination_exists')
                self.assertEqual(_sha256(occupied), fixture_hash)

                published = session.export(artifact.build_id, 'accepted.sb3', expected_sha256=artifact.sha256)
                self.assertEqual(published.status, 'complete')
                self.assertFalse(published.preserved)
                self.assertTrue(published.export_id)
                self.assertEqual(published.sha256, artifact.sha256)
                self.assertEqual(_sha256(published.path), artifact.sha256)

                reused = session.export(artifact.build_id, 'accepted.sb3', expected_sha256=artifact.sha256)
                self.assertEqual(reused.status, 'complete')
                self.assertTrue(reused.preserved)
                self.assertEqual(reused.sha256, artifact.sha256)
                self.assertEqual(_sha256(reused.path), artifact.sha256)

                original = artifact.path.read_bytes()
                artifact.path.write_bytes(bytes(len(original)))
                try:
                    with self.assertRaises(ToolkitError):
                        session.export(artifact.build_id, 'unaccepted.sb3', expected_sha256=artifact.sha256)
                    self.assertEqual(_sha256(unaccepted), artifact.sha256)
                finally:
                    artifact.path.write_bytes(original)

    def test_source_drift_before_export_prevents_publication(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            source = scratch / 'game.sb3'
            with _minimal_project().build(scratch / 'workspace') as artifact:
                shutil.copyfile(artifact.export().path, source)
            original_hash = _sha256(source)

            root = scratch / 'session'
            session = EditSession.open(source, root, RenameSprite('Sprite1', 'Hero'), timeout_s=TIMEOUT_S)
            self.addCleanup(_kill_group, session)
            session.apply(session.preview())
            evaluated = session.evaluate()
            self.assertEqual(evaluated.get('certificate', {}).get('status'), 'passed')

            shutil.copyfile(DRIFT_FIXTURE, source)
            drifted_hash = _sha256(source)
            self.assertNotEqual(drifted_hash, original_hash)

            with self.assertRaises(EditSourceChanged) as drifted:
                session.export()
            self.assertEqual(drifted.exception.code, 'edit.source_changed')
            self.assertIsNone(drifted.exception.export_receipt)
            self.assertNotIn('published', drifted.exception.detail)
            self.assertEqual(drifted.exception.detail.get('expectedSha256'), original_hash)
            self.assertEqual(drifted.exception.detail.get('actualSha256'), drifted_hash)
            self.assertIsNone(session.exported_path)
            self.assertIsNone(session.export_receipt)
            self.assertEqual(_published_sb3s(root), [])
            self.assertEqual(_sha256(source), drifted_hash)

            session.shutdown()
            report = EditSession.report(root, timeout_s=TIMEOUT_S)
            self.assertFalse(report['sourceUnchanged'])
            self.assertIsNone(report['exported'])
            self.assertTrue(report['replay']['acceptance']['passed'])
            [retained] = report['replay']['sessions']
            self.assertEqual(retained['sessionId'], session.session_id)
            self.assertTrue(retained['matched'])
            self.assertEqual(retained['exports'], 0)
            self.assertEqual(_published_sb3s(root), [])

    def test_post_publication_race_and_interruption_exposes_one_retained_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            source = scratch / 'game.sb3'
            with _minimal_project().build(scratch / 'workspace') as artifact:
                shutil.copyfile(artifact.export().path, source)
            original_hash = _sha256(source)

            root = scratch / 'session'
            session = EditSession.open(source, root, RenameSprite('Sprite1', 'Hero'), timeout_s=TIMEOUT_S)
            self.addCleanup(_kill_group, session)
            session.apply(session.preview())
            evaluated = session.evaluate()
            self.assertEqual(evaluated.get('certificate', {}).get('status'), 'passed')

            # mutate the caller's original immediately after host export commits to simulate a race
            state = root / 'bridge-state.json'
            before_export = state.read_bytes()
            original_call = session._call

            def race_on_export(op: str, **args: Any) -> Any:
                result = original_call(op, **args)
                if op == 'export':
                    shutil.copyfile(DRIFT_FIXTURE, source)
                return result

            with patch.object(session, '_call', race_on_export):
                with self.assertRaises(EditSourceChanged) as raced:
                    session.export()
            drifted_hash = _sha256(source)
            self.assertNotEqual(drifted_hash, original_hash)

            receipt = raced.exception.export_receipt
            self.assertEqual(raced.exception.code, 'edit.source_changed')
            self.assertTrue(raced.exception.detail.get('published'))
            self.assertIsNotNone(receipt)
            assert receipt is not None
            self.assertEqual(session.export_receipt, receipt)

            # abruptly terminate after publication so recovery relies solely on retained state
            _kill_group(session)
            # simulate interruption before the bridge saved its own post-export snapshot
            state.write_bytes(before_export)

            report = EditSession.report(root, timeout_s=TIMEOUT_S)
            self.assertFalse(report['sourceUnchanged'])
            self.assertEqual(
                report['exported'],
                {'path': receipt['publishedPath'], 'sha256': receipt['publishedSha256']},
            )
            replay = report['replay']
            self.assertTrue(replay['acceptance']['passed'])
            [retained] = replay['sessions']
            self.assertEqual(retained['sessionId'], session.session_id)
            self.assertTrue(retained['matched'])
            self.assertEqual(retained['state'], 'closed-exported')
            self.assertEqual(retained['exports'], 1)
            self.assertEqual(retained['publishedSha256'], receipt['publishedSha256'])
            self.assertRegex(retained['exportReceiptSha256'], r'^[a-f0-9]{64}$')
            self.assertEqual(receipt['result']['identity']['sessionId'], session.session_id)
            self.assertEqual(
                retained['identities']['exportReceiptSha256s'],
                [retained['exportReceiptSha256']],
            )

            published_path = Path(receipt['publishedPath'])
            self.assertEqual(_published_sb3s(root), [published_path])
            self.assertEqual(_sha256(published_path), receipt['publishedSha256'])
            self.assertEqual(published_path.stat().st_size, receipt['publishedByteLength'])
            with zipfile.ZipFile(published_path) as archive:
                project_json = json.loads(archive.read('project.json'))
            target_names = [target['name'] for target in project_json['targets']]
            self.assertIn('Hero', target_names)
            self.assertNotIn('Sprite1', target_names)
            self.assertEqual(_sha256(source), drifted_hash)

            self.assertIsNotNone(session._bridge._process.poll())


if __name__ == '__main__':
    unittest.main()
