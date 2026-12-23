import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EdgeHubService,
  EdgePeerMesh,
  edgeEventId,
  edgeNodeId,
  registerLocalNode,
  type InboundEvent,
} from '../src/index.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for symmetric peer condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('EdgePeerMesh (symmetric peer-to-peer z-harness)', () => {
  it('connects two equal peers (Mac <-> Win), executes bidirectional fs RPC, blocks traversal, and syncs events', async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-peer-mesh-'))
    const macDir = join(baseTmp, 'mac-docs')
    const winDir = join(baseTmp, 'win-folder-a')
    await mkdir(macDir, { recursive: true })
    await mkdir(winDir, { recursive: true })
    await writeFile(join(macDir, 'mac-note.txt'), 'hello from mac', 'utf8')
    await writeFile(join(winDir, 'plan.txt'), 'hello from win folder a', 'utf8')
    await writeFile(join(baseTmp, 'secret-outside.txt'), 'must not be readable', 'utf8')

    // Peer 1: Mac instance
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(macHub, { name: 'mac-mini', platform: 'mac', allowedRoots: [macDir] })

    const macMesh = new EdgePeerMesh(macHub, {
      token: 'shared-mesh-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await macMesh.start()
    const port = macMesh.listeningPort
    expect(port).toBeGreaterThan(0)

    // Peer 2: Win instance (exact same code/role, connecting to Mac)
    const winCtx = new Context()
    const winHub = new EdgeHubService(winCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(winHub, { name: 'zld-win', platform: 'win', allowedRoots: [winDir] })

    const winReceivedEvents: InboundEvent[] = []
    winCtx.on('edge-hub/inbound-event', evt => winReceivedEvents.push(evt))

    const winMesh = new EdgePeerMesh(winHub, {
      token: 'shared-mesh-secret',
      peers: [`ws://127.0.0.1:${port}`],
    })
    await winMesh.start()

    onTestFinished(async () => {
      await winMesh.stop()
      await macMesh.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    // Both sides see each other symmetrically
    await waitFor(() => macHub.listNodes().some(n => n.name === 'zld-win'))
    await waitFor(() => winHub.listNodes().some(n => n.name === 'mac-mini'))

    // 1. Mac reads Win's folder "a" using platform selector "win"
    const winList = await macHub.listDir({ node: 'win', path: '.' })
    expect(winList.nodeName).toBe('zld-win')
    expect(winList.entries.map(e => e.name)).toEqual(['plan.txt'])

    const winFile = await macHub.readFile({ node: 'win', path: 'plan.txt' })
    expect(winFile.content).toBe('hello from win folder a')
    expect(winFile.truncated).toBe(false)

    // 2. Win symmetrically reads Mac's folder using platform selector "mac"
    const macFile = await winHub.readFile({ node: 'mac', path: 'mac-note.txt' })
    expect(macFile.nodeName).toBe('mac-mini')
    expect(macFile.content).toBe('hello from mac')

    // 3. Path traversal outside allowedRoots is rejected
    await expect(macHub.readFile({ node: 'win', path: '../secret-outside.txt' })).rejects.toThrow(/Access denied/i)

    // 4. Async event sync: Mac publishes an inbound event -> Win receives it asynchronously
    macHub.publishInboundEvent({
      id: edgeEventId('sync-evt-1'),
      sourceNodeId: edgeNodeId('local'),
      channelKind: 'email',
      from: 'boss@example.com',
      subject: 'Async sync test',
      body: 'Synced across peers',
      receivedAt: Date.now(),
    })
    await waitFor(() => winReceivedEvents.some(e => e.id === edgeEventId('sync-evt-1')))
    expect(winReceivedEvents[0]?.subject).toBe('Async sync test')
  })

  it('rejects a peer with an invalid shared token', async () => {
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
    })
    registerLocalNode(macHub, { name: 'mac-auth', platform: 'mac' })

    const macMesh = new EdgePeerMesh(macHub, {
      token: 'correct-token',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await macMesh.start()

    const badCtx = new Context()
    const badHub = new EdgeHubService(badCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
    })
    registerLocalNode(badHub, { name: 'intruder', platform: 'win' })

    const badMesh = new EdgePeerMesh(badHub, {
      token: 'wrong-token',
      peers: [`ws://127.0.0.1:${macMesh.listeningPort}`],
      reconnectDelayMs: 60_000,
    })
    await badMesh.start()

    onTestFinished(async () => {
      await badMesh.stop()
      await macMesh.stop()
    })

    await new Promise(resolve => setTimeout(resolve, 250))
    expect(macHub.listNodes().some(n => n.name === 'intruder')).toBe(false)
  })
})
