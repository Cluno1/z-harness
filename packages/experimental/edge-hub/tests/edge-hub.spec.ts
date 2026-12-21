import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as EdgeHubPlugin from '../src/index.ts'
import {
  EdgeHubService,
  edgeChannelId,
  edgeEventId,
  edgeNodeId,
  registerLocalNode,
  type InboundEvent,
} from '../src/index.ts'

describe('@deepseek-ai/dsh-edge-hub', () => {
  it('registers the local machine node by default when mounted as a Cordis plugin', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(EdgeHubPlugin, { localNodeName: 'dev-local' })
    await fiber

    const nodes = ctx.edgeHub.listNodes()
    expect(nodes).toHaveLength(1)
    expect(nodes[0]?.id).toBe(edgeNodeId('local'))
    expect(nodes[0]?.name).toBe('dev-local')
    expect(nodes[0]?.online).toBe(true)
    expect(nodes[0]?.isLocal).toBe(true)
    expect(['mac', 'win', 'linux']).toContain(nodes[0]?.platform)

    await fiber.dispose()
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

    // win-home has lower target-specific RTT (25ms vs 55ms)
    const first = hub.selectNetworkRoute({ target: 'api.example.com' })
    expect(first.selected?.nodeId).toBe(edgeNodeId('win-home'))
    expect(first.fallbacks.map(f => f.nodeId)).toEqual([edgeNodeId('linux-dev25')])

    // Advance time so win-home heartbeat expires while linux-dev25 refreshes
    now = 8_000
    hub.heartbeat(edgeNodeId('linux-dev25'))
    const second = hub.selectNetworkRoute({ target: 'api.example.com' })
    expect(second.selected?.nodeId).toBe(edgeNodeId('linux-dev25'))
    expect(second.fallbacks).toHaveLength(0)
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

    // Formal urgency + low risk favors email without confirmation
    const formal = hub.selectMessageRoute({ contact: 'alice', urgency: 'formal' })
    expect(formal.selected?.channelKind).toBe('email')
    expect(formal.selected?.requiresConfirmation).toBe(false)

    // Explicit QQ filter selects win-qq and flags confirmation due to high risk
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
