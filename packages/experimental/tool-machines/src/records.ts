/** Hub-side records of remote work, written before the work is sent. */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** One command, or one wait for a machine, that has not finished. */
export interface WorkRecord {
  /** Also the executor's job id, which makes sending twice safe. */
  readonly id: string
  readonly kind: 'command' | 'wait'
  readonly session: string
  readonly machine: string
  readonly command: string
  readonly workdir: string
  readonly description: string
  /** Tool that runs the command; absent for bash. */
  readonly shell?: 'pwsh'
  /** The command runs in a terminal and takes input. */
  readonly tty?: true
  /** The id the model knows; replaced each time the hub attaches again. */
  jobId: string
  /** The executor confirmed that it has the command. */
  sent: boolean
  /** The user or the model stopped it, and the executor has not confirmed yet. */
  stopping: boolean
}

/** One check of a machine on behalf of a record. */
export interface Contact {
  readonly at: string
  readonly ok: boolean
  readonly result: string
}

const DAY_MS = 86_400_000

/** Unfinished work, and the history of checks, under one directory. */
export class WorkRecords {
  /**
   * @param root - directory owned by the hub.
   * @param keepDays - how long the check history of finished work is kept.
   */
  constructor(private readonly root: string, keepDays: number) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(root)) {
      if (!name.endsWith('.checks.jsonl')) continue
      const path = join(root, name)
      if (Date.now() - statSync(path).mtimeMs > keepDays * DAY_MS) rmSync(path, { force: true })
    }
  }

  /**
   * Store a record durably. Synchronous, so no work is sent before it is recorded.
   * @param record - the current state.
   */
  save(record: WorkRecord): void {
    const path = this.path(record.id)
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600, flush: true })
    renameSync(`${path}.tmp`, path)
  }

  /**
   * List unfinished work.
   * @returns every stored record.
   */
  list(): WorkRecord[] {
    return readdirSync(this.root).filter(name => name.endsWith('.json'))
      .map(name => JSON.parse(readFileSync(join(this.root, name), 'utf8')) as WorkRecord)
  }

  /**
   * Forget finished work; its check history stays.
   * @param id - record id.
   */
  finish(id: string): void {
    rmSync(this.path(id), { force: true })
  }

  /**
   * Add one check to the history.
   * @param id - record id.
   * @param contact - when the machine was asked and what came back.
   */
  contact(id: string, contact: Contact): void {
    appendFileSync(join(this.root, `${id}.checks.jsonl`), `${JSON.stringify(contact)}\n`, { mode: 0o600 })
  }

  private path(id: string): string {
    return join(this.root, `${id}.json`)
  }
}
