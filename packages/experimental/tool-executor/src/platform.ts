/** Everything that differs between Windows and the other systems, except what the runner itself does. */

import { execFile, spawn } from 'node:child_process'
import { rename } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { ENV_OVERRIDES } from '@deepseek-ai/dsh-bash-local'
import { ENCODING_PREAMBLE, resolvePwshPath } from '@deepseek-ai/dsh-pwsh-local'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { ExecutorError } from './errors.ts'

const run = promisify(execFile)

/** Whether this machine runs Windows. */
export const WINDOWS = process.platform === 'win32'

/** Name of the command tool, which is also the language callers write commands in. */
export const SHELL = WINDOWS ? 'pwsh' : 'bash'

/** How the runner starts a command; the command follows `prefix` as the last argument. */
export interface ShellProgram {
  readonly file: string
  readonly args: readonly string[]
  readonly ttyArgs: readonly string[]
  readonly prefix: string
  readonly env: Readonly<Record<string, string>>
}

/**
 * Find the shell.
 * @returns the program and its arguments.
 */
export function shellProgram(): ShellProgram {
  if (!WINDOWS) return { file: 'bash', args: ['-c'], ttyArgs: ['-c'], prefix: '', env: ENV_OVERRIDES }
  const common = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass']
  return {
    file: resolvePwshPath(),
    args: [...common, '-NonInteractive', '-Command'],
    ttyArgs: [...common, '-Command'],
    prefix: ENCODING_PREAMBLE,
    env: { NO_COLOR: '1' },
  }
}

/**
 * Describe the shell to callers, who must write commands it understands.
 * @returns one phrase.
 */
export function shellDescription(): string {
  if (!WINDOWS) return 'bash'
  return basename(shellProgram().file).toLowerCase() === 'pwsh.exe'
    ? 'PowerShell 7'
    : 'Windows PowerShell 5.1, which has no && or ||'
}

/**
 * Require a path that means the same file whatever the current directory or drive is.
 * @param value - the caller's path.
 * @param field - its name in the error.
 * @returns the path.
 */
export function fullPath(value: unknown, field: string): string {
  // Windows also calls `\src` absolute, although it depends on the current drive.
  if (typeof value === 'string' && isAbsolute(value) && (!WINDOWS || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(value))) return value
  throw new ExecutorError('INVALID_INPUT', `${field} must be an absolute path${WINDOWS ? ' with a drive, such as C:\\src' : ''}`)
}

/** A full path, because PATH may offer a different program of the same name. */
const systemProgram = (name: string): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)

/**
 * Copy the environment for Windows PowerShell 5.1. A module path left by PowerShell 7 would keep it from
 * loading its own modules; without one it uses its default.
 * @returns the environment without that path, however its name is written.
 */
export const environmentFor51 = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'))

// Replaces the whole list: removing only inherited entries would keep one that was added to the file itself.
const RESTRICT = `$ErrorActionPreference = 'Stop'
$item = Get-Item -Force -LiteralPath $env:DSH_RESTRICT_PATH
$flags = if ($item.PSIsContainer) { 'OICI' } else { '' }
$acl = $item.GetAccessControl('Access')
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl.SetSecurityDescriptorSddlForm("D:P(A;$flags;FA;;;SY)(A;$flags;FA;;;$user)", 'Access')
$item.SetAccessControl($acl)`

/**
 * Let only this user and the system account use a file or directory on Windows.
 * @param path - existing file or directory; what a directory holds follows it.
 */
export async function restrict(path: string): Promise<void> {
  // PowerShell 7 lacks these methods, so this names the version that is part of Windows.
  await run(systemProgram(join('WindowsPowerShell', 'v1.0', 'powershell.exe')), ['-NoProfile', '-NonInteractive', '-Command', RESTRICT], {
    windowsHide: true, env: { ...environmentFor51(), DSH_RESTRICT_PATH: path },
  })
}

/**
 * Replace a file. Windows refuses for a moment while another program, such as a virus scanner, has it open.
 * @param from - finished temporary file.
 * @param to - destination.
 */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      if (!WINDOWS || attempt === 40 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await delay(50)
    }
  }
}

/**
 * Start the runner in its own session. DSH's subprocess service ends everything it started when the
 * executor stops, even detached processes where systemd or a Windows job tracks them, so the runner
 * is started without it. Like DSH's commands, it does not get credentials from the executor's environment.
 * @param runner - runner script.
 * @param dir - job directory.
 */
export async function launchDetached(runner: string, dir: string): Promise<void> {
  const child = spawn(process.execPath, [runner, dir], {
    detached: true, stdio: 'ignore', windowsHide: true, env: scrubbedParentEnv(),
  })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('spawn', resolve)
  })
  child.unref()
}

/**
 * Tell whether a Windows runner lives: it holds a pipe with a random name, which Windows removes with the process.
 * @param pipe - the pipe's path.
 * @returns whether it exists.
 */
export async function pipeExists(pipe: string): Promise<boolean> {
  const socket = createConnection(pipe)
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    return true
  } catch (error) {
    // Any other failure, such as a busy pipe, still means that the pipe is there.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  } finally {
    socket.on('error', () => {})
    socket.destroy()
  }
}

/**
 * End a Windows process and its descendants. There is no polite request to end that console programs would notice.
 * @param pid - root process.
 */
export async function killTree(pid: number): Promise<void> {
  // It fails when a process already ended or belongs to an administrator; the job's state afterwards tells what happened.
  await run(systemProgram('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).catch(() => {})
}
