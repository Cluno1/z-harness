/** What callers can type into a command started with a terminal, and how to reach that terminal. */

import { createConnection } from 'node:net'
import { HarnessError } from '@deepseek-ai/dsh-error'

const control = Object.fromEntries(Array.from('abcdefghijklmnopqrstuvwxyz').map((letter, index) => [`ctrl-${letter}`, String.fromCodePoint(index + 1)]))

/** Bytes of each named key; the runner adapts the arrow, home and end keys to the program's cursor-key mode. */
export const KEYS: Readonly<Record<string, string>> = {
  'enter': '\r', 'tab': '\t', 'shift-tab': '\u001B[Z', 'escape': '\u001B', 'space': ' ', 'backspace': '\u007F', 'delete': '\u001B[3~',
  'up': '\u001B[A', 'down': '\u001B[B', 'right': '\u001B[C', 'left': '\u001B[D',
  'home': '\u001B[H', 'end': '\u001B[F', 'pageup': '\u001B[5~', 'pagedown': '\u001B[6~',
  ...control,
}

/** Where a command's runner listens; stored in a file only the executor's user can read. */
export interface TerminalAddress {
  readonly port: number
  readonly token: string
  /** Terminal device, such as `/dev/ttys003`; absent on Windows. */
  readonly device?: string
}

/** The visible screen as plain text; the cursor counts from 0. */
export interface TerminalScreen {
  readonly text: string
  readonly cursor: { readonly x: number; readonly y: number }
  readonly columns: number
  readonly rows: number
}

/** Text to type, then keys to press. */
export interface TerminalInput {
  readonly inputId: string
  readonly text: string
  readonly keys: readonly string[]
}

/** A request to the runner. */
export type TerminalRequest = { readonly type: 'screen' } | { readonly type: 'input'; readonly input: TerminalInput }

/** The runner's answer to a request. */
export interface TerminalReply {
  readonly screen?: TerminalScreen
  readonly repeated?: boolean
  readonly conflict?: boolean
}

/**
 * Send one request to a command's runner.
 * @param address - where it listens.
 * @param request - what to do.
 * @returns its reply; rejects when the runner ended before replying.
 */
export async function askTerminal(address: TerminalAddress, request: TerminalRequest): Promise<TerminalReply> {
  const socket = createConnection({ host: '127.0.0.1', port: address.port })
  socket.setTimeout(10_000, () => { socket.destroy(new HarnessError('the terminal did not answer', 'EXECUTOR_TERMINAL_SILENT')) })
  socket.write(`${JSON.stringify({ ...request, token: address.token })}\n`)
  const chunks: Buffer[] = []
  for await (const chunk of socket) chunks.push(chunk as Buffer)
  if (chunks.length === 0) throw new HarnessError('the terminal closed without an answer', 'EXECUTOR_TERMINAL_CLOSED')
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as TerminalReply
}
