/**
 * Single-hub orchestration service: manages Win/Mac/Linux node registrations,
 * heartbeat liveness, greedy network/message routing, and unified inbound event delivery.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type {
  ContactRoute,
  EdgeCapability,
  EdgeChannelKind,
  EdgeNodeDescriptor,
  EdgeNodeId,
  EdgeNodeMetrics,
  EdgeNodeSnapshot,
  EdgeRiskLevel,
  InboundEvent,
  MessageRouteCandidate,
  MessageRouteDecision,
  MessageRouteRequest,
  NetworkRouteCandidate,
  NetworkRouteDecision,
  NetworkRouteRequest,
} from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    edgeHub: EdgeHubService
  }

  interface Events {
    /**
     * Emitted after a node registers, updates heartbeat/metrics, or unregisters.
     * @mode emit
     * @param node - current snapshot of the affected node.
     * @param action - lifecycle transition that occurred.
     */
    'edge-hub/node-changed'(node: EdgeNodeSnapshot, action: 'registered' | 'updated' | 'unregistered'): void

    /**
     * Emitted whenever any local or remote node reports a normalized inbound event (e.g. email or IM).
     * Presentation layers (CLI, Web `:3001`, future desktop UIs) subscribe here for unified display.
     * @mode emit
     * @param event - normalized inbound event.
     */
    'edge-hub/inbound-event'(event: InboundEvent): void
  }
}

/** Tunable policy options for {@link EdgeHubService}. */
export interface EdgeHubServiceOptions {
  /** Heartbeat age limit in milliseconds before a non-local node is treated as offline. */
  readonly heartbeatTimeoutMs: number
  /** Lowest risk level that requires human confirmation before external message delivery. */
  readonly requireConfirmationAtOrAbove: EdgeRiskLevel
  /** Maximum number of recent inbound events retained in memory for presentation layers. */
  readonly maxRecentEvents: number
  /** Clock function for deterministic testing (defaults to `Date.now`). */
  readonly now?: () => number
}

const RISK_RANK: Readonly<Record<EdgeRiskLevel, number>> = {
  low: 0,
  medium: 1,
  high: 2,
}

const RISK_PENALTY: Readonly<Record<EdgeRiskLevel, number>> = {
  low: 0,
  medium: 15,
  high: 35,
}

const LOAD_WEIGHT_MS = 100
const PLATFORM_BONUS_MS = 20

/**
 * Central hub service coordinating registered machine nodes, greedy routing decisions,
 * and cross-node inbound event aggregation.
 */
export class EdgeHubService extends Service {
  private readonly nodes = new Map<EdgeNodeId, EdgeNodeDescriptor>()
  private readonly contacts = new Map<string, ContactRoute>()
  private readonly recentEvents: InboundEvent[] = []
  private readonly now: () => number
  private readonly options: EdgeHubServiceOptions

  constructor(ctx: Context, options: EdgeHubServiceOptions) {
    super(ctx, 'edgeHub')
    this.options = options
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Register or replace a node descriptor in the hub.
   * @param descriptor - node metadata, capabilities, channels, and metrics.
   * @returns disposer that unregisters this node when called or when the caller's effect unwinds.
   */
  registerNode(descriptor: EdgeNodeDescriptor): () => void {
    const existed = this.nodes.has(descriptor.id)
    this.nodes.set(descriptor.id, descriptor)
    this.ctx.emit('edge-hub/node-changed', this.toSnapshot(descriptor), existed ? 'updated' : 'registered')
    return () => {
      const current = this.nodes.get(descriptor.id)
      if (current === undefined) return
      this.nodes.delete(descriptor.id)
      this.ctx.emit('edge-hub/node-changed', { ...current, online: false }, 'unregistered')
    }
  }

  /**
   * Refresh a registered node's heartbeat timestamp and optional metrics.
   * @param nodeId - target node identifier.
   * @param metrics - optional updated latency/load metrics.
   * @returns updated snapshot, or undefined when the node is not registered.
   */
  heartbeat(nodeId: EdgeNodeId, metrics?: Partial<EdgeNodeMetrics>): EdgeNodeSnapshot | undefined {
    const existing = this.nodes.get(nodeId)
    if (existing === undefined) return undefined
    const updated: EdgeNodeDescriptor = {
      ...existing,
      metrics: metrics === undefined ? existing.metrics : { ...existing.metrics, ...metrics },
      lastHeartbeatAt: this.now(),
    }
    this.nodes.set(nodeId, updated)
    const snapshot = this.toSnapshot(updated)
    this.ctx.emit('edge-hub/node-changed', snapshot, 'updated')
    return snapshot
  }

  /**
   * List all registered nodes with computed online status.
   * @param options - optional filter to include only online nodes.
   * @returns ordered node snapshots (local node first, then by name).
   */
  listNodes(options?: { readonly onlineOnly?: boolean }): readonly EdgeNodeSnapshot[] {
    const list: EdgeNodeSnapshot[] = []
    for (const node of this.nodes.values()) {
      const snapshot = this.toSnapshot(node)
      if (options?.onlineOnly && !snapshot.online) continue
      list.push(snapshot)
    }
    return list.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }

  /**
   * Look up a single node snapshot by id.
   * @param nodeId - target node identifier.
   * @returns node snapshot, or undefined if not registered.
   */
  getNode(nodeId: EdgeNodeId): EdgeNodeSnapshot | undefined {
    const node = this.nodes.get(nodeId)
    return node === undefined ? undefined : this.toSnapshot(node)
  }

  /**
   * Register or update a contact's reachable channel endpoints for message routing.
   * @param route - contact route entry.
   * @returns disposer that removes this contact entry.
   */
  registerContact(route: ContactRoute): () => void {
    this.contacts.set(route.contact, route)
    return () => {
      this.contacts.delete(route.contact)
    }
  }

  /**
   * List all configured contact routes.
   * @returns snapshot array of contact routes.
   */
  listContacts(): readonly ContactRoute[] {
    return [...this.contacts.values()].sort((a, b) => a.contact.localeCompare(b.contact))
  }

  /**
   * Greedily select the best online node for reaching a network target.
   * Prefers nodes advertising `requiredCapability` (default `net.proxy`, falling back to `net.direct`
   * when no explicit capability was requested), ranked by lowest `effectiveRttMs + load * 100`.
   * @param request - target and optional capability/platform constraints.
   * @returns decision containing the best candidate and ordered fallbacks.
   */
  selectNetworkRoute(request: NetworkRouteRequest): NetworkRouteDecision {
    const online = this.listNodes({ onlineOnly: true })
    const primaryCap: EdgeCapability = request.requiredCapability ?? 'net.proxy'
    let eligible = online.filter(node => node.capabilities.includes(primaryCap))
    if (eligible.length === 0 && request.requiredCapability === undefined) {
      eligible = online.filter(node => node.capabilities.includes('net.direct'))
    }
    if (eligible.length === 0) {
      return {
        target: request.target,
        fallbacks: [],
        reason: `No online node advertises ${request.requiredCapability ?? 'net.proxy or net.direct'}`,
      }
    }

    const ranked: NetworkRouteCandidate[] = eligible.map((node) => {
      const effectiveRttMs = node.metrics.targetRttMs?.[request.target] ?? node.metrics.rttMs
      const platformBonus = request.preferredPlatform === node.platform ? PLATFORM_BONUS_MS : 0
      const score = effectiveRttMs + node.metrics.load * LOAD_WEIGHT_MS - platformBonus
      return {
        nodeId: node.id,
        nodeName: node.name,
        platform: node.platform,
        effectiveRttMs,
        load: node.metrics.load,
        score,
      }
    }).sort((a, b) => a.score - b.score || a.nodeName.localeCompare(b.nodeName))

    const [selected, ...fallbacks] = ranked
    return selected === undefined
      ? { target: request.target, fallbacks }
      : { target: request.target, selected, fallbacks }
  }

  /**
   * Select the best `(node, channel)` for sending a message to a contact using policy-weighted greedy scoring.
   * Combines contact endpoint preference, urgency alignment, online/logged-in status, and channel risk penalty.
   * @param request - recipient contact and optional channel/urgency preferences.
   * @returns decision containing the best candidate, confirmation requirement, and ordered fallbacks.
   */
  selectMessageRoute(request: MessageRouteRequest): MessageRouteDecision {
    const contactRoute = this.contacts.get(request.contact)
    if (contactRoute === undefined) {
      return {
        contact: request.contact,
        fallbacks: [],
        reason: `Unknown contact "${request.contact}"`,
      }
    }

    const online = this.listNodes({ onlineOnly: true })
    const candidates: MessageRouteCandidate[] = []

    for (const endpoint of contactRoute.endpoints) {
      if (request.preferredChannel !== undefined && endpoint.kind !== request.preferredChannel) continue
      for (const node of online) {
        for (const channel of node.channels) {
          if (channel.kind !== endpoint.kind || !channel.loggedIn) continue
          const urgencyBonus = computeUrgencyBonus(endpoint.kind, request.urgency)
          const riskPenalty = RISK_PENALTY[channel.riskLevel]
          const latencyPenalty = Math.min(20, node.metrics.rttMs / 50)
          const score = endpoint.preference + urgencyBonus - riskPenalty - latencyPenalty
          candidates.push({
            nodeId: node.id,
            nodeName: node.name,
            channelId: channel.id,
            channelKind: channel.kind,
            address: endpoint.address,
            riskLevel: channel.riskLevel,
            requiresConfirmation: RISK_RANK[channel.riskLevel] >= RISK_RANK[this.options.requireConfirmationAtOrAbove],
            score,
          })
        }
      }
    }

    if (candidates.length === 0) {
      return {
        contact: request.contact,
        fallbacks: [],
        reason: `No online node has a logged-in channel matching contact "${request.contact}"`,
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.nodeName.localeCompare(b.nodeName))
    const [selected, ...fallbacks] = candidates
    return selected === undefined
      ? { contact: request.contact, fallbacks }
      : { contact: request.contact, selected, fallbacks }
  }

  /**
   * Record and broadcast a normalized inbound event from any node to all subscribed presentation layers.
   * @param event - normalized inbound event.
   */
  publishInboundEvent(event: InboundEvent): void {
    this.recentEvents.push(event)
    if (this.recentEvents.length > this.options.maxRecentEvents) {
      this.recentEvents.splice(0, this.recentEvents.length - this.options.maxRecentEvents)
    }
    this.ctx.emit('edge-hub/inbound-event', event)
  }

  /**
   * Read the bounded buffer of recent cross-node inbound events (newest last).
   * @param limit - optional maximum number of most recent events to return.
   * @returns readonly slice of recent inbound events.
   */
  listRecentEvents(limit?: number): readonly InboundEvent[] {
    if (limit === undefined || limit >= this.recentEvents.length) {
      return [...this.recentEvents]
    }
    return limit <= 0 ? [] : this.recentEvents.slice(-limit)
  }

  private toSnapshot(node: EdgeNodeDescriptor): EdgeNodeSnapshot {
    const online = node.isLocal || (this.now() - node.lastHeartbeatAt) <= this.options.heartbeatTimeoutMs
    return { ...node, online }
  }
}

function computeUrgencyBonus(kind: EdgeChannelKind, urgency: MessageRouteRequest['urgency']): number {
  if (urgency === undefined) return 0
  if (urgency === 'formal') return kind === 'email' ? 15 : 0
  return kind === 'qq' || kind === 'lark' ? 15 : 0
}
