/** The table of tools callers can use, and the one way to call them. */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { ExecutorError } from './errors.ts'
import { VersionedFiles } from './files.ts'
import { readImage } from './images.ts'
import type { ImageRequest } from './images.ts'
import { JobStore } from './jobs.ts'
import { fullPath, launchDetached, SHELL, shellDescription, WINDOWS } from './platform.ts'
import { KEYS } from './terminal.ts'
import { callNative, custom, native, resultText, withReadVersion, withVersion } from './tools.ts'
import type { CallResult, ExecutorTool, Field, Input, ToolDescription } from './tools.ts'

/** DSH tools every executor needs; startup fails while one is missing. */
export const REQUIRED_TOOLS: readonly string[] = ['read', 'write', 'edit', 'glob', 'grep', ...WINDOWS ? [] : ['bash']]

/** Limits the deployment chooses. */
export interface ExecutorLimits {
  readonly stateDir: string
  readonly killGraceMs: number
  readonly maxOutputBytes: number
}

/** One callable tool as advertised to callers. */
export interface ToolListing extends ToolDescription {
  readonly name: string
}

/** Not DSH's `read_image`: that one also puts the image into a Session, so it refuses to run without a model. */
const image = custom<ImageRequest>({
  description: 'Read a PNG, JPEG, WebP or GIF file and return it as base64. The bytes are the file\'s own unless crop or compress is given.',
  fields: {
    file_path: ['string', 'Absolute path of the image.'],
    max_bytes: ['integer', 'Refuse to return a larger image; default 10485760, 0 for no limit. Applies after crop and compress.'],
    crop: ['object', 'Return only this part, in pixels of the original image. Lossless unless compress is given.', {
      x: ['integer', 'Left edge.'], y: ['integer', 'Top edge.'], width: ['integer', 'Width.'], height: ['integer', 'Height.'],
    }, ['x', 'y', 'width', 'height']],
    compress: ['object', 'Re-encode the image. Animations keep only their first frame.', {
      max_side: ['integer', 'Shrink so that the longer side has at most this many pixels.'],
      quality: ['integer', '1 to 100; default 80.'],
      format: ['string', '"jpeg" or "webp"; default jpeg, or webp for an image with an alpha channel.'],
    }, []],
  },
  required: ['file_path'],
  run: readImage,
})

/** Longest wait a caller can ask for. */
const MAX_WAIT_MS = 600_000

const waitField = (until: string): Field =>
  ['integer', `Wait up to this many milliseconds until ${until}, then include the result; default 0, at most ${MAX_WAIT_MS}.`]

function checkWait(waitMs: number): void {
  if (waitMs > MAX_WAIT_MS) throw new ExecutorError('INVALID_INPUT', `wait_ms must be at most ${MAX_WAIT_MS}`)
}

const quote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`

/** `bash`, or `pwsh` on Windows: the job store keeps the command across lost connections and restarts. */
const shell = (jobs: JobStore, maxOutputBytes: number): ExecutorTool => custom<{
  command: string
  workdir: string
  id?: string
  description?: string
  tty?: boolean
  wait_ms?: number
}>({
  description: `Start a ${shellDescription()} command in the background and return its job id at once. Repeating a call with the same id returns the same job without running it again.`,
  fields: {
    command: ['string', WINDOWS
      ? 'PowerShell command. A failed program makes the exit code 1; end with `exit $LASTEXITCODE` to get its own.'
      : 'Command for `bash -c`.'],
    workdir: ['string', 'Absolute directory to run in.'],
    id: ['string', 'Caller-chosen job id; choose one to make a retry safe.'],
    description: ['string', 'What the command does.'],
    tty: ['boolean', 'Run in a terminal so that job_input can type into it; default false.'],
    wait_ms: waitField('the command ended, or the screen of a tty command stopped changing'),
  },
  required: ['command', 'workdir'],
  async run({ id, command, workdir, description, tty, wait_ms: waitMs = 0 }) {
    checkWait(waitMs)
    fullPath(workdir, 'workdir')
    const started = await jobs.start(id, {
      command, workdir, description: description === undefined || description === '' ? 'Run a command' : description,
      ...tty === true ? { tty } : {},
    })
    if (waitMs === 0) return started
    const { started: isNew, job } = started
    const done = await jobs.settle(job.id, waitMs, isNew ? 0 : undefined)
    if (tty === true) return { started: isNew, ...await jobs.screen(job.id), settled: done }
    return { started: isNew, ...await jobs.output(job.id, 0, maxOutputBytes) }
  },
})

const jobOutput = (jobs: JobStore, maxOutputBytes: number): ExecutorTool => custom<{
  id: string
  offset?: number
  limit?: number
  screen?: boolean
  wait_ms?: number
}>({
  description: 'Read a job\'s state and its output from a byte offset. The same offset can be read again.',
  fields: {
    id: ['string', 'Job id.'], offset: ['integer', 'Byte offset; default 0.'], limit: ['integer', 'Maximum bytes.'],
    screen: ['boolean', 'Return what the terminal shows now instead of the raw output; only for a job started with tty.'],
    wait_ms: waitField('the job ended, or its screen stopped changing'),
  },
  required: ['id'],
  // Four bytes hold any UTF-8 character, so every read of remaining output advances.
  async run({ id, screen, offset, limit = maxOutputBytes, wait_ms: waitMs = 0 }) {
    checkWait(waitMs)
    if (screen === true && offset !== undefined) throw new ExecutorError('INVALID_INPUT', 'offset cannot be combined with screen')
    const done = waitMs === 0 || await jobs.settle(id, waitMs)
    if (screen !== true) return jobs.output(id, offset ?? 0, Math.max(4, Math.min(limit, maxOutputBytes)))
    return { ...await jobs.screen(id), ...waitMs === 0 ? {} : { settled: done } }
  },
})

const jobInput = (jobs: JobStore): ExecutorTool => custom<{
  id: string
  input_id: string
  text?: string
  keys?: string[]
  wait_ms?: number
}>({
  description: 'Type into a running job started with tty: first text, then keys. Repeating a call with the same input_id does not type again.',
  fields: {
    id: ['string', 'Job id.'],
    input_id: ['string', 'Caller-chosen id of this input, unique within the job; choose a new one for every new input.'],
    text: ['string', 'Text to type exactly as given; it does not press Enter.'],
    keys: ['choices', 'Keys to press after the text, in order.', Object.keys(KEYS)],
    wait_ms: waitField('the screen stopped changing'),
  },
  required: ['id', 'input_id'],
  async run({ id, input_id: inputId, text = '', keys = [], wait_ms: waitMs = 0 }) {
    if (!/^[\w.-]{1,128}$/.test(inputId)) throw new ExecutorError('INVALID_INPUT', 'input_id must be 1-128 letters, digits, "-", "_" or "."')
    if (text === '' && keys.length === 0) throw new ExecutorError('INVALID_INPUT', 'text or keys is required')
    checkWait(waitMs)
    const { outputBytes: before } = await jobs.view(id)
    const typed = await jobs.input(id, { inputId, text, keys })
    if (waitMs === 0) return typed
    const done = await jobs.settle(id, waitMs, typed.repeated ? undefined : before)
    return { repeated: typed.repeated, ...await jobs.screen(id), settled: done }
  },
})

const jobList = (jobs: JobStore): ExecutorTool => custom<{ limit?: number }>({
  description: 'List jobs on this machine, newest first.',
  fields: { limit: ['integer', 'Maximum jobs; default 50.'] },
  required: [],
  run: ({ limit = 50 }) => jobs.list(limit),
})

const jobKill = (jobs: JobStore): ExecutorTool => custom<{ id: string }>({
  description: 'Stop a running job and its child processes.',
  fields: { id: ['string', 'Job id.'] },
  required: ['id'],
  run: async ({ id }) => ({ job: await jobs.kill(id) }),
})

/** Executes calls the same way for every caller. */
export class ToolExecutor {
  private constructor(private readonly tools: Readonly<Record<string, ExecutorTool>>) {}

  /**
   * Prepare job storage and return a ready executor.
   * @param ctx - context whose tool registry holds {@link REQUIRED_TOOLS}.
   * @param limits - deployment limits.
   * @returns the executor.
   */
  static async create(ctx: Context, limits: ExecutorLimits): Promise<ToolExecutor> {
    const jobs = await JobStore.open(limits.stateDir, async (runner, dir, request) => {
      if (WINDOWS) {
        await launchDetached(runner, dir)
        return
      }
      const command = [process.execPath, runner, dir].map(quote).join(' ')
      const result = await callNative(ctx, 'bash', { command, description: request.description, workdir: request.workdir })
      const exitCode = (result as { value?: { exitCode?: unknown } }).value?.exitCode
      if (result.isError || exitCode !== 0) throw new HarnessError(resultText(result), 'EXECUTOR_LAUNCH_FAILED')
    }, limits.killGraceMs)
    const files = new VersionedFiles()
    // Only tools listed here are offered; a DSH tool is added after checking that it works without a Session.
    return new ToolExecutor({
      read: withReadVersion(files, native(ctx, 'read')),
      read_image: image,
      glob: native(ctx, 'glob', { absolute: 'path' }),
      grep: native(ctx, 'grep', { absolute: 'path' }),
      write: withVersion(files, native(ctx, 'write')),
      edit: withVersion(files, native(ctx, 'edit')),
      [SHELL]: shell(jobs, limits.maxOutputBytes),
      job_output: jobOutput(jobs, limits.maxOutputBytes),
      job_input: jobInput(jobs),
      job_list: jobList(jobs),
      job_kill: jobKill(jobs),
    })
  }

  /**
   * Describe the callable tools.
   * @returns names, descriptions and JSON Schema parameters.
   */
  list(): ToolListing[] {
    return Object.entries(this.tools).map(([name, tool]) => ({ name, ...tool.describe() }))
  }

  /**
   * Run one call.
   * @param name - tool name.
   * @param input - tool input.
   * @returns the outcome; throws {@link ExecutorError} for a refused call.
   */
  async call(name: string, input: Input): Promise<CallResult> {
    const tool = Object.hasOwn(this.tools, name) ? this.tools[name] : undefined
    if (tool === undefined && (name === 'bash' || name === 'pwsh')) {
      throw new ExecutorError('UNKNOWN_TOOL', `this machine has no ${name}; nothing ran. Write the command for ${shellDescription()} and use the ${SHELL} tool`)
    }
    if (tool === undefined) throw new ExecutorError('UNKNOWN_TOOL', `unknown tool: ${name}`)
    return tool.call(input)
  }
}
