# python/scratch_agent/_ids.py
# shared logical ID validation & reversible portable path-segment encoding for workspace sources

import re

MAX_LOGICAL_ID_LENGTH = 128
_LOGICAL_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]*')
_WINDOWS_RESERVED = frozenset({
    'CON', 'PRN', 'AUX', 'NUL',
    *(f'COM{n}' for n in range(1, 10)),
    *(f'LPT{n}' for n in range(1, 10)),
})


def is_logical_id(value: object) -> bool:
    """Whether value is a valid 1-128 character workspace logical ID."""
    return isinstance(value, str) and len(value) <= MAX_LOGICAL_ID_LENGTH and _LOGICAL_ID.fullmatch(value) is not None


def encode_id_segment(logical_id: str) -> str:
    """Encode a logical ID into a portable, reversible path segment without altering ordinary names.

    Logical IDs use [A-Za-z0-9._:-] and start with [A-Za-z0-9], so ~ and + are disjoint escape markers.
    """
    if not is_logical_id(logical_id):
        raise ValueError(f'logical id {logical_id!r} cannot be encoded as a workspace path segment')
    encoded = logical_id.replace(':', '~')
    if encoded.endswith('.'):
        encoded = encoded[:-1] + '+'
    if logical_id.split('.', 1)[0].upper() in _WINDOWS_RESERVED:
        encoded = '~' + encoded
    return encoded


def decode_id_segment(segment: str) -> str:
    """Decode a path segment produced by encode_id_segment back to its exact logical ID."""
    if not isinstance(segment, str) or not segment:
        raise ValueError(f'encoded path segment {segment!r} must be a nonempty string')
    raw = segment[1:] if segment.startswith('~') else segment
    if raw.endswith('+'):
        raw = raw[:-1] + '.'
    decoded = raw.replace('~', ':')
    if not is_logical_id(decoded) or encode_id_segment(decoded) != segment:
        raise ValueError(f'path segment {segment!r} is not a canonical encoded logical ID')
    return decoded
