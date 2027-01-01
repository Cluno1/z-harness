/** `machine_input` and the first screen of a program started with `tty`. */

import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { isEnded, isStopRequested } from './work.ts'
import type { RemoteWork, TerminalView } from './work.ts'

/** How long the end of a program may take to reach the job after the screen reported it. */
const SETTLE_MS = 5_000
/** Longer than any call to a machine takes. */
const LONGEST_CALL_MS = 3_600_000

const KEYS = [
  'enter', 'tab', 'shift-tab', 'escape', 'space', 'backspace', 'delete', 'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown',
  ...Array.from('abcdefghijklmnopqrstuvwxyz', letter => `ctrl-${letter}`),
]

/** Describe a program that still runs. */
function running(id: JobId, { screen, settled }: TerminalView): string {
  const cursor = screen === undefined ? '' : `, cursor at line ${screen.cursor.y + 1}, column ${screen.cursor.x + 1}`
  const state = settled === false ? 'the screen is still changing; look again with machine_input without text and keys' : 'waiting'
  return `${screen?.text ?? ''}\n[job ${id}: running, ${state}${cursor}]`
}

/**
 * Act on a program and answer with its screen. A program that ends meanwhile is
 * reported by this answer alone: the job registry wakes the Agent only for an
 * end that nobody waited for, so the wait starts before the action.
 */
async function answer(
  ctx: Context, agent: Agent, id: JobId, signal: AbortSignal, act: () => Promise<TerminalView | string>,
): Promise<string> {
  const released = new AbortController()
  const waiting = ctx.jobs.wait(id, LONGEST_CALL_MS, agent.id, AbortSignal.any([signal, released.signal])).catch(() => undefined)
  let text: string | undefined
  let failure: unknown
  try {
    const view = await act()
    text = typeof view === 'string' ? view : running(id, view)
    if (typeof view !== 'string' && isEnded(view)) {
      await Promise.race([waiting, delay(SETTLE_MS, undefined, { signal: released.signal }).catch(() => {})])
    }
  } catch (error) {
    failure = error
  }
  released.abort()
  const end = await waiting
  if (end === undefined || end.status === 'running' || end.status === 'stopping') {
    if (text === undefined) throw failure
    return text
  }
  const last = ctx.jobs.read(id, agent.id).chunks.map(chunk => chunk.text).join('')
  ctx.jobs.remove(id, agent.id)
  if (end.status === 'failed') throw new HarnessError(`${last}\n${end.detail ?? 'the program failed'}`.trim(), 'MACHINE_COMMAND_FAILED')
  return `${last}\n[job ${id} ended: ${end.detail ?? end.status}]`
}

/**
 * Return the first screen of a program that was just started.
 * @param ctx - context providing `jobs`.
 * @param work - follows the program.
 * @param target - its owner and job, and the limits for its start and its screen.
 * @param signal - caller cancellation; the program is stopped then.
 * @returns the screen, or a notice when the machine has not taken the command yet.
 */
export async function showTerminal(
  ctx: Context, work: RemoteWork,
  target: { readonly agent: Agent; readonly id: JobId; readonly startMs: number; readonly waitMs: number }, signal: AbortSignal,
): Promise<string> {
  const { agent, id, startMs, waitMs } = target
  const deadline = Date.now() + startMs
  try {
    return await answer(ctx, agent, id, signal, async () => {
      for (;;) {
        const view = await work.terminal(agent, id, undefined, waitMs, signal)
        if (view !== undefined) return view
        if (Date.now() >= deadline) {
          const progress = ctx.jobs.get(id, agent.id).progress ?? 'not started yet'
          return `[background job ${id}: ${progress}. It starts by itself; then use machine_input to see its screen.]`
        }
        await delay(50, undefined, { signal })
      }
    })
  } catch (error) {
    if (isStopRequested(signal)) ctx.jobs.kill(id, agent.id, 'tool call aborted')
    throw error
  }
}

/**
 * Register the tool that types into programs.
 * @param ctx - registration scope.
 * @param work - follows the programs.
 * @param waitMs - longest wait for the screen to stop changing.
 */
export function registerTerminalInput(ctx: Context, work: RemoteWork, waitMs: number): void {
  ctx.tools.register(defineTool({
    name: 'machine_input',
    host: 'independent',
    description: 'Type into a program started by bash or pwsh with tty: true, then return its screen once it stops changing. Give neither text nor keys to only look at the screen.',
    parameters: {
      job_id: { type: 'string', required: true, description: 'Background job id of the program.' },
      text: { type: 'string', description: 'Text to type exactly as given. It does not press Enter.' },
      keys: { type: 'array', items: { type: 'string', enum: KEYS }, description: 'Keys to press after the text, in order, such as ["enter"].' },
    },
    output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] },
    async execute({ job_id: jobId, text = '', keys = [] }, exec) {
      const { agent } = exec
      if (agent === undefined) throw new HarnessError('this tool needs a Session', 'MACHINES_NO_SESSION')
      const id = brandString<JobId>(jobId)
      const input = text === '' && keys.length === 0 ? undefined : { text, keys }
      return answer(ctx, agent, id, exec.signal, async () => {
        const view = await work.terminal(agent, id, input, waitMs, exec.signal)
        if (view !== undefined) return view
        const progress = ctx.jobs.get(id, agent.id).progress ?? 'its machine is offline'
        throw new HarnessError(`${jobId} has not started yet: ${progress}. Nothing was typed.`, 'MACHINE_NOT_STARTED')
      })
    },
  }))
}
