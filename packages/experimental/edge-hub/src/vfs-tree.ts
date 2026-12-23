/**
 * Vue-2-inspired reactive Virtual Filesystem (VFS) mount tree for the Unified Execution Layer.
 *
 * Design:
 * - Top-level skeleton (`/` -> `/sys/*` + mounted online machines `/<node>` -> named mount roots
 *   `/<node>/<alias>`) lives in memory as a lightweight VNode tree;
 * - Node join/leave/update computes minimal `VfsPatchOp[]` diffs (`add` / `remove` / `update`)
 *   and notifies matching `watch(prefix, listener)` subscribers without scanning full disks;
 * - Deep physical directories and files beneath a mount root are resolved lazily over the
 *   Network Substrate with strict `allowedRoots` boundary checks.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type {
  EdgeMountRoot,
  EdgeNodeSnapshot,
  VfsPatchOp,
  VfsTreeNode,
  VfsWatchListener,
} from './types.ts'

/** Virtual read-only system status files mounted under `/sys`. */
export const VFS_SYS_FILES = ['nodes', 'links', 'brains'] as const

/** Parsed representation of a unified virtual path. */
export type ParsedVfsPath =
  | { readonly kind: 'root'; readonly vpath: '/' }
  | { readonly kind: 'sys'; readonly vpath: '/sys' }
  | { readonly kind: 'sys-file'; readonly vpath: string; readonly name: (typeof VFS_SYS_FILES)[number] }
  | {
    readonly kind: 'machine'
    readonly vpath: string
    readonly nodeSelector: string
    readonly segments: readonly string[]
  }

/**
 * Normalize a raw path string into canonical POSIX form and reject `..` traversal attempts.
 * @param rawPath - caller-provided virtual path (accepts `/` or `\` separators).
 * @returns canonical POSIX path starting with `/`.
 */
export function normalizeVfsPath(rawPath: string): string {
  const replaced = rawPath.trim().replaceAll('\\', '/')
  if (replaced === '' || replaced === '/') return '/'
  const parts = replaced.split('/').filter(p => p !== '' && p !== '.')
  for (const part of parts) {
    if (part === '..') {
      throw new Error(`Invalid virtual path "${rawPath}": parent traversal ("..") is not permitted`)
    }
  }
  return `/${parts.join('/')}`
}

/**
 * Parse a unified virtual path into root, `/sys/*`, or machine-scoped segments.
 * @param rawPath - raw virtual path string.
 * @returns structured {@link ParsedVfsPath}.
 */
export function parseVfsPath(rawPath: string): ParsedVfsPath {
  const canonical = normalizeVfsPath(rawPath)
  if (canonical === '/') return { kind: 'root', vpath: '/' }
  const segments = canonical.slice(1).split('/')
  const first = segments[0]
  if (first === undefined) return { kind: 'root', vpath: '/' }

  if (first === 'sys') {
    if (segments.length === 1) return { kind: 'sys', vpath: '/sys' }
    const sub = segments[1]
    if (segments.length === 2 && (sub === 'nodes' || sub === 'links' || sub === 'brains')) {
      return { kind: 'sys-file', vpath: `/sys/${sub}`, name: sub }
    }
    throw new Error(`Unknown virtual /sys entry "${canonical}". Available: /sys/nodes, /sys/links, /sys/brains`)
  }

  return {
    kind: 'machine',
    vpath: canonical,
    nodeSelector: first,
    segments: segments.slice(1),
  }
}

/**
 * Derive stable, unique POSIX mount aliases from a node's `allowedRoots` list.
 * Supports plain paths (`E:\Desktop` -> `Desktop`) as well as explicit `alias=path` strings.
 * @param allowedRoots - raw allowed root strings advertised by a node.
 * @returns ordered {@link EdgeMountRoot} descriptors.
 */
export function deriveMountRoots(allowedRoots: readonly string[] = []): readonly EdgeMountRoot[] {
  const used = new Set<string>()
  const mounts: EdgeMountRoot[] = []

  for (let i = 0; i < allowedRoots.length; i++) {
    const raw = allowedRoots[i]?.trim()
    if (!raw) continue

    let explicitAlias: string | undefined
    let targetPath = raw
    // Support optional `alias=/abs/path` or `alias=E:\Desktop` notation without misreading Windows drive `E:\`.
    const eqIndex = raw.indexOf('=')
    if (eqIndex > 0) {
      explicitAlias = raw.slice(0, eqIndex).trim()
      targetPath = raw.slice(eqIndex + 1).trim()
    }

    const cleaned = targetPath.replaceAll('\\', '/').replace(/\/+$/, '')
    const base = explicitAlias || cleaned.split('/').filter(Boolean).pop() || `root${i + 1}`
    const safeBase = base.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, '_')
    let alias = safeBase
    let suffix = 2
    while (used.has(alias.toLowerCase())) {
      alias = `${safeBase}-${suffix++}`
    }
    used.add(alias.toLowerCase())
    mounts.push({ alias, path: targetPath })
  }

  return mounts
}

/**
 * Resolve machine-scoped virtual segments against a node's mounted roots.
 * When a node exposes a single mount root, callers may either include or omit its alias
 * (e.g. `/win/Desktop/a.txt` and `/win/a.txt` both resolve cleanly under `E:\Desktop`).
 * @param allowedRoots - raw allowed roots advertised by the target node.
 * @param segments - path segments after `/<node>`.
 * @returns resolved mount root and relative path inside it, or undefined when listing the node's mounts.
 */
export function resolveMountTarget(
  allowedRoots: readonly string[] = [],
  segments: readonly string[],
): { readonly mount: EdgeMountRoot; readonly relativePath: string } | undefined {
  const mounts = deriveMountRoots(allowedRoots)
  if (mounts.length === 0) return undefined
  if (segments.length === 0) return undefined

  const head = segments[0]?.toLowerCase() ?? ''
  const matched = mounts.find(m => m.alias.toLowerCase() === head)
  if (matched !== undefined) {
    return {
      mount: matched,
      relativePath: segments.slice(1).join('/') || '.',
    }
  }

  if (mounts.length === 1 && mounts[0] !== undefined) {
    return {
      mount: mounts[0],
      relativePath: segments.join('/'),
    }
  }

  return undefined
}

/**
 * Compute minimal structural diff (`add` / `remove` / `update`) between two flattened VNode maps.
 * @param prev - previous VNode map keyed by canonical `vpath`.
 * @param next - next VNode map keyed by canonical `vpath`.
 * @returns deterministic list of incremental patches.
 */
export function diffVfsMaps(
  prev: ReadonlyMap<string, VfsTreeNode>,
  next: ReadonlyMap<string, VfsTreeNode>,
): readonly VfsPatchOp[] {
  const patches: VfsPatchOp[] = []

  for (const [vpath, nextNode] of next) {
    const prevNode = prev.get(vpath)
    if (prevNode === undefined) {
      patches.push({ type: 'add', vpath, node: nextNode })
    } else if (!sameVfsNodeSignature(prevNode, nextNode)) {
      patches.push({ type: 'update', vpath, node: nextNode })
    }
  }

  for (const vpath of prev.keys()) {
    if (!next.has(vpath)) {
      patches.push({ type: 'remove', vpath })
    }
  }

  return patches.sort((a, b) => a.vpath.localeCompare(b.vpath))
}

/**
 * Reactive top-level VFS mount tree maintaining VNode snapshots, minimal diffing,
 * and path-prefix watchers.
 */
export class ReactiveVfsTree {
  private root: VfsTreeNode = buildSkeletonRoot([])
  private flat = flattenVfsTree(this.root)
  private readonly watchers = new Set<{ readonly prefix: string; readonly listener: VfsWatchListener }>()

  /** Return the current immutable VNode skeleton rooted at `/`. */
  getSnapshot(): VfsTreeNode {
    return this.root
  }

  /**
   * Reconcile the reactive skeleton against the latest node snapshots, emit minimal patches,
   * and notify watchers whose prefix matches any changed virtual path.
   * @param nodes - current hub node snapshots.
   * @returns incremental diff patches applied in this reconciliation pass.
   */
  syncNodes(nodes: readonly EdgeNodeSnapshot[]): readonly VfsPatchOp[] {
    const nextRoot = buildSkeletonRoot(nodes)
    const nextFlat = flattenVfsTree(nextRoot)
    const patches = diffVfsMaps(this.flat, nextFlat)
    this.root = nextRoot
    this.flat = nextFlat

    if (patches.length > 0) {
      for (const watcher of this.watchers) {
        const matched = patches.filter(p => matchesWatchPrefix(p.vpath, watcher.prefix))
        if (matched.length > 0) {
          watcher.listener(matched)
        }
      }
    }

    return patches
  }

  /**
   * Watch changes under a virtual path prefix (e.g. `/` for everything, `/zld-win` for one machine).
   * @param prefix - virtual path prefix to watch.
   * @param listener - callback receiving matching incremental patches.
   * @returns disposer that removes the watcher.
   */
  watch(prefix: string, listener: VfsWatchListener): () => void {
    const normalized = normalizeVfsPath(prefix)
    const entry = { prefix: normalized, listener }
    this.watchers.add(entry)
    return () => {
      this.watchers.delete(entry)
    }
  }
}

function buildSkeletonRoot(nodes: readonly EdgeNodeSnapshot[]): VfsTreeNode {
  const sysChildren: VfsTreeNode[] = VFS_SYS_FILES.map(name => ({
    vpath: `/sys/${name}`,
    name,
    kind: 'sys-file',
  }))

  const sysNode: VfsTreeNode = {
    vpath: '/sys',
    name: 'sys',
    kind: 'sys',
    children: sysChildren,
  }

  const machineNodes: VfsTreeNode[] = nodes
    .filter(n => n.online)
    .map((node): VfsTreeNode => {
      const mounts = deriveMountRoots(node.allowedRoots)
      const machinePath = `/${node.name}`
      return {
        vpath: machinePath,
        name: node.name,
        kind: 'machine',
        nodeId: node.id,
        platform: node.platform,
        online: node.online,
        children: mounts.map(m => ({
          vpath: `${machinePath}/${m.alias}`,
          name: m.alias,
          kind: 'mount',
          nodeId: node.id,
          platform: node.platform,
          online: node.online,
        })),
      }
    })

  return {
    vpath: '/',
    name: '/',
    kind: 'root',
    children: [sysNode, ...machineNodes],
  }
}

function flattenVfsTree(root: VfsTreeNode): Map<string, VfsTreeNode> {
  const map = new Map<string, VfsTreeNode>()
  const visit = (node: VfsTreeNode): void => {
    map.set(node.vpath, node)
    for (const child of node.children ?? []) {
      visit(child)
    }
  }
  visit(root)
  return map
}

function sameVfsNodeSignature(a: VfsTreeNode, b: VfsTreeNode): boolean {
  const aChildKeys = (a.children ?? []).map(c => c.vpath).join('|')
  const bChildKeys = (b.children ?? []).map(c => c.vpath).join('|')
  return a.kind === b.kind
    && a.name === b.name
    && a.nodeId === b.nodeId
    && a.platform === b.platform
    && a.online === b.online
    && aChildKeys === bChildKeys
}

function matchesWatchPrefix(vpath: string, prefix: string): boolean {
  if (prefix === '/') return true
  return vpath === prefix || vpath.startsWith(`${prefix}/`)
}
