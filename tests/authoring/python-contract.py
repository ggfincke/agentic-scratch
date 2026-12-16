# tests/authoring/python-contract.py
# author a minimal stage workspace in python & print its sources and a js-ordered sample for the TS contract test

from scratch_agent.blocks import Builder, change, iff, join, set_, when_green_flag
from scratch_agent.catalog import procedure_ref, validate_procedure, validate_script
from scratch_agent.js_compat import js_dumps
from scratch_agent.procedures import boolean_param, define, number_param, text_param

# reporters for ids the manifest declares itself (a, b, score, label), the way MSIS3's historical builder reads them
X = Builder(implicit_declarations=False)
V = X.V

step = define(
    'step',
    ['step by', number_param('amount', 1.5), 'tag', text_param('tag', 7), 'if', boolean_param('on', True)],
    lambda amount, tag, on: [iff(on, [change('score', amount)], [set_('label', join(tag, amount))])],
)

flag = when_green_flag('flag', [
    X.set_('a', 0.1 + 0.2),
    # strict source JSON refuses integer-valued numbers past 2^53, so unsafe ones stay in `ordered` below
    X.set_('b', 2.5e-8),
    X.set_('score', -0.0),
    X.set_('label', 2**53 - 1),
    # a plain block left of an explicitly declared reporter keeps the written operand order
    X.iff((V.a + 1) < V.b, [step.call(V.a * 2, 7, V.a > V.b)]),
    # a literal on the left reflects; a non-boolean reporter in a boolean argument wraps as `= 1`
    X.iff(-9 > V.a, [step.call(5.0, 'x', V.b)]),
    X.set_('label', V.a - 1e-7),
])

procedures = {'step': procedure_ref('stage', step['file'])}
issues = validate_procedure(step['file'], procedure_id='step', target_id='stage', target_kind='stage',
                            procedures=procedures, file='step.json')
issues += validate_script(flag['file'], target_id='stage', target_kind='stage', procedures=procedures,
                          file='flag.json')
if issues:
    raise SystemExit('\n'.join(f'{issue.file} {issue.path} {issue.code}: {issue.message}' for issue in issues))

# integer-like keys sort first (an int key prints as its text), others keep insertion order; numbers print as js does
ordered = {
    'b': 1, 10: 2, '2': 3, '01': 4, '4294967295': 5,
    'a': [0.1 + 0.2, 1e21, 1e-7, 1.5e-6, -0.0, 5.0, 2**53 + 1, 1 / 3, 123456789012345680000.0, -2.5e-300,
          float('nan'), float('inf')],
}

print(js_dumps({
    'sources': {'step.json': js_dumps(step['file']), 'flag.json': js_dumps(flag['file'])},
    'ordered': js_dumps(ordered),
}))
