# python/scratch_agent/composition.py
# compose several modules' definition trees into one project: walkers, references, namespaces, ordering & conflicts

import hashlib
import os
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TypedDict

# a definition tree is the workspace json a target's declarations, scripts & procedures hold (dicts, lists & scalars)
type Tree = Any
type Node = dict[str, Any]
# a reference's path into a root: dict keys & list indexes, in order
type RefPath = Sequence[str | int]

# the one key a reference stand-in holds, so a plan points into its modules' own objects instead of copying them
REF_KEY = '$ref'


class CompositionError(ValueError):
    """A composition that cannot be made: a conflict, an unresolved reference or a changed module file."""


def iter_nodes(tree: Tree, *, into_entities: bool = True) -> Iterator[Node]:
    """Yield every object of a definition tree in pre-order: a node before its values, values in key order.

    A caller may change a node it was just given; its values are read after that. With into_entities off, an entity
    value ({valueKind: 'entity'}) is yielded but its own value is not walked.
    """
    stack = [tree]
    while stack:
        node = stack.pop()
        if isinstance(node, list):
            stack.extend(reversed(node))
        elif isinstance(node, dict):
            yield node
            if into_entities or node.get('valueKind') != 'entity':
                stack.extend(reversed(list(node.values())))


def blocks_with(tree: Tree, opcodes: Iterable[str]) -> list[Node]:
    """Every block of a tree whose opcode is one of opcodes, in tree order."""
    wanted = set(opcodes)
    return [node for node in iter_nodes(tree) if node.get('opcode') in wanted]


def called_procedures(tree: Tree) -> set[str]:
    return {node['procedureId'] for node in iter_nodes(tree) if node.get('nodeKind') == 'procedureCall'}


def references(tree: Tree) -> tuple[set[str], set[str]]:
    """The procedure ids a tree calls & the declaration ids (variables, lists, messages) it names."""
    calls, declarations = set(), set()
    for node in iter_nodes(tree, into_entities=False):
        if node.get('nodeKind') == 'procedureCall' and isinstance(node.get('procedureId'), str):
            calls.add(node['procedureId'])
        elif node.get('valueKind') == 'entity':
            entity = node.get('value')
            if isinstance(entity, dict) and entity.get('entityKind') == 'declaration' and isinstance(entity.get('id'), str):
                declarations.add(entity['id'])
    return calls, declarations


def field_declarations(tree: Tree, opcodes: Iterable[str], field: str) -> set[str]:
    """The declaration ids the named field of each block w/ one of opcodes holds (the list a list write changes)."""
    ids = set()
    for node in blocks_with(tree, opcodes):
        for entry in node.get('fields') or []:
            value = entry.get('value')
            entity = value.get('value') if isinstance(value, dict) else None
            if entry.get('name') == field and isinstance(entity, dict) and entity.get('entityKind') == 'declaration':
                ids.add(entity['id'])
    return ids


def rewrite_references(tree: Tree, *, declarations: Mapping[str, str] | None = None,
                       procedures: Mapping[str, str] | None = None) -> Tree:
    """Rewrite a tree in place: declaration references through declarations & procedure calls through procedures.

    The two maps are separate keyspaces, so a declaration id can never retarget a call (or the reverse).
    """
    declarations, procedures = declarations or {}, procedures or {}
    for node in iter_nodes(tree):
        if node.get('entityKind') == 'declaration' and isinstance(node.get('id'), str) and node['id'] in declarations:
            node['id'] = declarations[node['id']]
        if node.get('nodeKind') == 'procedureCall' and node['procedureId'] in procedures:
            node['procedureId'] = procedures[node['procedureId']]
    return tree


@dataclass(frozen=True)
class Namespace:
    """One module's namespace: an id is '<prefix>:<id>' & a display name '<label> <name>'.

    Ids come from the module's prefix & the original id, never from its position, so appending a module never
    changes an earlier module's ids.
    """
    prefix: str
    label: str

    def __post_init__(self):
        if not self.prefix or ':' in self.prefix:
            raise CompositionError(f'A namespace prefix must be nonempty w/o a colon, not {self.prefix!r}')

    def id(self, original: str) -> str:
        return self.prefix + ':' + original

    def name(self, original: str) -> str:
        return self.label + ' ' + original

    def owns(self, id: str) -> bool:
        return id.startswith(self.prefix + ':')


def check_unique(entries: Iterable[tuple[str, str]], what: str) -> dict[str, str]:
    """Each key's one owner, from (key, owner) pairs; a second owner of a key is a conflict named by both owners."""
    owners = {}
    for key, owner in entries:
        if key in owners:
            raise CompositionError(f'Duplicate {what} {key} from {owner} (first from {owners[key]})')
        owners[key] = owner
    return owners


def union_declarations(groups: Sequence[Sequence[Node]],
                       names: Sequence[str]) -> tuple[dict[str, Node], dict[str, list[int]]]:
    """The union of several modules' declarations by id, each at its first place w/ its first declaration.

    Returns that union & each id's declaring modules (indexes into groups). Modules naming one id must agree on its
    kind & name; names labels the modules in the conflict raised otherwise.
    """
    union, declarers = {}, {}
    for k, group in enumerate(groups):
        for declaration in group:
            id = declaration['id']
            first = union.get(id)
            if first is None:
                union[id], declarers[id] = declaration, [k]
            elif first.get('kind') != declaration.get('kind') or first.get('name') != declaration.get('name'):
                raise CompositionError(f'{names[declarers[id][0]]} & {names[k]} declare {id} differently')
            else:
                declarers[id].append(k)
    return union, declarers


def union_records(groups: Iterable[Iterable[Node]], key: str,
                  encode: Callable[[Any], str]) -> tuple[dict[str, Node], list[str]]:
    """Several modules' records (costumes, sounds) by key, each at its first place, & the keys whose records differ.

    Records of one key are alike when encode writes them alike (pass the encoder the archive is written with).
    """
    union, texts, conflicts = {}, {}, []
    for group in groups:
        for record in group:
            name, text = record[key], encode(record)
            if name not in union:
                union[name], texts[name] = record, text
            elif texts[name] != text and name not in conflicts:
                conflicts.append(name)
    return union, conflicts


def interleave(orders: Sequence[Sequence[str]], shared: Iterable[str]) -> list[tuple[int | None, str]]:
    """One order from several modules' orders, each module's own names kept in place around the shared ones.

    A slot is (k, name) for module k's own name or (None, name) for a shared one, which every module must order alike;
    between two shared names come each module's own names, module by module.
    """
    shared = set(shared)
    anchors = [[name for name in order if name in shared] for order in orders]
    if any(module_anchors != anchors[0] for module_anchors in anchors):
        raise CompositionError('The modules order their shared names differently')
    slots, queues = [], [deque(order) for order in orders]
    for anchor in [*(anchors[0] if anchors else []), None]:
        for k, queue in enumerate(queues):
            while queue and queue[0] != anchor:
                slots.append((k, queue.popleft()))
        if anchor is None:
            break
        slots.append((None, anchor))
        for queue in queues:
            queue.popleft()
    return slots


@dataclass(frozen=True)
class Unit:
    """One script or procedure of a target, w/ the module part that emitted it (for messages)."""
    owner: str
    id: str
    tree: Tree


@dataclass(frozen=True)
class Unresolved:
    unit: Unit
    # 'call' (a procedure id) or 'name' (a variable, list or message id)
    kind: str
    ref: str


def unresolved(units: Iterable[Unit], defined: set[str], declared: set[str]) -> list[Unresolved]:
    """Every call a target's units make that it does not define & every declaration they name that it does not declare."""
    problems = []
    for unit in units:
        calls, declarations = references(unit.tree)
        problems += [Unresolved(unit, 'call', id) for id in sorted(calls - defined)]
        problems += [Unresolved(unit, 'name', id) for id in sorted(declarations - declared)]
    return problems


def ref(*path: str | int) -> dict[str, list[str | int]]:
    """A stand-in for the object at path in a plan's root, which resolve_refs swaps back."""
    return {REF_KEY: list(path)}


def _is_ref(value: Any) -> bool:
    return isinstance(value, dict) and len(value) == 1 and REF_KEY in value


def resolve_refs(plan: Tree, root: Any) -> Tree:
    """A plan w/ every ref stand-in swapped for the object it points at in root (that same object, never a copy)."""
    if _is_ref(plan):
        target = root
        for step in plan[REF_KEY]:
            try:
                target = target[step]
            except (KeyError, IndexError, TypeError) as error:
                raise CompositionError(f'Unresolved plan reference {plan[REF_KEY]!r}') from error
        return target
    if isinstance(plan, list):
        return [resolve_refs(element, root) for element in plan]
    if isinstance(plan, dict):
        return {key: resolve_refs(element, root) for key, element in plan.items()}
    return plan


class ModuleRef(TypedDict):
    # relative to the folder of the file that holds the ref (or absolute)
    path: str
    sha256: str


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


class ModuleStore:
    """Content-addressed module files in one folder: each value written once, as <sha256>.json, & read back checked.

    dumps & loads are the json codec both sides of a transfer agree on (the encoder must write what the reader's own
    JSON.stringify would, when a JavaScript process reads or writes the same files).
    """

    def __init__(self, folder: Path, base: Path, dumps: Callable[[Any], str], loads: Callable[[str], Any]):
        self.folder, self.base, self.dumps, self.loads = Path(folder), Path(base), dumps, loads
        self._texts: dict[str, str] = {}

    def write(self, value: Any) -> ModuleRef:
        text = self.dumps(value)
        sha = sha256_text(text)
        path = self.folder / (sha + '.json')
        if sha not in self._texts:
            self.folder.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding='utf-8')
            self._texts[sha] = text
        return {'path': os.path.relpath(path, self.base), 'sha256': sha}

    def text(self, entry: ModuleRef, *, keep: bool = True) -> str:
        """A module file's text, checked against its sha; keep holds it for later reads of the same sha."""
        if entry['sha256'] in self._texts:
            return self._texts[entry['sha256']]
        text = (self.base / entry['path']).read_bytes().decode('utf-8')
        if sha256_text(text) != entry['sha256']:
            raise CompositionError(f'Module file {entry["path"]} changed since it was referenced')
        if keep:
            self._texts[entry['sha256']] = text
        return text

    def read(self, entry: ModuleRef, *, keep: bool = True) -> Any:
        """A module file's value, parsed fresh on every read so no two readers share its objects."""
        return self.loads(self.text(entry, keep=keep))
