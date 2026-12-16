# tests/python/test_edit.py
# refused & crashed semantic edits keep the source bytes & leave an inspectable recovery report

import os
import shutil
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path

from scratch_agent.edit import EditBridgeError, EditRefusal, EditSession, RenameSprite

FIXTURE = Path(__file__).resolve().parents[2] / 'fixtures' / 'fixture.sb3'
TIMEOUT_S = 180.0


def _kill_group(session: EditSession) -> None:
    # SIGKILL, not SIGTERM: the bridge's SIGTERM handler would close the session cleanly
    process = session._bridge._process
    if process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(30)
    # the bridge is already dead, so this only releases its pipes & log handle
    session._bridge.kill()


class EditRecoveryTest(unittest.TestCase):
    def test_refused_and_interrupted_edit_keeps_source_and_reports(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            source = scratch / 'game.sb3'
            shutil.copyfile(FIXTURE, source)
            original = source.read_bytes()

            # an uncontractable change is refused at open & publishes nothing
            with self.assertRaises(EditRefusal) as refused:
                EditSession.open(source, scratch / 'refused', RenameSprite('NoSuchSprite', 'Hero'), timeout_s=TIMEOUT_S)
            self.assertEqual(refused.exception.code, 'python.change_invalid')
            self.assertEqual(source.read_bytes(), original)
            self.assertEqual(list((scratch / 'refused').rglob('*.sb3')), [])

            root = scratch / 'session'
            session = EditSession.open(source, root, RenameSprite('Sprite1', 'Hero'), timeout_s=TIMEOUT_S)
            self.addCleanup(_kill_group, session)
            session.apply(session.preview())
            head = session.head
            self.assertEqual(head['revisionNumber'], 1)

            # a refused call mid-session leaves the head where it was
            with self.assertRaises(EditRefusal) as unexported:
                session.export()
            self.assertEqual(unexported.exception.code, 'python.certificate_missing')
            self.assertEqual(session.head, head)

            _kill_group(session)
            with self.assertRaises(EditBridgeError):
                session.status()
            self.assertEqual(source.read_bytes(), original)

            report = EditSession.report(root, timeout_s=TIMEOUT_S)
            self.assertTrue(report['sourceUnchanged'])
            self.assertEqual(report['sourcePath'], str(source))
            self.assertEqual(report['lastKnownHead'], head)
            self.assertIsNone(report['exported'])
            replay = report['replay']
            self.assertTrue(replay['acceptance']['passed'])
            [retained] = replay['sessions']
            self.assertEqual(retained['sessionId'], session.session_id)
            self.assertEqual(retained['state'], 'interrupted')
            self.assertTrue(retained['matched'])
            self.assertEqual(retained['exports'], 0)
            self.assertEqual(retained['revisions'], 2)
            # replay lists identities as a sorted set, not in revision order
            self.assertIn(head['revisionId'], retained['identities']['revisionSha256s'])
            published = [path for path in root.rglob('*.sb3') if 'output' in path.relative_to(root).parts]
            self.assertEqual(published, [])

            leftover = subprocess.run(['pgrep', '-f', str(root)], capture_output=True, text=True)
            self.assertEqual(leftover.stdout, '')


if __name__ == '__main__':
    unittest.main()
