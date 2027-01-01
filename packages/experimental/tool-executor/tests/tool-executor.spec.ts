import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import type { ReplyImage } from '../src/images.ts'
import * as Executor from '../src/index.ts'
import { environmentFor51, SHELL } from '../src/platform.ts'
import type { TerminalScreen } from '../src/terminal.ts'

interface Body {
  isError?: boolean
  text: string
  version?: string
  started?: boolean
  complete?: boolean
  nextOffset: number
  jobs: { id: string }[]
  job: { status: string; exitCode?: number; error?: string }
  image: ReplyImage
  screen?: TerminalScreen
  repeated?: boolean
  settled?: boolean
  error: { code: string; message: string }
}
interface Reply { status: number; body: Body }
interface Listing { guide: string; tools: { name: string; parameters: { properties: object } }[] }

let home: string
let work: string
let ctx: Context | undefined
let url: string
let token: string
let serving = false

async function boot(overrides: Partial<Executor.Config> = {}, tools = true, lateRegistry = false): Promise<void> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    ctx = new Context()
    await ctx.plugin(PersistedSessionData)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    if (!lateRegistry) await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalFileSystem)
    await ctx.plugin(WorkingDirectory)
    await ctx.plugin(LocalSubprocessRuntime)
    if (tools) await ctx.plugin(ToolFs, { readImage: false, applyPatch: false })
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })
    const config = { port: 0, stateDir: join(home, 'state'), tokenFile: join(home, 'token'), ...overrides } as Executor.Config
    const started = ctx.plugin(Executor, config)
    if (lateRegistry) await ctx.plugin(NativeToolRegistry)
    await started
    url = /https?:\/\/\S+/.exec(String(log.mock.calls.at(-1)?.[0]))![0]
    token = (await readFile(join(home, 'token'), 'utf8')).trim()
    serving = true
  } finally {
    log.mockRestore()
  }
}

async function stop(): Promise<void> {
  serving = false
  await ctx?.fiber.dispose()
  ctx = undefined
}

async function call(tool: string, input: unknown, bearer = token): Promise<Reply> {
  const response = await fetch(`${url}/v1/call`, {
    method: 'POST', headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ tool, input }),
  })
  return { status: response.status, body: await response.json() as Body }
}

const bash = (command: string, id?: string): Promise<Reply> => call('bash', { command, workdir: work, ...id === undefined ? {} : { id } })

const terminal = (command: string, id: string): Promise<Reply> => call('bash', { command, workdir: work, id, tty: true })
const type = (id: string, input_id: string, input: object): Promise<Reply> => call('job_input', { id, input_id, ...input })

async function shows(id: string, text: string | RegExp): Promise<TerminalScreen> {
  return vi.waitFor(async () => {
    const { screen } = (await call('job_output', { id, screen: true })).body
    expect(screen?.text).toMatch(text)
    return screen!
  }, { timeout: 10_000, interval: 50 })
}

async function finished(id: string): Promise<Body> {
  return vi.waitFor(async () => {
    const { body } = await call('job_output', { id })
    expect(body.complete).toBe(true)
    return body
  }, { timeout: 10_000, interval: 50 })
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-tool-executor-'))
  work = join(home, 'work dir')
  await mkdir(work)
})

afterEach(async () => {
  // Commands outlive the executor, so one left by a failed test would run on and be counted by the next.
  if (serving) {
    for (const { id } of (await call('job_list', {})).body.jobs) await call('job_kill', { id })
  }
  await stop()
  process.exitCode = undefined
  await rm(home, { recursive: true, force: true })
})

const windows = process.platform === 'win32'
/** Tests whose commands are written for bash. */
const posix = it.skipIf(windows)

describe('tool executor', { timeout: 30_000 }, () => {
  it('gives every authenticated caller the same result and refuses the rest', async () => {
    await boot()
    expect(ctx!.get('agents')).toBeUndefined()
    await writeFile(join(work, 'a.txt'), 'hello\n')
    const input = { file_path: join(work, 'a.txt') }
    const viaFetch = await call('read', input)
    const { stdout } = await promisify(execFile)('curl', [
      '-s', '-H', `Authorization: Bearer ${token}`, '-d', JSON.stringify({ tool: 'read', input }), `${url}/v1/call`,
    ])
    expect(viaFetch.body).toEqual(JSON.parse(stdout))
    expect(viaFetch.body.text).toContain('hello')
    expect((await call('read', input, 'wrong')).status).toBe(401)
    expect((await fetch(`${url}/v1/tools`)).status).toBe(401)
    if (!windows) expect((await stat(join(home, 'token'))).mode & 0o777).toBe(0o600)

    const info = await fetch(`${url}/v1/info`, { headers: { authorization: `Bearer ${token}` } })
    expect(await info.json()).toMatchObject({ platform: process.platform, home: homedir() })
    expect((await fetch(`${url}/v1/info`)).status).toBe(401)

    const listed = await (await fetch(`${url}/v1/tools`, { headers: { authorization: `Bearer ${token}` } })).json() as Listing
    expect(listed.tools.map(tool => tool.name)).toEqual(
      ['read', 'read_image', 'glob', 'grep', 'write', 'edit', SHELL, 'job_output', 'job_input', 'job_list', 'job_kill'])
    expect(Object.keys(listed.tools.find(tool => tool.name === 'write')!.parameters.properties)).toEqual(['file_path', 'content', 'version'])

    expect((await call('glob', { pattern: '*.txt', path: work })).body.text).toContain('a.txt')
    expect((await call('grep', { pattern: 'hello', path: work })).body.text).toContain('Found 1 match')
  })

  it('refuses malformed calls', async () => {
    await boot({ maxRequestBytes: 2_000 })
    expect((await call('nope', {})).body.error.code).toBe('UNKNOWN_TOOL')
    expect((await call('read', { file_path: 'relative' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('glob', { pattern: '*' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call(SHELL, { command: 'id' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call(SHELL, { command: 'id', workdir: join(work, 'gone') })).body.error.code).toBe('INVALID_INPUT')
    expect((await call(SHELL, { command: 'id', workdir: work, timeout: 1 })).body.error.message).toContain('unknown field')
    expect((await call(SHELL, { command: 'id', workdir: work, id: '../escape' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('job_output', { id: 'missing' })).status).toBe(404)
    expect((await call('write', { file_path: join(work, 'big'), content: 'x'.repeat(3_000) })).status).toBe(413)
    expect((await call('read', { file_path: join(work, 'gone') })).body.isError).toBe(true)
  })

  it('changes a file only at the version the caller read', async () => {
    await boot()
    const file_path = join(work, 'config.txt')
    const created = (await call('write', { file_path, content: 'port=3000\n' })).body
    expect(created.isError).toBe(false)
    const { version } = (await call('read', { file_path })).body
    expect(version).toBe(created.version)
    expect((await call('write', { file_path, content: 'lost' })).body.error.code).toBe('VERSION_REQUIRED')

    await writeFile(file_path, 'port=3000\npassword=abc\n')
    expect((await call('write', { file_path, content: 'port=8080\n', version })).body.error.code).toBe('VERSION_CONFLICT')
    expect((await call('edit', { file_path, old_string: '3000', new_string: '8080', version })).status).toBe(409)
    expect(await readFile(file_path, 'utf8')).toBe('port=3000\npassword=abc\n')

    const current = (await call('read', { file_path })).body.version
    const edited = (await call('edit', { file_path, old_string: '3000', new_string: '8080', version: current })).body
    expect(edited.isError).toBe(false)
    expect(await readFile(file_path, 'utf8')).toBe('port=8080\npassword=abc\n')
    expect((await call('read', { file_path })).body.version).toBe(edited.version)
    expect((await call('write', { file_path: join(work, 'gone'), content: 'x', version })).body.error.code).toBe('VERSION_CONFLICT')

    const race = await Promise.all(['one', 'two'].map(content => call('write', { file_path, content, version: edited.version })))
    expect(race.map(reply => reply.status).sort()).toEqual([200, 409])
  })

  it('returns an image untouched unless asked to crop or compress it', async () => {
    await boot()
    const file_path = join(work, 'a.png')
    // Left half red, right half blue.
    const source = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#f00' } })
      .composite([{ input: { create: { width: 200, height: 200, channels: 3, background: '#00f' } }, left: 200, top: 0 }]).removeAlpha().png().toBuffer()
    await writeFile(file_path, source)
    const read = async (options: object = {}): Promise<Reply> => call('read_image', { file_path, ...options })
    const { body } = await read()
    expect(Buffer.from(body.image.data, 'base64').equals(source)).toBe(true)
    expect(body.image).toMatchObject({ mediaType: 'image/png', width: 400, height: 200, bytes: source.length })

    const small = (await read({ compress: { max_side: 100, quality: 50 } })).body.image
    expect(small).toMatchObject({ mediaType: 'image/jpeg', width: 100, height: 50, original: { width: 400, height: 200, bytes: source.length } })
    expect((await read({ compress: { max_side: 9000, format: 'webp' } })).body.image).toMatchObject({ mediaType: 'image/webp', width: 400 })

    const part = (await read({ crop: { x: 300, y: 10, width: 500, height: 20 } })).body.image
    expect(part).toMatchObject({ mediaType: 'image/png', width: 100, height: 20 })
    expect([...(await sharp(Buffer.from(part.data, 'base64')).raw().toBuffer()).subarray(0, 3)]).toEqual([0, 0, 255])
  })

  it('limits the returned image, not the file', async () => {
    await boot()
    const file_path = join(work, 'noise.png')
    const pixels = Buffer.from(Array.from({ length: 1900 * 1900 * 3 }, (_, index) => (index * 2654435761) >>> 24))
    const source = await sharp(pixels, { raw: { width: 1900, height: 1900, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
    expect(source.length).toBeGreaterThan(10 * 1024 * 1024)
    await writeFile(file_path, source)
    const refused = await call('read_image', { file_path })
    expect(refused).toMatchObject({ status: 413, body: { error: { code: 'RESULT_TOO_LARGE' } } })
    expect(refused.body.error.message).toContain('1900x1900')
    expect((await call('read_image', { file_path, max_bytes: 0 })).body.image.bytes).toBe(source.length)
    expect((await call('read_image', { file_path, compress: { max_side: 300 } })).body.image.width).toBe(300)
    expect((await call('read_image', { file_path, max_bytes: 10, compress: { max_side: 300 } })).status).toBe(413)
  })

  it('reports and crops a rotated photo as a viewer sees it', async () => {
    await boot()
    const file_path = join(work, 'photo.jpg')
    await writeFile(file_path, await sharp({ create: { width: 300, height: 100, channels: 3, background: '#0f0' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer())
    expect((await call('read_image', { file_path })).body.image).toMatchObject({ width: 100, height: 300 })
    expect((await call('read_image', { file_path, crop: { x: 0, y: 250, width: 100, height: 100 } })).body.image).toMatchObject({ width: 100, height: 50 })
  })

  it('refuses bad image requests and reports unreadable files', async () => {
    await boot()
    const file_path = join(work, 'a.png')
    await writeFile(file_path, await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).png().toBuffer())
    for (const options of [
      { file_path: 'a.png' }, { compress: { size: 1 } }, { compress: 80 }, { compress: { quality: 0 } }, { compress: { max_side: 0 } },
      { compress: { format: 'bmp' } }, { crop: { x: 0, y: 0, width: 5 } }, { crop: { x: 0, y: 0, width: 0, height: 5 } }, { crop: { x: 10, y: 0, width: 5, height: 5 } },
    ]) expect(await call('read_image', { file_path, ...options }), JSON.stringify(options)).toMatchObject({ status: 400, body: { error: { code: 'INVALID_INPUT' } } })
    await writeFile(join(work, 'text.png'), 'not an image')
    await writeFile(join(work, 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"/>')
    for (const name of ['text.png', 'a.svg', 'missing.png', '.']) {
      expect((await call('read_image', { file_path: join(work, name) })).body, name).toMatchObject({ isError: true })
    }
  })

  posix('runs a repeated id once and lets output be read again', async () => {
    await boot()
    const command = 'echo run >> count; printf "héllo\\n"; echo problem >&2; exit 3'
    const replies = await Promise.all([bash(command, 'step-1'), bash(command, 'step-1')])
    expect(replies.map(reply => reply.body.started).sort()).toEqual([false, true])
    const first = await finished('step-1')
    expect(first.text).toBe('héllo\nproblem\n')
    expect(first.job).toMatchObject({ status: 'exited', exitCode: 3, signal: null })
    expect((await call('job_output', { id: 'step-1' })).body.text).toBe(first.text)
    expect((await bash(command, 'step-1')).body.started).toBe(false)
    expect(await readFile(join(work, 'count'), 'utf8')).toBe('run\n')
    expect((await bash('echo other', 'step-1')).body.error.code).toBe('JOB_ID_CONFLICT')

    let collected = ''
    let offset = 0
    for (let complete = false; !complete;) {
      const part = (await call('job_output', { id: 'step-1', offset, limit: 4 })).body
      collected += part.text
      offset = part.nextOffset
      complete = part.complete === true
    }
    expect(collected).toBe(first.text)
    expect((await call('job_output', { id: 'step-1', offset: 999 })).status).toBe(400)
  })

  posix('keeps a command running across an orderly restart', async () => {
    await boot()
    await bash('echo before; sleep 2; echo after', 'long')
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'long' })).body.text).toBe('before\n') }, { timeout: 5_000 })
    await stop()
    await boot()
    expect((await call('job_output', { id: 'long' })).body.job.status).toBe('running')
    expect((await finished('long')).text).toBe('before\nafter\n')
    expect((await call('job_list', {})).body).toMatchObject({ total: 1, jobs: [{ id: 'long', status: 'exited', exitCode: 0 }] })
  })

  it('keeps credentials of the executor out of commands', async () => {
    vi.stubEnv('PROBE_TOKEN', 'secret')
    vi.stubEnv('DSH_PROBE', 'internal')
    vi.stubEnv('PROBE_PLAIN', 'plain')
    try {
      await boot()
      const command = windows ? '"[$env:PROBE_TOKEN$env:DSH_PROBE$env:PROBE_PLAIN]"' : 'echo "[$PROBE_TOKEN$DSH_PROBE$PROBE_PLAIN]"'
      for (const tty of [false, true]) {
        const { body } = await call(SHELL, { command, workdir: work, tty, wait_ms: 20_000 })
        expect(body.screen?.text ?? body.text.trim()).toBe('[plain]')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  posix('kills a command with its children', async () => {
    await boot({ killGraceMs: 300 })
    await bash('trap "" TERM; sleep 61.7 & echo ready; wait; sleep 61.7', 'stuck')
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'stuck' })).body.text).toBe('ready\n') }, { timeout: 5_000 })
    expect((await call('job_kill', { id: 'stuck' })).body.job).toMatchObject({ status: 'exited', signal: 'SIGKILL', killRequested: true })
    expect(spawnSync('pgrep', ['-f', 'sleep 61.7']).status).toBe(1)
  })

  posix('types an input once, across an executor restart and after the command ended', async () => {
    await boot()
    await terminal('test -t 0 && echo tty; read -p "Name: " n; read -s -p "Password: " p; echo; echo "hi $n ${#p}"; read x; exit 7', 'ask')
    await shows('ask', /tty\nName:$/)
    const first = { text: 'bob', keys: ['enter'] }
    const replies = await Promise.all([type('ask', '1', first), type('ask', '1', first)])
    expect(replies.map(reply => reply.body.repeated).sort()).toEqual([false, true])
    expect((await type('ask', '1', { text: 'eve' })).body.error.code).toBe('INPUT_ID_CONFLICT')
    await shows('ask', /Password:$/)
    await stop()
    await boot()
    expect((await type('ask', '1', first)).body.repeated).toBe(true)
    expect((await type('ask', '2', { text: 's3cret-word', keys: ['enter'] })).body.repeated).toBe(false)
    await shows('ask', /hi bob 11$/)
    await type('ask', '3', { keys: ['enter'] })
    expect((await finished('ask')).job).toMatchObject({ status: 'exited', exitCode: 7, tty: true })
    expect((await call('job_output', { id: 'ask', screen: true })).body.screen!.text).toContain('hi bob 11')
    expect((await type('ask', '3', { keys: ['enter'] })).body).toMatchObject({ repeated: true })
    expect((await type('ask', '4', { keys: ['enter'] }))).toMatchObject({ status: 409, body: { error: { code: 'JOB_NOT_RUNNING' } } })
    const job = join(home, 'state', 'jobs', 'ask')
    for (const name of await readdir(job)) {
      expect(await readFile(join(job, name), 'utf8'), name).not.toContain('s3cret-word')
      expect((await stat(join(job, name))).mode & 0o077, name).toBe(0)
    }
  })

  posix('shows the redrawn screen and presses keys the way the program expects', async () => {
    await boot()
    await writeFile(join(work, 'menu.cjs'), `
      process.stdin.setRawMode(true)
      const got = []
      const draw = () => process.stdout.write('\\x1b[2J\\x1b[H' + JSON.stringify(got))
      process.stdout.write('old text \\x1b[?1h')
      process.stdin.on('data', data => { got.push(String(data)); draw() })
      draw()`)
    await terminal(`"${process.execPath}" menu.cjs`, 'menu')
    await shows('menu', /^\[\]$/)
    await type('menu', 'a', { text: '你好', keys: ['down', 'enter', 'ctrl-c'] })
    const screen = await shows('menu', 'u0003')
    expect(JSON.parse(screen.text)).toEqual(['你好', '\u001BOB', '\r', '\u0003'])
    expect(screen).toMatchObject({ columns: 120, rows: 40, cursor: { y: 0 } })
    expect((await call('job_output', { id: 'menu' })).body.text).toContain('old text')
    await call('job_kill', { id: 'menu' })
  })

  posix('kills everything started inside a terminal', async () => {
    await boot({ killGraceMs: 300 })
    await terminal('bash --norc -i', 'shell')
    await shows('shell', /\$$/)
    await type('shell', '1', { text: 'sleep 63.9 & sleep 64.1', keys: ['enter'] })
    await vi.waitFor(() => { expect(spawnSync('pgrep', ['-f', '^sleep 6(3.9|4.1)']).stdout.toString().trim().split('\n')).toHaveLength(2) }, { timeout: 5_000 })
    expect((await call('job_kill', { id: 'shell' })).body.job).toMatchObject({ status: 'exited', killRequested: true })
    expect(spawnSync('pgrep', ['-f', '^sleep 6(3.9|4.1)']).status).toBe(1)
  })

  posix('returns results in the same reply when asked to wait', async () => {
    await boot()
    const quick = await call('bash', { command: 'sleep 0.3; echo done; exit 4', workdir: work, wait_ms: 10_000 })
    expect(quick.body).toMatchObject({ started: true, text: 'done\n', complete: true, job: { status: 'exited', exitCode: 4 } })
    const slow = await call('bash', { command: 'echo a; sleep 2; echo b', workdir: work, id: 'slow', wait_ms: 500 })
    expect(slow.body).toMatchObject({ text: 'a\n', complete: false, job: { status: 'running' } })
    expect((await call('job_output', { id: 'slow', offset: 2, wait_ms: 10_000 })).body).toMatchObject({ text: 'b\n', complete: true })

    const command = 'read -p "Name: " n; sleep 1; echo "hi $n"; read -s -p "Password: " p; sleep 1; echo; echo in; read x'
    const asked = await call('bash', { command, workdir: work, id: 'ask', tty: true, wait_ms: 10_000 })
    expect(asked.body).toMatchObject({ settled: true, screen: { text: 'Name:' } })
    const secret = 'pw'
    await type('ask', '1', { text: 'bob', keys: ['enter'] })
    await shows('ask', /Password:$/)
    // Nothing is echoed here, so the quiet second before the answer must not count as settled.
    const entered = await type('ask', '2', { text: secret, keys: ['enter'], wait_ms: 10_000 })
    expect(entered.body).toMatchObject({ repeated: false, settled: true, job: { status: 'running' } })
    expect(entered.body.screen!.text).toMatch(/in$/)
    expect((await type('ask', '3', { keys: ['enter'], wait_ms: 10_000 })).body.job).toMatchObject({ status: 'exited', exitCode: 0 })
    const busy = await call('bash', { command: 'while :; do echo x; sleep 0.05; done', workdir: work, id: 'busy', tty: true, wait_ms: 1_000 })
    expect(busy.body).toMatchObject({ settled: false })
    await call('job_kill', { id: 'busy' })
    expect((await call('job_output', { id: 'slow', wait_ms: 600_001 })).status).toBe(400)
  })

  posix('offers the same tools to MCP clients', async () => {
    await boot()
    const connect = async (bearer: string): Promise<Client> => {
      const client = new Client({ name: 'test', version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } }))
      return client
    }
    await expect(connect('wrong')).rejects.toThrow()
    const client = await connect(token)
    try {
      const listed = await (await fetch(`${url}/v1/tools`, { headers: { authorization: `Bearer ${token}` } })).json() as Listing
      expect(client.getInstructions()).toBe(listed.guide)
      expect((await client.listTools()).tools.map(tool => ({ name: tool.name, parameters: tool.inputSchema })))
        .toEqual(listed.tools.map(tool => ({ name: tool.name, parameters: tool.parameters })))
      const run = async (
        name: string, args: Record<string, unknown>,
      ): Promise<{ isError?: boolean; blocks: string[]; types: string[] }> => {
        const { isError, content } = await client.callTool({ name, arguments: args })
        return {
          ...isError === undefined ? {} : { isError },
          blocks: content.map(block => block.type === 'text' ? block.text : ''), types: content.map(block => block.type),
        }
      }
      const command = await run('bash', { command: 'echo hi; exit 2', workdir: work, wait_ms: 10_000 })
      expect(command).toMatchObject({ isError: false })
      expect(command.blocks[0]).toBe('hi\n')
      expect(JSON.parse(command.blocks[1]!)).toMatchObject({ complete: true, job: { exitCode: 2 } })
      const shell = await run('bash', { command: 'read -p "Name: " n', workdir: work, tty: true, wait_ms: 10_000, id: 'm' })
      expect(shell.blocks[0]).toBe('Name:')
      const file_path = join(work, 'a.png')
      await writeFile(file_path, await sharp({ create: { width: 9, height: 5, channels: 3, background: '#fff' } }).png().toBuffer())
      expect(await run('read_image', { file_path })).toMatchObject({ types: ['text', 'image', 'text'] })
      const text = join(work, 'a.txt')
      await writeFile(text, 'one\n')
      expect((await run('write', { file_path: text, content: 'x' }))).toMatchObject({ isError: true, blocks: [expect.stringContaining('VERSION_REQUIRED')] })
      const { version } = JSON.parse((await run('read', { file_path: text })).blocks[1]!) as { version: string }
      expect(await run('write', { file_path: text, content: 'two\n', version })).toMatchObject({ isError: false })
      expect(await readFile(text, 'utf8')).toBe('two\n')
      expect(await run('nope', {})).toMatchObject({ isError: true, blocks: ['UNKNOWN_TOOL: unknown tool: nope'] })
    } finally {
      await client.close()
    }
  })

  posix('refuses input that cannot be typed', async () => {
    await boot()
    await bash('sleep 1', 'plain')
    for (const [id, input] of [
      ['plain', { keys: ['enter'] }], ['plain', {}], ['plain', { keys: ['f99'] }], ['plain', { keys: 'enter' }], ['plain', { text: 1 }],
    ] as const) expect(await type(id, '1', input), JSON.stringify(input)).toMatchObject({ status: 400, body: { error: { code: 'INVALID_INPUT' } } })
    expect((await call('job_input', { id: 'plain', text: 'x' })).status).toBe(400)
    expect((await call('job_output', { id: 'plain', screen: true })).status).toBe(400)
    expect((await type('none', '1', { text: 'x' })).status).toBe(404)
    expect((await terminal('sleep 1', 'plain')).body.error.code).toBe('JOB_ID_CONFLICT')
  })

  posix('reports an unknown outcome when the command vanished', async () => {
    await boot()
    await bash('sleep 62.3', 'vanished')
    const record = join(home, 'state', 'jobs', 'vanished', 'process.json')
    const target = await vi.waitFor(async () => JSON.parse(await readFile(record, 'utf8')) as { runnerPid: number; commandPid: number }, { timeout: 5_000 })
    process.kill(target.runnerPid, 'SIGKILL')
    process.kill(-target.commandPid, 'SIGKILL')
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'vanished' })).body.job.status).toBe('unknown') }, { timeout: 5_000 })
    expect((await bash('sleep 62.3', 'vanished')).body.started).toBe(false)
    // A reused pid has another start time.
    await writeFile(record, JSON.stringify({ runnerPid: process.pid, commandPid: target.commandPid, identity: 'other' }))
    expect((await call('job_output', { id: 'vanished' })).body.job.status).toBe('unknown')
  })

  it('waits for a tool registry that loads later', async () => {
    await boot({}, true, true)
    expect((await call('job_list', {})).body).toMatchObject({ total: 0 })
  })

  it('fails startup when a tool is missing or the listener is exposed', async () => {
    await expect(boot({ host: '0.0.0.0' })).rejects.toThrow('needs TLS')
    expect(process.exitCode).toBe(1)
    await stop()
    await expect(boot({ startupTimeoutMs: 100 }, false)).rejects.toThrow('tools did not load: read')
    await stop()
    // Windows files have no mode; the executor closes the file itself there.
    if (windows) return
    await writeFile(join(home, 'token'), 'x'.repeat(40), { mode: 0o644 })
    await expect(boot()).rejects.toThrow('chmod 600')
  })
})

describe.runIf(windows)('tool executor on Windows', { timeout: 60_000 }, () => {
  const pwsh = (command: string, input: object = {}): Promise<Reply> => call('pwsh', { command, workdir: work, ...input })
  const running = async (marker: string): Promise<boolean> => {
    // The query's own command line must not match, so the marker is split there.
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command',
      `@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ('*' + '${marker.slice(0, 5)}' + '${marker.slice(5)}' + '*') }).Count`])
    return Number(stdout.trim()) > 0
  }

  it('offers pwsh in place of bash and says so', async () => {
    await boot()
    const listing = await (await fetch(`${url}/v1/tools`, { headers: { authorization: `Bearer ${token}` } })).json() as Listing
    expect(listing.tools.map(tool => tool.name)).toContain('pwsh')
    expect(listing.tools.map(tool => tool.name)).not.toContain('bash')
    expect(listing.guide).toContain('PowerShell')
    const refused = await call('bash', { command: 'echo hi > made', workdir: work })
    expect(refused.body.error).toMatchObject({ code: 'UNKNOWN_TOOL', message: expect.stringContaining('use the pwsh tool') as string })
    expect(await readdir(work)).toEqual([])
  })

  it('refuses paths without a drive', async () => {
    await boot()
    for (const path of ['\\Windows', '/Windows', 'C:Windows', 'Windows']) {
      expect((await call('read', { file_path: path })).body.error.code).toBe('INVALID_INPUT')
      expect((await call('glob', { pattern: '*', path })).body.error.code).toBe('INVALID_INPUT')
      expect((await pwsh('1', { workdir: path })).body.error.code).toBe('INVALID_INPUT')
    }
  })

  it('closes the token and the job records to other users', async () => {
    // S-1-1-0 is everyone.
    await writeFile(join(home, 'token'), 'x'.repeat(40))
    await promisify(execFile)('icacls', [join(home, 'token'), '/grant', '*S-1-1-0:R'])
    await boot()
    for (const path of [join(home, 'token'), join(home, 'state'), join(home, 'state', 'jobs')]) {
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command',
        `(Get-Acl -LiteralPath '${path}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }`],
      { env: environmentFor51() })
      // Administrators, S-1-5-32-544, can take any file anyway; Windows may list them on a directory that was just created.
      const ids = new Set(stdout.trim().split(/\s+/).filter(id => id !== 'S-1-5-32-544'))
      expect(ids.size, `${path}: ${[...ids].join(' ')}`).toBe(2)
      expect(ids).toContain('S-1-5-18')
    }
  })

  it('runs a command once and returns its text and exit code', async () => {
    await boot()
    const input = { id: 'once', wait_ms: 30_000 }
    const command = "Add-Content count ran; [Console]::Error.WriteLine('bad'); Write-Output '\u4F60\u597D \"q\"'; exit 3"
    const first = (await pwsh(command, input)).body
    expect(first).toMatchObject({ started: true, complete: true, job: { status: 'exited', exitCode: 3 } })
    expect(first.text.replaceAll('\r', '')).toBe('bad\n\u4F60\u597D "q"\n')
    expect((await pwsh(command, input)).body).toMatchObject({ started: false, text: first.text })
    expect((await readFile(join(work, 'count'), 'utf8')).trim()).toBe('ran')
  })

  it('finds PowerShell modules although the executor was started from another PowerShell version', async () => {
    vi.stubEnv('PSModulePath', String.raw`C:\Program Files\PowerShell\7\Modules`)
    try {
      await boot()
      for (const tty of [false, true]) {
        await pwsh('$owner = (Get-Acl .).Owner; "found $($owner.Length -gt 0)"', { tty, id: `acl-${tty}` })
        expect((await finished(`acl-${tty}`)).text).toContain('found True')
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps commands and terminals running across an executor restart', async () => {
    await boot()
    await pwsh('Write-Output first; Start-Sleep 6; Write-Output last', { id: 'long' })
    await pwsh("$n = Read-Host 'Name'; Write-Output \"hi $n\"", { id: 'ask', tty: true })
    await shows('ask', /Name:/)
    await stop()
    await boot()
    expect((await call('job_output', { id: 'long' })).body.job.status).toBe('running')
    const typed = (await type('ask', '1', { text: 'bob', keys: ['enter'], wait_ms: 20_000 })).body
    expect(typed.screen?.text).toContain('hi bob')
    expect((await type('ask', '1', { text: 'bob', keys: ['enter'] })).body.repeated).toBe(true)
    expect((await call('job_output', { id: 'long', wait_ms: 20_000 })).body.text).toMatch(/first\s+last/)
  })

  it('presses keys and hides a typed password', async () => {
    await boot()
    await pwsh("$p = Read-Host 'Password' -AsSecureString; Write-Output \"length $($p.Length)\"; $k = [Console]::ReadKey($true); Write-Output \"key $($k.Key)\"", { id: 'keys', tty: true })
    await shows('keys', /Password:/)
    await type('keys', '1', { text: 'hunter2', keys: ['enter'] })
    await shows('keys', /length 7/)
    await type('keys', '2', { keys: ['down'] })
    expect((await shows('keys', /key/)).text).toContain('key DownArrow')
    expect((await call('job_output', { id: 'keys', wait_ms: 20_000 })).body.job).toMatchObject({ status: 'exited', exitCode: 0 })
    for (const file of await readdir(join(home, 'state', 'jobs', 'keys'))) {
      expect(await readFile(join(home, 'state', 'jobs', 'keys', file), 'utf8')).not.toContain('hunter2')
    }
  })

  it('stops a command with its children, with and without a terminal', async () => {
    await boot()
    for (const tty of [false, true]) {
      const marker = `mark${tty ? 'tty' : 'raw'}${process.pid}`
      await pwsh(`powershell.exe -NoProfile -Command "Start-Sleep 300 # ${marker}"`, { id: marker, tty })
      await vi.waitFor(async () => { expect(await running(marker)).toBe(true) }, { timeout: 20_000, interval: 500 })
      expect((await call('job_kill', { id: marker })).body.job.status).toBe('exited')
      await vi.waitFor(async () => { expect(await running(marker)).toBe(false) }, { timeout: 10_000, interval: 500 })
    }
  })

  it('reports an unknown outcome when the runner vanished', async () => {
    await boot()
    await pwsh('Start-Sleep 300', { id: 'gone' })
    const { runnerPid } = await vi.waitFor(async () =>
      JSON.parse(await readFile(join(home, 'state', 'jobs', 'gone', 'process.json'), 'utf8')) as { runnerPid: number }, { timeout: 10_000 })
    expect((await call('job_output', { id: 'gone' })).body.job.status).toBe('running')
    await promisify(execFile)('taskkill', ['/PID', String(runnerPid), '/T', '/F'])
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'gone' })).body.job.status).toBe('unknown') }, { timeout: 5_000 })
  })
})
