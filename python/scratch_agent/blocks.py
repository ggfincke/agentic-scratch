# python/scratch_agent/blocks.py
# construct typed workspace v2 nodes w/ operator sugar, under one boolean policy per builder

import copy
from dataclasses import dataclass
from types import SimpleNamespace

from scratch_agent._ids import is_logical_id
from scratch_agent.catalog import load_catalog
from scratch_agent.js_compat import flatten_truthy, js_entries, js_string, js_truthy

# nodes are plain dicts in js key order, so they dump byte-identically; Block adds operator sugar (+ - * / %, < >,
# & | ~, .eq(x)) w/ == as identity & bool() raising; falsy values mean no block & lists flatten

# * a literal on the LEFT of < or > reflects (-9 > v emits lt(v, -9)); & | ~ bind tighter than comparisons, so
# parenthesise operands: (x > 0) & ~flag


@dataclass(frozen=True)
class BooleanPolicy:
    """Which reporters are boolean-shaped and which inputs take a boolean.

    A reporter that is no boolean placed in a boolean socket is wrapped as `value = 1`.
    """

    reporters: frozenset[str]
    # (opcode, input name) pairs whose connection is boolean
    sockets: frozenset[tuple[str, str]]
    # an input named CONDITION is a boolean socket on every opcode
    any_condition: bool = False

    def is_socket(self, opcode, name):
        return (self.any_condition and name == 'CONDITION') or (opcode, name) in self.sockets

    def is_boolean(self, node):
        return node.get('opcode') in self.reporters or getattr(node, 'parameter_type', None) == 'boolean'


def _catalog_booleans() -> BooleanPolicy:
    catalog = load_catalog()
    rows = [row for table in (catalog.standard, *catalog.profiles.values()) for row in table.values()]
    return BooleanPolicy(
        reporters=frozenset(row['opcode'] for row in rows if row['shape'] == 'boolean'),
        sockets=frozenset(
            (row['opcode'], slot['name']) for row in rows
            for slot in row['requiredInputs'] + row['optionalInputs'] if slot['connection'] == 'boolean'
        ),
    )


CATALOG_BOOLEANS = _catalog_booleans()


class Block(dict):
    """A workspace node: a plain dict that dumps as the js object does, plus operator sugar.

    Equality is identity, as javascript compares objects, and truth testing raises, so comparisons and conditions
    can only build blocks on purpose. Sugar builds through the Builder that made the node.
    """

    __hash__ = object.__hash__
    builder = None

    def __eq__(self, other):
        return self is other

    def __ne__(self, other):
        return self is not other

    def __bool__(self):
        raise TypeError('A Block has no truth value; use when(...) for a condition, .eq(x) for equality, & | ~ for logic')

    def _sugar(self):
        return self.builder or CATALOG

    def __add__(self, other):
        return self._sugar().add(self, other)

    def __radd__(self, other):
        return self._sugar().add(other, self)

    def __sub__(self, other):
        return self._sugar().sub(self, other)

    def __rsub__(self, other):
        return self._sugar().sub(other, self)

    def __mul__(self, other):
        return self._sugar().mul(self, other)

    def __rmul__(self, other):
        return self._sugar().mul(other, self)

    def __truediv__(self, other):
        return self._sugar().div(self, other)

    def __rtruediv__(self, other):
        return self._sugar().div(other, self)

    def __mod__(self, other):
        return self._sugar().mod(self, other)

    def __rmod__(self, other):
        return self._sugar().mod(other, self)

    # a literal on the left reflects into these: 3 < x calls x > 3
    def __lt__(self, other):
        return self._sugar().lt(self, other)

    def __gt__(self, other):
        return self._sugar().gt(self, other)

    def __and__(self, other):
        return self._sugar().and_(self, other)

    def __rand__(self, other):
        return self._sugar().and_(other, self)

    def __or__(self, other):
        return self._sugar().or_(self, other)

    def __ror__(self, other):
        return self._sugar().or_(other, self)

    # a |= b rebinds a to or_(a, b), as += and &= do; without this, dict's in-place | would merge b's keys into a
    def __ior__(self, other):
        return NotImplemented

    def __invert__(self):
        return self._sugar().not_(self)

    def eq(self, other):
        return self._sugar().eq(self, other)

    # a variable reporter's own set & change statements (v.set(1) is set_(id, 1))
    def set(self, value):
        return self._sugar().set_(self if isinstance(self, Variable) else self._variable_id(), value)

    def set_value(self, value):
        return self.set(value)

    def change(self, by):
        return self._sugar().change(self if isinstance(self, Variable) else self._variable_id(), by)

    # editor notes: a copy named by a localAlias, or one carrying a note pinned through it (note_block)
    def alias(self, name):
        return alias_block(self, name)

    def note(self, text, *, alias=None, layout=None):
        return note_block(self, text, alias=alias, layout=layout)

    def _variable_id(self):
        if self.get('opcode') != 'data_variable':
            raise TypeError('.set() and .change() need a variable reporter, not ' + str(self.get('opcode')))
        return self['fields'][0]['value']['value']['id']


# keep variables, parameters & expressions siblings so python never reverses a comparison between them
class _Ordinary(Block):
    pass


class Variable(Block):
    """A variable reporter that also knows the declaration it reads."""

    @property
    def id(self):
        return self._variable_id()

    @property
    def declaration(self):
        return {'id': self.id, 'kind': 'variable', 'name': self.display_name, 'initialValue': self.initial}


class ListRef:
    """A list by id: lst[i] reads an item, and its methods write the list's statements."""

    def __init__(self, builder, list_id, name=None, items=()):
        self.builder = builder
        self.id = list_id
        self.display_name = list_id if name is None else name
        self.items = list(items)

    @property
    def declaration(self):
        return {'id': self.id, 'kind': 'list', 'name': self.display_name, 'initialItems': list(self.items)}

    def __getitem__(self, index):
        return self.builder.item(self, index)

    # w/ __getitem__ alone python would iterate (& test `in`) item 0, 1, ... forever; items exist only at run time
    def __iter__(self):
        raise TypeError(f'the list {self.id} is not iterable at build time; use repeat() over its length')

    @property
    def length(self):
        return self.builder.length(self)

    def replace(self, index, value):
        return self.builder.replace(self, index, value)

    def append(self, value):
        return self.builder.append(self, value)

    def insert(self, index, value):
        return self.builder.insert(self, index, value)

    def remove(self, index):
        return self.builder.remove(self, index)

    def clear(self):
        return self.builder.clear(self)

    def index_of(self, value):
        return self.builder.index_of(self, value)

    def contains(self, value):
        return self.builder.list_contains(self, value)


class _Variables:
    """The V namespace: V.name (or V['odd id'] for an id that is no identifier) is a variable reporter."""

    def __init__(self, builder):
        self._builder = builder

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return self._builder.variable(name)

    def __getitem__(self, name):
        return self._builder.variable(name)

    # w/ __getitem__ alone python would iterate V[0], V[1], ... forever
    def __iter__(self):
        raise TypeError('the V namespace is not iterable')


class _Lists:
    """The L namespace: L.name (or L['odd id']) is the ListRef of that list id."""

    def __init__(self, builder):
        self._builder = builder

    def __getattr__(self, name):
        if name.startswith('__'):
            raise AttributeError(name)
        return ListRef(self._builder, name)

    def __getitem__(self, name):
        return ListRef(self._builder, name)

    def __iter__(self):
        raise TypeError('the L namespace is not iterable')


# value?.valueKind / value?.nodeKind: a dict whose key holds a truthy value
def _has(value, key):
    return isinstance(value, dict) and js_truthy(value.get(key))


def entity(entity_kind, id):
    return {'valueKind': 'entity', 'value': {'entityKind': entity_kind, 'id': id}}


# * a python bool is what == & != give on a block (identity) & what a build-time flag is; as a literal it compiles to
# the text "true" or "false", which arithmetic reads as 0, so it is refused where it is written
def input_(value):
    if isinstance(value, bool):
        raise TypeError('a python bool is no block input: compare blocks w/ .eq(), or pass 1 or 0')
    if _has(value, 'valueKind'):
        return value
    if _has(value, 'nodeKind'):
        return {'valueKind': 'block', 'value': value}
    return {'valueKind': 'literal', 'value': value}


def sequence(blocks):
    return {'valueKind': 'statementSequence', 'value': {'blocks': flatten_truthy(blocks)}}


class _DeclaredInput(dict):
    """Carry declaration metadata to the project without adding it to the workspace JSON."""


def _field_value(name, value):
    if isinstance(value, (Variable, ListRef)):
        if name != ('VARIABLE' if isinstance(value, Variable) else 'LIST'):
            raise TypeError(f'{name} cannot use this declaration')
        return _declaration(value)
    return value if _has(value, 'valueKind') else {'valueKind': 'enum', 'value': value}


def _declaration(id):
    if isinstance(id, (Variable, ListRef)):
        ref = _DeclaredInput(entity('declaration', id.id))
        ref.declaration = id.declaration
        return ref
    return entity('declaration', id)


# comment becomes the editor note on the script's hat, which the project writes to the workspace-editor sidecar
def script(id, hat, body=None, *, comment=None):
    blocks = flatten_truthy(body)
    root = {'rootKind': 'eventScript', 'hat': hat}
    if blocks:
        root['body'] = {'blocks': blocks}
    entry = {'id': id, 'file': {'schemaVersion': 2, 'kind': 'script', 'root': root}}
    if comment is not None:
        entry['editorComment'] = comment
    return entry


# localAlias follows the key that names the node, in the workspace types' order
_ALIAS_AFTER = {'ordinary': 'opcode', 'procedureCall': 'procedureId', 'parameterReporter': 'parameterId'}
_NOTE_LAYOUT_KEYS = frozenset({'x', 'y', 'width', 'height', 'minimized'})


@dataclass(frozen=True)
class BlockNote:
    """An editor note pinned to the body block whose localAlias is alias, written to the workspace-editor sidecar."""

    alias: str
    text: str
    # a partial comment layout (x, y, width, height, minimized); the compiler places what it leaves out
    layout: dict | None = None


def alias_block(node, name):
    """A copy of a block node w/ the localAlias name, which must be unique within its script or procedure.

    Never in place: one reporter object (a procedure's params, a stored V.x) may sit in many places.
    """
    kind = node.get('nodeKind') if isinstance(node, dict) else None
    if kind not in _ALIAS_AFTER:
        raise TypeError(f'only a block node takes an alias, not {type(node).__name__}')
    if not is_logical_id(name):
        raise ValueError(f'alias {name!r} must be a logical ID: letters, digits, . _ : or -, at most 128')
    held = node.get('localAlias')
    if held is not None and held != name:
        raise ValueError(f'block already has the alias {held!r}')
    copied = _Ordinary(node) if type(node) is dict else copy.copy(node)
    items = [(key, value) for key, value in node.items() if key != 'localAlias']
    at = next((i + 1 for i, (key, _) in enumerate(items) if key == _ALIAS_AFTER[kind]), len(items))
    copied.clear()
    copied.update(items[:at] + [('localAlias', name)] + items[at:])
    return copied


def note_block(node, text, *, alias=None, layout=None):
    """A copy of a block node carrying an editor note, pinned through its localAlias (set to alias when given)."""
    if alias is None:
        alias = node.get('localAlias') if isinstance(node, dict) else None
        if alias is None:
            raise ValueError('a block note needs an alias: .note(text, alias=name) or .alias(name).note(text)')
    if getattr(node, 'editor_note', None) is not None:
        raise ValueError(f'block {alias!r} already has an editor note; a block takes one comment')
    if not isinstance(text, str) or not text:
        raise TypeError('an editor note is nonempty text')
    if layout is not None and (not isinstance(layout, dict) or set(layout) - _NOTE_LAYOUT_KEYS):
        raise ValueError(f'a note layout takes only {sorted(_NOTE_LAYOUT_KEYS)}')
    noted = alias_block(node, alias)
    noted.editor_note = BlockNote(alias, text, None if layout is None else dict(layout))
    return noted


# a statement rebuilt from another keeps its alias & editor note
def _carry(source, built):
    if 'localAlias' not in source:
        return built
    carried = alias_block(built, source['localAlias'])
    carried.editor_note = getattr(source, 'editor_note', None)
    return carried


# scratch reads a text operand of arithmetic as 0, so a string that is no number is a join written w/ an operator
def _check_numbers(opcode, a, b):
    for operand in (a, b):
        if isinstance(operand, str):
            try:
                float(operand)
            except ValueError:
                raise TypeError(f'{opcode} takes numbers, not the text {operand!r}; join() joins text') from None


def _substack_blocks(value):
    if isinstance(value, dict) and value.get('valueKind') == 'statementSequence':
        inner = value.get('value')
        if isinstance(inner, dict) and isinstance(inner.get('blocks'), list):
            return inner['blocks']
    return None


def _and_operands(condition):
    node = condition.get('value') if isinstance(condition, dict) and condition.get('valueKind') == 'block' else None
    if not isinstance(node, dict) or node.get('opcode') != 'operator_and':
        return None
    raw_inputs = node.get('inputs')
    if 'localAlias' in node or not isinstance(raw_inputs, list) or len(raw_inputs) != 2:
        return None
    operands = {entry['name']: entry.get('value')
                for entry in raw_inputs if isinstance(entry, dict) and isinstance(entry.get('name'), str)}
    left, right = operands.get('OPERAND1'), operands.get('OPERAND2')
    if (isinstance(left, dict) and left.get('valueKind') != 'empty'
            and isinstance(right, dict) and right.get('valueKind') != 'empty'):
        return left, right
    return None


class Builder:
    """Every block constructor, bound to one boolean policy.

    The module-level functions are the methods of CATALOG, which follows the toolkit catalog. A caller w/ another
    policy (a project's historical output) makes its own Builder and re-exports its methods.
    """

    def __init__(self, booleans=CATALOG_BOOLEANS, *, implicit_declarations=True):
        self.implicit_declarations = implicit_declarations
        self.booleans = booleans
        self.V = _Variables(self)
        self.L = _Lists(self)
        self.gamepad = SimpleNamespace(connected=self._gamepad_connected, button=self._gamepad_button,
                                       axis=self._gamepad_axis)
        self.storage = SimpleNamespace(namespace=self._storage_namespace, get=self._storage_get,
                                       set=self._storage_set)
        self.clipping = SimpleNamespace(box=self._clip_box, clear=self._clip_clear)

    def adopt(self, node):
        node.builder = self
        return node

    # a reporter that is no boolean (a variable, a procedure call) goes into a boolean socket as `value = 1`
    def _boolean_input(self, value):
        if _has(value, 'nodeKind') and not self.booleans.is_boolean(value):
            return self.block('operator_equals', {'OPERAND1': value, 'OPERAND2': 1})
        return value

    def boolean_value(self, value):
        """The input value a boolean socket holds for value, under this builder's policy."""
        return input_(self._boolean_input(value))

    def node(self, node_type, opcode, inputs=None, fields=None):
        """Build an ordinary block as node_type (a Block subclass)."""
        socket = self.booleans.is_socket
        built = node_type(
            nodeKind='ordinary',
            opcode=opcode,
            fields=[{'name': name, 'value': _field_value(name, value)}
                    for name, value in js_entries(fields)] if fields else [],
            inputs=[{'name': name, 'value': input_(self._boolean_input(value) if socket(opcode, name) else value)}
                    for name, value in js_entries(inputs)] if inputs else [],
        )
        built.builder = self
        return built

    def block(self, opcode, inputs=None, fields=None):
        return self.node(_Ordinary, opcode, inputs, fields)

    # variables & lists by declaration id
    def variable(self, name, initial=0, *, id=None):
        fields = {'VARIABLE': _declaration(name if id is None else id)}
        # keeping explicitly declared reporters as plain blocks preserves operand order in reflected comparisons
        if not self.implicit_declarations:
            return self.block('data_variable', {}, fields)
        reporter = self.node(Variable, 'data_variable', {}, fields)
        reporter.display_name, reporter.initial = name, initial
        return reporter

    def set_(self, id, value):
        return self.block('data_setvariableto', {'VALUE': value}, {'VARIABLE': _declaration(id)})

    def change(self, id, value):
        return self.block('data_changevariableby', {'VALUE': value}, {'VARIABLE': _declaration(id)})

    def list_ref(self, name, items=(), *, id=None):
        return ListRef(self, name if id is None else id, name, items)

    def item(self, id, index):
        return self.block('data_itemoflist', {'INDEX': index}, {'LIST': _declaration(id)})

    def replace(self, id, index, value):
        return self.block('data_replaceitemoflist', {'INDEX': index, 'ITEM': value}, {'LIST': _declaration(id)})

    def append(self, id, value):
        return self.block('data_addtolist', {'ITEM': value}, {'LIST': _declaration(id)})

    def clear(self, id):
        return self.block('data_deletealloflist', {}, {'LIST': _declaration(id)})

    def length(self, id):
        return self.block('data_lengthoflist', {}, {'LIST': _declaration(id)})

    def insert(self, id, index, value):
        return self.block('data_insertatlist', {'ITEM': value, 'INDEX': index}, {'LIST': _declaration(id)})

    def remove(self, id, index):
        return self.block('data_deleteoflist', {'INDEX': index}, {'LIST': _declaration(id)})

    # a value's 1-based index in a list (0 when absent)
    def index_of(self, id, value):
        return self.block('data_itemnumoflist', {'ITEM': value}, {'LIST': _declaration(id)})

    def list_contains(self, id, value):
        return self.block('data_listcontainsitem', {'ITEM': value}, {'LIST': _declaration(id)})

    # operators
    def _arithmetic(self, opcode, a, b):
        _check_numbers(opcode, a, b)
        return self.block(opcode, {'NUM1': a, 'NUM2': b})

    def add(self, a, b):
        return self._arithmetic('operator_add', a, b)

    def sub(self, a, b):
        return self._arithmetic('operator_subtract', a, b)

    def mul(self, a, b):
        return self._arithmetic('operator_multiply', a, b)

    def div(self, a, b):
        return self._arithmetic('operator_divide', a, b)

    def mod(self, a, b):
        return self._arithmetic('operator_mod', a, b)

    def eq(self, a, b):
        return self.block('operator_equals', {'OPERAND1': a, 'OPERAND2': b})

    def lt(self, a, b):
        return self.block('operator_lt', {'OPERAND1': a, 'OPERAND2': b})

    def gt(self, a, b):
        return self.block('operator_gt', {'OPERAND1': a, 'OPERAND2': b})

    def and_(self, a, b):
        return self.block('operator_and', {'OPERAND1': a, 'OPERAND2': b})

    def or_(self, a, b):
        return self.block('operator_or', {'OPERAND1': a, 'OPERAND2': b})

    def not_(self, value):
        return self.block('operator_not', {'OPERAND': value})

    def math(self, operator, value):
        return self.block('operator_mathop', {'NUM': value}, {'OPERATOR': operator})

    def floor(self, n):
        return self.math('floor', n)

    def join(self, a, b):
        return self.block('operator_join', {'STRING1': a, 'STRING2': b})

    def random(self, low, high):
        return self.block('operator_random', {'FROM': low, 'TO': high})

    def round_(self, n):
        return self.block('operator_round', {'NUM': n})

    def letter_of(self, index, text):
        return self.block('operator_letter_of', {'LETTER': index, 'STRING': text})

    def text_length(self, text):
        return self.block('operator_length', {'STRING': text})

    def contains(self, text, part):
        return self.block('operator_contains', {'STRING1': text, 'STRING2': part})

    # control: the toolkit refuses an empty substack, so a branch that flattens to nothing is dropped; an empty no
    # leaves a plain if, an empty yes tests the condition's negation, and both empty emit nothing
    def iff(self, condition, yes, no=None):
        then, otherwise = flatten_truthy(yes), flatten_truthy(no)
        if not then:
            if not otherwise:
                return []
            return self.block('control_if', {'CONDITION': self.not_(condition), 'SUBSTACK': sequence(otherwise)})
        if not otherwise:
            return self.block('control_if', {'CONDITION': condition, 'SUBSTACK': sequence(then)})
        return self.block('control_if_else',
                          {'CONDITION': condition, 'SUBSTACK': sequence(then), 'SUBSTACK2': sequence(otherwise)})

    # iff w/ a named else branch: when(cond, yes, else_=no)
    def when(self, condition, yes, *, else_=None):
        return self.iff(condition, yes, else_)

    def repeat(self, count, body):
        return self.block('control_repeat', {'TIMES': count, 'SUBSTACK': sequence(body)})

    def forever(self, body):
        return self.block('control_forever', {'SUBSTACK': sequence(body)})

    def until(self, condition, body):
        return self.block('control_repeat_until', {'CONDITION': condition, 'SUBSTACK': sequence(body)})

    def wait(self, seconds):
        return self.block('control_wait', {'DURATION': seconds})

    def wait_until(self, condition):
        return self.block('control_wait_until', {'CONDITION': condition})

    # a cap: 'this script' inside a procedure returns to its caller
    def stop(self, option):
        return self.block('control_stop', {}, {'STOP_OPTION': option})

    # vanilla scratch-vm evaluates both sides of an and before an if tests it, so an if w/o an else on a & b runs as
    # an if on a holding an if on b: the same branch for fewer blocks whenever a fails (turbowarp short-circuits)
    def _nest_and(self, condition, blocks):
        operands = _and_operands(condition)
        if operands is not None:
            left, right = operands
            return self._nest_and(left, [self._nest_and(right, blocks)])
        return self.block('control_if', {'CONDITION': condition, 'SUBSTACK': sequence(blocks)})

    def nest_and_ifs(self, statements):
        nested = []
        for statement in statements:
            # a procedure call has no inputs; every other statement's substacks nest too
            raw_inputs = statement.get('inputs') if isinstance(statement, dict) else None
            if not isinstance(raw_inputs, list):
                nested.append(statement)
                continue
            inputs = []
            for entry in raw_inputs:
                sub_blocks = _substack_blocks(entry.get('value')) if isinstance(entry, dict) else None
                if sub_blocks is not None:
                    inputs.append({**entry, 'value': sequence(self.nest_and_ifs(sub_blocks))})
                else:
                    inputs.append(entry)
            if statement.get('opcode') == 'control_if':
                named = {entry['name']: entry.get('value')
                         for entry in inputs if isinstance(entry, dict) and isinstance(entry.get('name'), str)}
                condition = named.get('CONDITION')
                sub_blocks = _substack_blocks(named.get('SUBSTACK'))
                if (len(inputs) == 2 and set(named) == {'CONDITION', 'SUBSTACK'}
                        and _and_operands(condition) is not None and sub_blocks is not None):
                    built = self._nest_and(condition, sub_blocks)
                else:
                    built = self.adopt(_Ordinary({**statement, 'inputs': inputs}))
            else:
                built = self.adopt(_Ordinary({**statement, 'inputs': inputs}))
            nested.append(_carry(statement, built))
        return nested

    # events & scripts
    def broadcast(self, id, wait=False):
        return self.block('event_broadcastandwait' if wait else 'event_broadcast',
                          {'BROADCAST_INPUT': _declaration(id)})

    def flag(self, id, body=None, *, comment=None):
        return script(id, self.block('event_whenflagclicked'), body, comment=comment)

    def receive(self, id, message, body=None, *, comment=None):
        hat = self.block('event_whenbroadcastreceived', {}, {'BROADCAST_OPTION': _declaration(message)})
        return script(id, hat, body, comment=comment)

    def when_key_pressed(self, id, key, body=None, *, comment=None):
        return script(id, self.block('event_whenkeypressed', {}, {'KEY_OPTION': key}), body, comment=comment)

    # motion
    def go(self, x, y):
        return self.block('motion_gotoxy', {'X': x, 'Y': y})

    def move(self, steps):
        return self.block('motion_movesteps', {'STEPS': steps})

    def turn_right(self, degrees):
        return self.block('motion_turnright', {'DEGREES': degrees})

    def turn_left(self, degrees):
        return self.block('motion_turnleft', {'DEGREES': degrees})

    def point_in_direction(self, degrees):
        return self.block('motion_pointindirection', {'DIRECTION': degrees})

    def change_x(self, dx):
        return self.block('motion_changexby', {'DX': dx})

    def set_x(self, x):
        return self.block('motion_setx', {'X': x})

    def change_y(self, dy):
        return self.block('motion_changeyby', {'DY': dy})

    def set_y(self, y):
        return self.block('motion_sety', {'Y': y})

    def x_position(self):
        return self.block('motion_xposition')

    def y_position(self):
        return self.block('motion_yposition')

    def direction(self):
        return self.block('motion_direction')

    # looks & pen
    def costume(self, value):
        return self.block('looks_switchcostumeto', {'COSTUME': value})

    def next_costume(self):
        return self.block('looks_nextcostume')

    def say(self, message):
        return self.block('looks_say', {'MESSAGE': message})

    def think(self, message):
        return self.block('looks_think', {'MESSAGE': message})

    def show(self):
        return self.block('looks_show')

    def hide(self):
        return self.block('looks_hide')

    def set_size(self, percent):
        return self.block('looks_setsizeto', {'SIZE': percent})

    def change_size(self, by):
        return self.block('looks_changesizeby', {'CHANGE': by})

    # effect is a catalog choice: COLOR, FISHEYE, WHIRL, PIXELATE, MOSAIC, BRIGHTNESS or GHOST
    def set_effect(self, effect, value):
        return self.block('looks_seteffectto', {'VALUE': value}, {'EFFECT': effect})

    def change_effect(self, effect, by):
        return self.block('looks_changeeffectby', {'CHANGE': by}, {'EFFECT': effect})

    def clear_effects(self):
        return self.block('looks_cleargraphiceffects')

    # the pen layer: a stamp draws the sprite's current look there, & erase clears the whole layer
    def stamp(self):
        return self.block('pen_stamp')

    def erase(self):
        return self.block('pen_clear')

    # sensing
    def key(self, name):
        return self.block('sensing_keypressed', {'KEY_OPTION': name})

    def mouse_down(self):
        return self.block('sensing_mousedown')

    def mouse_x(self):
        return self.block('sensing_mousex')

    def mouse_y(self):
        return self.block('sensing_mousey')

    def timer(self):
        return self.block('sensing_timer')

    def reset_timer(self):
        return self.block('sensing_resettimer')

    # turbowarp's gamepad, local storage & clipping extensions; only turbowarp builds may emit them
    # * menu arguments are strings (a pad 'any' or '1'..'4', a 1-based button or axis number), as the menus are
    def _gamepad_connected(self, pad):
        return self.block('Gamepad_gamepadConnected', {'pad': pad})

    def _gamepad_button(self, b, i='any'):
        return self.block('Gamepad_buttonDown', {'b': js_string(b), 'i': i})

    def _gamepad_axis(self, b, i='any'):
        return self.block('Gamepad_axisValue', {'b': js_string(b), 'i': i})

    def _storage_namespace(self, id):
        return self.block('localstorage_setProjectId', {'ID': id})

    def _storage_get(self, key):
        return self.block('localstorage_get', {'KEY': key})

    def _storage_set(self, key, value):
        return self.block('localstorage_set', {'KEY': key, 'VALUE': value})

    def _clip_box(self, x1, y1, x2, y2):
        return self.block('xeltallivclipblend_setClipbox', {'X1': x1, 'Y1': y1, 'X2': x2, 'Y2': y2})

    def _clip_clear(self):
        return self.block('xeltallivclipblend_clearClipbox')


def message(name, *, id=None):
    return {'id': name if id is None else id, 'kind': 'broadcast', 'name': name}


CATALOG = Builder()

_C = CATALOG
block, V, L = _C.block, _C.V, _C.L
variable, set_, change, list_ref = _C.variable, _C.set_, _C.change, _C.list_ref
item, replace, append, clear, length = _C.item, _C.replace, _C.append, _C.clear, _C.length
insert, remove, index_of, list_contains = _C.insert, _C.remove, _C.index_of, _C.list_contains
add, sub, mul, div, mod = _C.add, _C.sub, _C.mul, _C.div, _C.mod
eq, lt, gt, and_, or_, not_ = _C.eq, _C.lt, _C.gt, _C.and_, _C.or_, _C.not_
math, floor, join, random, round_ = _C.math, _C.floor, _C.join, _C.random, _C.round_
letter_of, text_length, contains = _C.letter_of, _C.text_length, _C.contains
iff, when, repeat, forever, until = _C.iff, _C.when, _C.repeat, _C.forever, _C.until
wait, wait_until, stop, nest_and_ifs = _C.wait, _C.wait_until, _C.stop, _C.nest_and_ifs
broadcast, flag, receive, when_key_pressed = _C.broadcast, _C.flag, _C.receive, _C.when_key_pressed
when_received = receive
set_value = set_


def when_green_flag(id=None, body=None, *, comment=None):
    if body is None and not isinstance(id, str):
        body, id = id, None
    return flag(id, body, comment=comment)



go, go_to_xy, move, turn_right, turn_left = _C.go, _C.go, _C.move, _C.turn_right, _C.turn_left
point_in_direction, direction = _C.point_in_direction, _C.direction
change_x, set_x, change_y, set_y = _C.change_x, _C.set_x, _C.change_y, _C.set_y
x_position, y_position = _C.x_position, _C.y_position
costume, next_costume, say, think = _C.costume, _C.next_costume, _C.say, _C.think
show, hide, set_size, change_size = _C.show, _C.hide, _C.set_size, _C.change_size
set_effect, change_effect, clear_effects = _C.set_effect, _C.change_effect, _C.clear_effects
stamp, erase = _C.stamp, _C.erase
key, mouse_down, mouse_x, mouse_y = _C.key, _C.mouse_down, _C.mouse_x, _C.mouse_y
timer, reset_timer = _C.timer, _C.reset_timer
gamepad, storage, clipping = _C.gamepad, _C.storage, _C.clipping
