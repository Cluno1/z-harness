/** Content versions and serialized writes for files changed through the executor. */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { ExecutorError } from './errors.ts'

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

/**
 * Compute a file's version from all of its bytes.
 * @param path - absolute file path.
 * @returns the version, or undefined when the file does not exist.
 */
export async function fileVersion(path: string): Promise<string | undefined> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
  return `sha256:${hash.digest('hex')}`
}

/** Resolve links so that every spelling of one file shares a lock; missing components stay as written. */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (error) {
    if (!isMissing(error)) throw error
    const parent = dirname(path)
    return parent === path ? path : join(await canonicalPath(parent), basename(path))
  }
}

async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

/** Runs file tools with a version check; it keeps no record of who read what. */
export class VersionedFiles {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Require an absolute path, because a caller's directory means nothing on this machine.
   * @param value - the caller's `file_path`.
   * @returns the normalized absolute path.
   */
  static path(value: unknown): string {
    if (typeof value !== 'string' || !isAbsolute(value)) {
      throw new ExecutorError('INVALID_INPUT', 'file_path must be an absolute path')
    }
    return resolve(value)
  }

  /**
   * Read a file and return the version its content belongs to.
   * @param path - absolute file path.
   * @param read - performs the read.
   * @returns the read's result and the file version, absent when the file does not exist.
   */
  async read<T>(path: string, read: () => Promise<T>): Promise<{ result: T; version: string | undefined }> {
    // A version must describe the returned content, so a change during the read repeats it.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await fileVersion(path)
      const result = await read()
      if (before === await fileVersion(path)) return { result, version: before }
    }
    throw new ExecutorError('VERSION_CONFLICT', `${path} kept changing while it was read; try again`)
  }

  /**
   * Change a file only when the caller's version is current.
   * @param path - absolute file path.
   * @param version - version the caller read; undefined to create a new file.
   * @param write - performs the change.
   * @returns the write's result and the file version after it.
   */
  async write<T>(path: string, version: string | undefined, write: () => Promise<T>): Promise<{ result: T; version: string | undefined }> {
    return this.exclusive(await canonicalPath(path), async () => {
      const exists = await entryExists(path)
      if (exists && version === undefined) {
        throw new ExecutorError('VERSION_REQUIRED', `${path} already exists; read it and pass its version`)
      }
      if (version !== undefined && (!exists || await fileVersion(path) !== version)) {
        throw new ExecutorError('VERSION_CONFLICT', `${path} changed after it was read; read it again before changing it`)
      }
      const result = await write()
      return { result, version: await fileVersion(path) }
    })
  }

  private async exclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const current = previous.then(run)
    const tail = current.then(() => {}, () => {})
    this.tails.set(key, tail)
    try {
      return await current
    } finally {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }
}
