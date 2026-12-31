import { execFile, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as ShellEnv from '@deepseek-ai/dsh-shell-env'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as ToolBash from '@deepseek-ai/dsh-tool-bash'
import * as ToolFs from '@deepseek-ai/dsh-tool-fs'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import type { ReplyImage } from '../src/images.ts'
import * as Executor from '../src/index.ts'

interface Body {
  isError?: boolean
  text: string
  version?: string
  started?: boolean
  complete?: boolean
  nextOffset: number
  job: { status: string; exitCode?: number }
  image: ReplyImage
  error: { code: string; message: string }
}
interface Reply { status: number; body: Body }
interface Listing { tools: { name: string; parameters: { properties: object } }[] }

let home: string
let work: string
let ctx: Context | undefined
let url: string
let token: string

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
    await ctx.plugin(ShellEnv)
    await ctx.plugin(LocalBashExecutor)
    if (tools) await ctx.plugin(ToolBash)
    await ctx.plugin(ToolFs, { readImage: false, applyPatch: false })
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: false })
    const config = { port: 0, stateDir: join(home, 'state'), tokenFile: join(home, 'token'), ...overrides } as Executor.Config
    const started = ctx.plugin(Executor, config)
    if (lateRegistry) await ctx.plugin(NativeToolRegistry)
    await started
    url = /https?:\/\/\S+/.exec(String(log.mock.calls.at(-1)?.[0]))![0]
    token = (await readFile(join(home, 'token'), 'utf8')).trim()
  } finally {
    log.mockRestore()
  }
}

async function stop(): Promise<void> {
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
  await stop()
  process.exitCode = undefined
  await rm(home, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('tool executor', { timeout: 30_000 }, () => {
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
    expect((await stat(join(home, 'token'))).mode & 0o777).toBe(0o600)

    const info = await fetch(`${url}/v1/info`, { headers: { authorization: `Bearer ${token}` } })
    expect(await info.json()).toMatchObject({ platform: process.platform, home: homedir() })
    expect((await fetch(`${url}/v1/info`)).status).toBe(401)

    const listed = await (await fetch(`${url}/v1/tools`, { headers: { authorization: `Bearer ${token}` } })).json() as Listing
    expect(listed.tools.map(tool => tool.name)).toEqual(
      ['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'bash', 'job_output', 'job_list', 'job_kill'])
    expect(Object.keys(listed.tools.find(tool => tool.name === 'write')!.parameters.properties)).toEqual(['file_path', 'content', 'version'])

    expect((await call('glob', { pattern: '*.txt', path: work })).body.text).toContain('a.txt')
    expect((await call('grep', { pattern: 'hello', path: work })).body.text).toContain('Found 1 match')
  })

  it('refuses malformed calls', async () => {
    await boot({ maxRequestBytes: 2_000 })
    expect((await call('nope', {})).body.error.code).toBe('UNKNOWN_TOOL')
    expect((await call('read', { file_path: 'relative' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('glob', { pattern: '*' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('bash', { command: 'id' })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('bash', { command: 'id', workdir: join(work, 'gone') })).body.error.code).toBe('INVALID_INPUT')
    expect((await call('bash', { command: 'id', workdir: work, timeout: 1 })).body.error.message).toContain('unknown field')
    expect((await bash('id', '../escape')).body.error.code).toBe('INVALID_INPUT')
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

  it('runs a repeated id once and lets output be read again', async () => {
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
      complete = part.complete
    }
    expect(collected).toBe(first.text)
    expect((await call('job_output', { id: 'step-1', offset: 999 })).status).toBe(400)
  })

  it('keeps a command running across an orderly restart', async () => {
    await boot()
    await bash('echo before; sleep 2; echo after', 'long')
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'long' })).body.text).toBe('before\n') }, { timeout: 5_000 })
    await stop()
    await boot()
    expect((await call('job_output', { id: 'long' })).body.job.status).toBe('running')
    expect((await finished('long')).text).toBe('before\nafter\n')
    expect((await call('job_list', {})).body).toMatchObject({ total: 1, jobs: [{ id: 'long', status: 'exited', exitCode: 0 }] })
  })

  it('kills a command with its children', async () => {
    await boot({ killGraceMs: 300 })
    await bash('trap "" TERM; sleep 61.7 & echo ready; wait; sleep 61.7', 'stuck')
    await vi.waitFor(async () => { expect((await call('job_output', { id: 'stuck' })).body.text).toBe('ready\n') }, { timeout: 5_000 })
    expect((await call('job_kill', { id: 'stuck' })).body.job).toMatchObject({ status: 'exited', signal: 'SIGKILL', killRequested: true })
    expect(spawnSync('pgrep', ['-f', 'sleep 61.7']).status).toBe(1)
  })

  it('reports an unknown outcome when the command vanished', async () => {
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
    await expect(boot({ startupTimeoutMs: 100 }, false)).rejects.toThrow('tools did not load: bash')
    await stop()
    await writeFile(join(home, 'token'), 'x'.repeat(40), { mode: 0o644 })
    await expect(boot()).rejects.toThrow('chmod 600')
  })
})
