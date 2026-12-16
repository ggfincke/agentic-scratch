# python/scratch_agent/procedures.py
# define custom blocks: plain label-only procedures & typed signatures whose parameter reporters stay in scope

import re
from dataclasses import dataclass

from scratch_agent._ids import is_logical_id
from scratch_agent.blocks import CATALOG, Block, input_
from scratch_agent.js_compat import flatten_truthy

_KEY_INVALID = re.compile(r'[^A-Za-z0-9._:-]')


def call(id):
    return {'nodeKind': 'procedureCall', 'procedureId': id, 'arguments': []}


def procedure(id, body=None, warp=True, *, label=None, comment=None):
    signature = {'parts': [{'kind': 'label', 'text': label if label is not None else id.replace('_', ' ')}], 'warp': warp}
    blocks = flatten_truthy(body)
    file = {'schemaVersion': 2, 'kind': 'procedure', 'signature': signature}
    if blocks:
        file['body'] = {'blocks': blocks}
    entry = {'id': id, 'file': file}
    # editor notes ride beside typed source; the host attaches them after compilation
    if comment is not None:
        entry['editorComment'] = comment
    return entry


@dataclass(frozen=True)
class Parameter:
    """One typed signature parameter: its display name, local key, workspace type and default."""

    name: str
    key: str
    parameter_type: str
    default: object

    def part(self):
        return {'kind': 'parameter', 'localKey': self.key, 'name': self.name, 'parameterType': self.parameter_type,
                'defaultValue': self.default}


def _key(name, key):
    if key is None:
        key = _KEY_INVALID.sub('_', name)
        key = key if key[:1].isalnum() else 'p' + key
    if not is_logical_id(key):
        raise ValueError(f'parameter key {key!r} must use letters, digits, dots, colons, dashes or underscores')
    return key


def _name(name):
    if not isinstance(name, str) or not name or '%' in name or '\\' in name:
        raise ValueError(f'parameter name {name!r} must be non-empty text w/o % or \\')
    return name


def number_param(name, default=0, *, key=None):
    if isinstance(default, bool) or not isinstance(default, (int, float)):
        raise TypeError(f'a number parameter default is a number, not {default!r}')
    return Parameter(_name(name), _key(name, key), 'number', default)


# a string-or-number parameter keeps a number default as a number
def text_param(name, default='', *, key=None):
    if isinstance(default, bool) or not isinstance(default, (str, int, float)):
        raise TypeError(f'a text parameter default is text or a number, not {default!r}')
    return Parameter(_name(name), _key(name, key), 'stringOrNumber', default)


def boolean_param(name, default=False, *, key=None):
    if not isinstance(default, bool):
        raise TypeError(f'a boolean parameter default is True or False, not {default!r}')
    return Parameter(_name(name), _key(name, key), 'boolean', default)


class ParameterReporter(Block):
    """A parameter's reporter, valid only inside the definition that owns it."""

    @property
    def parameter_type(self):
        return self.parameter.parameter_type


def _reporter(builder, owner, parameter):
    reporter = builder.adopt(ParameterReporter(nodeKind='parameterReporter', parameterId=parameter.key))
    reporter.parameter, reporter.owner = parameter, owner
    return reporter


# every parameter reporter in a body must belong to the procedure being defined
def _check_scope(value, owner):
    if isinstance(value, ParameterReporter) and value.owner != owner:
        raise TypeError(f'parameter {value.parameter.name!r} of {value.owner!r} is used inside {owner!r}')
    if isinstance(value, dict):
        for child in value.values():
            _check_scope(child, owner)
    elif isinstance(value, (list, tuple)):
        for child in value:
            _check_scope(child, owner)


class Procedure(dict):
    """A typed custom block's workspace entry ({'id', 'file'}), plus calls & its scoped parameter reporters."""

    def __init__(self, id, parts, *, warp=True, comment=None, builder=CATALOG):
        parameters = [part for part in parts if isinstance(part, Parameter)]
        keys, names = [parameter.key for parameter in parameters], [parameter.name for parameter in parameters]
        if len(set(keys)) != len(keys) or len(set(names)) != len(names):
            raise ValueError(f'procedure {id!r} repeats a parameter key or name')
        signature = {'parts': [self._part(part) for part in parts], 'warp': warp}
        super().__init__(id=id, file={'schemaVersion': 2, 'kind': 'procedure', 'signature': signature})
        if comment is not None:
            self['editorComment'] = comment
        self.builder = builder
        self.parameters = tuple(parameters)
        self.params = tuple(_reporter(builder, id, parameter) for parameter in parameters)

    @staticmethod
    def _part(part):
        if isinstance(part, Parameter):
            return part.part()
        if not isinstance(part, str) or not part or '%' in part or '\\' in part:
            raise ValueError(f'a label part is non-empty text w/o % or \\, not {part!r}')
        return {'kind': 'label', 'text': part}

    def param(self, name):
        for reporter in self.params:
            if reporter.parameter.name == name:
                return reporter
        raise KeyError(f'procedure {self["id"]!r} has no parameter {name!r}')

    def set_body(self, body):
        """Set the body from a list, or from a callable given one reporter per parameter in signature order."""
        blocks = flatten_truthy(body(*self.params) if callable(body) else body)
        _check_scope(blocks, self['id'])
        if blocks:
            self['file']['body'] = {'blocks': blocks}
        else:
            self['file'].pop('body', None)
        return self

    def _argument(self, parameter, value):
        if parameter.parameter_type == 'boolean':
            if value is None:
                return {'valueKind': 'empty'}
            if not isinstance(value, dict):
                raise TypeError(f'boolean argument {parameter.name!r} takes a boolean block or None, not {value!r}')
            return self.builder.boolean_value(value)
        if isinstance(value, bool) or (parameter.parameter_type == 'number' and isinstance(value, str)):
            raise TypeError(f'{parameter.parameter_type} argument {parameter.name!r} cannot take {value!r}')
        return input_(value)

    def call(self, *args, **by_name):
        if len(args) > len(self.parameters):
            raise TypeError(f'procedure {self["id"]!r} takes {len(self.parameters)} arguments')
        values = dict(zip((parameter.name for parameter in self.parameters), args))
        for name, value in by_name.items():
            if name in values:
                raise TypeError(f'argument {name!r} given twice')
            values[name] = value
        unknown = set(values) - {parameter.name for parameter in self.parameters}
        missing = [parameter.name for parameter in self.parameters if parameter.name not in values]
        if unknown or missing:
            raise TypeError(f'procedure {self["id"]!r}: unknown {sorted(unknown)}, missing {missing}')
        arguments = [{'parameterId': parameter.key, 'value': self._argument(parameter, values[parameter.name])}
                     for parameter in self.parameters]
        return {'nodeKind': 'procedureCall', 'procedureId': self['id'], 'arguments': arguments}


def define(id, parts, body=None, *, warp=True, comment=None, builder=CATALOG):
    """Build a typed procedure; parts mix label strings & params in display order.

    body is a list or a callable taking the scoped parameter reporters; leave it None and call set_body later when
    the body calls the procedure itself.
    """
    defined = Procedure(id, parts, warp=warp, comment=comment, builder=builder)
    return defined if body is None else defined.set_body(body)
