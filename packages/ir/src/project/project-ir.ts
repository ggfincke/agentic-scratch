// packages/ir/src/project/project-ir.ts
// the Scratch IR: a typed, editable view over a faithfully-carried project.json + assets
// import .sb3 -> edit -> export .sb3 w/o dropping any field (carry, never reconstruct)

import {
  normalizeAssetsByPath,
  packSb3,
  unpackSb3,
  type Asset,
  type ProjectJson,
  type SpriteTarget,
  type Target,
  type UnpackOptions,
} from '@scratch-agent/sb3'

import { TargetIR } from './target-ir.js'
import {
  collectEditUidCollisionUniverse,
  Uids,
  type UidSnapshot,
} from '../core/uid.js'

function arrayIndex(prop: string | symbol): number | undefined
{
  if (typeof prop !== 'string') return undefined
  const index = Number(prop)
  if (!Number.isInteger(index) || index < 0 || index >= 0xffff_ffff)
    return undefined
  return String(index) === prop ? index : undefined
}

// * the project IR — source of truth is `json` (the parsed project.json, mutated in place)
export class ProjectIR
{
  readonly uids: Uids
  readonly assets: Asset[]
  private readonly rawAssets: Asset[]
  private readonly assetIndex = new Map<string, number>()
  private indexedAssets = 0

  private constructor(
    readonly json: ProjectJson,
    assets: Asset[] = [],
    uids?: Uids
  )
  {
    this.uids = uids ?? new Uids(collectEditUidCollisionUniverse(json))
    this.rawAssets = assets.map((asset) => this.trackAsset(asset))
    this.assets = new Proxy(this.rawAssets, {
      // array writes (including splice, sort & push) go through defineProperty
      defineProperty: (target, prop, descriptor) =>
      {
        const index = arrayIndex(prop)
        if (index !== undefined && descriptor.value !== undefined)
          descriptor.value = this.trackAsset(descriptor.value as Asset)
        const ok = Reflect.defineProperty(target, prop, descriptor)
        if (
          target.length < this.indexedAssets ||
          (ok && index !== undefined && index < this.indexedAssets)
        )
          this.invalidateAssetIndex()
        return ok
      },
      deleteProperty: (target, prop) =>
      {
        const index = arrayIndex(prop)
        const ok = Reflect.deleteProperty(target, prop)
        if (ok && index !== undefined && index < this.indexedAssets)
          this.invalidateAssetIndex()
        return ok
      },
    })
  }

  private readonly trackedAssets = new WeakSet<Asset>()

  // own the path, share the bytes. a direct asset.path edit must invalidate
  // negative lookups too, even when the original key is never queried again
  private trackAsset(asset: Asset): Asset
  {
    if (this.trackedAssets.has(asset)) return asset
    let path = asset.path
    const invalidate = () => this.invalidateAssetIndex()
    const tracked: Asset = {
      get path()
      {
        return path
      },
      set path(value)
      {
        if (value !== path) invalidate()
        path = value
      },
      bytes: asset.bytes,
    }
    this.trackedAssets.add(tracked)
    return tracked
  }

  static fromProjectJson(json: ProjectJson, assets: Asset[] = []): ProjectIR
  {
    return new ProjectIR(json, assets)
  }

  static fromProjectJsonWithUidSnapshot(
    json: ProjectJson,
    assets: Asset[],
    snapshot: UidSnapshot
  ): ProjectIR
  {
    const allocator = Uids.fromSnapshot(snapshot)
    for (const id of collectEditUidCollisionUniverse(json))
    {
      if (!allocator.has(id))
        throw new Error(`current project ID is absent from UID snapshot: ${id}`)
    }
    return new ProjectIR(json, assets, allocator)
  }

  static async fromSb3(
    bytes: Uint8Array,
    options: UnpackOptions = {}
  ): Promise<ProjectIR>
  {
    const { projectJsonText, assets } = await unpackSb3(bytes, options)
    return new ProjectIR(JSON.parse(projectJsonText) as ProjectJson, assets)
  }

  // ! returns the live source-of-truth object, not a clone; mutating it mutates the IR
  toProjectJson(): ProjectJson
  {
    return this.json
  }

  toProjectJsonText(): string
  {
    return JSON.stringify(this.json)
  }

  toSb3(): Promise<Uint8Array>
  {
    return packSb3(this.toProjectJsonText(), this.rawAssets)
  }

  private wrap(target: Target): TargetIR
  {
    return new TargetIR(target, this.uids, (asset) => this.addAsset(asset))
  }

  get targets(): TargetIR[]
  {
    return this.json.targets.map((target) => this.wrap(target))
  }

  get stage(): TargetIR | undefined
  {
    const target = this.json.targets.find((t) => t.isStage)
    return target ? this.wrap(target) : undefined
  }

  sprites(): TargetIR[]
  {
    return this.json.targets
      .filter((t) => !t.isStage)
      .map((target) => this.wrap(target))
  }

  target(name: string): TargetIR | undefined
  {
    const target = this.json.targets.find((t) => t.name === name)
    return target ? this.wrap(target) : undefined
  }

  addAsset(asset: Asset): void
  {
    const current = this.assetAt(asset.path)
    if (current)
    {
      normalizeAssetsByPath([current, asset])
      return
    }
    const position = this.rawAssets.length
    this.rawAssets.push(this.trackAsset(asset))
    this.assetIndex.set(asset.path, position)
    this.indexedAssets = this.rawAssets.length
  }

  private invalidateAssetIndex(): void
  {
    this.assetIndex.clear()
    this.indexedAssets = 0
  }

  // first asset at a path via an index invalidated on indexed-range edits, while appends catch up in O(1)
  private assetAt(path: string): Asset | undefined
  {
    const hit = this.assetIndex.get(path)
    if (hit !== undefined && this.rawAssets[hit]?.path !== path)
      this.invalidateAssetIndex()
    for (; this.indexedAssets < this.rawAssets.length; this.indexedAssets++)
    {
      const entry = this.rawAssets[this.indexedAssets]
      if (entry !== undefined && !this.assetIndex.has(entry.path))
        this.assetIndex.set(entry.path, this.indexedAssets)
    }
    const position = this.assetIndex.get(path)
    return position === undefined ? undefined : this.rawAssets[position]
  }

  // append a new sprite (minimal valid target) & return its editing view
  addSprite(name: string, init: Partial<SpriteTarget> = {}): TargetIR
  {
    const sprite: SpriteTarget = {
      variables: {},
      lists: {},
      broadcasts: {},
      blocks: {},
      comments: {},
      currentCostume: 0,
      costumes: [],
      sounds: [],
      volume: 100,
      layerOrder: this.json.targets.length,
      visible: true,
      x: 0,
      y: 0,
      size: 100,
      direction: 90,
      draggable: false,
      rotationStyle: 'all around',
      ...init,
      // forced last so init can't break the sprite invariant (e.g. isStage:true)
      isStage: false,
      name,
    }
    this.json.targets.push(sprite)
    return this.wrap(sprite)
  }
}
