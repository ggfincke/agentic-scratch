// scripts/python/catalog.ts
// generate the python catalog json & workspace typeddicts from the built ir package

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as prettier from 'prettier'
import ts from 'typescript'
import {
  STANDARD_AUTHORING_CATALOG_EVIDENCE_V2,
  STANDARD_AUTHORING_DESCRIPTORS_V2,
  STANDARD_AUTHORING_EXCLUSIONS_V2,
  STANDARD_CONNECTION_POLICY_V2,
  STANDARD_PROCEDURE_OPCODES_V2,
  STANDARD_PUBLIC_CORE_OPCODES_V2,
  STANDARD_PUBLIC_EXTENSION_OPCODES_V2,
  TURBOWARP_EXTENSION_PROFILE_V1,
  assertStandardAuthoringAuthorityV2,
  assertTurboWarpExtensionProfileV1,
} from '@scratch-agent/ir/edit'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const PACKAGE = resolve(ROOT, 'python/scratch_agent')
const CATALOG_PATH = resolve(PACKAGE, '_catalog.json')
const TYPES_PATH = resolve(PACKAGE, '_types.py')
const DIST = resolve(ROOT, 'packages/ir/dist')

// the authored-source surface; build plans & compile inputs stay TS-only
const TYPE_ROOTS: readonly (readonly [string, readonly string[]])[] = [
  [
    'authoring/workspace-types.d.ts',
    [
      'ScratchWorkspaceManifestV2',
      'WorkspaceScriptFileV2',
      'WorkspaceProcedureFileV2',
    ],
  ],
  ['authoring/workspace-editor.d.ts', ['WorkspaceEditorSourceV2']],
  ['edit/standard-authoring/catalog.d.ts', ['StandardAuthoringDescriptorV2']],
]

const PY_KEYWORDS = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
])

function sortKeys(value: unknown): unknown
{
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])])
  )
}

// * python re-derives this digest w/ json.dumps(sort_keys, compact separators, ensure_ascii=False)
function contentSha256(value: unknown): string
{
  return createHash('sha256')
    .update(JSON.stringify(sortKeys(value)))
    .digest('hex')
}

function pascal(text: string): string
{
  return text
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('')
}

class PythonTypeEmitter
{
  readonly definitions: string[] = []
  private readonly names = new Map<ts.Type, string>()
  private readonly taken = new Set<string>()
  private readonly anonymous = new Map<string, string>()

  constructor(private readonly checker: ts.TypeChecker)
  {}

  private fail(type: ts.Type, hint: string): never
  {
    throw new Error(
      `unsupported TS shape ${this.checker.typeToString(type)} at ${hint}`
    )
  }

  private isLibrary(symbol: ts.Symbol | undefined): boolean
  {
    return (symbol?.declarations ?? []).some((node) =>
      /[\\/]typescript[\\/]lib[\\/]/.test(node.getSourceFile().fileName)
    )
  }

  private declaredName(type: ts.Type): string | null
  {
    if (
      type.aliasSymbol !== undefined &&
      !type.aliasTypeArguments?.length &&
      !this.isLibrary(type.aliasSymbol)
    )
      return type.aliasSymbol.name
    const symbol = type.getSymbol()
    if (
      symbol !== undefined &&
      symbol.flags & ts.SymbolFlags.Interface &&
      !this.isLibrary(symbol)
    )
      return symbol.name
    return null
  }

  private claim(name: string): string
  {
    let result = name
    for (let i = 2; this.taken.has(result); i++) result = `${name}${i}`
    this.taken.add(result)
    return result
  }

  // single string-literal properties name a union member, e.g. WorkspaceAssetV2Costume
  private memberSuffix(type: ts.Type, index: number): string
  {
    const parts = this.checker.getPropertiesOfType(type).flatMap((symbol) =>
    {
      const value = this.checker.getTypeOfSymbol(symbol)
      return value.isStringLiteral() ? [pascal(value.value)] : []
    })
    return parts.length > 0 ? parts.join('') : `Option${index + 1}`
  }

  private literal(type: ts.Type): string | null
  {
    if (type.isStringLiteral()) return JSON.stringify(type.value)
    if (type.isNumberLiteral()) return String(type.value)
    if (type.flags & ts.TypeFlags.BooleanLiteral)
      return this.checker.typeToString(type) === 'true' ? 'True' : 'False'
    return null
  }

  private union(members: readonly ts.Type[], hint: string): string
  {
    const literals = members.flatMap((member) =>
    {
      const value = this.literal(member)
      return value === null ? [] : [value]
    })
    const parts: string[] = []
    const bool = literals.includes('True') && literals.includes('False')
    const kept = literals.filter(
      (value) => !bool || (value !== 'True' && value !== 'False')
    )
    // sorted so the output never depends on the checker's type-id order
    kept.sort((a, b) =>
      /^-?[\d.]+$/.test(a) && /^-?[\d.]+$/.test(b)
        ? Number(a) - Number(b)
        : a < b
          ? -1
          : a > b
            ? 1
            : 0
    )
    if (kept.length > 0) parts.push(`Literal[${kept.join(', ')}]`)
    if (bool) parts.push('bool')
    members
      .filter((member) => this.literal(member) === null)
      .forEach((member, i) =>
        parts.push(this.type(member, `${hint}${this.memberSuffix(member, i)}`))
      )
    return parts.join(' | ')
  }

  private object(type: ts.Type, hint: string): string
  {
    const known = this.names.get(type)
    if (known !== undefined) return known
    const properties = this.checker.getPropertiesOfType(type)
    const index = this.checker.getIndexInfosOfType(type)
    if (properties.length === 0 && index.length === 1)
    {
      if (index[0]!.keyType.flags & ts.TypeFlags.String)
        return `dict[str, ${this.type(index[0]!.type, `${hint}Value`)}]`
      this.fail(type, hint)
    }
    if (properties.length === 0 || index.length > 0) this.fail(type, hint)
    const declared = this.declaredName(type)
    // declared names register first so recursive references resolve to them
    if (declared !== null) this.names.set(type, this.claim(declared))
    const base = declared ?? hint
    const rows = properties.map((symbol) => ({
      key: symbol.name,
      optional: (symbol.flags & ts.SymbolFlags.Optional) !== 0,
      value: this.type(
        this.checker.getTypeOfSymbol(symbol),
        `${base}${pascal(symbol.name)}`
      ),
    }))
    const wrap = (row: (typeof rows)[number], value: string) =>
      row.optional ? `NotRequired[${value}]` : value
    // keyword keys like paletteMap's `from` need the functional form w/ quoted forward refs
    const functional = rows.some(
      (row) => PY_KEYWORDS.has(row.key) || !/^\w+$/.test(row.key)
    )
    const body = rows
      .map((row) =>
        functional
          ? `    ${JSON.stringify(row.key)}: ${wrap(row, JSON.stringify(row.value))},`
          : `    ${row.key}: ${wrap(row, row.value)}`
      )
      .join('\n')
    // identical anonymous shapes, e.g. every `existing` binding, share one TypedDict
    const shared = declared === null ? this.anonymous.get(body) : undefined
    if (shared !== undefined)
    {
      this.names.set(type, shared)
      return shared
    }
    const name = this.names.get(type) ?? this.claim(hint)
    this.names.set(type, name)
    if (declared === null) this.anonymous.set(body, name)
    this.definitions.push(
      functional
        ? `${name} = TypedDict(${JSON.stringify(name)}, {\n${body}\n})`
        : `class ${name}(TypedDict):\n${body}`
    )
    return name
  }

  type(type: ts.Type, hint: string): string
  {
    const flags = type.flags
    if (flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) return 'object'
    if (flags & ts.TypeFlags.String) return 'str'
    if (flags & ts.TypeFlags.Number) return 'float'
    if (flags & ts.TypeFlags.Boolean) return 'bool'
    if (flags & ts.TypeFlags.Null) return 'None'
    const literal = this.literal(type)
    if (literal !== null) return `Literal[${literal}]`
    if (
      type.aliasSymbol?.name === 'Readonly' &&
      this.isLibrary(type.aliasSymbol) &&
      type.aliasTypeArguments?.length === 1
    )
      return this.type(type.aliasTypeArguments[0]!, hint)
    if (this.checker.isTupleType(type))
      return `tuple[${this.checker
        .getTypeArguments(type as ts.TypeReference)
        .map((x, i) => this.type(x, `${hint}${i}`))
        .join(', ')}]`
    if (this.checker.isArrayType(type))
      return `list[${this.type(
        this.checker.getTypeArguments(type as ts.TypeReference)[0]!,
        hint
      )}]`
    if (type.isUnion())
    {
      // optional properties carry `| undefined`; NotRequired already says that
      const members = type.types.filter(
        (member) => !(member.flags & ts.TypeFlags.Undefined)
      )
      if (members.length === 1) return this.type(members[0]!, hint)
      const name = this.declaredName(type)
      if (name === null) return this.union(members, hint)
      const known = this.names.get(type)
      if (known !== undefined) return known
      this.names.set(type, this.claim(name))
      this.definitions.push(`type ${name} = ${this.union(members, name)}`)
      return name
    }
    if (flags & ts.TypeFlags.Object || type.isIntersection())
      return this.object(type, hint)
    this.fail(type, hint)
  }
}

function typeProgram(): { checker: ts.TypeChecker; program: ts.Program }
{
  const files = TYPE_ROOTS.map(([file]) => resolve(DIST, file))
  const program = ts.createProgram(files, {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
  })
  return { checker: program.getTypeChecker(), program }
}

function exportedType(
  checker: ts.TypeChecker,
  program: ts.Program,
  file: string,
  name: string
): ts.Type
{
  const source = program.getSourceFile(resolve(DIST, file))
  const module = source && checker.getSymbolAtLocation(source)
  const symbol =
    module && checker.getExportsOfModule(module).find((x) => x.name === name)
  if (symbol === undefined) throw new Error(`${file} does not export ${name}`)
  return checker.getDeclaredTypeOfSymbol(symbol)
}

// the special selector & parameter-type enums come from the same TS types the python aliases do
function literalsOf(type: ts.Type): string[]
{
  return (type.isUnion() ? type.types : [type]).flatMap((x) =>
    x.isStringLiteral() ? [x.value] : []
  )
}

function workspaceEnums(
  checker: ts.TypeChecker,
  program: ts.Program
): Record<string, unknown>
{
  const special = exportedType(
    checker,
    program,
    'edit/contracts.generated.d.ts',
    'SemanticSpecialInputV1'
  )
  const specialTokens = Object.fromEntries(
    (special.isUnion() ? special.types : [special]).map((member) =>
    {
      const prop = (key: string) =>
        literalsOf(checker.getTypeOfSymbol(member.getProperty(key)!))
      return [prop('domain')[0]!, prop('token').sort()]
    })
  )
  const signature = exportedType(
    checker,
    program,
    'edit/contracts.generated.d.ts',
    'ProcedureSignatureV1'
  )
  const parts = checker.getTypeArguments(
    checker.getTypeOfSymbol(signature.getProperty('parts')!) as ts.TypeReference
  )[0]!
  const parameterTypes = (parts.isUnion() ? parts.types : [parts])
    .flatMap((member) =>
    {
      const symbol = member.getProperty('parameterType')
      return symbol ? literalsOf(checker.getTypeOfSymbol(symbol)) : []
    })
    .sort()
  return { specialTokens, parameterTypes }
}

function pythonTypes(emitter: PythonTypeEmitter): string
{
  return [
    '# python/scratch_agent/_types.py',
    '# generated by scripts/python/catalog.ts from packages/ir dist declarations; do not edit',
    '',
    'from typing import Literal, NotRequired, TypedDict',
    '',
    ...emitter.definitions.flatMap((definition) => ['', definition, '']),
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n\n')
    .trimEnd()
    .concat('\n')
}

async function catalogJson(enums: Record<string, unknown>): Promise<string>
{
  const evidence = STANDARD_AUTHORING_CATALOG_EVIDENCE_V2
  const profile = TURBOWARP_EXTENSION_PROFILE_V1
  const body = {
    schemaVersion: 1,
    standard: {
      profileId: evidence.profileId,
      profileVersion: evidence.profileVersion,
      authority: evidence.authority,
      authoritySha256: evidence.authoritySha256,
      descriptorProfileSha256: evidence.descriptorProfileSha256,
      builderPolicySha256: evidence.builderPolicySha256,
      publicCoreOpcodes: STANDARD_PUBLIC_CORE_OPCODES_V2,
      publicExtensionOpcodes: STANDARD_PUBLIC_EXTENSION_OPCODES_V2,
      procedureOpcodes: STANDARD_PROCEDURE_OPCODES_V2,
      preservationOnlyOpcodes: STANDARD_AUTHORING_EXCLUSIONS_V2.map(
        (row) => row.opcode
      ),
      connectionPolicy: STANDARD_CONNECTION_POLICY_V2,
      descriptors: STANDARD_AUTHORING_DESCRIPTORS_V2,
    },
    extensionProfiles: {
      [profile.profileId]: {
        profileId: profile.profileId,
        schemaVersion: profile.schemaVersion,
        profileSha256: profile.profileSha256,
        extensionIds: profile.allowlist.map((entry) => entry.id),
        publicOpcodeCount: profile.publicOpcodeCount,
        descriptors: profile.descriptors,
      },
    },
    workspace: enums,
  }
  const text = JSON.stringify({ contentSha256: contentSha256(body), ...body })
  const options = await prettier.resolveConfig(CATALOG_PATH)
  return prettier.format(text, { ...options, filepath: CATALOG_PATH })
}

async function main(): Promise<void>
{
  const check = process.argv.includes('--check')
  assertStandardAuthoringAuthorityV2()
  assertTurboWarpExtensionProfileV1()
  const { checker, program } = typeProgram()
  const emitter = new PythonTypeEmitter(checker)
  for (const [file, names] of TYPE_ROOTS)
    for (const name of names)
      emitter.type(exportedType(checker, program, file, name), name)
  const outputs = [
    [CATALOG_PATH, await catalogJson(workspaceEnums(checker, program))],
    [TYPES_PATH, pythonTypes(emitter)],
  ] as const
  let stale = 0
  for (const [path, text] of outputs)
  {
    const current = await readFile(path, 'utf8').catch(() => null)
    if (current === text) continue
    if (check)
    {
      stale++
      console.error(`stale: ${path}`)
    }
    else
    {
      await writeFile(path, text)
      console.log(`wrote ${path}`)
    }
  }
  if (stale > 0) process.exit(1)
  if (check) console.log('python catalog is current')
}

await main()
