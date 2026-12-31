/** Durable command records: every fact a caller can ask for lives on disk. */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ExecutorError } from './errors.ts'
import { killTree, pipeExists, replaceFile, restrict, WINDOWS } from './platform.ts'
import { runnerSource } from './runner.ts'
import { askTerminal } from './terminal.ts'
import type { TerminalAddress, TerminalInput, TerminalReply, TerminalScreen } from './terminal.ts'

const run = promisify(execFile)
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** How long a launched command may take to record its process before its outcome counts as unknown. */
const LAUNCH_GRACE_MS = 10_000
/** A terminal that printed something counts as settled after this silence. */
const QUIET_MS = 500
/** One that printed nothing since it was started or typed into gets longer, as after a password. */
const SILENT_MS = 2_000
/** How often a wait checks for a command that vanished without a recorded end. */
const VANISHED_CHECK_MS = 2_000

/** What a caller asked to run. */
export interface JobRequest {
  readonly command: string
  readonly workdir: string
  readonly description: string
  /** Present when the command runs in a terminal and accepts input. */
  readonly tty?: true
}

/**
 * `unknown` means the command's process is gone without a recorded outcome,
 * such as after a machine restart; it may have taken partial effect.
 */
export type JobStatus = 'starting' | 'running' | 'exited' | 'failed' | 'unknown'

/** One command as reported to callers. */
export interface JobView extends JobRequest {
  readonly id: string
  readonly status: JobStatus
  readonly startedAt: string
  readonly endedAt?: string
  readonly exitCode?: number | null
  readonly signal?: string | null
  readonly error?: string
  readonly killRequested: boolean
  readonly outputBytes: number
}

/** A range of a command's combined stdout and stderr. */
export interface JobOutput {
  readonly job: JobView
  readonly text: string
  readonly offset: number
  /** Pass as the next `offset`; reading an earlier offset again returns the same bytes. */
  readonly nextOffset: number
  /** The command ended and this range reaches the end of its output. */
  readonly complete: boolean
}

interface StoredRequest extends JobRequest { readonly startedAt: string }
interface StoredProcess {
  readonly runnerPid: number
  readonly commandPid: number
  readonly identity: string
  readonly terminal?: TerminalAddress
}
interface StoredExit { readonly exitCode: number | null; readonly signal: string | null; readonly error?: string; readonly endedAt: string }

/** Start `node <runner> <dir>` for a request; resolves once the runner process exists. */
export type Launch = (runner: string, dir: string, request: JobRequest) => Promise<void>

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function saveJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify(value))
    await file.sync()
  } finally {
    await file.close()
  }
  await replaceFile(temporary, path)
}

async function processesOn(device: string): Promise<number[]> {
  try {
    const { stdout } = await run('ps', ['-o', 'pid=', '-t', device.replace('/dev/', '')])
    return stdout.split('\n').map(Number).filter(pid => pid > 0)
  } catch (error) {
    // ps exits 1 when no process uses the terminal.
    if ((error as { code?: unknown }).code === 1) return []
    throw error
  }
}

/** Drop a trailing partial UTF-8 character so the next range starts on a boundary. */
function wholeCharacters(bytes: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back] as number
    if ((byte & 0xC0) === 0x80) continue
    let length = 1
    if (byte >= 0xF0) length = 4
    else if (byte >= 0xE0) length = 3
    else if (byte >= 0xC0) length = 2
    return length > back ? bytes.subarray(0, bytes.length - back) : bytes
  }
  return bytes
}

/** Commands stored under one directory; a new instance over the same directory sees all of them. */
export class JobStore {
  private readonly starting = new Map<string, Promise<void>>()

  private constructor(
    private readonly root: string,
    private readonly runner: string,
    private readonly launch: Launch,
    private readonly killGraceMs: number,
  ) {}

  /**
   * Open the store and install its runner.
   * @param root - directory owned by this executor.
   * @param launch - starts the runner command.
   * @param killGraceMs - time between SIGTERM and SIGKILL.
   * @returns the ready store.
   */
  static async open(root: string, launch: Launch, killGraceMs: number): Promise<JobStore> {
    await mkdir(join(root, 'jobs'), { recursive: true, mode: 0o700 })
    // Job records hold output and the keys to running terminals.
    if (WINDOWS) await restrict(root)
    const runner = join(root, 'runner.cjs')
    const temporary = `${runner}.${randomUUID()}.tmp`
    await writeFile(temporary, runnerSource(), { mode: 0o600 })
    await replaceFile(temporary, runner)
    return new JobStore(join(root, 'jobs'), runner, launch, killGraceMs)
  }

  /**
   * Start a command, or return the existing one when this id already ran the same request.
   * @param id - caller-chosen id, or undefined for a generated one.
   * @param request - the command.
   * @returns the job and whether this call started it.
   */
  async start(id: string | undefined, request: JobRequest): Promise<{ job: JobView; started: boolean }> {
    const jobId = id ?? randomUUID()
    const dir = this.directory(jobId)
    const info = await stat(request.workdir).catch(() => undefined)
    if (info?.isDirectory() !== true) throw new ExecutorError('INVALID_INPUT', `workdir is not a directory: ${request.workdir}`)
    const pending = this.starting.get(jobId)
    if (pending !== undefined) {
      await pending
      return this.existing(jobId, request)
    }
    const created = Promise.withResolvers<void>()
    this.starting.set(jobId, created.promise)
    try {
      try {
        await mkdir(dir, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        return await this.existing(jobId, request)
      }
      const stored: StoredRequest = { ...request, startedAt: new Date().toISOString() }
      await saveJson(join(dir, 'request.json'), stored)
      try {
        await this.launch(this.runner, dir, request)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new ExecutorError('LAUNCH_FAILED', `the command may not have started; check job ${jobId}: ${reason}`)
      }
      return { job: await this.view(jobId), started: true }
    } finally {
      this.starting.delete(jobId)
      created.resolve()
    }
  }

  /**
   * Report one command.
   * @param id - job id.
   * @returns its current state.
   */
  async view(id: string): Promise<JobView> {
    const dir = this.directory(id)
    const request = await readJson<StoredRequest>(join(dir, 'request.json'))
    if (request === undefined) throw new ExecutorError('UNKNOWN_JOB', `no job ${id} on this machine`)
    const exitPath = join(dir, 'exit.json')
    let exit = await readJson<StoredExit>(exitPath)
    let status: JobStatus
    if (exit === undefined) {
      const process = await readJson<StoredProcess>(join(dir, 'process.json'))
      if (process === undefined) {
        status = Date.now() - Date.parse(request.startedAt) < LAUNCH_GRACE_MS ? 'starting' : 'unknown'
      } else {
        status = await this.alive(process) ? 'running' : 'unknown'
      }
      // The command may have ended between the two reads.
      exit = await readJson<StoredExit>(exitPath)
    } else {
      status = 'exited'
    }
    if (exit !== undefined) status = exit.error === undefined ? 'exited' : 'failed'
    const output = await stat(join(dir, 'output.log')).catch(() => undefined)
    return {
      id, ...request, status, ...exit,
      killRequested: await readJson(join(dir, 'kill.json')) !== undefined,
      outputBytes: output?.size ?? 0,
    }
  }

  /**
   * List commands, newest first.
   * @param limit - maximum number returned.
   * @returns the newest jobs and the number stored.
   */
  async list(limit: number): Promise<{ jobs: JobView[]; total: number }> {
    const ids: { id: string; startedAt: string }[] = []
    for (const id of await readdir(this.root)) {
      const request = await readJson<StoredRequest>(join(this.root, id, 'request.json'))
      if (request !== undefined) ids.push({ id, startedAt: request.startedAt })
    }
    ids.sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    return { jobs: await Promise.all(ids.slice(0, limit).map(entry => this.view(entry.id))), total: ids.length }
  }

  /**
   * Read output from a position the caller keeps.
   * @param id - job id.
   * @param offset - byte position to read from.
   * @param limit - maximum bytes.
   * @returns the range and the job's state.
   */
  async output(id: string, offset: number, limit: number): Promise<JobOutput> {
    // State first: output written before the recorded end is then always included.
    const job = await this.view(id)
    const ended = job.status !== 'starting' && job.status !== 'running'
    let bytes: Buffer = Buffer.alloc(0)
    let size = 0
    try {
      const file = await open(join(this.directory(id), 'output.log'), 'r')
      try {
        size = (await file.stat()).size
        const buffer = Buffer.alloc(Math.max(0, Math.min(limit, size - offset)))
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
        bytes = buffer.subarray(0, bytesRead)
      } finally {
        await file.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (offset > size) throw new ExecutorError('INVALID_INPUT', `offset ${offset} is past the end of the output (${size} bytes)`)
    if (!ended || offset + bytes.length < size) {
      const whole = wholeCharacters(bytes)
      // A limit smaller than one character must still make progress.
      if (whole.length > 0 || !ended) bytes = whole
    }
    const nextOffset = offset + bytes.length
    return { job, text: bytes.toString('utf8'), offset, nextOffset, complete: ended && nextOffset === size }
  }

  /**
   * Wait until a command ended or, for one in a terminal, until its screen stopped changing.
   * @param id - job id.
   * @param limitMs - longest wait.
   * @param before - output size when the caller acted, to tell whether the program has reacted yet.
   * @returns false when the limit came first.
   */
  async settle(id: string, limitMs: number, before?: number): Promise<boolean> {
    const dir = this.directory(id)
    const { tty } = await this.view(id)
    const deadline = Date.now() + limitMs
    let checkAt = Date.now() + VANISHED_CHECK_MS
    let quietSince = Date.now()
    let size: number | undefined
    for (;;) {
      if (await stat(join(dir, 'exit.json')).catch(() => undefined) !== undefined) return true
      const now = Date.now()
      if (tty === true) {
        const current = (await stat(join(dir, 'output.log')).catch(() => undefined))?.size ?? 0
        if (current !== size) {
          size = current
          quietSince = now
        }
        if (now - quietSince >= (current === before ? SILENT_MS : QUIET_MS)) return true
      }
      if (now >= checkAt) {
        if ((await this.view(id)).status === 'unknown') return true
        checkAt = now + VANISHED_CHECK_MS
      }
      if (now >= deadline) return false
      await delay(Math.min(50, deadline - now))
    }
  }

  /**
   * Type into a command that runs in a terminal; an input id is typed once.
   * @param id - job id.
   * @param input - what to type.
   * @returns the job and whether this input had been typed before.
   */
  async input(id: string, input: TerminalInput): Promise<{ job: JobView; repeated: boolean }> {
    const { job, address } = await this.terminal(id)
    let reply: TerminalReply | undefined
    let failure: unknown
    if (address !== undefined) {
      try {
        reply = await askTerminal(address, { type: 'input', input })
      } catch (error) {
        failure = error
      }
    }
    if (reply?.conflict === true) throw new ExecutorError('INPUT_ID_CONFLICT', `input ${input.inputId} of job ${id} was already used for different input`)
    if (reply !== undefined) return { job: await this.view(id), repeated: reply.repeated === true }
    // The command may have ended because of this very input, before the answer arrived.
    const typed = (await readFile(join(this.directory(id), 'inputs.log'), 'utf8').catch(() => '')).split('\n')
    if (typed.includes(input.inputId)) return { job: await this.view(id), repeated: address === undefined }
    const current = await this.view(id)
    if (current.status !== 'running') throw new ExecutorError('JOB_NOT_RUNNING', `job ${id} no longer accepts input: ${current.status}`)
    const reason = failure instanceof Error ? failure.message : `job is ${job.status}`
    throw new ExecutorError('INPUT_UNCONFIRMED', `could not reach the terminal of job ${id}; retry with the same input_id: ${reason}`)
  }

  /**
   * Show the screen of a command that runs in a terminal; after it ended, the last screen.
   * @param id - job id.
   * @returns the job and its screen, absent when the command vanished without leaving one.
   */
  async screen(id: string): Promise<{ job: JobView; screen?: TerminalScreen }> {
    const { address } = await this.terminal(id)
    let screen: TerminalScreen | undefined
    if (address !== undefined) {
      try {
        screen = (await askTerminal(address, { type: 'screen' })).screen
      } catch (error) {
        if ((await this.view(id)).status === 'running') throw error
      }
    }
    screen ??= await readJson<TerminalScreen>(join(this.directory(id), 'screen.json'))
    return { job: await this.view(id), ...screen === undefined ? {} : { screen } }
  }

  /** The address is absent once the command no longer runs. */
  private async terminal(id: string): Promise<{ job: JobView; address?: TerminalAddress }> {
    let job = await this.view(id)
    if (job.tty !== true) throw new ExecutorError('INVALID_INPUT', `job ${id} has no terminal; start it with tty: true`)
    while (job.status === 'starting') {
      await delay(50)
      job = await this.view(id)
    }
    if (job.status !== 'running') return { job }
    const target = await readJson<StoredProcess>(join(this.directory(id), 'process.json'))
    return { job, ...target?.terminal === undefined ? {} : { address: target.terminal } }
  }

  /**
   * Stop a command and everything in its process group, or on Windows its descendants.
   * @param id - job id.
   * @returns its state after the request.
   */
  async kill(id: string): Promise<JobView> {
    const dir = this.directory(id)
    if ((await this.view(id)).status !== 'running') return this.view(id)
    const target = await readJson<StoredProcess>(join(dir, 'process.json')) as StoredProcess
    await saveJson(join(dir, 'kill.json'), { requestedAt: new Date().toISOString() })
    await this.signal(target, 'SIGTERM')
    const deadline = Date.now() + this.killGraceMs
    while (Date.now() < deadline) {
      if ((await this.view(id)).status !== 'running') return this.view(id)
      await delay(50)
    }
    if (await this.alive(target)) await this.signal(target, 'SIGKILL')
    for (let attempt = 0; attempt < 40 && (await this.view(id)).status === 'running'; attempt += 1) await delay(50)
    return this.view(id)
  }

  private async existing(id: string, request: JobRequest): Promise<{ job: JobView; started: boolean }> {
    const job = await this.view(id)
    if (job.command !== request.command || job.workdir !== request.workdir || job.tty !== request.tty) {
      throw new ExecutorError('JOB_ID_CONFLICT', `job ${id} already ran a different command`)
    }
    return { job, started: false }
  }

  private directory(id: string): string {
    if (!JOB_ID.test(id)) throw new ExecutorError('INVALID_INPUT', 'id must be 1-128 letters, digits, "-" or "_", starting with a letter or digit')
    return join(this.root, id)
  }

  /** A pid alone may have been reused, so the runner's identity must match too. */
  private async alive(target: StoredProcess): Promise<boolean> {
    if (WINDOWS) return pipeExists(target.identity)
    try {
      const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(target.runnerPid)], { env: { ...process.env, LC_ALL: 'C' } })
      return stdout.trim() === target.identity
    } catch (error) {
      // ps exits 1 when no such process exists.
      if ((error as { code?: unknown }).code === 1) return false
      throw error
    }
  }

  private async signal(target: StoredProcess, signal: NodeJS.Signals): Promise<void> {
    if (WINDOWS) {
      await killTree(target.commandPid)
      return
    }
    // An interactive shell gives each of its commands a process group; the terminal is what they share.
    const others = target.terminal?.device === undefined ? [] : await processesOn(target.terminal.device)
    for (const pid of [-target.commandPid, ...others]) {
      try {
        process.kill(pid, signal)
      } catch (error) {
        // EPERM: macOS reports it for a group that just ended, and any system for a process of another user, such as sudo.
        // Neither may stop the rest from being signalled; the job's state afterwards tells whether the command ended.
        const { code } = error as NodeJS.ErrnoException
        if (code !== 'ESRCH' && code !== 'EPERM') throw error
      }
    }
  }
}
