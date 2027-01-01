/**
 * Model tools that act on the user's machines through their tool executors.
 * @module @deepseek-ai/dsh-tool-machines
 */

import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { Machine, MachineRefusedError, MachineUnreachableError } from './client.ts'
import type { MachineEntry } from './client.ts'
import { WorkRecords } from './records.ts'
import { registerReadImage } from './read-image.ts'
import { reopenSessions } from './reopen.ts'
import { registerTerminalInput, showTerminal } from './terminal.ts'
import { isStopRequested, RemoteWork } from './work.ts'
import type { Timing } from './work.ts'

export type { MachineEntry } from './client.ts'

/** Cordis plugin name. */
export const name = 'tool-machines'

/** Tool registration, background jobs with their owners, and the prompt section. */
export const inject = ['tools', 'jobs', 'agents', 'systemPrompt']

/** Deployment settings. */
export interface Config extends Timing {
  /** Absolute JSON file `{ "machines": MachineEntry[] }`, read at startup. */
  machinesFile: string
  /** Absolute directory for unfinished work and check history. */
  stateDir: string
  /** How long `bash` and `pwsh` wait for a command before leaving it in the background. */
  foregroundMs: number
  /** Limit for one file or search call. */
  callTimeoutMs: number
  /** How long a call waits for the screen of a program to stop changing. */
  terminalWaitMs: number
  /** Days the check history of finished work is kept. */
  keepDays: number
}

export const Config: z<Config> = z.object({
  machinesFile: z.string().required(),
  stateDir: z.string().required(),
  foregroundMs: z.natural().min(1).default(20_000),
  callTimeoutMs: z.natural().min(1).default(120_000),
  terminalWaitMs: z.natural().min(1).default(10_000),
  keepDays: z.natural().min(1).default(30),
  runningIntervalMs: z.natural().min(1).default(30_000),
  offlineIntervalMs: z.natural().min(1).default(60_000),
  offlineAfterMisses: z.natural().min(1).default(3),
  stalledAfterMs: z.natural().min(1).default(600_000),
  checkTimeoutMs: z.natural().min(1).default(10_000),
})

const invalidConfig = (message: string): HarnessError => new HarnessError(`tool-machines: ${message}`, 'MACHINES_INVALID_CONFIG')

async function loadMachines(path: string): Promise<Map<string, Machine>> {
  const { machines } = JSON.parse(await readFile(path, 'utf8')) as { machines?: MachineEntry[] }
  if (!Array.isArray(machines) || machines.length === 0) throw invalidConfig(`${path} must list at least one machine`)
  const result = new Map<string, Machine>()
  for (const entry of machines) {
    if (typeof entry.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.name)) throw invalidConfig(`invalid machine name in ${path}`)
    if (result.has(entry.name)) throw invalidConfig(`${entry.name} is listed twice in ${path}`)
    if (!/^https?:$/.test(new URL(entry.url).protocol)) throw invalidConfig(`${entry.name} needs an http or https url`)
    for (const file of [entry.tokenFile, entry.caFile]) {
      if (file !== undefined && !isAbsolute(file)) throw invalidConfig(`${entry.name} needs absolute file paths`)
    }
    if (typeof entry.tokenFile !== 'string') throw invalidConfig(`${entry.name} needs a tokenFile`)
    result.set(entry.name, new Machine(entry))
  }
  return result
}

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
} as const

function owner(exec: ToolExecution): Agent {
  if (exec.agent === undefined) throw new HarnessError('this tool needs a Session', 'MACHINES_NO_SESSION')
  return exec.agent
}

/**
 * Register the machine tools, reopen Sessions with unfinished work, and pick that work up.
 * @param ctx - plugin context, normally one Agent preset.
 * @param config - deployment settings.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  for (const key of ['machinesFile', 'stateDir'] as const) {
    if (!isAbsolute(config[key])) throw invalidConfig(`${key} must be an absolute path`)
  }
  const machines = await loadMachines(config.machinesFile)
  const names = [...machines.keys()]
  const records = new WorkRecords(config.stateDir, config.keepDays)
  const work = new RemoteWork(ctx, machines, records, config)
  for (const agent of ctx.agents.list()) work.resume(agent)
  ctx.on('agent/created', ({ agent }) => { work.resume(agent) })
  // Not awaited: opening a Session waits for its preset, which this plugin is part of.
  ctx.inject(['agents', 'sessionController', 'sessionAutoResume'], (host) => {
    const closing = new AbortController()
    host.effect(() => () => { closing.abort() }, 'tool-machines.reopen')
    reopenSessions(host, records, closing.signal).catch((error: unknown) => {
      host.logger.warn('tool-machines: Sessions with unfinished work were not opened', error)
    })
  })

  /** File versions each Agent has seen; an unseen or stale one cannot be overwritten. */
  const versions = new WeakMap<Agent, Map<string, string>>()
  const seen = (exec: ToolExecution): Map<string, string> => {
    const agent = owner(exec)
    const known = versions.get(agent) ?? new Map<string, string>()
    versions.set(agent, known)
    return known
  }
  const pick = (machine: string): Machine => machines.get(machine) as Machine

  /** Call a file or search tool and turn every failure into advice the model can act on. */
  const remote = async <T extends object = { version?: string }>(
    tool: string, { machine, ...input }: { machine: string }, exec: ToolExecution, changes = false,
  ): Promise<T & { text: string }> => {
    try {
      const reply = await pick(machine).call<T & { text: string; isError?: boolean }>(
        tool, input, config.callTimeoutMs, exec.signal,
      )
      if (reply.isError === true) throw new HarnessError(reply.text, 'MACHINE_TOOL_FAILED')
      return reply
    } catch (error) {
      if (error instanceof MachineUnreachableError) {
        const advice = changes && error.sent
          ? 'The change may or may not have been applied; read the file before trying again.'
          : 'Nothing was changed. Call machine_wait to be notified when it is back, and tell the user what is waiting.'
        throw new HarnessError(`${error.message}. ${advice}`, error.code)
      }
      if (error instanceof MachineRefusedError) {
        if (error.code === 'VERSION_REQUIRED') {
          throw new HarnessError('the file already exists and you have not read it in this Session; read it first', error.code)
        }
        if (error.code === 'VERSION_CONFLICT') {
          throw new HarnessError('the file changed after you read it, so nothing was written; read it again and keep the other changes', error.code)
        }
        if (error.code === 'UNAUTHORIZED') {
          throw new HarnessError(`${machine} is online but rejected the hub's token; the user has to fix its token file`, error.code)
        }
      }
      throw error
    }
  }

  const machine = { type: 'string', required: true, enum: names, description: 'Machine to act on.' } as const
  const filePath = { type: 'string', required: true, description: 'Absolute path on that machine.' } as const

  ctx.systemPrompt.section({
    name: 'tool:machines',
    order: ctx.systemPrompt.getSectionOrder('TOOL_JOBS') + 1,
    interpolate: false,
    text: [
      'You run on a hub. The user\'s files, projects and programs are on these machines, which your tools reach by name:',
      ...[...machines.values()].map(({ entry }) => `- ${entry.name}${entry.description === undefined ? '' : `: ${entry.description}`}`),
      'Choose the machine yourself; the user does not think in machines. Do not ask which machine to use. Ask only when you cannot tell what the user means, such as two projects with the same name.',
      'A command for an offline machine is registered and starts once, by itself, when the machine is back. Never start it a second time.',
      'Run commands with bash, or with pwsh on a machine whose operating system is win32; machine_list tells which. Paths there look like C:\\src.',
      'Prefer one script that does several steps over many small commands.',
      'For a program that asks questions or shows a menu, call bash or pwsh with tty: true and answer with machine_input. Leave tty out for everything else.',
      'When such a program asks for a password, ask the user for it at once, naming the program and the machine; the program waits until you type it. Type what they give you with machine_input, only into the prompt that asks for it. Never repeat it and never put it in a command or a file.',
    ].join('\n'),
    retirement: 'The machine tools are no longer available. Their guidance no longer applies.',
  })

  ctx.tools.register(defineTool({
    name: 'machine_list',
    host: 'independent',
    description: 'List the user\'s machines: whether each is online now, its operating system and home directory.',
    parameters: {},
    output: TEXT_OUTPUT,
    async execute() {
      const lines = await Promise.all([...machines.values()].map(async (target) => {
        const label = `${target.name}${target.entry.description === undefined ? '' : ` (${target.entry.description})`}`
        try {
          const { platform, arch, hostname, home } = await target.info(config.checkTimeoutMs)
          return `${label}: online, ${platform} ${arch}, host ${hostname}, home ${home}`
        } catch (error) {
          if (error instanceof MachineRefusedError) return `${label}: online, but it rejected the hub: ${error.message}`
          const last = target.lastAnswerAt === undefined ? 'no answer since the hub started' : `last answer ${new Date(target.lastAnswerAt).toISOString()}`
          return `${label}: offline, ${last}; ${(error as Error).message}`
        }
      }))
      return lines.join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'machine_wait',
    host: 'independent',
    description: 'Start a background job that finishes when a machine is online. You are notified then; no need to poll.',
    parameters: { machine },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const id = work.start(owner(exec), { kind: 'wait', machine: args.machine, command: '', workdir: '', description: `wait for ${args.machine}` })
      return Promise.resolve(`Waiting for ${args.machine} as background job ${id}.`)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'read',
    host: 'independent',
    description: 'Read a UTF-8 text file on a machine and return line-numbered content.',
    parameters: {
      machine,
      file_path: filePath,
      offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
      limit: { type: 'number', description: 'Maximum number of lines to return. Defaults to 2000.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { text, version } = await remote('read', args, exec)
      if (version !== undefined) seen(exec).set(`${args.machine}:${args.file_path}`, version)
      return text
    },
  }))

  registerReadImage(ctx, { machine, file_path: filePath }, (args, exec) => remote('read_image', args, exec))

  const change = async (tool: 'write' | 'edit', args: { machine: string; file_path: string }, exec: ToolExecution): Promise<string> => {
    const known = seen(exec)
    const key = `${args.machine}:${args.file_path}`
    const before = known.get(key)
    const { text, version } = await remote(tool, { ...args, ...before === undefined ? {} : { version: before } }, exec, true)
    if (version !== undefined) known.set(key, version)
    return text
  }

  ctx.tools.register(defineTool({
    name: 'write',
    host: 'independent',
    description: 'Create or fully replace a UTF-8 text file on a machine. Read an existing file first; the write is refused if the file changed since.',
    parameters: { machine, file_path: filePath, content: { type: 'string', required: true, description: 'Full UTF-8 text content to write.' } },
    output: TEXT_OUTPUT,
    execute: (args, exec) => change('write', args, exec),
  }))

  ctx.tools.register(defineTool({
    name: 'edit',
    host: 'independent',
    description: 'Edit a UTF-8 text file on a machine by replacing literal text. Read the file first; the edit is refused if the file changed since.',
    parameters: {
      machine,
      file_path: filePath,
      old_string: { type: 'string', required: true, description: 'Literal text to replace.' },
      new_string: { type: 'string', required: true, description: 'Literal replacement text. Use an empty string to delete the match.' },
      replace_all: { type: 'boolean', description: 'Replace all matches. Defaults to false; when false, old_string must appear exactly once.' },
    },
    output: TEXT_OUTPUT,
    execute: (args, exec) => change('edit', args, exec),
  }))

  ctx.tools.register(defineTool({
    name: 'glob',
    host: 'independent',
    description: 'Find files on a machine whose paths match a glob pattern, including hidden and ignored files. Returns up to 100 paths in modification-time order.',
    parameters: {
      machine,
      pattern: { type: 'string', required: true, description: 'Glob pattern, such as "**/*.ts". A pattern with no "/" matches the file name at any depth.' },
      path: { type: 'string', required: true, description: 'Absolute directory to search in.' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => (await remote('glob', args, exec)).text,
  }))

  ctx.tools.register(defineTool({
    name: 'grep',
    host: 'independent',
    description: 'Search file contents on a machine with a ripgrep regular expression. Returns up to 250 matching lines with line numbers, grouped by file.',
    parameters: {
      machine,
      pattern: { type: 'string', required: true, description: 'Regular expression to search for (ripgrep syntax).' },
      path: { type: 'string', required: true, description: 'Absolute file or directory to search.' },
      include: { type: 'string', description: 'One glob filter for which files to search, such as "*.ts".' },
    },
    output: TEXT_OUTPUT,
    execute: async (args, exec) => (await remote('grep', args, exec)).text,
  }))

  for (const [shell, label] of [['bash', 'bash'], ['pwsh', 'PowerShell']] as const) ctx.tools.register(defineTool({
    name: shell,
    host: 'independent',
    description: `Run a ${label} command on a ${shell === 'pwsh' ? 'Windows machine' : 'macOS or Linux machine'}. A command that takes longer than ${Math.round(config.foregroundMs / 1_000)} seconds continues as a background job; you are notified when it finishes, and read it with job_output.`,
    parameters: {
      machine,
      command: { type: 'string', required: true, description: `The ${label} command to execute.` },
      workdir: { type: 'string', required: true, description: 'Absolute directory on that machine to run in.' },
      description: { type: 'string', required: true, description: 'What the command does, in 5-10 words, shown to the user.' },
      run_in_background: { type: 'boolean', description: 'Return a job id at once, for servers and other commands that do not end.' },
      tty: { type: 'boolean', description: 'Run a program that needs input. Returns its first screen and a job id for machine_input.' },
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const agent = owner(exec)
      const id = work.start(agent, {
        kind: 'command', machine: args.machine, command: args.command, workdir: args.workdir, description: args.description,
        ...shell === 'pwsh' ? { shell } : {},
        ...args.tty === true ? { tty: true as const } : {},
      })
      if (args.run_in_background === true) return `Started as background job ${id} on ${args.machine}.`
      if (args.tty === true) {
        return showTerminal(ctx, work, { agent, id, startMs: config.foregroundMs, waitMs: config.terminalWaitMs }, exec.signal)
      }
      let view
      try {
        view = await ctx.jobs.wait(id, config.foregroundMs, agent.id, exec.signal)
      } catch (error) {
        if (isStopRequested(exec.signal)) ctx.jobs.kill(id, agent.id, 'tool call aborted')
        throw error
      }
      const { chunks, lossy } = ctx.jobs.read(id, agent.id)
      const text = `${lossy ? '[earlier output omitted]\n' : ''}${chunks.map(chunk => chunk.text).join('')}`
      const body = text === '' || text.endsWith('\n') ? text : `${text}\n`
      if (view.status === 'running' || view.status === 'stopping') {
        return `${body}[background job ${id}: ${view.progress ?? `started on ${args.machine}`}. You will be notified when it finishes.]`
      }
      ctx.jobs.remove(id, agent.id)
      if (view.status === 'failed') throw new HarnessError(`${body}${view.detail ?? 'the command failed'}`, 'MACHINE_COMMAND_FAILED')
      return `${body}[${view.detail ?? view.status}]`
    },
  }))

  registerTerminalInput(ctx, work, config.terminalWaitMs)
}
