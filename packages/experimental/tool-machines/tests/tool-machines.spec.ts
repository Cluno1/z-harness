import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { brandString } from '@deepseek-ai/dsh-brand'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as Executor from '@deepseek-ai/dsh-tool-executor'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import * as ToolMachines from '../src/index.ts'

/** A model that only acknowledges, keeping every request it was woken with. */
class QuietModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  seesImages = true

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...await super.resolveModel(provider, model), inputModalities: this.seesImages ? ['text', 'image'] : ['text'] }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

let home: string
let work: string
let port: number
let executor: Context | undefined
let hub: { ctx: Context; agent: Agent; model: QuietModel; closeSession: () => Promise<void> } | undefined

/** Sessions the hub opened by itself. */
let opened: string[] = []
/** A hub that may have no open Session. */
let unopened: Context | undefined

async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const { port: free } = server.address() as AddressInfo
  await new Promise((resolve) => { server.close(resolve) })
  return free
}

async function online(): Promise<void> {
  const ctx = new Context()
  for (const plugin of [PersistedSessionData, SessionProjectionRegistry, SystemPrompt, ToolRuntime]) await ctx.plugin(plugin)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(WorkingDirectory)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ShellEnv)
  await ctx.plugin(LocalBashExecutor)
  await ctx.plugin(ToolBash)
  await ctx.plugin(ToolFs, { readImage: false, applyPatch: false })
  await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })
  await ctx.plugin(Executor, { port, stateDir: join(home, 'executor'), tokenFile: join(home, 'token') } as Executor.Config)
  executor = ctx
}

async function offline(): Promise<void> {
  await executor?.fiber.dispose()
  executor = undefined
}

/** @param previousRun - how the last hub ended; given, the hub starts without an open Session, as a real one does. */
async function openHub(overrides: Partial<ToolMachines.Config> = {}, previousRun?: 'settled' | 'unsettled'): Promise<void> {
  const ctx = new Context()
  const model = new QuietModel()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionData)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs)
  await ctx.plugin(LocalAttachmentStore, { dshHome: join(home, 'hub-home') })
  await ctx.plugin(ToolMachines, {
    machinesFile: join(home, 'machines.json'), stateDir: join(home, 'hub'),
    foregroundMs: 3_000, runningIntervalMs: 200, offlineIntervalMs: 200, offlineAfterMisses: 2, ...overrides,
  } as ToolMachines.Config)
  ctx.llm.registerAdapter(['mock'], model)
  if (previousRun === undefined) {
    await openSession(ctx, model)
    return
  }
  opened = []
  ctx.provide('sessionAutoResume', { watch: async function* () { yield await Promise.resolve({ previousRun }) } } as never)
  ctx.provide('sessionController', {
    resolveAgent: async (id: string) => {
      opened.push(id)
      if (id !== 's1') return { error: new Error('no such Session') }
      await openSession(ctx, model)
      return { agent: hub!.agent }
    },
  } as never)
  unopened = ctx
}

async function openSession(ctx: Context, model: QuietModel): Promise<void> {
  const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('s1'), agentOptions: { provider: 'mock', model: 'mock' } })
  hub = { ctx, model, agent: handle.agent, closeSession: async () => { await handle.dispose() } }
}

async function closeHub(): Promise<void> {
  await hub?.ctx.fiber.dispose()
  await unopened?.fiber.dispose()
  hub = undefined
  unopened = undefined
}

let calls = 0
async function call(
  name: string, args: object, agent = hub!.agent, signal = new AbortController().signal,
): Promise<{ isError: boolean; text: string; blocks: string[] }> {
  const batch = await hub!.ctx.tools.execute({
    calls: [{ type: 'tool-call', id: brandString<ToolCallId>(`c${calls += 1}`), name, arguments: JSON.stringify({ ...name === 'machine_list' ? {} : { machine: 'mac' }, ...args }) }],
    agent,
    signal,
  })
  const { result } = batch.results[0]!
  return { isError: result.isError, blocks: result.content.map(block => block.type), text: result.content.map(block => block.type === 'text' ? block.text : '').join('') }
}

const bash = (command: string, extra: object = {}): ReturnType<typeof call> =>
  call('bash', { command, workdir: work, description: 'test command', ...extra })
const jobIn = (text: string): JobId => brandString<JobId>(/machine-[0-9a-f]{16}/.exec(text)![0])
const told = (): string => JSON.stringify(hub!.model.requests.at(-1)?.messages ?? [])
const file = (name: string): Promise<string> => readFile(join(work, name), 'utf8')
const unfinished = async (): Promise<string[]> => (await readdir(join(home, 'hub'))).filter(name => name.endsWith('.json'))
const eventually = (check: () => unknown): Promise<unknown> => vi.waitFor(check, { timeout: 15_000, interval: 50 })

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  home = await mkdtemp(join(tmpdir(), 'tool-machines-'))
  work = join(home, 'work')
  await mkdir(work)
  port = await freePort()
  await writeFile(join(home, 'machines.json'), JSON.stringify({
    machines: [{ name: 'mac', url: `http://127.0.0.1:${port}`, tokenFile: join(home, 'token'), description: 'laptop' }],
  }))
})

afterEach(async () => {
  await closeHub()
  await offline()
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('tool machines', { timeout: 40_000 }, () => {
  it('reads, searches, changes files and runs commands on the named machine', async () => {
    await online()
    await openHub()
    expect((await call('machine_list', {})).text).toMatch(/mac \(laptop\): online, \w+ \w+, host .+, home \//)
    const file_path = join(work, 'a.txt')
    expect((await call('write', { file_path, content: 'one\n' })).isError).toBe(false)
    expect((await call('edit', { file_path, old_string: 'one', new_string: 'two' })).isError).toBe(false)
    expect((await call('read', { file_path })).text).toContain('two')
    expect((await call('glob', { pattern: '*.txt', path: work })).text).toContain('a.txt')
    expect((await call('grep', { pattern: 'two', path: work })).text).toContain('Found 1 match')
    expect((await bash('cat a.txt; exit 3')).text).toBe('two\n[exit code: 3]')
    expect(await unfinished()).toEqual([])
    expect((await call('read', { machine: 'other', file_path })).isError).toBe(true)
  })

  it('runs nothing when the command is written for another shell', async () => {
    await online()
    await openHub()
    const refused = await call('pwsh', { command: 'echo hi > made', workdir: work, description: 'wrong shell' })
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('this machine has no pwsh; nothing ran') as string })
    expect(await readdir(work)).toEqual([])
    expect(await readdir(join(home, 'hub')).then(files => files.filter(file => file.endsWith('.json')))).toEqual([])
  })

  it('shows an image to a model that can see, and transfers nothing for one that cannot', async () => {
    await online()
    await openHub()
    const file_path = join(work, 'big.png')
    await writeFile(file_path, await sharp({ create: { width: 3000, height: 3000, channels: 3, background: '#0a0' } }).png().toBuffer())
    const look = async (options: object = {}): Promise<{ text: string; blocks: string[] }> => {
      const { text, blocks } = await call('read_image', { file_path, ...options })
      return { text, blocks }
    }
    const whole = await look()
    expect(whole.blocks).toEqual(['text', 'image'])
    expect(whole.text).toMatch(/3000x3000.*Shown to you at 2048x2048; crop uses pixels of the original 3000x3000/)
    expect((await look({ crop: { x: 100, y: 100, width: 50, height: 40 } })).text).toMatch(/50x40(?!.*Shown to you)/)
    expect((await look({ max_bytes: 10 })).text).toContain('pass compress')
    hub!.model.seesImages = false
    await offline()
    expect((await look()).text).toContain('does not accept images')
  })

  it('runs a program that asks questions and finishes it without waking the Agent again', async () => {
    await online()
    await openHub()
    const asked = await bash('read -p "Name: " n; read -s -p "Password: " p; echo; echo "$n ${#p}" > answer; echo saved; exit 5', { tty: true })
    expect(asked.text).toMatch(/^Name:\n\[job machine-[0-9a-f]{16}: running, waiting, cursor at line 1, column 7\]$/)
    const job_id = jobIn(asked.text)
    const answer = (input: object): ReturnType<typeof call> => call('machine_input', { machine: undefined, job_id, ...input })
    expect((await answer({ text: 'bob', keys: ['enter'] })).text).toMatch(/^Name: bob\nPassword:\n/)
    expect((await answer({})).text).toMatch(/Password:\n/)
    const other = await hub!.ctx.agents.create({ sessionId: brandString<SessionId>('s2'), agentOptions: { provider: 'mock', model: 'mock' } })
    expect((await call('machine_input', { machine: undefined, job_id, text: 'x', keys: ['enter'] }, other.agent)).text).toContain('not a running job')
    await other.dispose()
    expect((await answer({ text: 's3cret', keys: ['enter'] })).text).toMatch(/saved\n\[job .* ended: exit code: 5\]$/)
    expect(await file('answer')).toBe('bob 6\n')
    expect(await unfinished()).toEqual([])
    for (const name of await readdir(join(home, 'hub'))) expect(await readFile(join(home, 'hub', name), 'utf8')).not.toContain('s3cret')
    expect(hub!.ctx.jobs.list(hub!.agent.id)).toEqual([])
    expect(hub!.model.requests).toEqual([])
    expect((await answer({ keys: ['enter'] })).isError).toBe(true)
    const plain = jobIn((await bash('sleep 5', { run_in_background: true })).text)
    expect((await call('machine_input', { machine: undefined, job_id: plain, text: 'x' })).text).toContain('tty: true')
  })

  it('types an input once when the reply to it is lost', async () => {
    await online()
    let dropped = 0
    const relay = createHttpServer((incoming, outgoing) => {
      const chunks: Buffer[] = []
      incoming.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      incoming.on('end', () => {
        const body = Buffer.concat(chunks)
        const forwarded = httpRequest({ port, host: '127.0.0.1', path: incoming.url, method: incoming.method, headers: incoming.headers }, (reply) => {
          if (dropped === 0 && body.includes('job_input')) {
            dropped += 1
            reply.resume().on('end', () => { incoming.socket.destroy() })
            return
          }
          outgoing.writeHead(reply.statusCode!, reply.headers)
          reply.pipe(outgoing)
        })
        forwarded.end(body)
      })
    })
    await new Promise<void>((resolve) => { relay.listen(0, '127.0.0.1', resolve) })
    try {
      await writeFile(join(home, 'machines.json'), JSON.stringify({
        machines: [{ name: 'mac', url: `http://127.0.0.1:${(relay.address() as AddressInfo).port}`, tokenFile: join(home, 'token') }],
      }))
      await openHub()
      const job_id = jobIn((await bash('while read -p "> " x; do echo "$x" >> typed; done', { tty: true })).text)
      expect((await call('machine_input', { machine: undefined, job_id, text: 'yes', keys: ['enter'] })).text).toMatch(/^> yes\n>\n/)
      expect(dropped).toBe(1)
      expect(await file('typed')).toBe('yes\n')
      hub!.ctx.jobs.kill(brandString<JobId>(job_id), hub!.agent.id)
      await eventually(async () => { expect(await unfinished()).toEqual([]) })
    } finally {
      relay.closeAllConnections()
      await new Promise((resolve) => { relay.close(resolve) })
    }
  })

  it('keeps a program usable while its machine is away and after the hub restarts', async () => {
    await online()
    await offline()
    await openHub({ foregroundMs: 300 })
    const waiting = await bash('read -p "Name: " n; echo "$n" > answer', { tty: true })
    expect(waiting.text).toContain('waiting for mac')
    const early = await call('machine_input', { machine: undefined, job_id: jobIn(waiting.text), text: 'x' })
    expect(early).toMatchObject({ isError: true })
    expect(early.text).toContain('Nothing was typed')
    await online()
    await eventually(async () => { expect((await call('machine_input', { machine: undefined, job_id: jobIn(waiting.text) })).text).toMatch(/^Name:/) })
    await closeHub()
    await openHub()
    const [resumed] = hub!.ctx.jobs.list(hub!.agent.id)
    await offline()
    const lost = await call('machine_input', { machine: undefined, job_id: resumed!.id, text: 'x' })
    expect(lost.text).toContain('Nothing was typed')
    await online()
    expect((await call('machine_input', { machine: undefined, job_id: resumed!.id, text: 'eve', keys: ['enter'] })).text).toContain('exit code: 0')
    expect(await file('answer')).toBe('eve\n')
  })

  it('never overwrites content the Agent has not seen', async () => {
    await online()
    await openHub()
    const file_path = join(work, 'a.txt')
    await writeFile(file_path, 'user\n')
    expect((await call('write', { file_path, content: 'x' })).text).toContain('read it first')
    await call('read', { file_path })
    await writeFile(file_path, 'user changed it\n')
    expect((await call('edit', { file_path, old_string: 'user', new_string: 'x' })).text).toContain('nothing was written')
    expect(await file('a.txt')).toBe('user changed it\n')
    await call('read', { file_path })
    expect((await call('write', { file_path, content: 'merged\n' })).isError).toBe(false)
    expect(await file('a.txt')).toBe('merged\n')
  })

  it('leaves a long command in the background and wakes the Agent with its output', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    const started = await bash('echo first; sleep 1.5; echo last')
    expect(started.text).toContain('You will be notified')
    await eventually(() => { expect(told()).toContain('last') })
    expect(told()).toContain('exit code: 0')
    expect(await unfinished()).toEqual([])
  })

  it('keeps following a command while its executor is away', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    await bash('echo first; sleep 2; echo last; echo ran >> runs')
    await offline()
    await eventually(() => { expect(told()).toContain('mac is offline or unreachable') })
    await online()
    await eventually(() => { expect(told()).toContain('last') })
    expect(JSON.stringify(hub!.model.requests)).toContain('back online')
    expect(await file('runs')).toBe('ran\n')
    const history = (await readdir(join(home, 'hub'))).find(name => name.endsWith('.checks.jsonl'))!
    const checks = (await readFile(join(home, 'hub', history), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { at: string; ok: boolean })
    expect(new Set(checks.map(check => check.ok))).toEqual(new Set([true, false]))
    expect(checks.every(check => !Number.isNaN(Date.parse(check.at)))).toBe(true)
  })

  it('registers a command for an offline machine and starts it once when it is back', async () => {
    await online()
    await offline()
    await openHub({ foregroundMs: 300 })
    expect((await call('machine_list', {})).text).toContain('offline')
    expect((await call('read', { file_path: join(work, 'a') })).text).toContain('machine_wait')
    const id = jobIn((await bash('echo ran >> runs')).text)
    const waiting = jobIn((await call('machine_wait', {})).text)
    await eventually(() => { expect(hub!.ctx.jobs.get(id, hub!.agent.id).progress).toContain('waiting for mac') })
    await online()
    await eventually(() => {
      expect(hub!.ctx.jobs.get(id, hub!.agent.id)).toMatchObject({ status: 'completed', exitCode: 0 })
      expect(hub!.ctx.jobs.get(waiting, hub!.agent.id).status).toBe('completed')
    })
    expect(await file('runs')).toBe('ran\n')
  })

  it('picks up running commands after the hub restarts', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    const before = jobIn((await bash('echo first; sleep 2; echo last; echo ran >> runs')).text)
    await closeHub()
    expect(await unfinished()).toHaveLength(1)
    await openHub()
    const [resumed] = hub!.ctx.jobs.list(hub!.agent.id)
    expect(JSON.stringify(hub!.agent.inbox.nextStep)).toContain(`${before} is now ${resumed!.id}`)
    await eventually(() => { expect(told()).toContain('first\\nlast') })
    expect(await file('runs')).toBe('ran\n')
    expect(await unfinished()).toEqual([])
  })

  it('opens Sessions with unfinished commands by itself when the hub starts', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    await bash('echo first; sleep 2; echo last; echo ran >> runs')
    const [name] = await unfinished()
    await closeHub()
    const record = JSON.parse(await readFile(join(home, 'hub', name!), 'utf8')) as object
    await writeFile(join(home, 'hub', 'lost.json'), JSON.stringify({ ...record, id: 'lost', session: 'deleted' }))
    await writeFile(join(home, 'hub', 'stopped.json'), JSON.stringify({ ...record, id: 'stopped', session: 's2', stopping: true }))
    await openHub({}, 'settled')
    await eventually(() => { expect(hub).toBeDefined() })
    await eventually(() => { expect(told()).toContain('first\\nlast') })
    expect(opened.toSorted()).toEqual(['deleted', 's1'])
    expect(hub!.model.requests).toHaveLength(1)
    expect(await file('runs')).toBe('ran\n')
    await eventually(async () => { expect(await unfinished()).toEqual(['lost.json']) })
  })

  it('opens nothing by itself after a hub that stopped soon after its start', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    await bash('sleep 1; echo ran >> runs')
    await closeHub()
    await openHub({}, 'unsettled')
    await eventually(async () => { expect(await file('runs')).toBe('ran\n') })
    expect(opened).toEqual([])
    expect(await unfinished()).toHaveLength(1)
  })

  it('leaves commands running when only the Session closes', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    await bash('echo first; sleep 2; echo last; echo ran >> runs')
    await hub!.closeSession()
    expect(await unfinished()).toHaveLength(1)
    await openSession(hub!.ctx, hub!.model)
    await eventually(() => { expect(told()).toContain('first\\nlast') })
    expect(await file('runs')).toBe('ran\n')
  })

  it('stops a command on request, also when the machine is away at that moment', async () => {
    await online()
    await openHub({ foregroundMs: 300 })
    const id = jobIn((await bash('sleep 3; echo ran >> runs')).text)
    await offline()
    hub!.ctx.jobs.kill(id, hub!.agent.id)
    await eventually(() => { expect(hub!.ctx.jobs.get(id, hub!.agent.id).status).toBe('killed') })
    expect(await unfinished()).toHaveLength(1)
    await closeHub()
    await openHub()
    expect(hub!.ctx.jobs.list(hub!.agent.id)).toEqual([])
    await online()
    await eventually(async () => { expect(await unfinished()).toEqual([]) })
    await new Promise(resolve => setTimeout(resolve, 3_000))
    await expect(file('runs')).rejects.toThrow('ENOENT')
  })

  it('stops a command when its call is cancelled, but not when the hub closes', async () => {
    await online()
    await openHub({ foregroundMs: 20_000 })
    for (const [reason, survives] of [['user', false], ['disposed', true]] as const) {
      for (const tty of [false, true]) {
        const marker = `${reason}-${tty}`
        const cancel = new AbortController()
        const command = `touch ${marker}-started; for i in $(seq 20); do echo $i; sleep 0.1; done; touch ${marker}-ended`
        const running = call('bash', { command, workdir: work, description: marker, tty }, hub!.agent, cancel.signal)
        await eventually(async () => { expect(await readdir(work)).toContain(`${marker}-started`) })
        cancel.abort({ kind: reason })
        await running
        await eventually(async () => { expect(await unfinished()).toEqual([]) })
        expect((await readdir(work)).includes(`${marker}-ended`)).toBe(survives)
      }
    }
  })

  it('tells the user about a silent command and about a rejected token', async () => {
    await online()
    await openHub({ foregroundMs: 100, stalledAfterMs: 500 })
    await bash('sleep 30', { run_in_background: true })
    await eventually(() => { expect(told()).toContain('may be stuck') })
    await writeFile(join(home, 'token'), 'x'.repeat(64))
    expect((await call('read', { file_path: join(work, 'a') })).text).toContain('rejected the hub')
    expect((await call('machine_list', {})).text).toContain('online, but it rejected')
    await eventually(() => { expect(told()).toContain('valid bearer token') })
  })

  it('refuses an unusable machines file', async () => {
    const entry = { name: 'mac', url: 'http://127.0.0.1:1', tokenFile: join(home, 'token') }
    for (const machines of [[], [entry, entry], [{ ...entry, tokenFile: 'relative' }], [{ ...entry, url: 'ftp://x' }], [{ ...entry, name: 'a b' }]]) {
      await writeFile(join(home, 'machines.json'), JSON.stringify({ machines }))
      await expect(openHub()).rejects.toThrow('tool-machines')
    }
  })
})
