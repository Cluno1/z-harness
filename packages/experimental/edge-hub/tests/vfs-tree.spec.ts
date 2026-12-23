import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ShellExecutor, type ShellExecRequest, type ShellExecSpec, type ShellExecution } from '@deepseek-ai/dsh-shell'
import {
  EdgeHubService,
  EdgePeerMesh,
  registerLocalNode,
  type VfsPatchOp,
} from '../src/index.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for VFS peer sync')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

class MockSandboxedShell extends ShellExecutor {
  readonly seenCalls: Array<{ readonly command: string; readonly workdir: string }> = []

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command,
      workdir: request.workdir ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 5_000,
      onExpiry: 'kill',
      stdoutMaxBytes: request.stdoutMaxBytes ?? 65_536,
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    this.seenCalls.push({ command: spec.command, workdir: spec.workdir })
    const resultPromise = Promise.resolve({
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: spec.timeoutMs,
      stdout: { text: `ran:${spec.command}@${spec.workdir}`, truncated: false, totalBytes: 0, retainedBytes: 0 },
      stderr: { text: '', truncated: false, totalBytes: 0, retainedBytes: 0 },
      sandbox: { mode: 'workspace-write' as const, denied: false },
    })
    const emptyReader = {
      readFrom: () => ({ text: '', nextOffset: 0, lossy: false }),
    }
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      done: resultPromise.then(() => undefined),
      readOutput: () => ({ delta: '', lossy: false }),
      observed: { stdout: emptyReader, stderr: emptyReader },
      kill: () => false,
      result: () => resultPromise,
    }
  }
}

describe('Unified Execution Layer: Vue-inspired reactive VFS tree & sandboxed cross-node exec', () => {
  it('mounts/unmounts reactive VNodes with minimal patches, watches prefixes, serves /sys/*, and executes lazy VFS read & sandboxed shell across peers', async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-vfs-tree-'))
    const winDocsDir = join(baseTmp, 'win-docs')
    const winCodeDir = join(baseTmp, 'win-code')
    await mkdir(winDocsDir, { recursive: true })
    await mkdir(winCodeDir, { recursive: true })
    await writeFile(join(winDocsDir, 'report.md'), '# Win Report\nHello VFS', 'utf8')
    await writeFile(join(baseTmp, 'outside.txt'), 'forbidden', 'utf8')

    // Peer 1: Mac node
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(macHub, {
      name: 'mac-mini',
      platform: 'mac',
      brain: { enabled: true, priority: 50, models: [{ id: 'deepseek-flash' }] },
    })

    const winWatchEvents: Array<readonly VfsPatchOp[]> = []
    const otherWatchEvents: Array<readonly VfsPatchOp[]> = []
    const disposeWinWatch = macHub.vfs.watch('/zld-win', patches => winWatchEvents.push(patches))
    const disposeOtherWatch = macHub.vfs.watch('/other-box', patches => otherWatchEvents.push(patches))

    const macMesh = new EdgePeerMesh(macHub, {
      token: 'vfs-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await macMesh.start()

    // Peer 2: Win node with two named mounts (`docs=...`, `code=...`) and sandboxed ctx.shell
    const winCtx = new Context()
    const winShell = new MockSandboxedShell(winCtx)
    const winHub = new EdgeHubService(winCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(winHub, {
      name: 'zld-win',
      platform: 'win',
      allowedRoots: [`docs=${winDocsDir}`, `code=${winCodeDir}`],
      brain: { enabled: true, priority: 40, models: [{ id: 'llm2' }] },
    })
    const winMesh = new EdgePeerMesh(winHub, {
      token: 'vfs-secret',
      peers: [`ws://127.0.0.1:${macMesh.listeningPort}`],
      reconnectDelayMs: 60_000,
    })
    await winMesh.start()

    onTestFinished(async () => {
      disposeWinWatch()
      disposeOtherWatch()
      await winMesh.stop()
      await macMesh.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    await waitFor(() => macHub.listNodes().some(n => n.name === 'zld-win'))

    // 1. Reactive watcher fired for `/zld-win` mount with minimal `add` patches, and NOT for `/other-box`
    expect(winWatchEvents.length).toBeGreaterThan(0)
    const flatAdded = winWatchEvents.flat().filter(p => p.type === 'add').map(p => p.vpath)
    expect(flatAdded).toContain('/zld-win')
    expect(flatAdded).toContain('/zld-win/docs')
    expect(flatAdded).toContain('/zld-win/code')
    expect(otherWatchEvents).toHaveLength(0)

    // 2. Unified `/` and `/sys/*` virtual nodes
    const rootList = await macHub.vfsList('/')
    expect(rootList.entries.map(e => e.vpath)).toEqual(expect.arrayContaining(['/sys', '/mac-mini', '/zld-win']))

    const sysBrains = await macHub.vfsRead('/sys/brains')
    expect(sysBrains.content).toContain('deepseek-flash')
    expect(sysBrains.content).toContain('llm2')

    // 3. Multi-mount listing & lazy cross-node file read via `/win/docs/report.md`
    const winMounts = await macHub.vfsList('/win')
    expect(winMounts.entries.map(e => e.name)).toEqual(['docs', 'code'])

    const docsList = await macHub.vfsList('/win/docs')
    expect(docsList.entries.map(e => e.vpath)).toEqual(['/zld-win/docs/report.md'])

    const report = await macHub.vfsRead('/win/docs/report.md')
    expect(report.content).toBe('# Win Report\nHello VFS')

    // 4. Traversal `..` rejected at VFS path boundary
    await expect(macHub.vfsRead('/win/docs/../outside.txt')).rejects.toThrow(/parent traversal/i)

    // 5. Sandboxed cross-node execution reuses target machine's ctx.shell
    const execRes = await macHub.vfsExec({
      cwd: '/win/docs',
      command: 'echo hello-sandbox',
    })
    expect(execRes.nodeName).toBe('zld-win')
    expect(execRes.vpath).toBe('/zld-win/docs')
    expect(execRes.exitCode).toBe(0)
    expect(execRes.sandboxMode).toBe('workspace-write')
    expect(execRes.sandboxDenied).toBe(false)
    expect(execRes.stdout).toContain('ran:echo hello-sandbox@')
    expect(winShell.seenCalls).toHaveLength(1)

    // 6. Unmount triggers reactive `remove` patches when Win disconnects
    await winMesh.stop()
    await waitFor(() => !macHub.listNodes().some(n => n.name === 'zld-win'))
    const flatRemoved = winWatchEvents.flat().filter(p => p.type === 'remove').map(p => p.vpath)
    expect(flatRemoved).toContain('/zld-win')
    expect(flatRemoved).toContain('/zld-win/docs')
  })
})
