/**
 * Mock messaging adapters and sample contacts for Phase 2 development.
 * Exercises the exact {@link EdgeChannelAdapter} and {@link InboundEvent} abstractions
 * without requiring live IM or SMTP credentials.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type { EdgeHubService } from './service.ts'
import {
  edgeChannelId,
  edgeEventId,
  edgeNodeId,
  type EdgeChannelAdapter,
  type EdgeChannelKind,
  type EdgeChannelState,
  type EdgeNodeId,
  type InboundEvent,
} from './types.ts'

/** Record of one message sent through {@link MockChannelAdapter}. */
export interface MockSentMessage {
  readonly messageId: string
  readonly nodeId: EdgeNodeId
  readonly channelKind: EdgeChannelKind
  readonly address: string
  readonly subject?: string
  readonly content: string
  readonly deliveredAt: number
}

/**
 * In-memory mock implementation of {@link EdgeChannelAdapter} recording delivered messages
 * for inspection in CLI output and unit tests.
 */
export class MockChannelAdapter implements EdgeChannelAdapter {
  readonly kind: EdgeChannelKind
  private readonly sent: MockSentMessage[] = []
  private seq = 0

  constructor(kind: EdgeChannelKind) {
    this.kind = kind
  }

  async send(request: {
    readonly nodeId: EdgeNodeId
    readonly channelId: import('./types.ts').EdgeChannelId
    readonly address: string
    readonly content: string
    readonly subject?: string
  }): Promise<{ readonly messageId: string; readonly deliveredAt: number; readonly mock: boolean }> {
    this.seq += 1
    const messageId = `mock-${this.kind}-${this.seq}`
    const deliveredAt = Date.now()
    this.sent.push({
      messageId,
      nodeId: request.nodeId,
      channelKind: this.kind,
      address: request.address,
      ...(request.subject === undefined ? {} : { subject: request.subject }),
      content: request.content,
      deliveredAt,
    })
    return { messageId, deliveredAt, mock: true }
  }

  /** Return all messages delivered through this mock adapter. */
  listSent(): readonly MockSentMessage[] {
    return [...this.sent]
  }
}

/** Default local mock channels (low-risk email + high-risk QQ) used in Phase 2 single-machine mode. */
export function defaultMockLocalChannels(): readonly EdgeChannelState[] {
  return [
    {
      id: edgeChannelId('mock-email'),
      kind: 'email',
      loggedIn: true,
      riskLevel: 'low',
      account: 'local-user@mock.example',
    },
    {
      id: edgeChannelId('mock-qq'),
      kind: 'qq',
      loggedIn: true,
      riskLevel: 'high',
      account: '10086001',
    },
  ]
}

/**
 * Register mock adapters (`email`, `qq`, `lark`, `webhook`) and sample contacts (`alice`, `bob`)
 * on {@link EdgeHubService}.
 * @param hub - target hub service.
 * @returns disposer that unregisters all mock adapters and contacts.
 */
export function registerMockMessaging(hub: EdgeHubService): () => void {
  const disposers: (() => void)[] = []
  const kinds: readonly EdgeChannelKind[] = ['email', 'qq', 'lark', 'webhook']
  for (const kind of kinds) {
    disposers.push(hub.registerChannelAdapter(new MockChannelAdapter(kind)))
  }
  disposers.push(hub.registerContact({
    contact: 'alice',
    endpoints: [
      { kind: 'qq', address: 'alice-qq-8888', preference: 90 },
      { kind: 'email', address: 'alice@mock.example', preference: 75 },
    ],
  }))
  disposers.push(hub.registerContact({
    contact: 'bob',
    endpoints: [
      { kind: 'email', address: 'bob@mock.example', preference: 85 },
    ],
  }))
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Build and publish a simulated inbound event (e.g. from `/mock inbound`) onto {@link EdgeHubService}.
 * @param hub - target hub service.
 * @param input - channel kind, sender, subject, and optional body.
 * @returns the published inbound event.
 */
export function emitMockInboundEvent(
  hub: EdgeHubService,
  input: {
    readonly channelKind: EdgeChannelKind
    readonly from: string
    readonly subject: string
    readonly body?: string
    readonly sourceNodeId?: EdgeNodeId
  },
): InboundEvent {
  const now = Date.now()
  const event: InboundEvent = {
    id: edgeEventId(`mock-in-${now}-${Math.random().toString(36).slice(2, 6)}`),
    sourceNodeId: input.sourceNodeId ?? edgeNodeId('local'),
    channelKind: input.channelKind,
    from: input.from,
    subject: input.subject,
    body: input.body ?? input.subject,
    receivedAt: now,
  }
  hub.publishInboundEvent(event)
  return event
}
