/** The detached process that owns one command, so the command outlives the executor. */

/**
 * CommonJS source written beside the job records and run with plain Node.
 * `node runner.cjs <job directory>` detaches a copy of itself and returns once
 * that copy exists; the copy runs the command and records its outcome.
 */
export const RUNNER_SOURCE = String.raw`'use strict'
const { spawn, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const [dir, mode] = process.argv.slice(2)
const save = (name, value) => {
  const temporary = path.join(dir, name + '.' + process.pid + '.tmp')
  const fd = fs.openSync(temporary, 'wx', 0o600)
  fs.writeSync(fd, JSON.stringify(value))
  fs.fsyncSync(fd)
  fs.closeSync(fd)
  fs.renameSync(temporary, path.join(dir, name))
}
if (mode !== 'run') {
  const copy = spawn(process.execPath, [__filename, dir, 'run'], { detached: true, stdio: 'ignore' })
  copy.on('error', (error) => { console.error(error.message); process.exit(1) })
  copy.on('spawn', () => { copy.unref() })
} else {
  const request = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'))
  const output = fs.openSync(path.join(dir, 'output.log'), 'a', 0o600)
  const identity = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8' }).trim()
  const child = spawn('bash', ['-c', request.command], { cwd: request.workdir, detached: true, stdio: ['ignore', output, output] })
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
`
