# python/scratch_agent/__init__.py
# the python authoring surface: projects, targets & media here, sibling modules' main names loaded on first use

from importlib import import_module

from .media import Costume, CostumeSheet, Sound, pixel_art, png_bytes, tone, wav_bytes
from .project import Project, Sprite, Stage, WorkspaceError, declaration_row

# name -> owning submodule, imported on first access so one sibling's failure cannot break `import scratch_agent`
_LAZY = {
    'alias_block': 'blocks', 'note_block': 'blocks', 'BlockNote': 'blocks',
    'validate_editor_source': 'catalog',
    'variable': 'blocks', 'list_ref': 'blocks', 'message': 'blocks',
    'define': 'procedures', 'number_param': 'procedures', 'text_param': 'procedures', 'boolean_param': 'procedures',
    'AuthoringSession': 'build', 'Artifact': 'build', 'Export': 'build', 'HostLayout': 'build',
    'build_workspace': 'build', 'default_host_layout': 'build',
    # * not evaluate(): that name is its submodule's, which importing build rebinds on this package
    'Evaluation': 'evaluate',
    'Inspection': 'inspect', 'inspect_artifact': 'inspect', 'inspect_sb3': 'inspect',
    'ToolkitError': '_transport', 'TOOLKIT_ROOT': '_transport',
}

__all__ = [
    'Costume', 'CostumeSheet', 'Project', 'Sound', 'Sprite', 'Stage', 'WorkspaceError', 'declaration_row',
    'pixel_art', 'png_bytes', 'tone', 'wav_bytes', *_LAZY,
]


def __getattr__(name):
    if name not in _LAZY:
        raise AttributeError(f'module {__name__!r} has no attribute {name!r}')
    value = getattr(import_module(f'.{_LAZY[name]}', __name__), name)
    globals()[name] = value
    return value
