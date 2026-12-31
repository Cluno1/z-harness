/** The detached process that owns one command, so the command outlives the executor. */

import { createRequire } from 'node:module'
import { shellProgram } from './platform.ts'
import { KEYS } from './terminal.ts'

const { resolve } = createRequire(import.meta.url)

/**
 * CommonJS source written beside the job records and run with plain Node.
 * `node runner.cjs <job directory>` detaches a copy of itself and returns once
 * that copy exists; the copy, started with `run`, runs the command and records its
 * outcome. On Windows the executor starts the copy directly. A command
 * with a terminal also gets a loopback listener for input and screen reads.
 * @returns the source, naming the terminal modules by absolute path.
 */
export const runnerSource = (): string => `'use strict'
const MODULES = ${JSON.stringify({ pty: resolve('node-pty'), xterm: resolve('@xterm/headless') })}
const KEYS = ${JSON.stringify(KEYS)}
const SHELL = ${JSON.stringify(shellProgram())}
${RUNNER_BODY}`

const RUNNER_BODY = String.raw`
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const [dir, mode] = process.argv.slice(2)
const WINDOWS = process.platform === 'win32'
const save = (name, value) => {
  const temporary = path.join(dir, name + '.' + process.pid + '.tmp')
  const fd = fs.openSync(temporary, 'wx', 0o600)
  fs.writeSync(fd, JSON.stringify(value))
  fs.fsyncSync(fd)
  fs.closeSync(fd)
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temporary, path.join(dir, name))
      return
    } catch (error) {
      // Windows refuses for a moment while another program, such as a virus scanner, has the file open.
      if (!WINDOWS || attempt === 100) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
}
const runTerminal = (request, output, identity) => {
  const crypto = require('node:crypto')
  const net = require('node:net')
  const { Terminal } = require(MODULES.xterm)
  const COLUMNS = 120
  const ROWS = 40
  const token = crypto.randomBytes(32).toString('hex')
  const salt = crypto.randomBytes(32)
  const inputs = new Map()
  const inputLog = fs.openSync(path.join(dir, 'inputs.log'), 'a', 0o600)
  const terminal = new Terminal({ cols: COLUMNS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const end = (outcome) => {
    fs.fsyncSync(output)
    save('exit.json', { ...outcome, endedAt: new Date().toISOString() })
    process.exit(0)
  }
  const screen = () => {
    const buffer = terminal.buffer.active
    const lines = []
    for (let row = 0; row < ROWS; row += 1) {
      const line = buffer.getLine(buffer.viewportY + row)
      lines.push(line === undefined ? '' : line.translateToString(true))
    }
    return { text: lines.join('\n').trimEnd(), cursor: { x: buffer.cursorX, y: buffer.cursorY }, columns: COLUMNS, rows: ROWS }
  }
  let child
  let typing = Promise.resolve()
  // Programs that read raw input take text and Enter arriving together for a paste, so each part is sent on its own.
  const type = async (parts) => {
    for (const [index, part] of parts.entries()) {
      if (index > 0) await new Promise((resolve) => { setTimeout(resolve, 30) })
      child.write(part)
    }
  }
  const answer = (message, reply) => {
    if (message.type === 'screen') {
      reply({ screen: screen() })
      return
    }
    const { inputId, text, keys } = message.input
    // Input may be a password: only its id reaches the disk, and only a salted digest stays in memory.
    const digest = crypto.createHmac('sha256', salt).update(JSON.stringify([text, keys])).digest('hex')
    if (inputs.has(inputId)) {
      reply(inputs.get(inputId) === digest ? { repeated: true } : { conflict: true })
      return
    }
    inputs.set(inputId, digest)
    fs.writeSync(inputLog, inputId + '\n')
    fs.fsyncSync(inputLog)
    const application = terminal.modes.applicationCursorKeysMode
    const press = (key) => application ? KEYS[key].replace(/^\x1b\[([ABCDHF])$/, '\x1bO$1') : KEYS[key]
    typing = typing.then(() => type([...text === '' ? [] : [text], ...keys.map(press)])).then(() => { reply({ repeated: false }) })
  }
  const server = net.createServer((socket) => {
    const chunks = []
    socket.on('error', () => { socket.destroy() })
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      if (chunk.at(-1) !== 10) return
      let message
      try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { message = {} }
      if (message.token !== token) {
        socket.destroy()
        return
      }
      // The empty write waits until all earlier output is on the screen.
      terminal.write('', () => { answer(message, (value) => { socket.end(JSON.stringify(value)) }) })
    })
  })
  server.listen(0, '127.0.0.1', () => {
    try {
      const pty = require(MODULES.pty)
      child = pty.spawn(SHELL.file, [...SHELL.ttyArgs, SHELL.prefix + request.command], {
        name: 'xterm-256color', cols: COLUMNS, rows: ROWS, cwd: request.workdir, ...WINDOWS ? { useConptyDll: true } : { encoding: null },
      })
    } catch (error) {
      end({ exitCode: null, signal: null, error: error.message })
      return
    }
    child.onData((data) => {
      fs.writeSync(output, data)
      terminal.write(data)
    })
    // Programs ask the terminal questions, such as where the cursor is, and wait for its answer.
    terminal.onData((reply) => { child.write(reply) })
    child.onExit(({ exitCode, signal }) => {
      terminal.write('', () => {
        save('screen.json', screen())
        const name = Object.entries(require('node:os').constants.signals).find((entry) => entry[1] === signal)
        end(name === undefined ? { exitCode, signal: null } : { exitCode: null, signal: name[0] })
      })
    })
    const record = () => {
      // Windows starts the command a moment later and reports no id until then.
      if (child.pid > 0) save('process.json', { runnerPid: process.pid, commandPid: child.pid, identity, terminal: { port: server.address().port, token, device: child.ptsName } })
      else setTimeout(record, 10)
    }
    record()
  })
}
// What tells this process from a later one with the same id: its start time, or on Windows a pipe only it holds.
const identify = async () => {
  if (!WINDOWS) return execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8' }).trim()
  const name = '\\\\.\\pipe\\dsh-tool-executor-' + require('node:crypto').randomUUID()
  const server = require('node:net').createServer((socket) => {
    socket.on('error', () => {})
    socket.destroy()
  })
  await new Promise((resolve) => { server.listen(name, resolve) })
  server.unref()
  return name
}
const main = async () => {
  if (mode !== 'run') {
    const copy = spawn(process.execPath, [__filename, dir, 'run'], { detached: true, stdio: 'ignore' })
    copy.on('error', (error) => { console.error(error.message); process.exit(1) })
    copy.on('spawn', () => { copy.unref() })
  } else {
    const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'))
    const output = fs.openSync(path.join(dir, 'output.log'), 'a', 0o600)
    // PowerShell 7 leaves its module path to what it starts, and version 5.1 cannot load its own modules from there. Without it, 5.1 uses its default.
    if (/\\powershell\.exe$/i.test(SHELL.file)) delete process.env.PSModulePath
    const identity = await identify()
    if (request.tty === true) {
      runTerminal(request, output, identity)
      return
    }
    const child = spawn(SHELL.file, [...SHELL.args, SHELL.prefix + request.command], {
      cwd: request.workdir, env: { ...process.env, ...SHELL.env }, detached: !WINDOWS, windowsHide: true, stdio: ['ignore', output, output],
    })
    let ended = false
    const end = (outcome) => {
      if (ended) return
      ended = true
      fs.fsyncSync(output)
      save('exit.json', { ...outcome, endedAt: new Date().toISOString() })
    }
    child.on('error', (error) => { end({ exitCode: null, signal: null, error: error.message }) })
    child.on('exit', (exitCode, signal) => { end({ exitCode, signal }) })
    if (child.pid !== undefined) save('process.json', { runnerPid: process.pid, commandPid: child.pid, identity })
  }
}
main()
`
