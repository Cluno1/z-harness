import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EdgeHubService,
  EdgePeerMesh,
  ExecutionGateway,
  registerLocalNode,
  resolveApprovalDelegates,
} from '../src/index.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for peer sync')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('Execution Layer Gateway (three-tier policy, allow/deny lists, danger guard, and cross-node vfsWrite)', () => {
  it('enforces three-tier modes, deny/allow lists, independent danger guard even under full-allow, and fail-closed approval', async () => {
    const gate = new ExecutionGateway({ mode: 'allow-list', dangerGuard: true })

    // 1. allow-list mode: safe command allowed, denyList blocked, unlisted command needs confirmation
    expect((await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'ls -la' })).allowed).toBe(true)
    const denied = await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'shutdown -h now' })
    expect(denied.allowed).toBe(false)
    expect(denied.status).toBe('denied')

    const unlisted = await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'npm install' })
    expect(unlisted.allowed).toBe(false)
    expect(unlisted.status).toBe('needs-confirmation')

    // 2. full-allow mode: normal write & command pass, but danger guard still intercepts rm -rf and .env writes
    gate.setMode('full-allow')
    expect((await gate.authorize({ kind: 'fs.writeFile', targetPath: '/work/notes.md' })).allowed).toBe(true)
    expect((await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'npm test' })).allowed).toBe(true)

    const rmrf = await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'rm -rf /tmp/foo' })
    expect(rmrf.allowed).toBe(false)
    expect(rmrf.status).toBe('needs-confirmation')
    expect(rmrf.dangerous).toBe(true)
    expect(rmrf.dangerRule).toBe('recursive-force-delete')

    const envWrite = await gate.authorize({ kind: 'fs.writeFile', targetPath: '/work/.env' })
    expect(envWrite.allowed).toBe(false)
    expect(envWrite.status).toBe('needs-confirmation')
    expect(envWrite.dangerous).toBe(true)

    // 3. ask-always mode: even `ls` requires local operator confirmation
    gate.setMode('ask-always')
    const askLs = await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'ls' })
    expect(askLs.allowed).toBe(false)
    expect(askLs.status).toBe('needs-confirmation')

    // 4. Register local approver -> operator approval allows, operator rejection denies
    let operatorDecision = true
    const seenReasons: string[] = []
    const disposeApprover = gate.registerApprover(async (req) => {
      seenReasons.push(req.reason)
      return operatorDecision
    })
    expect((await gate.authorize({ kind: 'shell.exec', targetPath: '/work', command: 'rm -rf ./dist' })).allowed).toBe(true)
    expect(seenReasons[0]).toContain('Danger guard intercepted')

    operatorDecision = false
    const rejected = await gate.authorize({ kind: 'fs.writeFile', targetPath: '/work/out.txt' })
    expect(rejected.allowed).toBe(false)
    expect(rejected.status).toBe('denied')
    disposeApprover()
  })

  it('enforces target-machine ExecutionGateway on cross-node vfsWrite over EdgePeerMesh', async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-exec-gate-'))
    const winDocs = join(baseTmp, 'win-docs')
    await mkdir(winDocs, { recursive: true })

    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(macHub, { name: 'mac-mini', platform: 'mac' })
    const macMesh = new EdgePeerMesh(macHub, {
      token: 'gate-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await macMesh.start()

    // Win starts in strict `allow-list` with no approver -> remote writes fail closed
    const winCtx = new Context()
    const winHub = new EdgeHubService(winCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
      executionPolicy: { mode: 'allow-list', dangerGuard: true },
    })
    registerLocalNode(winHub, {
      name: 'zld-win',
      platform: 'win',
      allowedRoots: [`docs=${winDocs}`],
    })
    const winMesh = new EdgePeerMesh(winHub, {
      token: 'gate-secret',
      peers: [`ws://127.0.0.1:${macMesh.listeningPort}`],
      reconnectDelayMs: 60_000,
    })
    await winMesh.start()

    onTestFinished(async () => {
      await winMesh.stop()
      await macMesh.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    await waitFor(() => macHub.listNodes().some(n => n.name === 'zld-win'))

    // 1. Blocked by Win's local gateway under `allow-list` (fail-closed)
    await expect(
      macHub.vfsWrite({ path: '/win/docs/hello.txt', content: 'from mac' }),
    ).rejects.toThrow(/execution-gateway:needs-confirmation/i)

    // 2. Win switches to `full-allow` -> normal cross-node write succeeds and reads back cleanly
    winHub.executionGateway.setMode('full-allow')
    const writeRes = await macHub.vfsWrite({ path: '/win/docs/sub/hello.txt', content: 'written across mesh' })
    expect(writeRes.nodeName).toBe('zld-win')
    expect(writeRes.vpath).toBe('/zld-win/docs/sub/hello.txt')
    expect(writeRes.bytesWritten).toBe(Buffer.byteLength('written across mesh', 'utf8'))

    const readBack = await macHub.vfsRead('/win/docs/sub/hello.txt')
    expect(readBack.content).toBe('written across mesh')

    // 3. Even under `full-allow`, Win's independent danger guard still blocks writing `.env`
    await expect(
      macHub.vfsWrite({ path: '/win/docs/.env', content: 'SECRET=1' }),
    ).rejects.toThrow(/Danger guard intercepted/i)
  })

  it('evaluates approval delegation allow/deny lists with deny priority and delegates cross-node .env approval over EdgePeerMesh', async () => {
    const candidates = [
      { id: 'local-1', name: 'mac-mini', isLocal: true, online: true },
      { id: 'peer-1', name: 'jdc-hub', isLocal: false, online: true },
      { id: 'peer-2', name: 'team-pc', isLocal: false, online: true },
      { id: 'peer-3', name: 'offline-pc', isLocal: false, online: false },
    ]
    expect(resolveApprovalDelegates(candidates, [], [])).toEqual([])
    expect(resolveApprovalDelegates(candidates, ['*'], ['team-pc'], 'jdc-hub').map(c => c.name)).toEqual(['jdc-hub'])
    expect(resolveApprovalDelegates(candidates, ['jdc-hub', 'team-pc'], ['jdc-hub']).map(c => c.name)).toEqual(['team-pc'])

    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-delegate-gate-'))
    const macDocs = join(baseTmp, 'mac-docs')
    await mkdir(macDocs, { recursive: true })

    const jdcCtx = new Context()
    const jdcHub = new EdgeHubService(jdcCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(jdcHub, { name: 'jdc-hub', platform: 'linux' })
    const jdcMesh = new EdgePeerMesh(jdcHub, {
      token: 'delegate-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await jdcMesh.start()

    // Mac has no local approver, but trusts `jdc-hub` via approvalAllowNodes.
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
      executionPolicy: {
        mode: 'full-allow',
        dangerGuard: true,
        approvalAllowNodes: ['jdc-hub'],
        approvalDenyNodes: [],
      },
    })
    registerLocalNode(macHub, {
      name: 'mac-mini',
      platform: 'mac',
      allowedRoots: [`docs=${macDocs}`],
    })
    const macMesh = new EdgePeerMesh(macHub, {
      token: 'delegate-secret',
      peers: [`ws://127.0.0.1:${jdcMesh.listeningPort}`],
      reconnectDelayMs: 60_000,
    })
    await macMesh.start()

    onTestFinished(async () => {
      await macMesh.stop()
      await jdcMesh.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    await waitFor(() => jdcHub.listNodes().some(n => n.name === 'mac-mini') && macHub.listNodes().some(n => n.name === 'jdc-hub'))

    // 1. Without an active operator on jdc-hub, delegated approval fails closed.
    await expect(
      jdcHub.vfsWrite({ path: '/mac-mini/docs/.env', content: 'A=1' }),
    ).rejects.toThrow(/execution-gateway:denied/i)

    // 2. Mount operator approver on jdc-hub -> receives targetNodeName='mac-mini' and approves once.
    const seenTargets: string[] = []
    const disposeApprover = jdcHub.registerExecutionApprover(async (req) => {
      seenTargets.push(req.targetNodeName ?? '')
      return true
    })
    const res = await jdcHub.vfsWrite({ path: '/mac-mini/docs/.env', content: 'A=1' })
    expect(res.nodeName).toBe('mac-mini')
    expect(seenTargets).toEqual(['mac-mini'])

    // 3. Adding jdc-hub to mac-mini's approvalDenyNodes overrides approvalAllowNodes and blocks delegation.
    macHub.executionGateway.updatePolicy({ approvalDenyNodes: ['jdc-hub'] })
    await expect(
      jdcHub.vfsWrite({ path: '/mac-mini/docs/.env', content: 'A=2' }),
    ).rejects.toThrow(/execution-gateway:denied/i)
    disposeApprover()
  })
})
