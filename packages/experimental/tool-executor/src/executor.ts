/** Maps one `{ tool, input }` request to a DSH tool or a durable job. */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ExecutorError } from './errors.ts'
import { VersionedFiles } from './files.ts'
import { JobStore } from './jobs.ts'

/** DSH tools every executor needs; startup fails while one is missing. */
export const REQUIRED_TOOLS = ['read', 'write', 'edit', 'glob', 'grep', 'bash'] as const

/** Limits the deployment chooses. */
export interface ExecutorLimits {
  readonly stateDir: string
  readonly killGraceMs: number
  readonly maxOutputBytes: number
}

/** One callable tool as advertised to callers. */
export interface ToolListing {
  readonly name: string
  readonly description: string
  readonly parameters: unknown
}

/** Successful protocol result; `isError` reports a failure of the tool itself. */
export interface CallResult { readonly isError: boolean; readonly [key: string]: unknown }

type Input = Readonly<Record<string, unknown>>
type Field = 'string' | 'integer'

const text = (result: ToolExecutionResult): string =>
  result.content.map((block: ContentBlock) => block.type === 'text' ? block.text : '').join('')

/** Reject unknown and mistyped fields, so a misspelled option never runs with other behavior. */
function fields(input: Input, shape: Readonly<Record<string, Field>>, required: readonly string[]): void {
  for (const [key, value] of Object.entries(input)) {
    const kind = Object.hasOwn(shape, key) ? shape[key] : undefined
    if (kind === undefined) throw new ExecutorError('INVALID_INPUT', `unknown field: ${key}`)
    const valid = kind === 'string' ? typeof value === 'string' : Number.isSafeInteger(value) && (value as number) >= 0
    if (!valid) throw new ExecutorError('INVALID_INPUT', `${key} must be a ${kind === 'string' ? 'string' : 'non-negative integer'}`)
  }
  for (const key of required) {
    if (input[key] === undefined || input[key] === '') throw new ExecutorError('INVALID_INPUT', `${key} is required`)
  }
}

const schema = (properties: Readonly<Record<string, readonly [Field, string]>>, required: readonly string[]): unknown => ({
  type: 'object',
  additionalProperties: false,
  properties: Object.fromEntries(Object.entries(properties).map(([key, [type, description]]) => [key, { type, description }])),
  required,
})

/** Add the executor's own `version` field to a DSH file tool's schema. */
function withVersion(parameters: unknown): unknown {
  const native = parameters as { readonly properties?: object }
  return { ...native, properties: { ...native.properties, version: { type: 'string', description: 'Version returned by read.' } } }
}

const JOB_TOOLS: readonly ToolListing[] = [
  {
    name: 'bash',
    description: 'Start a bash command in the background and return its job id at once. Repeating a call with the same id returns the same job without running it again.',
    parameters: schema({
      command: ['string', 'Command for `bash -c`.'],
      workdir: ['string', 'Absolute directory to run in.'],
      id: ['string', 'Caller-chosen job id; choose one to make a retry safe.'],
      description: ['string', 'What the command does.'],
    }, ['command', 'workdir']),
  },
  {
    name: 'job_output',
    description: 'Read a job\'s state and its output from a byte offset. The same offset can be read again.',
    parameters: schema({ id: ['string', 'Job id.'], offset: ['integer', 'Byte offset; default 0.'], limit: ['integer', 'Maximum bytes.'] }, ['id']),
  },
  {
    name: 'job_list',
    description: 'List jobs on this machine, newest first.',
    parameters: schema({ limit: ['integer', 'Maximum jobs; default 50.'] }, []),
  },
  { name: 'job_kill', description: 'Stop a running job and its child processes.', parameters: schema({ id: ['string', 'Job id.'] }, ['id']) },
]

/** Executes calls the same way for every caller. */
export class ToolExecutor {
  private readonly files = new VersionedFiles()

  private constructor(private readonly ctx: Context, private readonly jobs: JobStore, private readonly limits: ExecutorLimits) {}

  /**
   * Prepare job storage and return a ready executor.
   * @param ctx - context whose tool registry holds {@link REQUIRED_TOOLS}.
   * @param limits - deployment limits.
   * @returns the executor.
   */
  static async create(ctx: Context, limits: ExecutorLimits): Promise<ToolExecutor> {
    const jobs = await JobStore.open(limits.stateDir, async (command, request) => {
      const result = await ToolExecutor.native(ctx, 'bash', { command, description: request.description, workdir: request.workdir })
      const exitCode = (result as { value?: { exitCode?: unknown } }).value?.exitCode
      if (result.isError || exitCode !== 0) throw new HarnessError(text(result), 'EXECUTOR_LAUNCH_FAILED')
    }, limits.killGraceMs)
    return new ToolExecutor(ctx, jobs, limits)
  }

  /**
   * Describe the callable tools.
   * @returns names, descriptions and JSON Schema parameters.
   */
  list(): ToolListing[] {
    const listed = ['read', 'glob', 'grep', 'write', 'edit'].map((name): ToolListing => {
      const tool = this.ctx.tools.get(name)
      if (tool === undefined) throw new HarnessError(`tool-executor: ${name} is no longer registered`, 'EXECUTOR_TOOL_MISSING')
      const changes = name === 'write' || name === 'edit'
      return {
        name,
        description: changes ? `${tool.description} Pass the \`version\` returned by read to change an existing file; omit it only to create one.` : tool.description,
        parameters: changes ? withVersion(tool.parameters) : tool.parameters,
      }
    })
    return [...listed, ...JOB_TOOLS]
  }

  /**
   * Run one call.
   * @param tool - tool name.
   * @param input - tool input.
   * @returns the outcome; throws {@link ExecutorError} for a refused call.
   */
  async call(tool: string, input: Input): Promise<CallResult> {
    switch (tool) {
      case 'read': {
        const path = VersionedFiles.path(input.file_path)
        const { result, version } = await this.files.read(path, () => ToolExecutor.native(this.ctx, tool, input))
        return { isError: result.isError, text: text(result), ...result.isError || version === undefined ? {} : { version } }
      }
      case 'write':
      case 'edit': {
        const { version, ...args } = input
        if (version !== undefined && typeof version !== 'string') throw new ExecutorError('INVALID_INPUT', 'version must be a string')
        const path = VersionedFiles.path(args.file_path)
        const { result, version: current } = await this.files.write(path, version, () => ToolExecutor.native(this.ctx, tool, args))
        return { isError: result.isError, text: text(result), ...current === undefined ? {} : { version: current } }
      }
      case 'glob':
      case 'grep': {
        if (typeof input.path !== 'string' || !isAbsolute(input.path)) throw new ExecutorError('INVALID_INPUT', 'path must be an absolute path')
        const result = await ToolExecutor.native(this.ctx, tool, input)
        return { isError: result.isError, text: text(result) }
      }
      case 'bash': {
        fields(input, { command: 'string', workdir: 'string', id: 'string', description: 'string' }, ['command', 'workdir'])
        const { command, workdir, id, description } = input as { command: string; workdir: string; id?: string; description?: string }
        if (!isAbsolute(workdir)) throw new ExecutorError('INVALID_INPUT', 'workdir must be an absolute path')
        return { isError: false, ...await this.jobs.start(id, { command, workdir, description: description === undefined || description === '' ? 'Run a command' : description }) }
      }
      case 'job_output': {
        fields(input, { id: 'string', offset: 'integer', limit: 'integer' }, ['id'])
        const { id, offset, limit } = input as { id: string; offset?: number; limit?: number }
        // Four bytes hold any UTF-8 character, so every read of remaining output advances.
        const size = Math.max(4, Math.min(limit ?? this.limits.maxOutputBytes, this.limits.maxOutputBytes))
        return { isError: false, ...await this.jobs.output(id, offset ?? 0, size) }
      }
      case 'job_list': {
        fields(input, { limit: 'integer' }, [])
        return { isError: false, ...await this.jobs.list((input.limit as number | undefined) ?? 50) }
      }
      case 'job_kill': {
        fields(input, { id: 'string' }, ['id'])
        return { isError: false, job: await this.jobs.kill(input.id as string) }
      }
      default:
        throw new ExecutorError('UNKNOWN_TOOL', `unknown tool: ${tool}`)
    }
  }

  private static async native(ctx: Context, name: string, input: Input): Promise<ToolExecutionResult> {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: brandString<ToolCallId>(randomUUID()), name, arguments: JSON.stringify(input) }],
      // A caller that disconnects must not leave a write half decided.
      signal: new AbortController().signal,
    })
    const settled = batch.results[0]
    if (settled === undefined) throw new HarnessError(`tool-executor: ${name} returned no result`, 'EXECUTOR_NO_RESULT')
    return settled.result
  }
}
