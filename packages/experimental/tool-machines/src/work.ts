/** Follows remote work until it ends, across lost connections, offline machines and hub restarts. */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobHandle, JobId, JobOutcome } from '@deepseek-ai/dsh-jobs'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { MachineRefusedError, MachineUnreachableError } from './client.ts'
import type { Machine } from './client.ts'
import type { WorkRecord, WorkRecords } from './records.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'tool-machines': { kind: 'tool-machines' } & ContextFormed
  }
}

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    machine: 'machine'
  }
}

/** How often machines are asked, and when the user hears about it. */
export interface Timing {
  /** Longest pause between checks of a running command; checks start closer together. */
  readonly runningIntervalMs: number
  /** Pause between checks of an offline machine. */
  readonly offlineIntervalMs: number
  /** Unanswered checks in a row after which a machine counts as offline. */
  readonly offlineAfterMisses: number
  /** Silence after which a running command is reported as possibly stuck. */
  readonly stalledAfterMs: number
  /** Limit for one check. */
  readonly checkTimeoutMs: number
}

const FIRST_INTERVAL_MS = 1_000
/** Attempts to deliver one input; the machine types it once however many arrive. */
const INPUT_ATTEMPTS = 3

interface Output {
  readonly job: {
    readonly status: string
    readonly exitCode?: number | null
    readonly signal?: string | null
    readonly error?: string
    readonly outputBytes: number
  }
  readonly text: string
  readonly nextOffset: number
  readonly complete: boolean
}

/** What a terminal shows, as the executor reports it. */
export interface TerminalView {
  readonly job: Output['job']
  readonly screen?: { readonly text: string; readonly cursor: { readonly x: number; readonly y: number } }
  /** False when the screen was still changing at the end of the wait. */
  readonly settled?: boolean
}

/**
 * Tell whether a reported command is over.
 * @param report - an executor reply about it.
 * @returns whether it neither runs nor starts.
 */
export const isEnded = (report: Pick<TerminalView, 'job'>): boolean => report.job.status !== 'starting' && report.job.status !== 'running'

/**
 * Tell whether a tool call was cancelled by the user or the model. Closing the Session or the hub
 * also aborts the call, and the command must survive that.
 * @param signal - the tool call's signal.
 * @returns whether the command should stop too.
 */
export const isStopRequested = (signal: AbortSignal): boolean =>
  signal.aborted && (signal.reason as { kind?: unknown } | undefined)?.kind !== 'disposed'

const clock = (at: number): string => new Date(at).toISOString()

/** Whether waiting can help: the machine is silent, or its token has to be fixed. */
const retryable = (error: unknown): error is Error =>
  error instanceof MachineUnreachableError || (error instanceof MachineRefusedError && error.code === 'UNAUTHORIZED')

/** Reads the signal afresh; it can change during any await. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted

function outcome({ job }: Output): JobOutcome {
  if (job.status === 'exited') {
    return typeof job.exitCode === 'number'
      ? { status: 'completed', detail: `exit code: ${job.exitCode}`, exitCode: job.exitCode }
      : { status: 'killed', detail: `signal: ${job.signal ?? 'unknown'}` }
  }
  if (job.status === 'unknown') {
    return { status: 'failed', detail: 'the machine restarted or the process vanished before reporting a result; check what it changed before running it again' }
  }
  return { status: 'failed', detail: job.error ?? 'the command could not start' }
}

/** Owns every unfinished remote command and wait of the Agents it serves. */
export class RemoteWork {
  /** Records followed by this process. */
  private readonly active = new Map<JobId, WorkRecord>()
  /** Cuts the pause before the next check of a job short. */
  private readonly hurry = new Map<JobId, () => void>()
  /** `session machine` pairs already told that the machine is offline. */
  private readonly toldOffline = new Set<string>()
  private readonly closing = new AbortController()

  /**
   * @param ctx - context providing `jobs` and `agents`.
   * @param machines - registered machines by name.
   * @param records - durable records.
   * @param timing - check cadence.
   */
  constructor(
    private readonly ctx: Context,
    private readonly machines: ReadonlyMap<string, Machine>,
    private readonly records: WorkRecords,
    private readonly timing: Timing,
  ) {
    ctx.effect(() => () => { this.closing.abort() }, 'tool-machines.work')
    // Only a requested stop reaches the machine. Closing the Session or the hub
    // also cancels the job here, and the command must survive that.
    ctx.jobs.events.subscribe({ owners: 'scope' }, (event) => {
      if (event.type !== 'settled') return
      const record = this.active.get(event.job.id)
      if (record === undefined) return
      this.active.delete(event.job.id)
      this.hurry.delete(event.job.id)
      if (event.cause === 'teardown') return
      if (event.job.status !== 'killed' || event.cause !== 'kill' || record.kind === 'wait') {
        this.records.finish(record.id)
        return
      }
      record.stopping = true
      this.records.save(record)
      void this.stop(record)
    })
    for (const record of records.list()) if (record.stopping) void this.stop(record)
  }

  /**
   * Record new work and start following it.
   * @param agent - owner.
   * @param work - what to do and where.
   * @returns the background job id.
   */
  start(agent: Agent, work: Pick<WorkRecord, 'kind' | 'machine' | 'command' | 'workdir' | 'description' | 'shell' | 'tty'>): JobId {
    return this.follow(agent, { ...work, id: randomUUID(), session: agent.id, jobId: '', sent: false, stopping: false })
  }

  /**
   * Type into a program of this Session, or only look at it, and wait until its screen stops changing.
   * @param agent - the calling Agent, which must own the job.
   * @param jobId - background job started with `tty`.
   * @param input - what to type; undefined to only look.
   * @param waitMs - longest wait for the screen.
   * @param signal - caller cancellation.
   * @returns the screen, or undefined while the machine has not received the command yet.
   */
  async terminal(
    agent: Agent, jobId: JobId, input: { text?: string; keys?: readonly string[] } | undefined, waitMs: number, signal: AbortSignal,
  ): Promise<TerminalView | undefined> {
    const record = this.active.get(jobId)
    if (record?.session !== agent.id) throw new HarnessError(`${jobId} is not a running job of this Session`, 'MACHINE_NO_TERMINAL')
    if (record.tty !== true) throw new HarnessError(`${jobId} takes no input; start the program with tty: true`, 'MACHINE_NO_TERMINAL')
    if (!record.sent) return undefined
    const machine = this.machines.get(record.machine) as Machine
    const limit = waitMs + this.timing.checkTimeoutMs
    const request = input === undefined
      ? { tool: 'job_output', input: { id: record.id, screen: true, wait_ms: waitMs } }
      : { tool: 'job_input', input: { id: record.id, input_id: randomUUID(), ...input, wait_ms: waitMs } }
    let maybeTyped = false
    for (let attempt = 1; ; attempt += 1) {
      try {
        const view = await machine.call<TerminalView>(request.tool, request.input, limit, signal)
        if (isEnded(view)) this.hurry.get(jobId)?.()
        return view
      } catch (error) {
        const unreachable = error instanceof MachineUnreachableError
        const unconfirmed = error instanceof MachineRefusedError && error.code === 'INPUT_UNCONFIRMED'
        if (!unreachable && !unconfirmed) throw error
        maybeTyped ||= unreachable ? error.sent : true
        if (attempt === INPUT_ATTEMPTS) {
          const advice = input !== undefined && maybeTyped
            ? 'The input may or may not have been typed; when the machine is back, look at the screen before typing anything again.'
            : 'Nothing was typed. The program keeps running on the machine.'
          throw new HarnessError(`${error.message}. ${advice}`, error.code)
        }
      }
      await delay(FIRST_INTERVAL_MS * attempt, undefined, { signal })
    }
  }

  /**
   * Follow the work a Session left unfinished when it or the hub closed.
   * @param agent - the reopened Session's Agent.
   */
  resume(agent: Agent): void {
    const followed = new Set([...this.active.values()].map(record => record.id))
    const lines: string[] = []
    for (const record of this.records.list()) {
      if (record.session !== agent.id || record.stopping || followed.has(record.id)) continue
      const before = record.jobId
      if (!this.machines.has(record.machine)) {
        this.records.finish(record.id)
        lines.push(`${before} is lost: ${record.machine} is no longer registered.`)
        continue
      }
      const now = this.follow(agent, record)
      lines.push(`${before} is now ${now} (${record.description} on ${record.machine}).`)
    }
    if (lines.length > 0) {
      agent.inject(this.message(`The Session was reopened. Its unfinished background jobs kept running and have new ids; their output is read again from the start. Do not start these commands again.\n${lines.join('\n')}`))
    }
  }

  private follow(agent: Agent, record: WorkRecord): JobId {
    const machine = this.machines.get(record.machine)
    if (machine === undefined) throw new HarnessError(`unknown machine: ${record.machine}`, 'MACHINE_UNKNOWN')
    return this.ctx.jobs.start({
      kind: 'machine',
      label: record.kind === 'wait' ? `Wait for ${record.machine}` : `${record.machine}: ${record.command}`,
      owner: agent.id,
      run: (job) => {
        record.jobId = job.id
        this.records.save(record)
        this.active.set(job.id, record)
        const cancelled = new AbortController()
        return {
          cancel: () => { cancelled.abort() },
          done: this.watch(record, machine, job, cancelled.signal).catch((error: unknown): JobOutcome =>
            ({ status: 'failed', detail: error instanceof Error ? error.message : String(error) })),
        }
      },
    })
  }

  private async watch(record: WorkRecord, machine: Machine, job: JobHandle, cancelled: AbortSignal): Promise<JobOutcome> {
    const { runningIntervalMs, offlineIntervalMs, offlineAfterMisses, stalledAfterMs } = this.timing
    const stopped: JobOutcome = {
      status: 'killed',
      ...record.kind === 'wait' ? {} : { detail: `a stop is sent to ${machine.name}, again when it is back if it is offline` },
    }
    let activeSince = Date.now()
    let offset = 0
    let misses = 0
    let lastOutputAt = Date.now()
    let stalled = false
    while (!cancelled.aborted) {
      let pause: number
      try {
        const output = await this.check(record, machine, offset, cancelled)
        if (misses > 0) activeSince = Date.now()
        misses = 0
        this.told(record, machine, true)
        if (output === undefined) return { status: 'completed', detail: `${machine.name} is online` }
        job.append(output.text)
        const progressed = output.nextOffset > offset
        offset = output.nextOffset
        const { status, outputBytes } = output.job
        this.records.contact(record.id, { at: clock(Date.now()), ok: true, result: `${status}, ${outputBytes} bytes of output` })
        if (output.complete) return outcome(output)
        if (progressed) {
          lastOutputAt = Date.now()
          stalled = false
        }
        // More is already waiting, or the command ended and only its tail is left.
        if (offset < outputBytes) continue
        if (!stalled && Date.now() - lastOutputAt >= stalledAfterMs) {
          stalled = true
          this.tell(record, `Job ${record.jobId} (${record.description} on ${machine.name}) is still running but has printed nothing for ${Math.round(stalledAfterMs / 60_000)} minutes and may be stuck${record.tty === true ? ' or waiting for input' : ''}. Tell the user and let them decide whether to keep waiting or stop it.`)
        }
        job.updateProgress(`running on ${machine.name}, checked ${clock(Date.now())}, last output ${clock(lastOutputAt)}`)
        pause = Math.min(runningIntervalMs, Math.max(FIRST_INTERVAL_MS, (Date.now() - activeSince) / 4))
      } catch (error) {
        if (isAborted(cancelled)) break
        if (!retryable(error)) {
          // The executor lost the record of a command it had confirmed.
          const lost = error instanceof MachineRefusedError && error.code === 'UNKNOWN_JOB'
          return { status: 'failed', detail: lost ? `${machine.name} no longer knows this command; check what it changed before running it again` : (error as Error).message }
        }
        misses += 1
        this.records.contact(record.id, { at: clock(Date.now()), ok: false, result: error.message })
        const last = machine.lastAnswerAt === undefined ? 'no answer yet' : `last answer ${clock(machine.lastAnswerAt)}`
        job.updateProgress(`waiting for ${machine.name}, checked ${clock(Date.now())}, ${last}`)
        if (misses >= offlineAfterMisses) this.told(record, machine, false, error.message)
        pause = misses >= offlineAfterMisses ? offlineIntervalMs : Math.min(runningIntervalMs, FIRST_INTERVAL_MS * 2 ** (misses - 1))
      }
      const hurried = new AbortController()
      this.hurry.set(record.jobId as JobId, () => { hurried.abort() })
      await delay(pause, undefined, { signal: AbortSignal.any([cancelled, hurried.signal]) }).catch(() => {})
    }
    return stopped
  }

  /** One round trip. Resolves to undefined when a wait is over. */
  private async check(record: WorkRecord, machine: Machine, offset: number, cancelled: AbortSignal): Promise<Output | undefined> {
    const { checkTimeoutMs } = this.timing
    if (record.kind === 'wait') {
      await machine.info(checkTimeoutMs, cancelled)
      return undefined
    }
    if (!record.sent) {
      const { id, command, workdir, description, shell = 'bash', tty } = record
      // Not cancellable: a stop must know whether the machine has the command.
      await machine.call(shell, { id, command, workdir, description, ...tty === true ? { tty } : {} }, checkTimeoutMs)
      record.sent = true
      this.records.save(record)
    }
    if (record.tty === true) {
      // The raw output of a terminal is full of redraws; the last screen is what a reader needs.
      const { job, screen } = await machine.call<TerminalView>('job_output', { id: record.id, screen: true }, checkTimeoutMs, cancelled)
      const complete = isEnded({ job })
      return { job, complete, text: complete ? screen?.text ?? '' : '', nextOffset: job.outputBytes }
    }
    return await machine.call<Output>('job_output', { id: record.id, offset }, checkTimeoutMs, cancelled)
  }

  /** Deliver a requested stop, however long the machine stays away. */
  private async stop(record: WorkRecord): Promise<void> {
    const machine = this.machines.get(record.machine)
    while (machine !== undefined && !this.closing.signal.aborted) {
      try {
        await machine.call('job_kill', { id: record.id }, this.timing.checkTimeoutMs)
        break
      } catch (error) {
        if (!retryable(error)) break
        this.records.contact(record.id, { at: clock(Date.now()), ok: false, result: `stop not delivered: ${error.message}` })
      }
      await delay(this.timing.offlineIntervalMs, undefined, { signal: this.closing.signal }).catch(() => {})
    }
    if (!this.closing.signal.aborted) this.records.finish(record.id)
  }

  /** Report a machine going away or coming back once per Session, not once per job. */
  private told(record: WorkRecord, machine: Machine, online: boolean, reason = ''): void {
    const key = `${record.session} ${machine.name}`
    if (online) {
      if (this.toldOffline.delete(key) && record.kind !== 'wait') this.tell(record, `${machine.name} is back online; its jobs continue.`)
    } else if (!this.toldOffline.has(key)) {
      this.toldOffline.add(key)
      this.tell(record, `${machine.name} is offline or unreachable (${reason}). Its jobs stay registered, are checked every ${Math.round(this.timing.offlineIntervalMs / 1_000)} seconds and continue by themselves when it is back. Tell the user what is waiting for it, and go on with work that does not need it.`)
    }
  }

  private tell(record: WorkRecord, text: string): void {
    const agent = this.ctx.agents.list().find(candidate => candidate.id === record.session)
    if (agent === undefined) return
    if (agent.status === 'idle') agent.followup(this.message(text))
    else agent.inject(this.message(text))
  }

  private message(text: string): ReturnType<typeof createUserMessage> {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'tool-machines', form: 'notice', summary: boundContextSummary(text) },
    })
  }
}
