# python/scratch_agent/js_compat.py
# the javascript behaviours python authoring must reproduce byte for byte: number text, json text, key order & arithmetic

import json
import math
import os
import posixpath
import re

# js String(n) for a number: the shortest round-trip digits (python's repr finds the same ones), laid out by
# Number::toString's rules: plain digits up to 21 integer places, 0.000001 down to 6 leading zeros, else exponent form
def js_number_text(n):
    if isinstance(n, bool) or not isinstance(n, (int, float)):
        raise TypeError(f'js_number_text takes an int or float, not {type(n).__name__}')
    # an int past 2^53 is a double in js, so it prints as that double does
    if isinstance(n, int):
        if abs(n) < 2**53:
            return str(n)
        n = float(n)
    if n != n:
        return 'NaN'
    if n in (math.inf, -math.inf):
        return 'Infinity' if n > 0 else '-Infinity'
    # -0 prints as 0
    if n == 0:
        return '0'
    sign = '-' if n < 0 else ''
    digits, point = _shortest_digits(abs(n))
    count = len(digits)
    if count <= point <= 21:
        return sign + digits + '0' * (point - count)
    if 0 < point <= 21:
        return sign + digits[:point] + '.' + digits[point:]
    if -6 < point <= 0:
        return sign + '0.' + '0' * -point + digits
    exponent = point - 1
    mantissa = digits[0] + ('.' + digits[1:] if count > 1 else '')
    return sign + mantissa + 'e' + ('+' if exponent >= 0 else '-') + str(abs(exponent))


# a positive finite float's shortest digits (no leading or trailing zeros) & where the decimal point sits after
# the first `point` of them (negative: that many zeros precede them)
def _shortest_digits(x):
    mantissa, _, exponent = repr(x).partition('e')
    whole, _, fraction = mantissa.partition('.')
    digits = whole + fraction
    point = len(whole) + (int(exponent) if exponent else 0)
    stripped = digits.lstrip('0')
    point -= len(digits) - len(stripped)
    return stripped.rstrip('0'), point


# js String(x) for the values python authoring concatenates: strings, numbers, booleans & null
def js_string(value):
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if value is None:
        return 'null'
    if isinstance(value, (int, float)):
        return js_number_text(value)
    raise TypeError(f'js_string has no rule for {type(value).__name__}')


# an object key as js stores it: always a string, numbers by their String text
def _key_text(key):
    return key if isinstance(key, str) else js_string(key)


# a canonical array index ('0', '17', never '01' or '4294967295'), which js orders before every other key
def _is_index_key(text):
    if not text.isascii() or not text.isdigit():
        return False
    return (text == '0' or text[0] != '0') and int(text) < 2**32 - 1


# Object.entries / Object.keys order: integer-like keys first in ascending numeric order, then the rest in insertion
# order; python keeps plain insertion order, so iterate any dict whose keys could be integer-like through this
# * keys come back as the dict holds them (an int key stays an int); only the order follows js
def js_entries(d):
    pairs = list(d.items())
    indexed = [(int(text), key) for key in d if _is_index_key(text := _key_text(key))]
    if not indexed:
        return pairs
    index_keys = {key for _, key in indexed}
    ordered = [(key, d[key]) for _, key in sorted(indexed, key=lambda pair: pair[0])]
    return ordered + [(key, value) for key, value in pairs if key not in index_keys]


# JSON.stringify's string escaping: python's c escaper (ensure_ascii off) writes the same text for every code point
# but lone surrogates, which _escape_surrogates fixes on the whole output once
_quote = json.encoder.encode_basestring
_SURROGATES = re.compile('[\ud800-\udfff]+')


# JSON.stringify writes a lone surrogate as a lowercase \udxxx escape and a high-low pair as the character it encodes
def _escape_surrogates(match):
    run, out, at = match.group(), [], 0
    while at < len(run):
        high, low = run[at], run[at + 1] if at + 1 < len(run) else ''
        if '\ud800' <= high <= '\udbff' and '\udc00' <= low <= '\udfff':
            out.append(chr(0x10000 + ((ord(high) - 0xd800) << 10) + (ord(low) - 0xdc00)))
            at += 2
        else:
            out.append(f'\\u{ord(high):04x}')
            at += 1
    return ''.join(out)


# the encoder behind js_dumps: chunks of the text so far, & the options that shape how a value is written
class _JsonWriter:
    def __init__(self, negative_zero, default):
        self.chunks = []
        self.emit = self.chunks.append
        self.negative_zero = negative_zero
        self.default = default

    def number(self, x):
        if x != x or x in (math.inf, -math.inf):
            return 'null'
        if x == 0 and self.negative_zero and math.copysign(1.0, x) < 0:
            return '-0'
        return js_number_text(x)

    def encode(self, x):
        kind = type(x)
        emit = self.emit
        if kind is str:
            emit(_quote(x))
        elif kind is int:
            emit(str(x) if -2**53 < x < 2**53 else self.number(x))
        elif kind is float:
            emit(self.number(x))
        elif kind is list or kind is tuple:
            self.encode_array(x)
        elif isinstance(x, dict):
            self.encode_object(x)
        elif x is None:
            emit('null')
        elif kind is bool:
            emit('true' if x else 'false')
        elif self.default is not None:
            self.encode(self.default(x))
        else:
            raise TypeError(f'js_dumps cannot write {kind.__name__}')

    def encode_array(self, array):
        emit, encode = self.emit, self.encode
        if not array:
            emit('[]')
            return
        emit('[')
        first = True
        for element in array:
            if not first:
                emit(',')
            first = False
            encode(element)
        emit(']')

    def encode_object(self, obj):
        emit, encode = self.emit, self.encode
        emit('{')
        first = True
        for key, element in js_entries(obj):
            if not first:
                emit(',')
            first = False
            emit(_quote(_key_text(key)))
            emit(':')
            encode(element)
        emit('}')


# JSON.stringify(value) text: compact separators, js number text (NaN & Infinity -> null, -0 -> 0 unless
# negative_zero keeps it as -0 for the exact snapshot), integer-like keys first, None -> null, tuples as arrays;
# default(x) stands in for any other value (bytes, functions) and returns something json-able
# * a hand-written encoder, since json.dumps prints floats & orders keys the python way; it writes a 60 MB
# composition in seconds
def js_dumps(value, *, negative_zero=False, default=None):
    writer = _JsonWriter(negative_zero, default)
    writer.encode(value)
    text = ''.join(writer.chunks)
    return _SURROGATES.sub(_escape_surrogates, text) if _SURROGATES.search(text) else text


# JSON.parse(text): json.loads keeps every value but -0, which python's int parse turns into 0
def js_loads(text):
    return json.loads(text, parse_int=lambda digits: -0.0 if digits == '-0' else int(digits))


# Math.round: the nearest integer, halves toward +infinity (-0.5 -> -0, 2.5 -> 3); an int result comes back as an
# int, a negative-zero result as -0.0
def js_round(x):
    if isinstance(x, int):
        return x
    if x != x or x in (math.inf, -math.inf):
        return x
    rounded = math.floor(x)
    if x - rounded >= 0.5:
        rounded += 1
    if rounded == 0 and (x < 0 or math.copysign(1.0, x) < 0):
        return -0.0
    return rounded


# the % operator: the remainder takes the dividend's sign (-7 % 3 -> -1, -4 % 2 -> -0), floats included; x % 0 is NaN
def js_mod(a, b):
    if type(a) is int and type(b) is int:
        if b == 0:
            return math.nan
        remainder = abs(a) % abs(b)
        if a < 0:
            return -remainder if remainder else -0.0
        return remainder
    if b == 0 or a != a or b != b or a in (math.inf, -math.inf):
        return math.nan
    if b in (math.inf, -math.inf):
        return a
    return math.fmod(a, b)


# ToInt32: truncate toward zero, wrap mod 2^32 into the signed range; NaN & infinities become 0
def int32(x):
    value = uint32(x)
    return value - 2**32 if value >= 2**31 else value


# ToUint32: truncate toward zero & wrap mod 2^32 into 0..2^32-1
def uint32(x):
    if isinstance(x, float) and (x != x or x in (math.inf, -math.inf)):
        return 0
    return math.trunc(x) % 2**32


# a >> b: the shift count is its low 5 bits & the result an int32
def js_shr(a, b):
    return int32(a) >> (uint32(b) & 31)


# a & b on the operands' int32 values
def js_and(a, b):
    return int32(a) & int32(b)


# a value's identity in a js Set (SameValueZero): strings & numbers by value (1 and 1.0 are one, NaN equals NaN,
# '1' and 1 differ), booleans apart from numbers (python's True == 1 would merge them), everything else by identity
def _set_key(value):
    if isinstance(value, bool):
        return ('boolean', value)
    if isinstance(value, (int, float)):
        return ('number', 'NaN' if value != value else value)
    if isinstance(value, str):
        return ('string', value)
    if value is None:
        return ('null',)
    return ('object', id(value))


# [...new Set(values)]: each value once, at its first place; a Set stores -0 as 0
def ordered_unique(values):
    seen = {}
    for value in values:
        if isinstance(value, float) and value == 0:
            value = 0.0
        seen.setdefault(_set_key(value), value)
    return list(seen.values())


# js truthiness: None, False, 0, -0, NaN & '' are falsy; every list & dict (even empty) is truthy
# * never bool() a dsl block: a Block refuses bool, so this checks dicts before anything that would call it
def js_truthy(value):
    if value is None or value is False:
        return False
    if value is True or isinstance(value, (dict, list, tuple)):
        return True
    if isinstance(value, str):
        return value != ''
    if isinstance(value, (int, float)):
        return value == value and value != 0
    return True


# [values].flat(Infinity).filter(Boolean): lists & tuples flatten at any depth, dicts are values, falsy values drop
def flatten_truthy(values):
    flat = []

    def walk(value):
        if isinstance(value, (list, tuple)):
            for element in value:
                walk(element)
        elif js_truthy(value):
            flat.append(value)

    walk(values)
    return flat


# node's path.join: join the non-empty parts w/ '/', then normalise ('.' for nothing; a trailing slash stays)
def node_path_join(*parts):
    joined = '/'.join(part for part in parts if part)
    if not joined:
        return '.'
    normal = posixpath.normpath(joined)
    # posix keeps exactly two leading slashes, node collapses them
    if normal.startswith('//'):
        normal = normal[1:]
    if joined.endswith('/') and normal != '/':
        normal += '/'
    return normal


# node's path.resolve(root, name): the joined path made absolute from the working directory & normalised
def node_resolve(root, name):
    resolved = posixpath.normpath(posixpath.join(os.getcwd(), root, name))
    return resolved[1:] if resolved.startswith('//') else resolved


# x ?? d: the default only where the value is missing (None); never `or`, which would test a block's truth
def coalesce(value, default):
    return default if value is None else value


# a number-keyed map's entry: python keys by int, json by '1', & js reads both as one key
def keyed(mapping, key):
    return mapping[key] if key in mapping else mapping.get(js_string(key))

