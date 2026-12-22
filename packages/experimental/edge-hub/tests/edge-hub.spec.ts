import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as EdgeHubPlugin from '../src/index.ts'
import {
  EdgeHubService,
  discoverLocalEgresses,
  edgeChannelId,
  edgeEgressId,
  edgeEventId,
  edgeNodeId,
  registerLocalNode,
  registerMockMessaging,
  defaultMockLocalChannels,
  type InboundEvent,
} from '../src/index.ts'

async function startLocalTestServer(): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('edge-hub-ok')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${addr.port}/health`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

describe('@deepseek-ai/dsh-edge-hub', () => {
  it('registers the local machine node and auto-discovers direct egress when mounted as a Cordis plugin', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(EdgeHubPlugin, {
      localNodeName: 'dev-local',
      proxyScanPorts: [],
      autoDiscoverEgresses: true,
    })
    await fiber

    const nodes = ctx.edgeHub.listNodes()
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.id).toBe(edgeNodeId('local'))
    expect(nodes[0]?.name).toBe('dev-local')
    expect(nodes[0]?.online).toBe(true)
    expect(nodes[0]?.isLocal).toBe(true)
    expect(['mac', 'win', 'linux']).toContain(nodes[0]?.platform)

    const egresses = ctx.edgeHub.listEgresses()
    expect(egresses.some(e => e.id === edgeEgressId('local:direct'))).toBe(true)

    await fiber.dispose()
  })

  it('discovers direct, env proxy, and filters out non-proxy listening ports during port scan', async () => {
    const testServer = await startLocalTestServer()
    onTestFinished(() => testServer.close())
    const port = Number(new URL(testServer.url).port)

    // Plain HTTP server on `port` is NOT a proxy -> must be filtered out when verifyScannedProxies is true
    const filtered = await discoverLocalEgresses({
      env: {},
      scanPorts: [port],
      verifyScannedProxies: true,
      proxyVerifyUrl: `https://127.0.0.1:${port}/health`,
      proxyVerifyTimeoutMs: 500,
      inspectSystemProxy: false,
    })
    expect(filtered.some(e => e.source === 'port-scan' && e.proxyUrl === `http://127.0.0.1:${port}`)).toBe(false)

    // Env proxy URL is always kept and deduplicated
    const egresses = await discoverLocalEgresses({
      env: { http_proxy: `http://127.0.0.1:${port}` },
      scanPorts: [port],
      verifyScannedProxies: false,
      inspectSystemProxy: false,
    })

    const direct = egresses.find(e => e.kind === 'direct')
    const envProxy = egresses.filter(e => e.proxyUrl === `http://127.0.0.1:${port}`)
    expect(direct).toBeDefined()
    expect(envProxy).toHaveLength(1)
    expect(envProxy[0]?.source).toBe('env')
  })

  it('honors user one-shot override > user pinned > brain choice > greedy auto on real HTTP fetch', async () => {
    const testServer = await startLocalTestServer()
    onTestFinished(() => testServer.close())

    const ctx = new Context()
    const hub = new EdgeHubService(ctx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
    })

    hub.registerEgress({
      id: edgeEgressId('local:direct'),
      nodeId: edgeNodeId('local'),
      name: 'Direct',
      kind: 'direct',
      source: 'local-interface',
    })
    hub.registerEgress({
      id: edgeEgressId('local:dead-proxy'),
      nodeId: edgeNodeId('local'),
      name: 'Dead proxy',
      kind: 'http-proxy',
      source: 'manual',
      proxyUrl: 'http://127.0.0.1:1',
    })

    // 1. Default auto mode with brain choice
    const brainRes = await hub.fetch({ url: testServer.url, egressId: edgeEgressId('local:direct') })
    expect(brainRes.ok).toBe(true)
    expect(brainRes.decidedBy).toBe('brain')
    expect(brainRes.bodyPreview).toBe('edge-hub-ok')

    // 2. User one-shot override forces dead-proxy once (no silent fallback) then reverts to auto
    hub.setNextTurnEgressOverride(edgeEgressId('local:dead-proxy'))
    const onceRes = await hub.fetch({ url: testServer.url, egressId: edgeEgressId('local:direct'), timeoutMs: 500 })
    expect(onceRes.ok).toBe(false)
    expect(onceRes.decidedBy).toBe('user-once')
    expect(onceRes.usedEgressId).toBe(edgeEgressId('local:dead-proxy'))
    expect(hub.getNextTurnEgressOverride()).toBeUndefined()

    // 3. Next call is back to auto -> succeeds via direct
    const autoAfterOnce = await hub.fetch({ url: testServer.url })
    expect(autoAfterOnce.ok).toBe(true)
    expect(autoAfterOnce.decidedBy).toBe('greedy-auto')
    expect(autoAfterOnce.usedEgressId).toBe(edgeEgressId('local:direct'))

    // 4. User pinned mode overrides brain choice persistently
    hub.setEgressPolicy({ mode: 'pinned', egressId: edgeEgressId('local:direct') })
    const pinnedRes = await hub.fetch({ url: testServer.url, egressId: edgeEgressId('local:dead-proxy') })
    expect(pinnedRes.ok).toBe(true)
    expect(pinnedRes.decidedBy).toBe('user-pinned')
    expect(pinnedRes.usedEgressId).toBe(edgeEgressId('local:direct'))
  })

  it('greedily selects the lowest-latency online node and degrades on heartbeat expiry', () => {
    let now = 1_000
    const ctx = new Context()
    const hub = new EdgeHubService(ctx, {
      heartbeatTimeoutMs: 5_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
      now: () => now,
    })

    registerLocalNode(hub, { name: 'hub-mac', capabilities: ['exec.local', 'net.direct'] })
    hub.registerNode({
      id: edgeNodeId('win-home'),
      name: 'win-home',
      platform: 'win',
      isLocal: false,
      capabilities: ['net.proxy'],
      channels: [],
      metrics: { rttMs: 80, load: 0.2, targetRttMs: { 'api.example.com': 25 } },
      lastHeartbeatAt: now,
    })
    hub.registerNode({
      id: edgeNodeId('linux-dev25'),
      name: 'linux-dev25',
      platform: 'linux',
      isLocal: false,
      capabilities: ['net.proxy'],
      channels: [],
      metrics: { rttMs: 40, load: 0.1, targetRttMs: { 'api.example.com': 55 } },
      lastHeartbeatAt: now,
    })

    const first = hub.selectNetworkRoute({ target: 'api.example.com' })
    expect(first.selected?.nodeId).toBe(edgeNodeId('win-home'))
    expect(first.fallbacks.map(f => f.nodeId)).toEqual([edgeNodeId('linux-dev25')])

    now = 8_000
    hub.heartbeat(edgeNodeId('linux-dev25'))
    const second = hub.selectNetworkRoute({ target: 'api.example.com' })
    expect(second.selected?.nodeId).toBe(edgeNodeId('linux-dev25'))
    expect(second.fallbacks).toHaveLength(0)
  })

  it('routes and sends via mock messaging adapters with risk confirmation gating', async () => {
    const ctx = new Context()
    const hub = new EdgeHubService(ctx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
    })

    registerLocalNode(hub, { name: 'local-mac', channels: defaultMockLocalChannels() })
    registerMockMessaging(hub)

    // Formal email is low risk -> sends immediately via mock adapter
    const emailRes = await hub.sendMessage({
      contact: 'alice',
      content: 'Weekly report attached.',
      subject: 'Weekly Report',
      urgency: 'formal',
    })
    expect(emailRes.status).toBe('sent')
    expect(emailRes.mock).toBe(true)
    expect(emailRes.route?.channelKind).toBe('email')

    // QQ is high risk -> requires confirmation unless confirmed=true
    const qqGate = await hub.sendMessage({
      contact: 'alice',
      content: 'Ping!',
      preferredChannel: 'qq',
    })
    expect(qqGate.status).toBe('needs-confirmation')
    expect(qqGate.route?.channelKind).toBe('qq')

    const qqSent = await hub.sendMessage({
      contact: 'alice',
      content: 'Ping!',
      preferredChannel: 'qq',
      confirmed: true,
    })
    expect(qqSent.status).toBe('sent')
    expect(qqSent.mock).toBe(true)
    expect(qqSent.route?.channelKind).toBe('qq')
  })

  it('weights message routing by contact preference, urgency, login state, and risk confirmation', () => {
    const now = 10_000
    const ctx = new Context()
    const hub = new EdgeHubService(ctx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 10,
      now: () => now,
    })

    hub.registerNode({
      id: edgeNodeId('win-qq'),
      name: 'win-qq',
      platform: 'win',
      isLocal: false,
      capabilities: ['channel.qq'],
      channels: [
        { id: edgeChannelId('qq-1'), kind: 'qq', loggedIn: true, riskLevel: 'high', account: '10001' },
      ],
      metrics: { rttMs: 20, load: 0.1 },
      lastHeartbeatAt: now,
    })
    hub.registerNode({
      id: edgeNodeId('mac-mail'),
      name: 'mac-mail',
      platform: 'mac',
      isLocal: true,
      capabilities: ['channel.email'],
      channels: [
        { id: edgeChannelId('smtp-1'), kind: 'email', loggedIn: true, riskLevel: 'low', account: 'me@example.com' },
      ],
      metrics: { rttMs: 0, load: 0 },
      lastHeartbeatAt: now,
    })

    hub.registerContact({
      contact: 'alice',
      endpoints: [
        { kind: 'qq', address: 'alice-qq', preference: 90 },
        { kind: 'email', address: 'alice@example.com', preference: 70 },
      ],
    })

    const formal = hub.selectMessageRoute({ contact: 'alice', urgency: 'formal' })
    expect(formal.selected?.channelKind).toBe('email')
    expect(formal.selected?.requiresConfirmation).toBe(false)

    const qqOnly = hub.selectMessageRoute({ contact: 'alice', preferredChannel: 'qq' })
    expect(qqOnly.selected?.nodeId).toBe(edgeNodeId('win-qq'))
    expect(qqOnly.selected?.requiresConfirmation).toBe(true)
  })

  it('aggregates and broadcasts inbound events with bounded retention', () => {
    const ctx = new Context()
    const hub = new EdgeHubService(ctx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 2,
    })

    const received: InboundEvent[] = []
    ctx.on('edge-hub/inbound-event', event => received.push(event))

    for (let i = 1; i <= 3; i++) {
      hub.publishInboundEvent({
        id: edgeEventId(`evt-${i}`),
        sourceNodeId: edgeNodeId('local'),
        channelKind: 'email',
        from: `sender${i}@example.com`,
        subject: `Mail ${i}`,
        body: `Body ${i}`,
        receivedAt: i * 1000,
      })
    }

    expect(received).toHaveLength(3)
    expect(hub.listRecentEvents().map(e => e.id)).toEqual([edgeEventId('evt-2'), edgeEventId('evt-3')])
  })
})
