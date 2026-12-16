# python/scratch_agent/media.py
# costumes, sheets & sounds as workspace assets, plus stdlib png & wav writers for original art and audio

import hashlib
import io
import math
import re
import struct
import wave
import zlib
from dataclasses import dataclass, field
from pathlib import Path

# * logical ids follow the workspace manifest rule (packages/ir/src/authoring/workspace-validation.ts identity)
_ID = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]*$')
_SLUG_DROP = re.compile(r'[^A-Za-z0-9._:-]+')


def slug(text: str) -> str:
    """Turn a display name into a logical id that the workspace manifest admits."""
    value = _SLUG_DROP.sub('-', text.strip()).strip('-._:')
    if not value:
        raise ValueError(f'{text!r} has no letters or digits to form a logical id')
    return value[:128]


def check_id(value: str, what: str) -> str:
    if not isinstance(value, str) or len(value) > 128 or not _ID.match(value):
        raise ValueError(f'{what} id {value!r} must be 1-128 letters, digits, dots, colons, dashes or underscores, '
                         'starting w/ a letter or digit')
    return value


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# an 8-bit rgba png, non-interlaced, every row filter 0; the toolkit's png pipeline decodes & re-encodes it
def png_bytes(width: int, height: int, rgba: bytes) -> bytes:
    if width < 1 or height < 1 or len(rgba) != width * height * 4:
        raise ValueError(f'png_bytes needs {width}x{height}x4 rgba bytes, got {len(rgba)}')
    stride = width * 4
    raw = b''.join(b'\x00' + rgba[row * stride:(row + 1) * stride] for row in range(height))

    def chunk(kind, payload):
        return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', zlib.crc32(kind + payload))

    header = struct.pack('>IIBBBBB', width, height, 8, 6, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')


def pixel_art(rows: list[str], palette: dict[str, tuple[int, ...]], *, scale: int = 1) -> bytes:
    """Draw a png from a character grid: each character picks a palette rgb(a) color, and '.' is transparent.

    Every row must be the same width; scale repeats each pixel into a scale x scale block.
    """
    if not rows or len({len(row) for row in rows}) != 1:
        raise ValueError('pixel_art needs nonempty rows of one width')
    if scale < 1:
        raise ValueError('pixel_art scale must be at least 1')
    colors = {'.': (0, 0, 0, 0)}
    for key, color in palette.items():
        if len(key) != 1 or len(color) not in (3, 4):
            raise ValueError(f'palette entry {key!r} needs one character and an rgb or rgba tuple')
        colors[key] = tuple(color) + ((255,) if len(color) == 3 else ())
    out = bytearray()
    for row in rows:
        line = bytearray()
        for char in row:
            if char not in colors:
                raise ValueError(f'pixel_art character {char!r} has no palette color')
            line += bytes(colors[char]) * scale
        out += bytes(line) * scale
    return png_bytes(len(rows[0]) * scale, len(rows) * scale, bytes(out))


# signed 16-bit pcm wav; native pcm at its own rate & channel count needs no ffmpeg in the toolkit's audio pipeline
def wav_bytes(samples: list[int], *, rate: int = 22050, channels: int = 1) -> bytes:
    if not 8000 <= rate <= 96000 or channels not in (1, 2):
        raise ValueError('wav_bytes needs a rate from 8000 to 96000 Hz and one or two channels')
    if not samples or len(samples) % channels:
        raise ValueError('wav_bytes needs whole frames of samples')
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as out:
        out.setnchannels(channels)
        out.setsampwidth(2)
        out.setframerate(rate)
        out.writeframes(struct.pack(f'<{len(samples)}h', *(max(-32768, min(32767, int(s))) for s in samples)))
    return buffer.getvalue()


def tone(frequency: float, duration_ms: int, *, sweep_to: float | None = None, volume: float = 0.4,
         rate: int = 22050) -> bytes:
    """Synthesize a mono square-wave blip with a linear decay, optionally sweeping to a second frequency."""
    count = max(1, round(rate * duration_ms / 1000))
    end = frequency if sweep_to is None else sweep_to
    samples, phase = [], 0.0
    for index in range(count):
        progress = index / count
        phase += (frequency + (end - frequency) * progress) / rate
        level = volume * (1 - progress) * 32767
        samples.append(round(level if math.fmod(phase, 1.0) < 0.5 else -level))
    return wav_bytes(samples, rate=rate)


# a media source is a file path or in-memory bytes; bytes are written into the workspace under this name
def _source_bytes(source: Path | str | bytes) -> bytes:
    return bytes(source) if isinstance(source, (bytes, bytearray)) else Path(source).read_bytes()


@dataclass(eq=False)
class Costume:
    """One costume: a png (path or bytes) w/ an optional slice, pivot & ordered transforms.

    `ref` is the media entity a costume input takes, e.g. switch costume to `player_costume.ref`.
    """

    name: str
    source: Path | str | bytes
    id: str | None = None
    # rotation center in source pixels (top-left origin); the pipeline centers it when absent
    pivot: dict | None = None
    # {'x', 'y', 'width', 'height'} cut from the source before transforms
    slice: dict | None = None
    # crop / resizeNearest / flip / paletteMap rows (packages/sb3/src/media/asset-pipeline.ts PngTransformV2)
    transforms: list[dict] = field(default_factory=list)

    def __post_init__(self):
        self.id = check_id(self.id or slug(self.name), 'costume')

    @property
    def ref(self) -> dict:
        return {'valueKind': 'entity', 'value': {'entityKind': 'media', 'id': self.id}}

    def frames(self) -> list[tuple[str, str]]:
        return [(self.id, self.name)]

    def asset_row(self, path: str, data: bytes) -> dict:
        row = {'id': self.id, 'kind': 'costume', 'source': {'path': path, 'expectedSha256': sha256(data)}}
        if self.slice is not None:
            row['slice'] = dict(self.slice)
        if self.pivot is not None:
            row['pivot'] = dict(self.pivot)
        if self.transforms:
            row['transforms'] = [dict(transform) for transform in self.transforms]
        return row


@dataclass(eq=False)
class CostumeSheet:
    """A png sheet sliced into named costume frames, by a grid or explicit rectangles.

    Each frame becomes its own costume named by `names`, in sheet order; `ref(i)` is frame i's media entity.
    """

    name: str
    source: Path | str | bytes
    # {'kind': 'grid', 'cellWidth', 'cellHeight', 'columns', 'rows', ...} or {'kind': 'rectangles', 'rectangles'}
    slicing: dict
    names: list[str]
    id: str | None = None
    # per-frame {'pivot', 'transforms'} edits, aligned w/ names
    edits: list[dict] | None = None

    def __post_init__(self):
        self.id = check_id(self.id or slug(self.name), 'costume sheet')
        if not self.names:
            raise ValueError(f'costume sheet {self.name!r} names no frames')
        if self.edits is not None and len(self.edits) != len(self.names):
            raise ValueError(f'costume sheet {self.name!r} has {len(self.edits)} edits for {len(self.names)} frames')

    def frame_id(self, index: int) -> str:
        return check_id(f'{self.id}.{index}', 'costume frame')

    def ref(self, index: int) -> dict:
        return {'valueKind': 'entity', 'value': {'entityKind': 'media', 'id': self.frame_id(index)}}

    def frames(self) -> list[tuple[str, str]]:
        return [(self.frame_id(index), name) for index, name in enumerate(self.names)]

    def asset_row(self, path: str, data: bytes) -> dict:
        edits = self.edits or [{} for _ in self.names]
        frames = [{'id': self.frame_id(index), **dict(edit)} for index, edit in enumerate(edits)]
        return {'id': self.id, 'kind': 'costumeSheet', 'source': {'path': path, 'expectedSha256': sha256(data)},
                'slicing': dict(self.slicing), 'frames': frames}


@dataclass(eq=False)
class Sound:
    """One sound from a wav or mp3 (path or bytes); `ref` is the media entity a sound menu takes.

    Leave sample_rate & channels unset to keep a pcm wav's own; converting either needs a configured ffmpeg.
    """

    name: str
    source: Path | str | bytes
    id: str | None = None
    format: str = 'wav'
    sample_rate: int | None = None
    channels: int | None = None

    def __post_init__(self):
        self.id = check_id(self.id or slug(self.name), 'sound')
        if self.format not in ('wav', 'mp3'):
            raise ValueError(f'sound {self.name!r} format must be wav or mp3')

    @property
    def ref(self) -> dict:
        return {'valueKind': 'entity', 'value': {'entityKind': 'media', 'id': self.id}}

    def asset_row(self, path: str, data: bytes) -> dict:
        row = {'id': self.id, 'kind': 'sound', 'source': {'path': path, 'expectedSha256': sha256(data)},
               'format': self.format}
        if self.sample_rate is not None:
            row['sampleRate'] = self.sample_rate
        if self.channels is not None:
            row['channels'] = self.channels
        return row


def media_file(media: Costume | CostumeSheet | Sound) -> tuple[str, bytes]:
    """Read a media source & name its workspace file by content, so identical sources share one file."""
    data = _source_bytes(media.source)
    if isinstance(media, Sound):
        extension = media.format
    else:
        extension = 'png'
    return f'media/{sha256(data)[:16]}.{extension}', data


# the costume a sprite gets when its author binds none: an original 16x16 rounded block, since every compiled
# target must hold a costume
def default_costume() -> Costume:
    rows = ['....oooooooo....', '..oowwwwwwwwoo..', '.owwwwwwwwwwwwo.', '.owwbbwwwwbbwwo.',
            'owwwbbwwwwbbwwwo', 'owwwwwwwwwwwwwwo', 'owwwwwwwwwwwwwwo', 'owwwwwwwwwwwwwwo',
            'owwbwwwwwwwwbwwo', 'owwwbbbbbbbbwwwo', 'owwwwwwwwwwwwwwo', 'owwwwwwwwwwwwwwo',
            '.owwwwwwwwwwwwo.', '.owwwwwwwwwwwwo.', '..oowwwwwwwwoo..', '....oooooooo....']
    palette = {'o': (32, 56, 96), 'w': (120, 190, 255), 'b': (16, 24, 40)}
    return Costume('block', pixel_art(rows, palette, scale=2), id='default-block')
