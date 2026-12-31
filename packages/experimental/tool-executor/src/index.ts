/**
 * Serves DSH tools to any authenticated caller, without an Agent or a model.
 * @module @deepseek-ai/dsh-tool-executor
 */

import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'
import { REQUIRED_TOOLS, ToolExecutor } from './executor.ts'
import { restrict, WINDOWS } from './platform.ts'
import { listen } from './server.ts'

export { ExecutorError } from './errors.ts'
export type { ExecutorErrorCode } from './errors.ts'
export type { JobOutput, JobStatus, JobView } from './jobs.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-executor'

/** The tool registry; the tools themselves are awaited at startup. */
export const inject = ['tools']

/** Deployment settings. */
export interface Config {
  host: string
  port: number
  /** Absolute directory for job records. */
  stateDir: string
  /** Absolute file holding the bearer token; created with a random token when missing. */
  tokenFile: string
  tlsCertFile?: string
  tlsKeyFile?: string
  /** Permit a non-loopback listener without TLS, for a network that already encrypts. */
  allowPlaintext: boolean
  startupTimeoutMs: number
  killGraceMs: number
  maxOutputBytes: number
  maxRequestBytes: number
}

export const Config: z<Config> = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.natural().max(65535).default(3920),
  stateDir: z.string().required(),
  tokenFile: z.string().required(),
  tlsCertFile: z.string(),
  tlsKeyFile: z.string(),
  allowPlaintext: z.boolean().default(false),
  startupTimeoutMs: z.natural().min(1).default(15_000),
  killGraceMs: z.natural().default(5_000),
  maxOutputBytes: z.natural().min(4).default(65_536),
  maxRequestBytes: z.natural().min(1).default(16_777_216),
})

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

const invalidConfig = (message: string): HarnessError => new HarnessError(`tool-executor: ${message}`, 'EXECUTOR_INVALID_CONFIG')

async function loadToken(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await (await open(path, 'a', 0o600)).close()
  // Windows has no mode to refuse, so the file is always closed to other users, and before the token is in it.
  if (WINDOWS) await restrict(path)
  else if (((await stat(path)).mode & 0o077) !== 0) throw invalidConfig(`${path} must not be accessible to other users (chmod 600)`)
  let token = (await readFile(path, 'utf8')).trim()
  if (token === '') {
    token = randomBytes(32).toString('hex')
    await writeFile(path, `${token}\n`)
  }
  if (token.length < 32) throw invalidConfig(`the token in ${path} must have at least 32 characters`)
  return token
}

/** Plugins with an unmet dependency wait silently, so missing tools must be detected here. */
async function toolsReady(ctx: Context, timeoutMs: number): Promise<void> {
  const missing = (): readonly string[] => {
    try {
      return REQUIRED_TOOLS.filter(tool => ctx.tools.get(tool) === undefined)
    } catch (error) {
      // The root registry is its own plugin and may load after this one.
      if (error instanceof ToolRegistryUnavailableError) return REQUIRED_TOOLS
      throw error
    }
  }
  const deadline = Date.now() + timeoutMs
  while (missing().length > 0) {
    if (Date.now() >= deadline) throw invalidConfig(`tools did not load: ${missing().join(', ')}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/**
 * Start the executor.
 * @param ctx - plugin context.
 * @param config - deployment settings.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  try {
    await start(ctx, config)
  } catch (error) {
    // The launcher only warns about a failed entry; a supervisor needs the exit code.
    process.exitCode = 1
    throw error
  }
}

async function start(ctx: Context, config: Config): Promise<void> {
  for (const key of ['stateDir', 'tokenFile'] as const) {
    if (!isAbsolute(config[key])) throw invalidConfig(`${key} must be an absolute path`)
  }
  if ((config.tlsCertFile === undefined) !== (config.tlsKeyFile === undefined)) {
    throw invalidConfig('tlsCertFile and tlsKeyFile must be set together')
  }
  if (!LOOPBACK.has(config.host) && config.tlsCertFile === undefined && !config.allowPlaintext) {
    throw invalidConfig(`listening on ${config.host} needs TLS, or allowPlaintext on a network that already encrypts`)
  }
  await toolsReady(ctx, config.startupTimeoutMs)
  const executor = await ToolExecutor.create(ctx, config)
  const { server, port } = await listen(executor, {
    host: config.host,
    port: config.port,
    token: await loadToken(config.tokenFile),
    maxRequestBytes: config.maxRequestBytes,
    ...config.tlsCertFile === undefined || config.tlsKeyFile === undefined
      ? {}
      : { tls: { cert: await readFile(config.tlsCertFile), key: await readFile(config.tlsKeyFile) } },
  }, (error) => { console.error('tool-executor:', error) })
  ctx.effect(() => () => new Promise<void>((resolve) => {
    server.close(() => { resolve() })
    server.closeIdleConnections()
  }), 'tool-executor.listen()')
  console.log(`tool-executor: listening on ${config.tlsCertFile === undefined ? 'http' : 'https'}://${config.host}:${port}`)
}
