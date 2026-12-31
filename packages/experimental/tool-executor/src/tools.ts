/** Building blocks of the tool table: DSH tools, the executor's own tools, and the checks put around them. */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { ExecutorError } from './errors.ts'
import { VersionedFiles } from './files.ts'

/** Tool input as received; each tool checks its own fields. */
export type Input = Readonly<Record<string, unknown>>

/** Successful protocol result; `isError` reports a failure of the tool itself. */
export interface CallResult { readonly isError: boolean; readonly [key: string]: unknown }

/** What callers are told about a tool. */
export interface ToolDescription {
  readonly description: string
  /** JSON Schema of the input. */
  readonly parameters: unknown
}

/** One entry of the tool table, whoever implements it. */
export interface ExecutorTool {
  describe(): ToolDescription
  call(input: Input): Promise<CallResult>
}

/**
 * Run a registered DSH tool.
 * @param ctx - context providing the tool registry.
 * @param name - DSH tool name.
 * @param input - DSH tool input.
 * @returns the tool's own result.
 */
export async function callNative(ctx: Context, name: string, input: Input): Promise<ToolExecutionResult> {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: brandString<ToolCallId>(randomUUID()), name, arguments: JSON.stringify(input) }],
    // A caller that disconnects must not leave a write half decided.
    signal: new AbortController().signal,
  })
  const settled = batch.results[0]
  if (settled === undefined) throw new HarnessError(`tool-executor: ${name} returned no result`, 'EXECUTOR_NO_RESULT')
  return settled.result
}

/**
 * Join the text a DSH tool returned.
 * @param result - DSH tool result.
 * @returns its text blocks.
 */
export const resultText = (result: ToolExecutionResult): string =>
  result.content.map((block: ContentBlock) => block.type === 'text' ? block.text : '').join('')

/**
 * Offer a DSH tool as it is.
 * @param ctx - context providing the tool registry.
 * @param name - DSH tool name.
 * @param options - `absolute` names a path field that is required and must be absolute.
 * @returns the table entry.
 */
export function native(ctx: Context, name: string, options: { readonly absolute?: string } = {}): ExecutorTool {
  return {
    describe() {
      const tool = ctx.tools.get(name)
      if (tool === undefined) throw new HarnessError(`tool-executor: ${name} is no longer registered`, 'EXECUTOR_TOOL_MISSING')
      return { description: tool.description, parameters: tool.parameters }
    },
    async call(input) {
      const { absolute } = options
      const path = absolute === undefined ? undefined : input[absolute]
      if (absolute !== undefined && (typeof path !== 'string' || !isAbsolute(path))) {
        throw new ExecutorError('INVALID_INPUT', `${absolute} must be an absolute path`)
      }
      const result = await callNative(ctx, name, input)
      return { isError: result.isError, text: resultText(result) }
    },
  }
}

/**
 * Return the version of the file that a tool reads from `file_path`.
 * @param files - version checks shared by all file tools.
 * @param tool - the reading tool.
 * @returns the wrapped tool.
 */
export function withReadVersion(files: VersionedFiles, tool: ExecutorTool): ExecutorTool {
  return {
    describe: () => tool.describe(),
    async call(input) {
      const { result, version } = await files.read(VersionedFiles.path(input.file_path), () => tool.call(input))
      return result.isError || version === undefined ? result : { ...result, version }
    },
  }
}

/**
 * Let a tool change `file_path` only at the version the caller read.
 * @param files - version checks shared by all file tools.
 * @param tool - the changing tool; it never sees `version`.
 * @returns the wrapped tool.
 */
export function withVersion(files: VersionedFiles, tool: ExecutorTool): ExecutorTool {
  return {
    describe() {
      const { description, parameters } = tool.describe()
      const schema = parameters as { readonly properties?: object }
      return {
        description: `${description} Pass the \`version\` returned by read to change an existing file; omit it only to create one.`,
        parameters: { ...schema, properties: { ...schema.properties, version: { type: 'string', description: 'Version returned by read.' } } },
      }
    },
    async call({ version, ...input }) {
      if (version !== undefined && typeof version !== 'string') throw new ExecutorError('INVALID_INPUT', 'version must be a string')
      const { result, version: current } = await files.write(VersionedFiles.path(input.file_path), version, () => tool.call(input))
      return current === undefined ? result : { ...result, version: current }
    },
  }
}

/** Definition of a tool the executor implements itself. */
export interface CustomTool<I> {
  readonly description: string
  /** Field types and descriptions; they produce the JSON Schema and check the input. */
  readonly fields: Readonly<Record<string, readonly ['string' | 'integer', string]>>
  readonly required: readonly (keyof I & string)[]
  /** Runs with checked input and returns the result's fields. */
  run(input: I): Promise<object>
}

/** Reject unknown and mistyped fields, so a misspelled option never runs with other behavior. */
function checkFields<I>({ fields, required }: CustomTool<I>, input: Input): void {
  for (const [key, value] of Object.entries(input)) {
    const kind = Object.hasOwn(fields, key) ? fields[key]?.[0] : undefined
    if (kind === undefined) throw new ExecutorError('INVALID_INPUT', `unknown field: ${key}`)
    const valid = kind === 'string' ? typeof value === 'string' : Number.isSafeInteger(value) && (value as number) >= 0
    if (!valid) throw new ExecutorError('INVALID_INPUT', `${key} must be a ${kind === 'string' ? 'string' : 'non-negative integer'}`)
  }
  for (const key of required) {
    if (input[key] === undefined || input[key] === '') throw new ExecutorError('INVALID_INPUT', `${key} is required`)
  }
}

/**
 * Offer a tool the executor implements itself.
 * @param tool - its definition.
 * @returns the table entry.
 */
export function custom<I>(tool: CustomTool<I>): ExecutorTool {
  return {
    describe: () => ({
      description: tool.description,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: Object.fromEntries(Object.entries(tool.fields).map(([key, [type, description]]) => [key, { type, description }])),
        required: tool.required,
      },
    }),
    async call(input) {
      checkFields(tool, input)
      return { isError: false, ...await tool.run(input as I) }
    },
  }
}
