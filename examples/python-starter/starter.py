# examples/python-starter/starter.py
# a walking sprite authored in python, then built, inspected, evaluated, exported, replayed & edited

import sys
import tempfile
from pathlib import Path

try:
    import scratch_agent
except ImportError:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'python'))
    import scratch_agent

from scratch_agent import Costume, CostumeSheet, Project, Sound, Sprite, pixel_art, tone, variable
from scratch_agent.blocks import (block, broadcast, forever, go, key, message, move, next_costume, point_in_direction,
                                  say, when, when_green_flag, when_received)
from scratch_agent.edit import EditSession, RenameSprite
from scratch_agent.inspect import inspect_sb3
from scratch_agent.procedures import define, number_param
from scratch_agent.runner import Tape, TapeRunner

RUNS = Path(__file__).resolve().parent / 'runs'

# two 12x12 walk frames side by side, drawn by hand for this example
WALKER_ROWS = [
    '...kkkkkk.......kkkkkk...',
    '..kggggggk.....kggggggk..',
    '.kggwkggwgk...kggwkggwgk.',
    '.kggwkggwgk...kggwkggwgk.',
    '.kggggggggk...kggggggggk.',
    '.kgggyyyggk...kgggyyyggk.',
    '..kggggggk.....kggggggk..',
    '...kkkkkk.......kkkkkk...',
    '...kg..gk.......kgk.kg...',
    '..kg....gk......kgk.kg...',
    '.kk......kk.....kk..kk...',
    '.........................',
]
WALKER_PALETTE = {'k': (24, 40, 32), 'g': (88, 200, 120), 'w': (250, 250, 240), 'y': (240, 190, 60)}


def walker_sheet() -> CostumeSheet:
    art = pixel_art([row[:12] + row[13:] for row in WALKER_ROWS], WALKER_PALETTE, scale=4)
    slicing = {'kind': 'grid', 'cellWidth': 48, 'cellHeight': 48, 'columns': 2, 'rows': 1}
    return CostumeSheet('walker', art, slicing, names=['walk-a', 'walk-b'])


# a sky over a strip of grass, 60x45 cells scaled to the 480x360 stage
def backdrop() -> Costume:
    rows = ['s' * 60] * 36 + ['g' * 60] * 3 + ['d' * 60] * 6
    palette = {'s': (150, 210, 250), 'g': (70, 170, 80), 'd': (120, 90, 60)}
    return Costume('meadow', pixel_art(rows, palette, scale=8))


def build_project() -> Project:
    speed = variable('speed', initial=4)
    chime = Sound('chime', tone(523, 220, sweep_to=1046))
    # a typed custom block: its number parameter is a reporter scoped to this definition
    walk = define('walk', ['walk', number_param('steps', 4)], lambda steps: [move(steps), next_costume()])
    start = when_green_flag('start', [
        go(-100, 0),
        point_in_direction(90),
        speed.set_value(4),
        walk.call(speed * 10),
        broadcast('arrived'),
        forever([
            when(key('right arrow'), [point_in_direction(90), walk.call(speed)]),
            when(key('left arrow'), [point_in_direction(-90), walk.call(speed)]),
        ]),
    ])
    arrived = when_received('greet', 'arrived', [block('sound_play', {'SOUND_MENU': chime.ref}), say('hello!')])
    walker = Sprite('Walker', rotation_style='left-right').add(walker_sheet(), chime, walk, start, arrived)
    project = Project('Python starter', output='python-starter.sb3').add(walker).declare(message('arrived'))
    project.stage.add(backdrop())
    project.stage.current_costume = 'meadow'
    # the flag script runs to its first forever yield in one tick: -100 + 4 * 10
    project.scenario('walk-in', {'seed': 0, 'maxTicks': 2, 'steps': [
        {'do': 'greenFlag'}, {'do': 'wait', 'ticks': 1}, {'do': 'snapshot', 'label': 'arrived'}]})
    project.expect('walk-in', {'at': 'arrived', 'probe': {'on': 'prop', 'sprite': 'Walker', 'prop': 'x'},
                               'match': {'kind': 'equals', 'value': -60}})
    return project


# the toolkit's contracted semantic edit, on a copy it owns; the exported starter stays untouched
def rename_walker(source: Path) -> Path:
    root = Path(tempfile.mkdtemp(prefix='edit-', dir=RUNS))
    with EditSession.open(source=source, session_root=root, change=RenameSprite('Walker', 'Hero'),
                          output_basename='python-starter-hero.sb3') as session:
        session.apply(session.preview())
        session.inspect('targets')
        session.checkpoint('renamed')
        certificate = session.evaluate()
        status = certificate.get('certificate', {}).get('status')
        if status != 'passed':
            raise RuntimeError(f'Walker edit evaluation ended with {status}: {certificate}')
        print('edit certificate:', status)
        return session.export()


def playtest(source: Path):
    trace = Path(tempfile.mkdtemp(prefix='play-', dir=RUNS)) / 'walk.jsonl'
    toolkit = Path(scratch_agent.__file__).resolve().parents[2]
    with TapeRunner(toolkit, timeout=180) as runner:
        tape = Tape(60).hold('right', 5, 25).hold('left', 31, 43)
        run = runner.run(source, tape, out=trace)
        replay = runner.replay(trace)
        if not replay['identical']:
            raise RuntimeError(f'Playtest differed on replay: {replay}')
        print('Replayed', run['rows'], 'frames from', trace)


def main():
    RUNS.mkdir(exist_ok=True)
    with build_project().build(RUNS / 'workspace') as artifact:
        report = artifact.inspect()
        print(report.summary)
        for target in report.scratchblocks:
            print(f'--- {target["name"]}', *target['scripts'], sep='\n')
        evaluation = artifact.evaluate()
        print('evaluation:', evaluation.disposition, *evaluation.issues)
        exported = artifact.export('python-starter.sb3')
        print('exported:', exported.path, exported.sha256)
        print('replay:', artifact.replay().get('disposition'))
    playtest(exported.path)
    edited = rename_walker(exported.path)
    change = inspect_sb3(edited, baseline=exported.path, report_dir=RUNS / 'inspections')
    print('edited:', edited, (change.delta or {}).get('summary'))


if __name__ == '__main__':
    main()
