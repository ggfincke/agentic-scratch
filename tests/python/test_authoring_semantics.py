# tests/python/test_authoring_semantics.py
# a label-only custom block call survives starter export & a contracted rename on that export

import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from scratch_agent.blocks import move, when_green_flag
from scratch_agent.edit import EditSession, RenameSprite
from scratch_agent.procedures import define

STARTER = Path(__file__).resolve().parents[2] / 'examples' / 'python-starter'
sys.path.insert(0, str(STARTER))
import starter  # noqa: E402

TIMEOUT_S = 600.0


def _calls(sb3: Path, proccode: str) -> list[tuple[str, dict]]:
    project = json.loads(zipfile.ZipFile(sb3).read('project.json'))
    return [
        (target['name'], block)
        for target in project['targets']
        for block in target['blocks'].values()
        if isinstance(block, dict)
        and block.get('opcode') == 'procedures_call'
        and block.get('mutation', {}).get('proccode') == proccode
    ]


class LabelOnlyProcedureTest(unittest.TestCase):
    def test_zero_argument_call_exports_and_renames(self) -> None:
        project = starter.build_project()
        [walker] = [sprite for sprite in project.sprites if sprite.name == 'Walker']
        hop = define('hop', ['hop'], [move(0)])
        walker.add(hop, when_green_flag('hopper', [hop.call()]))

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with project.build(root / 'workspace') as artifact:
                evaluation = artifact.evaluate()
                self.assertTrue(evaluation.accepted, evaluation.issues)
                exported = artifact.export('label-only.sb3')

            # the exported call carries no arguments, so lineage & hashing must treat absent inputs as empty
            [(owner, call)] = _calls(exported.path, 'hop')
            self.assertEqual(owner, 'Walker')
            self.assertEqual(call['mutation']['argumentids'], '[]')
            self.assertEqual(call.get('inputs') or {}, {})
            original = exported.path.read_bytes()

            with EditSession.open(source=exported.path, session_root=root / 'edit',
                                  change=RenameSprite('Walker', 'Hero'), output_basename='label-only-hero.sb3',
                                  timeout_s=TIMEOUT_S) as session:
                session.apply(session.preview())
                certificate = session.evaluate()
                self.assertEqual(certificate.get('certificate', {}).get('status'), 'passed', certificate)
                edited = session.export()

            self.assertEqual(exported.path.read_bytes(), original)
            [(renamed_owner, renamed_call)] = _calls(edited, 'hop')
            self.assertEqual(renamed_owner, 'Hero')
            self.assertEqual(renamed_call['mutation']['argumentids'], '[]')


if __name__ == '__main__':
    unittest.main()
