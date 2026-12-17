# tests/python/test_profiles.py
# operator resource grants carry real bytes through authoring, edit admission, evaluation, restore & replay

import hashlib
import json
import os
import shutil
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from scratch_agent import Project
from scratch_agent._transport import ToolkitError
from scratch_agent.build import AuthoringSession
from scratch_agent.edit import EditHostError, EditRefusal, EditSession, RenameSprite

REPO = Path(__file__).resolve().parents[2]
TIMEOUT_S = 600.0
PROFILE_ENV = 'SCRATCH_AGENT_RESOURCE_PROFILE'
_saved_profile: str | None = None


def setUpModule() -> None:
    # standard cases must not inherit an operator's shell override
    global _saved_profile
    _saved_profile = os.environ.pop(PROFILE_ENV, None)


def tearDownModule() -> None:
    if _saved_profile is not None:
        os.environ[PROFILE_ENV] = _saved_profile


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _host_config(base: Path, profile: str, limits: dict[str, int]) -> tuple[Path, Path]:
    source, output, evidence = base / 'src', base / 'out', base / 'evidence'
    for directory in (source, output, evidence):
        directory.mkdir(parents=True)
    manifest = Project('Demo').write(source)
    config = base / 'host.json'
    config.write_text(json.dumps({
        'schemaVersion': 1,
        'resourceProfile': profile,
        'permissions': {
            'sourceRoots': [str(source)],
            'evidenceRoot': str(evidence),
            'outputRoots': [str(output)],
            'limits': limits,
        },
    }))
    config.chmod(0o600)
    return manifest, config


def _with_lists(source: Path, destination: Path, lists: int, items: int) -> None:
    # rewrites only project.json, so every asset entry keeps its exact bytes & order
    with zipfile.ZipFile(source) as archive:
        entries = [(info.filename, archive.read(info)) for info in archive.infolist()]
    with zipfile.ZipFile(destination, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            if name == 'project.json':
                project = json.loads(data)
                stage = next(target for target in project['targets'] if target['isStage'])
                for index in range(lists):
                    stage.setdefault('lists', {})[f'probe-{index}'] =[f'probe{index}', [j % 10 for j in range(items)]]
                data = json.dumps(project, separators=(',', ':')).encode()
            archive.writestr(name, data)


def _project_json(path: Path) -> dict:
    with zipfile.ZipFile(path) as archive:
        return json.loads(archive.read('project.json'))


class AuthoringGrantTest(unittest.TestCase):
    def test_explicit_grants_build_and_a_lowered_grant_refuses_at_plan(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            for profile in ('standard', 'large-project', 'compact-media'):
                with self.subTest(profile=profile):
                    limits = {'maxInspectionPageSize': 1} if profile == 'compact-media' else {}
                    manifest, config = _host_config(base / profile, profile, limits)
                    with AuthoringSession(manifest, host_config=config, timeout=TIMEOUT_S) as session:
                        artifact = session.build(session.plan()['planId'])
                        evaluation = artifact.evaluate()
                        self.assertTrue(evaluation.accepted, evaluation.issues)
                        self.assertEqual(evaluation.candidate_sha256, artifact.sha256)
                        if profile == 'compact-media':
                            self.assertEqual(artifact.export('test.sb3').sha256, artifact.sha256)
                            os.environ[PROFILE_ENV] = 'standard'
                            try:
                                self.assertEqual(artifact.inspect().project_sha256, artifact.sha256)
                            finally:
                                os.environ.pop(PROFILE_ENV)

            # an explicit lower retention ceiling wins over the elevated profile's default
            manifest, config = _host_config(base / 'lowered', 'large-project', {'maxRetainedBytes': 1024**3})
            with self.assertRaises(ToolkitError) as lowered:
                with AuthoringSession(manifest, host_config=config, timeout=TIMEOUT_S) as session:
                    session.plan()
            self.assertEqual(lowered.exception.code, 'authoring.plan_refused')
            self.assertEqual(list((base / 'lowered' / 'out').iterdir()), [])

    def test_workspace_altered_implicit_config_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Project('Demo').write(Path(tmp).resolve() / 'ws')
            config = AuthoringSession(manifest).layout.host_config
            synthesized = config.read_bytes()
            # identical synthesized defaults are reused as-is
            self.assertEqual(AuthoringSession(manifest).layout.host_sha256, hashlib.sha256(synthesized).hexdigest())

            altered = json.loads(synthesized)
            altered['resourceProfile'] = 'large-project'
            config.write_text(json.dumps(altered, indent=2) + '\n')
            altered_bytes = config.read_bytes()
            with self.assertRaises(ToolkitError) as refused:
                AuthoringSession(manifest)
            self.assertEqual(refused.exception.code, 'layout.implicit_config_altered')
            self.assertEqual(config.read_bytes(), altered_bytes)
            # the same grant is honored only when the operator passes it explicitly
            explicit = AuthoringSession(manifest, host_config=config)
            self.assertEqual(explicit.layout.host_sha256, hashlib.sha256(altered_bytes).hexdigest())


class ListHeavyEditTest(unittest.TestCase):
    """Rename Walker on starter bytes grown past the standard list & default snapshot caps."""

    scratch: Path
    starter: Path

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.scratch = Path(cls._tmp.name).resolve()
        sys.path.insert(0, str(REPO / 'examples' / 'python-starter'))
        try:
            import starter
        finally:
            sys.path.pop(0)
        with starter.build_project().build(cls.scratch / 'workspace', timeout=TIMEOUT_S) as artifact:
            exported = artifact.export('starter.sb3')
        cls.starter = cls.scratch / 'starter.sb3'
        shutil.copyfile(exported.path, cls.starter)

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def _source(self, lists: int, items: int) -> Path:
        path = self.scratch / f'lists-{lists}x{items}.sb3'
        _with_lists(self.starter, path, lists, items)
        return path

    def _roundtrip(self, source: Path, root: Path, profile: str, lists: int, items: int) -> dict:
        before = _sha256(source)
        revisions: list[int] = []
        with EditSession.open(
            source, root, RenameSprite('Walker', 'Hero'), timeout_s=TIMEOUT_S, resource_profile=profile
        ) as session:
            session.apply(session.preview())
            revisions.append(session.head['revisionNumber'])
            checkpoint = session.checkpoint('renamed')
            session.undo()
            revisions.append(session.head['revisionNumber'])
            session.rollback(checkpoint)
            head = session.head
            revisions.append(head['revisionNumber'])
            certificate = session.evaluate()['certificate']
            self.assertEqual(certificate['status'], 'passed', certificate)
            published = session.export()
            session_id = session.session_id
        # undo & rollback each commit a new revision, so the head number only climbs
        self.assertEqual(revisions, [1, 2, 3])
        self.assertEqual(_sha256(source), before)

        edited = _project_json(published)
        names = {target['name'] for target in edited['targets']}
        self.assertIn('Hero', names)
        self.assertNotIn('Walker', names)
        stage = next(target for target in edited['targets'] if target['isStage'])
        for index in range(lists):
            self.assertEqual(len(stage['lists'][f'probe-{index}'][1]), items)

        report = EditSession.report(root, timeout_s=TIMEOUT_S, resource_profile=profile)
        self.assertTrue(report['sourceUnchanged'])
        self.assertEqual(report['sessionId'], session_id)
        self.assertEqual(report['lastKnownHead'], head)
        self.assertIsNotNone(report['exported'])
        acceptance = report['replay']['acceptance']
        self.assertTrue(acceptance['passed'], report['replay'])
        self.assertEqual((acceptance['exactMatches'], acceptance['total']), (1, 1))
        self.assertEqual(acceptance['agentExecutions'], 0)
        self.assertEqual(acceptance['storeWriteAttempts'], 0)
        [retained] = report['replay']['sessions']
        # the recovered envelope names this session, not a retained failure dressed as a match
        self.assertEqual(retained['sessionId'], session_id)
        self.assertTrue(retained['matched'])
        self.assertEqual(retained['failures'], [])
        self.assertEqual(retained['exports'], 1)
        self.assertIn(head['revisionId'], retained['identities']['revisionSha256s'])
        return report

    def _assert_wrong_replay_profile(self, root: Path, profile: str) -> None:
        # retained admission evidence never selects its own grant; a mismatch is refused, not replayed
        with self.assertRaises(EditHostError) as mismatch:
            EditSession.report(root, timeout_s=TIMEOUT_S, resource_profile=profile)
        self.assertIn('edit.resource_profile_mismatch', mismatch.exception.message)

    def test_standard_grant_edits_a_7000_item_list(self) -> None:
        root = self.scratch / 'standard-7000'
        self._roundtrip(self._source(1, 7000), root, 'standard', 1, 7000)
        self._assert_wrong_replay_profile(root, 'large-project')

    def test_25001_item_list_needs_the_large_project_grant(self) -> None:
        source = self._source(1, 25_001)
        before = _sha256(source)
        refused_root = self.scratch / 'standard-25001'
        with self.assertRaises(EditRefusal) as refused:
            EditSession.open(
                source, refused_root, RenameSprite('Walker', 'Hero'), timeout_s=TIMEOUT_S
            )
        self.assertEqual(refused.exception.tool, 'source_preflight')
        self.assertEqual(refused.exception.code, 'edit.preflight-refused')
        self.assertIn('list items limit exceeded', refused.exception.message)
        self.assertEqual(_sha256(source), before)
        self.assertEqual(list(refused_root.rglob('*.sb3')), [])
        self.assertFalse((refused_root / 'bridge-state.json').exists())

        root = self.scratch / 'large-25001'
        self._roundtrip(source, root, 'large-project', 1, 25_001)
        self._assert_wrong_replay_profile(root, 'standard')

    def test_large_project_grant_observes_five_20100_item_lists(self) -> None:
        # 100,500 list items plus the starter's scalars exceed the default 100,000 snapshot slots
        root = self.scratch / 'large-5x20100'
        self._roundtrip(self._source(5, 20_100), root, 'large-project', 5, 20_100)


if __name__ == '__main__':
    unittest.main()
