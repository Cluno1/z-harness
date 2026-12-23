/**
 * Single-hub orchestration service: manages Win/Mac/Linux node registrations,
 * heartbeat liveness, local/remote network egresses with user-override vs brain-auto policy,
 * greedy network/message routing, pluggable channel adapters, and unified inbound event delivery.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { selectBrainRoute } from './brain-router.ts'
import { discoverLocalEgresses, type DiscoverLocalEgressOptions } from './egress-discovery.ts'
import { executeFetchViaEgress, probeEgress } from './egress-executor.ts'
import { executeListDir, executeReadFile } from './fs-executor.ts'
import { NetworkSubstrate } from './network-substrate.ts'
import type {
  BrainRouteDecision,
  BrainRouteRequest,
  BrainTurnHistoryItem,
  BrainTurnRequest,
  BrainTurnResult,
  ContactRoute,
  EdgeBrainExecutor,
  EdgeBrainOverride,
  EdgeBrainPolicy,
  EdgeCapability,
  EdgeChannelAdapter,
  EdgeChannelKind,
  EdgeEgressDecisionSource,
  EdgeEgressDescriptor,
  EdgeEgressId,
  EdgeEgressPolicy,
  EdgeEgressProbeResult,
  EdgeFetchRequest,
  EdgeFetchResult,
  EdgeLinkDescriptor,
  EdgeListDirResult,
  EdgeNodeDescriptor,
  EdgeNodeId,
  EdgeNodeMetrics,
  EdgeNodeSnapshot,
  EdgePeerRpcInvoker,
  EdgeReadFileResult,
  EdgeRiskLevel,
  EdgeSendMessageRequest,
  EdgeSendMessageResult,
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

    /**
     * Emitted when the user changes the egress routing policy (`auto` vs `pinned`) or one-shot override.
     * @mode emit
     * @param policy - active persistent policy.
     * @param nextTurnOverride - optional one-shot egress override for the next turn.
     */
    'edge-hub/egress-policy-changed'(policy: EdgeEgressPolicy, nextTurnOverride?: EdgeEgressId): void

    /**
     * Emitted when the user changes the brain routing policy (`auto` vs `pinned`) or one-shot override.
     * @mode emit
     * @param policy - active persistent brain policy.
     * @param nextTurnOverride - optional one-shot brain override for the next turn.
     */
    'edge-hub/brain-policy-changed'(policy: EdgeBrainPolicy, nextTurnOverride?: EdgeBrainOverride): void

    /**
     * Emitted after a brain turn settles (whether executed locally, routed to a peer, or failed over).
     * @mode emit
     * @param result - structured brain turn result including node, model, and failovers tried.
     */
    'edge-hub/brain-routed'(result: BrainTurnResult): void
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
 * Central hub service coordinating registered machine nodes, network egress discovery & policy,
 * greedy routing decisions, channel adapters, and cross-node inbound event aggregation.
 */
export class EdgeHubService extends Service {
  /** Shared network substrate managing multi-path peer links, RTT, security floor, and hysteresis. */
  readonly network: NetworkSubstrate = new NetworkSubstrate()
  private readonly nodes = new Map<EdgeNodeId, EdgeNodeDescriptor>()
  private readonly egresses = new Map<EdgeEgressId, EdgeEgressDescriptor>()
  private readonly contacts = new Map<string, ContactRoute>()
  private readonly channelAdapters = new Map<EdgeChannelKind, EdgeChannelAdapter>()
  private readonly recentEvents: InboundEvent[] = []
  private readonly now: () => number
  private readonly options: EdgeHubServiceOptions
  private localBrainExecutor: EdgeBrainExecutor | undefined
  private brainPolicy: EdgeBrainPolicy = { mode: 'auto' }
  private nextTurnBrainOverride: EdgeBrainOverride | undefined
  private egressPolicy: EdgeEgressPolicy = { mode: 'auto' }
  private nextTurnEgressOverride: EdgeEgressId | undefined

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
   * Return the local machine node snapshot (carrying an optional peer-facing id).
   * @returns local node snapshot, or undefined if local registration is disabled.
   */
  getLocalNode(): (EdgeNodeSnapshot & { readonly peerNodeId?: string }) | undefined {
    for (const node of this.nodes.values()) {
      if (node.isLocal) return this.toSnapshot(node)
    }
    return undefined
  }

  /**
   * Register a full-duplex RPC invoker for a connected remote peer node as a default direct link.
   * @param nodeId - remote peer node id.
   * @param invoker - RPC dispatch callback owned by the transport layer.
   * @returns disposer that unregisters this invoker.
   */
  registerPeerRpc(nodeId: EdgeNodeId, invoker: EdgePeerRpcInvoker): () => void {
    return this.network.registerLink(
      {
        linkId: `direct:${nodeId}`,
        targetNodeId: nodeId,
        transport: 'direct-ws',
        security: 'lan-local',
        rttMs: 1,
        bandwidthMbps: 100,
        hops: 1,
        priority: 50,
        online: true,
      },
      invoker,
    )
  }

  /**
   * Register a substrate link with full transport, security, RTT, and hop metadata.
   * @param descriptor - link descriptor.
   * @param invoker - RPC dispatch callback for this link.
   * @returns disposer that removes this link.
   */
  registerSubstrateLink(descriptor: EdgeLinkDescriptor, invoker: EdgePeerRpcInvoker): () => void {
    return this.network.registerLink(descriptor, invoker)
  }

  /**
   * List all substrate links known to this node, optionally filtered by target node id.
   * @param targetNodeId - optional target node id filter.
   * @returns ordered substrate link descriptors.
   */
  listLinks(targetNodeId?: EdgeNodeId): readonly EdgeLinkDescriptor[] {
    return this.network.listLinks(targetNodeId)
  }

  /**
   * Resolve a user/brain node selector (`'local'`, exact `nodeId`, display `name`, or OS platform `'win' | 'mac' | 'linux'`)
   * to a concrete online node snapshot.
   * @param selector - node id, display name, or platform name.
   * @returns matched online node snapshot, or undefined if none matches.
   */
  resolveTargetNode(selector: string): EdgeNodeSnapshot | undefined {
    const key = selector.trim().toLowerCase()
    const online = this.listNodes({ onlineOnly: true })
    if (key === '' || key === 'local') {
      return online.find(n => n.isLocal)
    }
    return online.find(n => n.id.toLowerCase() === key)
      ?? online.find(n => n.name.toLowerCase() === key)
      ?? online.find(n => n.platform === key && !n.isLocal)
      ?? online.find(n => n.platform === key)
  }

  /**
   * List a directory on either the local machine or any connected peer (`win` / `mac` / `linux`).
   * Local and remote nodes execute the exact same whitelisted filesystem logic.
   * @param request - node selector (`local`, node id, name, or platform), directory path, and entry cap.
   * @returns structured directory listing from the target machine.
   */
  async listDir(request: {
    readonly node: string
    readonly path: string
    readonly maxEntries?: number
  }): Promise<EdgeListDirResult> {
    const target = this.resolveTargetNode(request.node)
    if (target === undefined) {
      throw new Error(`No online node matching "${request.node}"`)
    }
    if (target.isLocal) {
      return executeListDir({
        nodeId: target.id,
        nodeName: target.name,
        path: request.path,
        allowedRoots: target.allowedRoots ?? [],
        ...(request.maxEntries === undefined ? {} : { maxEntries: request.maxEntries }),
      })
    }
    const raw = await this.network.callPeer(
      target.id,
      'fs.listDir',
      {
        path: request.path,
        ...(request.maxEntries === undefined ? {} : { maxEntries: request.maxEntries }),
      },
      { taskProfile: 'rpc' },
    )
    return raw as EdgeListDirResult
  }

  /**
   * Read a UTF-8 text file on either the local machine or any connected peer (`win` / `mac` / `linux`).
   * @param request - node selector (`local`, node id, name, or platform), file path, and byte cap.
   * @returns structured file content from the target machine.
   */
  async readFile(request: {
    readonly node: string
    readonly path: string
    readonly maxBytes?: number
  }): Promise<EdgeReadFileResult> {
    const target = this.resolveTargetNode(request.node)
    if (target === undefined) {
      throw new Error(`No online node matching "${request.node}"`)
    }
    if (target.isLocal) {
      return executeReadFile({
        nodeId: target.id,
        nodeName: target.name,
        path: request.path,
        allowedRoots: target.allowedRoots ?? [],
        ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
      })
    }
    const raw = await this.network.callPeer(
      target.id,
      'fs.readFile',
      {
        path: request.path,
        ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
      },
      { taskProfile: 'bulk' },
    )
    return raw as EdgeReadFileResult
  }

  /**
   * Register the local brain executor invoked when a turn routes to this machine
   * (either locally from the presentation layer or via inbound `brain.runTurn` peer RPC).
   * @param executor - local brain execution callback.
   * @returns disposer that unregisters this executor.
   */
  registerLocalBrainExecutor(executor: EdgeBrainExecutor): () => void {
    this.localBrainExecutor = executor
    return () => {
      if (this.localBrainExecutor === executor) {
        this.localBrainExecutor = undefined
      }
    }
  }

  /**
   * Read the active persistent brain routing policy (`auto` or `pinned`).
   * @returns current brain policy.
   */
  getBrainPolicy(): EdgeBrainPolicy {
    return this.brainPolicy
  }

  /**
   * Set the persistent user brain routing policy (`auto` or pinned to a node/model).
   * @param policy - new brain routing policy.
   */
  setBrainPolicy(policy: EdgeBrainPolicy): void {
    this.brainPolicy = policy
    this.ctx.emit('edge-hub/brain-policy-changed', this.brainPolicy, this.nextTurnBrainOverride)
  }

  /**
   * Set or clear a one-shot brain routing override for the next turn only.
   * @param override - target node/model override, or undefined to clear.
   */
  setNextTurnBrainOverride(override: EdgeBrainOverride | undefined): void {
    this.nextTurnBrainOverride = override
    this.ctx.emit('edge-hub/brain-policy-changed', this.brainPolicy, this.nextTurnBrainOverride)
  }

  /**
   * Peek at the pending one-shot brain override without consuming it.
   * @returns pending one-shot override, if any.
   */
  getNextTurnBrainOverride(): EdgeBrainOverride | undefined {
    return this.nextTurnBrainOverride
  }

  /**
   * Select the best online brain node and ordered fallbacks across local and remote nodes.
   * @param request - optional per-turn node or model hint.
   * @returns brain route decision with candidate ranking and provenance.
   */
  selectBrainRoute(request: BrainRouteRequest = {}): BrainRouteDecision {
    return selectBrainRoute(this.listNodes(), request, this.brainPolicy, this.nextTurnBrainOverride)
  }

  /**
   * Execute a brain turn directly on this machine's registered local brain executor.
   * Used both by local turns and by inbound `brain.runTurn` RPC calls from peer nodes.
   * @param request - prompt, optional model id/alias, optional history, and optional streaming callback.
   * @returns assistant text and resolved model id.
   */
  async executeLocalBrainTurn(request: {
    readonly prompt: string
    readonly model?: string
    readonly history?: readonly BrainTurnHistoryItem[]
    readonly onDelta?: (delta: string) => void
  }): Promise<{ readonly text: string; readonly model?: string }> {
    if (this.localBrainExecutor === undefined) {
      throw new Error('Local brain executor is not registered on this node')
    }
    return this.localBrainExecutor(request)
  }

  /**
   * Execute a user turn through the distributed brain abstraction layer.
   * Routes across local and peer nodes by precedence (`user-once` > `user-pinned` > `model-match` > `greedy-auto`).
   * Under `auto` and `model-match`, automatically fails over to the next online candidate when a node errors;
   * under `user-once` and `user-pinned`, errors surface directly without silent fallback.
   * @param request - user prompt, optional model/node constraints, optional history, and streaming callback.
   * @returns structured brain turn result including which node/model ran and any failovers tried.
   */
  async runBrainTurn(request: BrainTurnRequest): Promise<BrainTurnResult> {
    const startedAt = this.now()
    const pendingOnce = this.nextTurnBrainOverride
    const decision = selectBrainRoute(
      this.listNodes(),
      {
        ...(request.preferredNode === undefined ? {} : { preferredNode: request.preferredNode }),
        ...(request.model === undefined ? {} : { model: request.model }),
      },
      this.brainPolicy,
      pendingOnce,
    )

    if (pendingOnce !== undefined && decision.decidedBy === 'user-once') {
      this.nextTurnBrainOverride = undefined
      this.ctx.emit('edge-hub/brain-policy-changed', this.brainPolicy, undefined)
    }

    const candidates = decision.selected === undefined ? [] : [decision.selected, ...decision.fallbacks]
    if (candidates.length === 0) {
      const result: BrainTurnResult = {
        ok: false,
        text: '',
        decidedBy: decision.decidedBy,
        rttMs: Math.max(0, this.now() - startedAt),
        failoversTried: [],
        error: decision.reason ?? 'No online brain node is available',
      }
      this.ctx.emit('edge-hub/brain-routed', result)
      return result
    }

    const failoversTried: string[] = []
    let lastError = 'Brain execution failed'

    for (const candidate of candidates) {
      try {
        let outcome: { readonly text: string; readonly model?: string }
        if (candidate.isLocal) {
          outcome = await this.executeLocalBrainTurn({
            prompt: request.prompt,
            ...(candidate.model === undefined ? {} : { model: candidate.model }),
            ...(request.history === undefined ? {} : { history: request.history }),
            ...(request.onDelta === undefined ? {} : { onDelta: request.onDelta }),
          })
        } else {
          const raw = await this.network.callPeer(
            candidate.nodeId,
            'brain.runTurn',
            {
              prompt: request.prompt,
              ...(candidate.model === undefined ? {} : { model: candidate.model }),
              ...(request.history === undefined ? {} : { history: request.history }),
            },
            {
              taskProfile: 'stream',
              ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
              ...(request.onDelta === undefined ? {} : { onStream: request.onDelta }),
            },
          )
          outcome = parseBrainRpcResult(raw)
        }

        const usedModel = outcome.model ?? candidate.model
        const result: BrainTurnResult = {
          ok: true,
          text: outcome.text,
          usedNodeId: candidate.nodeId,
          usedNodeName: candidate.nodeName,
          ...(usedModel === undefined ? {} : { usedModel }),
          decidedBy: decision.decidedBy,
          rttMs: Math.max(0, this.now() - startedAt),
          failoversTried,
        }
        this.ctx.emit('edge-hub/brain-routed', result)
        return result
      } catch (err: unknown) {
        lastError = err instanceof Error ? err.message : String(err)
        failoversTried.push(candidate.nodeName)
        // User-pinned or one-shot brain targets never silently fail over.
        if (decision.decidedBy === 'user-once' || decision.decidedBy === 'user-pinned') {
          break
        }
      }
    }

    const primary = candidates[0]
    const result: BrainTurnResult = {
      ok: false,
      text: '',
      ...(primary === undefined ? {} : { usedNodeId: primary.nodeId, usedNodeName: primary.nodeName }),
      decidedBy: decision.decidedBy,
      rttMs: Math.max(0, this.now() - startedAt),
      failoversTried,
      error: lastError,
    }
    this.ctx.emit('edge-hub/brain-routed', result)
    return result
  }

  /**
   * Register or update a concrete network egress descriptor.
   * @param egress - egress metadata (direct, proxy, or TUN).
   * @returns disposer that unregisters this egress.
   */
  registerEgress(egress: EdgeEgressDescriptor): () => void {
    this.egresses.set(egress.id, egress)
    return () => {
      this.egresses.delete(egress.id)
    }
  }

  /**
   * Discover all local network egresses (direct interface, TUN, env/system proxy, listening proxy ports)
   * and register them in the hub.
   * @param options - optional discovery parameters.
   * @returns list of discovered egresses registered on the hub.
   */
  async refreshLocalEgresses(options?: DiscoverLocalEgressOptions): Promise<readonly EdgeEgressDescriptor[]> {
    const discovered = await discoverLocalEgresses(options)
    for (const egress of discovered) {
      const previous = this.egresses.get(egress.id)
      this.egresses.set(egress.id, {
        ...egress,
        ...(previous?.lastRttMs === undefined ? {} : { lastRttMs: previous.lastRttMs }),
        ...(previous?.reachable === undefined ? {} : { reachable: previous.reachable }),
        ...(previous?.lastProbedAt === undefined ? {} : { lastProbedAt: previous.lastProbedAt }),
      })
    }
    return this.listEgresses()
  }

  /**
   * List all registered network egresses (direct first, then proxies, then TUN metadata).
   * @returns ordered egress descriptors.
   */
  listEgresses(): readonly EdgeEgressDescriptor[] {
    const kindOrder: Readonly<Record<EdgeEgressDescriptor['kind'], number>> = {
      direct: 0,
      'http-proxy': 1,
      'socks-proxy': 2,
      tun: 3,
    }
    return [...this.egresses.values()].sort(
      (a, b) => kindOrder[a.kind] - kindOrder[b.kind] || a.id.localeCompare(b.id),
    )
  }

  /**
   * Look up one egress descriptor by id.
   * @param egressId - target egress id.
   * @returns egress descriptor, or undefined if not registered.
   */
  getEgress(egressId: EdgeEgressId): EdgeEgressDescriptor | undefined {
    return this.egresses.get(egressId)
  }

  /**
   * Read the active persistent egress policy (`auto` = brain decides; `pinned` = user locked one egress).
   * @returns current egress policy.
   */
  getEgressPolicy(): EdgeEgressPolicy {
    return this.egressPolicy
  }

  /**
   * Set the persistent user egress policy (`{ mode: 'auto' }` or `{ mode: 'pinned', egressId }`).
   * @param policy - new policy.
   */
  setEgressPolicy(policy: EdgeEgressPolicy): void {
    if (policy.mode === 'pinned' && !this.egresses.has(policy.egressId)) {
      throw new Error(`Unknown egress "${policy.egressId}"`)
    }
    this.egressPolicy = policy
    this.ctx.emit('edge-hub/egress-policy-changed', this.egressPolicy, this.nextTurnEgressOverride)
  }

  /**
   * Pin an egress for the next single network action/turn only; reverts to persistent policy afterward.
   * @param egressId - egress id to force once, or undefined to clear.
   */
  setNextTurnEgressOverride(egressId: EdgeEgressId | undefined): void {
    if (egressId !== undefined && !this.egresses.has(egressId)) {
      throw new Error(`Unknown egress "${egressId}"`)
    }
    this.nextTurnEgressOverride = egressId
    this.ctx.emit('edge-hub/egress-policy-changed', this.egressPolicy, this.nextTurnEgressOverride)
  }

  /**
   * Peek at the pending one-shot egress override without consuming it.
   * @returns pending one-shot egress id, if any.
   */
  getNextTurnEgressOverride(): EdgeEgressId | undefined {
    return this.nextTurnEgressOverride
  }

  /**
   * Probe all registered (or selected) HTTP-capable egresses against `targetUrl` in parallel
   * and cache the measured reachability and RTT on each egress descriptor.
   * @param targetUrl - HTTP/HTTPS URL to probe.
   * @param timeoutMs - optional per-egress timeout in milliseconds.
   * @returns probe results ordered by reachability then lowest RTT.
   */
  async probeEgresses(targetUrl: string, timeoutMs?: number): Promise<readonly EdgeEgressProbeResult[]> {
    const targets = this.listEgresses()
    const results = await Promise.all(targets.map(async (egress) => {
      const result = await probeEgress(egress, targetUrl, timeoutMs)
      this.egresses.set(egress.id, {
        ...egress,
        reachable: result.reachable,
        lastProbedAt: result.probedAt,
        ...(result.rttMs === undefined ? {} : { lastRttMs: result.rttMs }),
      })
      return result
    }))
    return results.sort((a, b) => {
      if (a.reachable !== b.reachable) return a.reachable ? -1 : 1
      return (a.rttMs ?? Number.POSITIVE_INFINITY) - (b.rttMs ?? Number.POSITIVE_INFINITY)
    })
  }

  /**
   * Fetch a URL through the network egress layer.
   * Precedence:
   * 1. User one-shot override (`setNextTurnEgressOverride`) — consumed on use;
   * 2. User persistent pin (`setEgressPolicy({ mode: 'pinned', egressId })`);
   * 3. Brain-selected `request.egressId` (when policy is `auto`);
   * 4. Greedy automatic selection (lowest cached RTT among HTTP-capable egresses, with automatic fallback).
   * @param request - fetch parameters and optional brain egress choice.
   * @returns structured fetch result naming which egress ran and who decided it.
   */
  async fetch(request: EdgeFetchRequest): Promise<EdgeFetchResult> {
    const { candidates, decidedBy } = this.resolveFetchCandidates(request.egressId)
    if (candidates.length === 0) {
      return {
        url: request.url,
        ok: false,
        decidedBy,
        error: 'No HTTP-capable egress is registered',
        fallbacksTried: [],
      }
    }

    const tried: EdgeEgressId[] = []
    let lastError = 'Unknown fetch failure'
    let lastRttMs = 0

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]
      if (candidate === undefined) continue
      const outcome = await executeFetchViaEgress(candidate, request.url, {
        ...(request.method === undefined ? {} : { method: request.method }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request.maxBodyChars === undefined ? {} : { maxBodyChars: request.maxBodyChars }),
      })
      lastRttMs = outcome.rttMs
      this.egresses.set(candidate.id, {
        ...candidate,
        reachable: outcome.ok,
        lastRttMs: outcome.rttMs,
        lastProbedAt: this.now(),
      })

      if (outcome.ok) {
        return {
          url: request.url,
          ok: true,
          usedEgressId: candidate.id,
          usedEgressName: candidate.name,
          decidedBy,
          ...(outcome.statusCode === undefined ? {} : { statusCode: outcome.statusCode }),
          rttMs: outcome.rttMs,
          ...(outcome.bodyPreview === undefined ? {} : { bodyPreview: outcome.bodyPreview }),
          fallbacksTried: tried,
        }
      }

      tried.push(candidate.id)
      lastError = outcome.error ?? lastError
      // User-forced egresses never silently fall back to another egress.
      if (decidedBy === 'user-once' || decidedBy === 'user-pinned') break
    }

    const primary = candidates[0]
    return {
      url: request.url,
      ok: false,
      ...(primary === undefined ? {} : { usedEgressId: primary.id, usedEgressName: primary.name }),
      decidedBy,
      rttMs: lastRttMs,
      error: lastError,
      fallbacksTried: tried,
    }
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
   * Register a black-box messaging channel adapter (mock or real IM/email implementation).
   * @param adapter - channel adapter keyed by `adapter.kind`.
   * @returns disposer that removes this adapter.
   */
  registerChannelAdapter(adapter: EdgeChannelAdapter): () => void {
    this.channelAdapters.set(adapter.kind, adapter)
    return () => {
      if (this.channelAdapters.get(adapter.kind) === adapter) {
        this.channelAdapters.delete(adapter.kind)
      }
    }
  }

  /**
   * Route and deliver a message to a contact via the registered channel adapter.
   * When the selected channel requires human confirmation and `request.confirmed` is not true,
   * returns `{ status: 'needs-confirmation', route }` without invoking the adapter.
   * @param request - message payload, contact, and optional confirmation flag.
   * @returns delivery receipt, confirmation gate, or unavailable diagnostic.
   */
  async sendMessage(request: EdgeSendMessageRequest): Promise<EdgeSendMessageResult> {
    const decision = this.selectMessageRoute({
      contact: request.contact,
      ...(request.preferredChannel === undefined ? {} : { preferredChannel: request.preferredChannel }),
      ...(request.urgency === undefined ? {} : { urgency: request.urgency }),
    })
    const route = decision.selected
    if (route === undefined) {
      return {
        status: 'unavailable',
        reason: decision.reason ?? `No available route for contact "${request.contact}"`,
      }
    }

    if (route.requiresConfirmation && !request.confirmed) {
      return {
        status: 'needs-confirmation',
        route,
        reason: `Channel "${route.channelKind}" on node "${route.nodeName}" has risk="${route.riskLevel}" and requires explicit user confirmation before sending.`,
      }
    }

    const adapter = this.channelAdapters.get(route.channelKind)
    if (adapter === undefined) {
      return {
        status: 'unavailable',
        route,
        reason: `No channel adapter registered for "${route.channelKind}"`,
      }
    }

    const receipt = await adapter.send({
      nodeId: route.nodeId,
      channelId: route.channelId,
      address: route.address,
      content: request.content,
      ...(request.subject === undefined ? {} : { subject: request.subject }),
    })
    return {
      status: 'sent',
      route,
      messageId: receipt.messageId,
      ...(receipt.mock === undefined ? {} : { mock: receipt.mock }),
    }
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
   * Subscribe to cross-node inbound events emitted on this hub.
   * @param listener - callback invoked for each inbound event.
   * @returns disposer that removes the listener.
   */
  onInboundEvent(listener: (event: InboundEvent) => void): () => void {
    return this.ctx.on('edge-hub/inbound-event', listener)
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

  private resolveFetchCandidates(brainEgressId?: EdgeEgressId): {
    readonly candidates: readonly EdgeEgressDescriptor[]
    readonly decidedBy: EdgeEgressDecisionSource
  } {
    if (this.nextTurnEgressOverride !== undefined) {
      const forcedId = this.nextTurnEgressOverride
      this.nextTurnEgressOverride = undefined
      this.ctx.emit('edge-hub/egress-policy-changed', this.egressPolicy, undefined)
      const found = this.egresses.get(forcedId)
      return { candidates: found === undefined ? [] : [found], decidedBy: 'user-once' }
    }

    if (this.egressPolicy.mode === 'pinned') {
      const found = this.egresses.get(this.egressPolicy.egressId)
      return { candidates: found === undefined ? [] : [found], decidedBy: 'user-pinned' }
    }

    const httpCapable = this.listEgresses().filter(e => e.kind === 'direct' || e.kind === 'http-proxy')
    const ordered = [...httpCapable].sort((a, b) => {
      const aReach = a.reachable === false ? 1 : 0
      const bReach = b.reachable === false ? 1 : 0
      if (aReach !== bReach) return aReach - bReach
      return (a.lastRttMs ?? Number.POSITIVE_INFINITY) - (b.lastRttMs ?? Number.POSITIVE_INFINITY)
    })

    if (brainEgressId !== undefined) {
      const preferred = this.egresses.get(brainEgressId)
      if (preferred !== undefined) {
        const rest = ordered.filter(e => e.id !== preferred.id)
        return { candidates: [preferred, ...rest], decidedBy: 'brain' }
      }
    }

    return { candidates: ordered, decidedBy: 'greedy-auto' }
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

function parseBrainRpcResult(raw: unknown): { readonly text: string; readonly model?: string } {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('Malformed remote brain.runTurn response')
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.text !== 'string') {
    throw new Error('Remote brain.runTurn response missing text field')
  }
  return {
    text: rec.text,
    ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
  }
}
