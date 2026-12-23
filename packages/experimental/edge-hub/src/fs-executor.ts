/**
 * Shared local/remote filesystem executor with strict `allowedRoots` path-boundary enforcement.
 * Runs identically on Mac, Windows, and Linux nodes — locally when targeting `local`,
 * or remotely when invoked over {@link EdgePeerMesh}.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { appendFile, mkdir, open, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  EdgeDirEntry,
  EdgeListDirResult,
  EdgeNodeId,
  EdgeReadFileResult,
  EdgeWriteFileResult,
} from './types.ts'

/** Default maximum directory entries returned by `executeListDir`. */
export const DEFAULT_MAX_DIR_ENTRIES = 200

/** Default maximum bytes read from one file by `executeReadFile`. */
export const DEFAULT_MAX_READ_BYTES = 65_536

/**
 * Resolve `targetPath` and verify that its canonical realpath sits inside at least one
 * whitelisted root in `allowedRoots`. Rejects `..` traversal and symlink escapes.
 * @param targetPath - requested path (absolute or relative to the first allowed root).
 * @param allowedRoots - non-empty whitelist of directories exposed by this node.
 * @returns canonical realpath guaranteed to be inside `allowedRoots`.
 * @throws Error when `allowedRoots` is empty or `targetPath` escapes all allowed roots.
 */
export async function resolveAllowedPath(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error('This node has no allowedRoots configured for filesystem reads.')
  }

  const canonicalRoots = await Promise.all(
    allowedRoots.map(async (rawRoot) => {
      const root = stripAllowedRootAlias(rawRoot)
      try {
        return await realpath(resolve(root))
      } catch (_err: unknown) {
        // Keep resolved form when an allowed root does not exist yet so errors stay descriptive.
        return resolve(root)
      }
    }),
  )

  const primaryRoot = canonicalRoots[0]
  if (primaryRoot === undefined) {
    throw new Error('This node has no allowedRoots configured for filesystem reads.')
  }

  const trimmed = targetPath.trim()
  const candidate = trimmed === '' || trimmed === '.'
    ? primaryRoot
    : isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(primaryRoot, trimmed)

  const realTarget = await realpath(candidate)

  const permitted = canonicalRoots.some((root) => {
    const rel = relative(root, realTarget)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })

  if (!permitted) {
    throw new Error(`Access denied: "${targetPath}" is outside allowedRoots [${allowedRoots.join(', ')}]`)
  }

  return realTarget
}

function stripAllowedRootAlias(raw: string): string {
  const eqIndex = raw.indexOf('=')
  return eqIndex > 0 ? raw.slice(eqIndex + 1).trim() : raw.trim()
}

/**
 * List entries inside a whitelisted directory on the current machine.
 * @param options - owning node identity, requested path, allowed roots, and entry cap.
 * @returns structured directory listing.
 */
export async function executeListDir(options: {
  readonly nodeId: EdgeNodeId
  readonly nodeName: string
  readonly path: string
  readonly allowedRoots: readonly string[]
  readonly maxEntries?: number
}): Promise<EdgeListDirResult> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_DIR_ENTRIES
  const resolvedPath = await resolveAllowedPath(options.path, options.allowedRoots)
  const dirEntries = await readdir(resolvedPath, { withFileTypes: true })
  dirEntries.sort((a, b) => a.name.localeCompare(b.name))

  const truncated = dirEntries.length > maxEntries
  const slice = truncated ? dirEntries.slice(0, maxEntries) : dirEntries
  const entries: EdgeDirEntry[] = []

  for (const entry of slice) {
    if (entry.isDirectory()) {
      entries.push({ name: entry.name, kind: 'directory' })
    } else if (entry.isFile()) {
      let sizeBytes: number | undefined
      try {
        const st = await stat(join(resolvedPath, entry.name))
        sizeBytes = st.size
      } catch (_err: unknown) {
        // Omit size if the entry vanished concurrently between readdir and stat.
      }
      entries.push(sizeBytes === undefined
        ? { name: entry.name, kind: 'file' }
        : { name: entry.name, kind: 'file', sizeBytes })
    } else {
      entries.push({ name: entry.name, kind: 'other' })
    }
  }

  return {
    nodeId: options.nodeId,
    nodeName: options.nodeName,
    resolvedPath,
    entries,
    truncated,
  }
}

/**
 * Read a UTF-8 text file inside a whitelisted directory on the current machine.
 * @param options - owning node identity, requested path, allowed roots, and byte cap.
 * @returns structured file content result with truncation metadata.
 */
export async function executeReadFile(options: {
  readonly nodeId: EdgeNodeId
  readonly nodeName: string
  readonly path: string
  readonly allowedRoots: readonly string[]
  readonly maxBytes?: number
}): Promise<EdgeReadFileResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_READ_BYTES
  const resolvedPath = await resolveAllowedPath(options.path, options.allowedRoots)
  const info = await stat(resolvedPath)
  if (!info.isFile()) {
    throw new Error(`"${options.path}" is not a regular file`)
  }

  const bytesToRead = Math.min(info.size, maxBytes)
  const buffer = Buffer.alloc(bytesToRead)
  const handle = await open(resolvedPath, 'r')
  try {
    if (bytesToRead > 0) {
      await handle.read(buffer, 0, bytesToRead, 0)
    }
  } finally {
    await handle.close()
  }

  return {
    nodeId: options.nodeId,
    nodeName: options.nodeName,
    resolvedPath,
    content: buffer.toString('utf8'),
    totalBytes: info.size,
    truncated: info.size > maxBytes,
  }
}

/**
 * Resolve a target file path for writing (even when the file or nested subdirectories do not exist yet)
 * by canonicalizing the nearest existing ancestor and verifying containment inside `allowedRoots`.
 * @param targetPath - requested file path.
 * @param allowedRoots - non-empty whitelist of directories exposed by this node.
 * @returns canonical target file path guaranteed to stay inside `allowedRoots`.
 */
export async function resolveAllowedWritePath(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error('This node has no allowedRoots configured for filesystem writes.')
  }

  const canonicalRoots = await Promise.all(
    allowedRoots.map(async (rawRoot) => {
      const root = stripAllowedRootAlias(rawRoot)
      try {
        return await realpath(resolve(root))
      } catch (_err: unknown) {
        return resolve(root)
      }
    }),
  )

  const primaryRoot = canonicalRoots[0]
  if (primaryRoot === undefined) {
    throw new Error('This node has no allowedRoots configured for filesystem writes.')
  }

  const trimmed = targetPath.trim()
  if (trimmed === '' || trimmed === '.') {
    throw new Error('Target file path must not be empty.')
  }

  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(primaryRoot, trimmed)

  const trailingSegments: string[] = []
  let probe = candidate
  while (true) {
    try {
      const realAncestor = await realpath(probe)
      const finalPath = trailingSegments.length === 0
        ? realAncestor
        : join(realAncestor, ...trailingSegments.reverse())
      const permitted = canonicalRoots.some((root) => {
        const rel = relative(root, finalPath)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      })
      if (!permitted) {
        throw new Error(`Access denied: "${targetPath}" is outside allowedRoots [${allowedRoots.join(', ')}]`)
      }
      return finalPath
    } catch (err: unknown) {
      if (err instanceof Error && err.message.startsWith('Access denied:')) {
        throw err
      }
      const parent = dirname(probe)
      if (parent === probe) {
        throw new Error(`Access denied: "${targetPath}" has no valid ancestor inside allowedRoots`)
      }
      trailingSegments.push(basename(probe))
      probe = parent
    }
  }
}

/**
 * Write or append UTF-8 text to a whitelisted file path on the current machine.
 * @param options - owning node identity, target path, UTF-8 content, allowed roots, and append flag.
 * @returns structured write result with byte count.
 */
export async function executeWriteFile(options: {
  readonly nodeId: EdgeNodeId
  readonly nodeName: string
  readonly path: string
  readonly content: string
  readonly allowedRoots: readonly string[]
  readonly append?: boolean
}): Promise<EdgeWriteFileResult> {
  const resolvedPath = await resolveAllowedWritePath(options.path, options.allowedRoots)
  await mkdir(dirname(resolvedPath), { recursive: true })
  if (options.append) {
    await appendFile(resolvedPath, options.content, 'utf8')
  } else {
    await writeFile(resolvedPath, options.content, 'utf8')
  }
  return {
    nodeId: options.nodeId,
    nodeName: options.nodeName,
    resolvedPath,
    bytesWritten: Buffer.byteLength(options.content, 'utf8'),
  }
}
