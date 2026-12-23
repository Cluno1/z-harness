/**
 * Unified Network Substrate managing multi-path links to remote peer nodes.
 *
 * Serves Brain, Memory, Execution, and Communication layers with one consistent
 * multi-path RPC dispatch surface:
 * - tracks multiple concurrent links per target node (direct WS, E2EE relay, multi-hop);
 * - updates EWMA RTT from real `heartbeat/ack` measurements;
 * - applies security-floor, task-profile weighting, and 20% hysteresis stabilization;
 * - automatically fails over across healthy backup links when an active link errors.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { DEFAULT_HYSTERESIS_RATIO, selectSubstrateLink } from './network-router.ts'
import type {
  EdgeLinkDescriptor,
  EdgeLinkSecurity,
  EdgeNodeId,
  EdgePeerRpcCallOptions,
  EdgePeerRpcInvoker,
  EdgeRpcMethod,
  NetworkLinkDecision,
  NetworkLinkSelectOptions,
} from './types.ts'

interface RegisteredLink {
  descriptor: EdgeLinkDescriptor
  readonly invoker: EdgePeerRpcInvoker
}

/** Configuration for {@link NetworkSubstrate}. */
export interface NetworkSubstrateOptions {
  /** Minimum acceptable security level for substrate links (defaults to `'lan-local'`). */
  readonly minSecurity?: EdgeLinkSecurity
  /** Hysteresis threshold ratio before switching active links (defaults to `0.2`). */
  readonly hysteresisRatio?: number
}

const RTT_EWMA_ALPHA = 0.3

/**
 * Multi-path network substrate backing all cross-node RPC and streaming calls.
 */
export class NetworkSubstrate {
  private readonly links = new Map<string, RegisteredLink>()
  private readonly activeLinkByTarget = new Map<EdgeNodeId, string>()
  private readonly minSecurity: EdgeLinkSecurity
  private readonly hysteresisRatio: number

  constructor(options: NetworkSubstrateOptions = {}) {
    this.minSecurity = options.minSecurity ?? 'lan-local'
    this.hysteresisRatio = options.hysteresisRatio ?? DEFAULT_HYSTERESIS_RATIO
  }

  /**
   * Register one concrete transport link reaching a remote node.
   * @param descriptor - link metadata (transport, security, initial RTT, bandwidth, hops, priority).
   * @param invoker - RPC dispatch callback owned by that link.
   * @returns disposer that removes this link and clears active pointer if needed.
   */
  registerLink(descriptor: EdgeLinkDescriptor, invoker: EdgePeerRpcInvoker): () => void {
    this.links.set(descriptor.linkId, { descriptor, invoker })
    return () => {
      const existing = this.links.get(descriptor.linkId)
      if (existing?.invoker !== invoker) return
      this.links.delete(descriptor.linkId)
      if (this.activeLinkByTarget.get(descriptor.targetNodeId) === descriptor.linkId) {
        this.activeLinkByTarget.delete(descriptor.targetNodeId)
      }
    }
  }

  /**
   * Update a link's observed RTT using exponential moving average smoothing.
   * @param linkId - registered link identifier.
   * @param sampleRttMs - freshly measured round-trip time in milliseconds.
   * @returns updated smoothed RTT, or undefined if the link is not registered.
   */
  recordLinkRtt(linkId: string, sampleRttMs: number): number | undefined {
    const entry = this.links.get(linkId)
    if (entry === undefined) return undefined
    const clamped = Math.max(1, Math.round(sampleRttMs))
    const prev = entry.descriptor.rttMs
    const smoothed = prev <= 0 ? clamped : Math.max(1, Math.round(prev * (1 - RTT_EWMA_ALPHA) + clamped * RTT_EWMA_ALPHA))
    entry.descriptor = { ...entry.descriptor, rttMs: smoothed }
    return smoothed
  }

  /**
   * Update a link's online status or metadata.
   * @param linkId - registered link identifier.
   * @param patch - partial fields to update.
   */
  updateLink(linkId: string, patch: Partial<Pick<EdgeLinkDescriptor, 'online' | 'rttMs' | 'bandwidthMbps' | 'hops' | 'priority'>>): void {
    const entry = this.links.get(linkId)
    if (entry === undefined) return
    entry.descriptor = { ...entry.descriptor, ...patch }
    if (patch.online === false && this.activeLinkByTarget.get(entry.descriptor.targetNodeId) === linkId) {
      this.activeLinkByTarget.delete(entry.descriptor.targetNodeId)
    }
  }

  /**
   * List registered substrate links, optionally filtered by target node id.
   * @param targetNodeId - optional target node id filter.
   * @returns ordered list of link descriptors.
   */
  listLinks(targetNodeId?: EdgeNodeId): readonly EdgeLinkDescriptor[] {
    const out: EdgeLinkDescriptor[] = []
    for (const entry of this.links.values()) {
      if (targetNodeId !== undefined && entry.descriptor.targetNodeId !== targetNodeId) continue
      out.push(entry.descriptor)
    }
    return out.sort((a, b) => a.targetNodeId.localeCompare(b.targetNodeId) || a.hops - b.hops || a.rttMs - b.rttMs)
  }

  /**
   * Return the currently active link id for a target node, if any.
   * @param targetNodeId - remote node id.
   * @returns active link id, or undefined.
   */
  getActiveLinkId(targetNodeId: EdgeNodeId): string | undefined {
    return this.activeLinkByTarget.get(targetNodeId)
  }

  /**
   * Select the optimal link to a remote node using security floor, task profile, and hysteresis.
   * @param targetNodeId - remote node id.
   * @param options - optional task profile, minimum security, and hysteresis override.
   * @returns structured link selection decision.
   */
  selectLink(targetNodeId: EdgeNodeId, options: NetworkLinkSelectOptions = {}): NetworkLinkDecision {
    const candidates = this.listLinks(targetNodeId)
    const activeId = this.activeLinkByTarget.get(targetNodeId)
    return selectSubstrateLink(candidates, activeId, {
      minSecurity: options.minSecurity ?? this.minSecurity,
      hysteresisRatio: options.hysteresisRatio ?? this.hysteresisRatio,
      ...(options.taskProfile === undefined ? {} : { taskProfile: options.taskProfile }),
    })
  }

  /**
   * Invoke an RPC method on a remote node over the best available substrate link,
   * automatically failing over to backup links if the primary link errors.
   * @param targetNodeId - remote node id.
   * @param method - RPC method name.
   * @param params - JSON-serializable RPC parameters.
   * @param options - RPC timeout, stream callback, and link selection options.
   * @returns remote RPC result.
   */
  async callPeer(
    targetNodeId: EdgeNodeId,
    method: EdgeRpcMethod,
    params: Readonly<Record<string, unknown>>,
    options: EdgePeerRpcCallOptions & NetworkLinkSelectOptions = {},
  ): Promise<unknown> {
    const decision = this.selectLink(targetNodeId, options)
    const ordered = decision.selected === undefined ? [] : [decision.selected, ...decision.fallbacks]
    if (ordered.length === 0) {
      throw new Error(decision.reason ?? `No substrate link available for node "${targetNodeId}"`)
    }

    let lastError: unknown
    for (const candidate of ordered) {
      const entry = this.links.get(candidate.link.linkId)
      if (entry === undefined) continue
      try {
        const result = await entry.invoker(method, params, options)
        this.activeLinkByTarget.set(targetNodeId, candidate.link.linkId)
        return result
      } catch (err: unknown) {
        lastError = err
        if (this.activeLinkByTarget.get(targetNodeId) === candidate.link.linkId) {
          this.activeLinkByTarget.delete(targetNodeId)
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? 'All substrate links failed'))
  }
}
