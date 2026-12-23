import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EdgeHubService,
  EdgePeerMesh,
  EdgeRelayServer,
  edgeNodeId,
  registerLocalNode,
  selectSubstrateLink,
  type EdgeLinkDescriptor,
} from '../src/index.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for network substrate condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('Network Substrate (Phase A: router, Phase B: E2EE blind relay, Phase C: topology exchange)', () => {
  it('Phase A: enforces security floor, task-profile weighting (rpc vs bulk), and 20% hysteresis', () => {
    const target = edgeNodeId('win-node')
    const plaintextLink: EdgeLinkDescriptor = {
      linkId: 'public-plain',
      targetNodeId: target,
      transport: 'direct-ws',
      security: 'public-plaintext',
      rttMs: 2,
      bandwidthMbps: 1000,
      hops: 1,
      priority: 100,
      online: true,
    }
    const lowRttLink: EdgeLinkDescriptor = {
      linkId: 'tailscale-low-rtt',
      targetNodeId: target,
      transport: 'direct-ws',
      security: 'tailscale-encrypted',
      rttMs: 10,
      bandwidthMbps: 50,
      hops: 1,
      priority: 50,
      online: true,
    }
    const highBwLink: EdgeLinkDescriptor = {
      linkId: 'lan-high-bw',
      targetNodeId: target,
      transport: 'direct-ws',
      security: 'lan-local',
      rttMs: 45,
      bandwidthMbps: 600,
      hops: 1,
      priority: 50,
      online: true,
    }

    // 1. Public plaintext is rejected by default security floor
    const onlyPlain = selectSubstrateLink([plaintextLink])
    expect(onlyPlain.selected).toBeUndefined()
    expect(onlyPlain.reason).toContain('minimum security')

    // 2. Task weighting: rpc prefers low RTT; bulk prefers high bandwidth
    const rpcDecision = selectSubstrateLink([plaintextLink, lowRttLink, highBwLink], undefined, { taskProfile: 'rpc' })
    expect(rpcDecision.selected?.link.linkId).toBe('tailscale-low-rtt')

    const bulkDecision = selectSubstrateLink([plaintextLink, lowRttLink, highBwLink], undefined, { taskProfile: 'bulk' })
    expect(bulkDecision.selected?.link.linkId).toBe('lan-high-bw')

    // 3. Hysteresis: slightly better candidate (< 20%) keeps the active healthy link
    const slightlyBetter: EdgeLinkDescriptor = {
      ...lowRttLink,
      linkId: 'tailscale-slightly-better',
      rttMs: 9,
    }
    const kept = selectSubstrateLink([lowRttLink, slightlyBetter], 'tailscale-low-rtt', {
      taskProfile: 'rpc',
      hysteresisRatio: 0.2,
    })
    expect(kept.selected?.link.linkId).toBe('tailscale-low-rtt')
    expect(kept.keptByHysteresis).toBe(true)

    // Much better candidate (> 20%) triggers switch
    const muchBetter: EdgeLinkDescriptor = {
      ...lowRttLink,
      linkId: 'lan-super-fast',
      rttMs: 1,
      priority: 250,
    }
    const switched = selectSubstrateLink([lowRttLink, muchBetter], 'tailscale-low-rtt', {
      taskProfile: 'rpc',
      hysteresisRatio: 0.2,
    })
    expect(switched.selected?.link.linkId).toBe('lan-super-fast')
    expect(switched.keptByHysteresis).toBe(false)
  })

  it('Phase B: connects two peers via zero-trust E2EE blind relays and fails over from self-hosted hub relay to commercial fallback relay', async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-relay-e2ee-'))
    const winDir = join(baseTmp, 'win-secret')
    await mkdir(winDir, { recursive: true })
    await writeFile(join(winDir, 'top-secret.txt'), 'SUPER_SENSITIVE_PLAINTEXT_42', 'utf8')

    const observedRawFrames: string[] = []

    // Self-hosted user relay (high priority = 100)
    const selfHostedRelay = new EdgeRelayServer({
      port: 0,
      host: '127.0.0.1',
      onRawFrame: raw => observedRawFrames.push(raw),
    })
    await selfHostedRelay.start()

    // Public commercial fallback relay (low priority = 10)
    const commercialRelay = new EdgeRelayServer({
      port: 0,
      host: '127.0.0.1',
      onRawFrame: raw => observedRawFrames.push(raw),
    })
    await commercialRelay.start()

    const relays = [
      { url: `ws://127.0.0.1:${selfHostedRelay.listeningPort}`, priority: 100, label: 'self-hosted-jdc' },
      { url: `ws://127.0.0.1:${commercialRelay.listeningPort}`, priority: 10, label: 'commercial-fallback' },
    ]

    // Mac node (no direct peer URLs, only relays)
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(macHub, { name: 'mac-user', platform: 'mac' })
    const macMesh = new EdgePeerMesh(macHub, {
      token: 'group-secret-xyz',
      relays,
      reconnectDelayMs: 60_000,
    })

    // Win node (no direct peer URLs, only relays, serves llm2 + winDir)
    const winCtx = new Context()
    const winHub = new EdgeHubService(winCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(winHub, {
      name: 'win-worker',
      platform: 'win',
      allowedRoots: [winDir],
      brain: { enabled: true, priority: 80, models: [{ id: 'llm2' }] },
    })
    winHub.registerLocalBrainExecutor(async ({ prompt, onDelta }) => {
      onDelta?.('E2EE:')
      onDelta?.(prompt)
      return { text: `E2EE:${prompt}`, model: 'llm2' }
    })
    const winMesh = new EdgePeerMesh(winHub, {
      token: 'group-secret-xyz',
      relays,
      reconnectDelayMs: 60_000,
    })

    await macMesh.start()
    await winMesh.start()

    onTestFinished(async () => {
      await macMesh.stop()
      await winMesh.stop()
      await selfHostedRelay.stop()
      await commercialRelay.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    await waitFor(() => macHub.listLinks(edgeNodeId('win-worker')).length === 2)

    // 1. Read file over relay -> should pick self-hosted relay (priority=100)
    const fileRes = await macHub.readFile({ node: 'win', path: 'top-secret.txt' })
    expect(fileRes.content).toBe('SUPER_SENSITIVE_PLAINTEXT_42')
    expect(macHub.network.getActiveLinkId(edgeNodeId('win-worker'))).toContain(String(selfHostedRelay.listeningPort))

    // Verify relay servers NEVER saw plaintext content or secret token
    const allRelayWireText = observedRawFrames.join('\n')
    expect(allRelayWireText).not.toContain('SUPER_SENSITIVE_PLAINTEXT_42')
    expect(allRelayWireText).not.toContain('group-secret-xyz')

    // 2. Shut down self-hosted relay -> seamlessly fails over to commercial fallback relay
    await selfHostedRelay.stop()
    await waitFor(() => macHub.listLinks(edgeNodeId('win-worker')).length === 1)

    const deltas: string[] = []
    const brainRes = await macHub.runBrainTurn({
      prompt: 'fallback-prompt',
      model: 'llm2',
      onDelta: d => deltas.push(d),
    })
    expect(brainRes.ok).toBe(true)
    expect(brainRes.usedNodeName).toBe('win-worker')
    expect(deltas).toEqual(['E2EE:', 'fallback-prompt'])
    expect(macHub.network.getActiveLinkId(edgeNodeId('win-worker'))).toContain(String(commercialRelay.listeningPort))
  })

  it('Phase C: exchanges topology (A <-> B, B <-> C) so A automatically reaches C via B for both fs and streaming brain RPC', async () => {
    const baseTmp = await mkdtemp(join(tmpdir(), 'dsh-topology-'))
    const cDir = join(baseTmp, 'node-c-files')
    await mkdir(cDir, { recursive: true })
    await writeFile(join(cDir, 'hello-c.txt'), 'reached-through-node-B', 'utf8')

    // Relay 1 connects A <-> B; Relay 2 connects B <-> C (A and C share NO relay and NO direct link!)
    const relayAB = new EdgeRelayServer({ port: 0, host: '127.0.0.1' })
    const relayBC = new EdgeRelayServer({ port: 0, host: '127.0.0.1' })
    await relayAB.start()
    await relayBC.start()

    // Node B (bridge / hub connected to both relayAB and relayBC)
    const bCtx = new Context()
    const bHub = new EdgeHubService(bCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(bHub, { name: 'node-b', platform: 'linux' })
    const bMesh = new EdgePeerMesh(bHub, {
      token: 'topo-group-secret',
      relays: [
        { url: `ws://127.0.0.1:${relayAB.listeningPort}`, priority: 50 },
        { url: `ws://127.0.0.1:${relayBC.listeningPort}`, priority: 50 },
      ],
      reconnectDelayMs: 60_000,
    })

    // Node A (Mac connected only to relayAB)
    const aCtx = new Context()
    const aHub = new EdgeHubService(aCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(aHub, { name: 'node-a', platform: 'mac' })
    const aMesh = new EdgePeerMesh(aHub, {
      token: 'topo-group-secret',
      relays: [{ url: `ws://127.0.0.1:${relayAB.listeningPort}`, priority: 50 }],
      reconnectDelayMs: 60_000,
    })

    // Node C (Win connected only to relayBC, provides llm2 and cDir)
    const cCtx = new Context()
    const cHub = new EdgeHubService(cCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(cHub, {
      name: 'node-c',
      platform: 'win',
      allowedRoots: [cDir],
      brain: { enabled: true, priority: 40, models: [{ id: 'llm2' }] },
    })
    cHub.registerLocalBrainExecutor(async ({ prompt, onDelta }) => {
      onDelta?.('FROM-C:')
      onDelta?.(prompt)
      return { text: `FROM-C:${prompt}`, model: 'llm2' }
    })
    const cMesh = new EdgePeerMesh(cHub, {
      token: 'topo-group-secret',
      relays: [{ url: `ws://127.0.0.1:${relayBC.listeningPort}`, priority: 50 }],
      reconnectDelayMs: 60_000,
    })

    await bMesh.start()
    await aMesh.start()
    await cMesh.start()

    onTestFinished(async () => {
      await aMesh.stop()
      await bMesh.stop()
      await cMesh.stop()
      await relayAB.stop()
      await relayBC.stop()
      await rm(baseTmp, { recursive: true, force: true })
    })

    // A automatically learns about C through B's topology/announce!
    await waitFor(() => aHub.listNodes().some(n => n.name === 'node-c'))
    const linksToC = aHub.listLinks(edgeNodeId('node-c'))
    expect(linksToC.some(l => l.transport === 'indirect-hop' && l.viaNodeId === edgeNodeId('node-b'))).toBe(true)

    // 1. A reads C's file through B
    const fileRes = await aHub.readFile({ node: 'win', path: 'hello-c.txt' })
    expect(fileRes.content).toBe('reached-through-node-B')

    // 2. A runs streaming brain turn on C's llm2 through B
    const deltas: string[] = []
    const brainRes = await aHub.runBrainTurn({
      prompt: 'multi-hop-hello',
      model: 'llm2',
      onDelta: d => deltas.push(d),
    })
    expect(brainRes.ok).toBe(true)
    expect(brainRes.usedNodeName).toBe('node-c')
    expect(brainRes.usedModel).toBe('llm2')
    expect(deltas).toEqual(['FROM-C:', 'multi-hop-hello'])
  })
})
