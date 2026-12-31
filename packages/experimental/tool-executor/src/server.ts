/** Authenticated HTTP(S) endpoint in front of the executor. */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer as createHttp } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer as createHttps } from 'node:https'
import type { AddressInfo } from 'node:net'
import { arch, homedir, hostname } from 'node:os'
import { ExecutorError } from './errors.ts'
import { guide } from './guide.ts'
import { mcpHandler } from './mcp.ts'
import type { ToolExecutor } from './executor.ts'

/** Listener settings after validation. */
export interface ServerOptions {
  readonly host: string
  readonly port: number
  readonly token: string
  readonly maxRequestBytes: number
  readonly tls?: { readonly cert: Buffer; readonly key: Buffer }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

const STATUS: Readonly<Record<ExecutorError['code'], number>> = {
  INVALID_INPUT: 400,
  UNKNOWN_TOOL: 404,
  UNKNOWN_JOB: 404,
  JOB_ID_CONFLICT: 409,
  JOB_NOT_RUNNING: 409,
  INPUT_ID_CONFLICT: 409,
  INPUT_UNCONFIRMED: 500,
  VERSION_REQUIRED: 409,
  VERSION_CONFLICT: 409,
  RESULT_TOO_LARGE: 413,
  LAUNCH_FAILED: 500,
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readBody(request: IncomingMessage, limit: number): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).length
    if (size > limit) return undefined
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Listen for `GET /v1/info`, `GET /v1/tools`, `POST /v1/call` and MCP clients on `/mcp`.
 * @param executor - handles accepted calls.
 * @param options - listener settings.
 * @param report - receives unexpected failures.
 * @returns the listening server and its port.
 */
export async function listen(
  executor: ToolExecutor, options: ServerOptions, report: (error: unknown) => void,
): Promise<{ server: Server; port: number }> {
  const expected = digest(options.token)
  const mcp = mcpHandler(executor, options.maxRequestBytes, report)
  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const presented = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    if (presented === undefined || !timingSafeEqual(digest(presented), expected)) {
      send(response, 401, { error: { code: 'UNAUTHORIZED', message: 'a valid bearer token is required' } })
      return
    }
    if (request.url === '/mcp') {
      await mcp(request, response)
      return
    }
    if (request.method === 'GET' && request.url === '/v1/tools') {
      send(response, 200, { guide: guide(), tools: executor.list() })
      return
    }
    if (request.method === 'GET' && request.url === '/v1/info') {
      send(response, 200, { platform: process.platform, arch: arch(), hostname: hostname(), home: homedir() })
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/call') {
      send(response, 404, { error: { code: 'NOT_FOUND', message: 'use GET /v1/info, GET /v1/tools, POST /v1/call or /mcp' } })
      return
    }
    const body = await readBody(request, options.maxRequestBytes)
    if (body === undefined) {
      response.setHeader('connection', 'close')
      send(response, 413, { error: { code: 'TOO_LARGE', message: `request exceeds ${options.maxRequestBytes} bytes` } })
      return
    }
    let call: unknown
    try {
      call = JSON.parse(body)
    } catch {
      throw new ExecutorError('INVALID_INPUT', 'request body must be JSON')
    }
    if (!isRecord(call) || typeof call.tool !== 'string' || !isRecord(call.input)) {
      throw new ExecutorError('INVALID_INPUT', 'expected { "tool": string, "input": object }')
    }
    send(response, 200, await executor.call(call.tool, call.input))
  }
  const listener = (request: IncomingMessage, response: ServerResponse): void => {
    handle(request, response).catch((error: unknown) => {
      if (response.headersSent || response.destroyed) return
      if (error instanceof ExecutorError) {
        send(response, STATUS[error.code], { error: { code: error.code, message: error.message } })
        return
      }
      report(error)
      send(response, 500, { error: { code: 'INTERNAL', message: 'the executor failed; check its log' } })
    })
  }
  const server = options.tls === undefined ? createHttp(listener) : createHttps(options.tls, listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  return { server, port: (server.address() as AddressInfo).port }
}
