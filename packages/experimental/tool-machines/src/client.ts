/** One request at a time to the tool executor of a registered machine. */

import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { HarnessError } from '@deepseek-ai/dsh-error'

/** One entry of the machines file. */
export interface MachineEntry {
  readonly name: string
  /** Executor origin, such as `https://mac.example.com:3920`. */
  readonly url: string
  /** Absolute file holding the executor's bearer token. */
  readonly tokenFile: string
  /** What the machine is good for, shown to the model. */
  readonly description?: string
  /** Absolute PEM file that signs the executor's certificate, for a private one. */
  readonly caFile?: string
}

/** What an executor reports about its machine. */
export interface MachineInfo {
  readonly platform: string
  readonly arch: string
  readonly hostname: string
  readonly home: string
}

/** The machine gave no usable answer, so the caller may retry later. */
export class MachineUnreachableError extends HarnessError {
  /**
   * @param message - what failed.
   * @param sent - whether the request may have reached the executor.
   */
  constructor(message: string, readonly sent: boolean) {
    super(message, 'MACHINE_UNREACHABLE')
  }
}

/** The executor answered and refused the call. */
export class MachineRefusedError extends HarnessError {
  /**
   * @param code - the executor's `error.code`.
   * @param message - the executor's explanation.
   */
  constructor(code: string, message: string) {
    super(message, code)
  }
}

/** Successful executor reply; the fields depend on the tool. */
export type Reply = Readonly<Record<string, unknown>>

/** A registered machine and when it last answered. */
export class Machine {
  /** Epoch milliseconds of the latest answer in this process. */
  lastAnswerAt: number | undefined

  /** @param entry - the machine's registration. */
  constructor(readonly entry: MachineEntry) {}

  /** The registered name. */
  get name(): string {
    return this.entry.name
  }

  /**
   * Ask what the machine is; any answer proves it is online.
   * @param timeoutMs - limit for the whole exchange.
   * @param signal - caller cancellation.
   * @returns the machine's own description.
   */
  async info(timeoutMs: number, signal?: AbortSignal): Promise<MachineInfo> {
    return await this.exchange<MachineInfo>('GET', '/v1/info', undefined, timeoutMs, signal)
  }

  /**
   * Call one executor tool.
   * @param tool - executor tool name.
   * @param input - tool input.
   * @param timeoutMs - limit for the whole exchange.
   * @param signal - caller cancellation.
   * @returns the executor's reply.
   */
  call<T = Reply>(tool: string, input: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    return this.exchange<T>('POST', '/v1/call', JSON.stringify({ tool, input }), timeoutMs, signal)
  }

  private async exchange<T>(
    method: string, path: string, body: string | undefined, timeoutMs: number, signal?: AbortSignal,
  ): Promise<T> {
    // Read per call, so a replaced token or certificate needs no hub restart.
    const token = (await readFile(this.entry.tokenFile, 'utf8')).trim()
    const ca = this.entry.caFile === undefined ? undefined : await readFile(this.entry.caFile)
    signal?.throwIfAborted()
    const { status, text } = await this.send(new URL(path, this.entry.url), method, token, ca, body, timeoutMs, signal)
    let reply: T & { error?: { code?: string; message?: string } }
    try {
      reply = JSON.parse(text) as typeof reply
    } catch {
      throw new MachineUnreachableError(`${this.name} answered HTTP ${status} without JSON; check that ${this.entry.url} is a tool executor`, true)
    }
    this.lastAnswerAt = Date.now()
    if (status === 200) return reply
    const code = reply.error?.code ?? `HTTP_${status}`
    const message = reply.error?.message ?? `HTTP ${status}`
    if (code === 'INTERNAL') throw new MachineUnreachableError(`${this.name}: ${message}`, true)
    throw new MachineRefusedError(code, `${this.name}: ${message}`)
  }

  private send(
    url: URL, method: string, token: string, ca: Buffer | undefined, body: string | undefined, timeoutMs: number, signal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      let connected = false
      const headers = { authorization: `Bearer ${token}`, ...body === undefined ? {} : { 'content-length': Buffer.byteLength(body) } }
      // A fresh connection per exchange: a pooled one can be dead after the machine slept.
      const tls = ca === undefined ? {} : { ca }
      const request = url.protocol === 'https:'
        ? httpsRequest(url, { method, headers, agent: false, ...tls })
        : httpRequest(url, { method, headers, agent: false })
      const abort = (): void => { request.destroy(new HarnessError('cancelled', 'MACHINE_CANCELLED')) }
      const timer = setTimeout(() => { request.destroy(new HarnessError(`no answer within ${timeoutMs} ms`, 'MACHINE_TIMEOUT')) }, timeoutMs)
      const settle = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      const fail = (error: Error): void => {
        settle()
        reject(signal?.aborted ? signal.reason as Error : new MachineUnreachableError(`${this.name} is not reachable: ${error.message || String(error)}`, connected))
      }
      signal?.addEventListener('abort', abort, { once: true })
      request.once('socket', (socket) => {
        socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true })
      })
      request.once('error', fail)
      request.once('response', (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
        response.once('error', fail)
        response.once('end', () => {
          settle()
          resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') })
        })
      })
      request.end(body)
    })
  }
}
