/**
 * Symmetric full-duplex WebSocket frame protocol shared by peer `z-harness` instances.
 * Any peer can listen, connect, exchange `hello` metadata, invoke RPC methods in either
 * direction, and asynchronously broadcast `sync/event` updates.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type {
  EdgeBrainCapability,
  EdgeBrainModelDescriptor,
  EdgeCapability,
  EdgeChannelState,
  EdgePlatform,
  EdgeRpcMethod,
  InboundEvent,
} from './types.ts'

/** Protocol version negotiated in `hello` frames. */
export const EDGE_PEER_PROTOCOL_VERSION = 1

/** Identity and capability announcement exchanged symmetrically upon connection. */
export interface PeerHelloFrame {
  readonly type: 'hello'
  readonly version: number
  readonly token: string
  readonly nodeId: string
  readonly name: string
  readonly platform: EdgePlatform
  readonly capabilities: readonly EdgeCapability[]
  readonly brain?: EdgeBrainCapability
  readonly allowedRoots: readonly string[]
  readonly channels: readonly EdgeChannelState[]
}

/** Periodic liveness ping frame. */
export interface PeerHeartbeatFrame {
  readonly type: 'heartbeat'
  readonly sentAt: number
}

/** Echoed heartbeat response enabling real round-trip latency (RTT) measurement. */
export interface PeerHeartbeatAckFrame {
  readonly type: 'heartbeat/ack'
  readonly sentAt: number
}

/** Summary of one reachable peer advertised during same-trust-group topology exchange. */
export interface TopologyPeerEntry {
  readonly nodeId: string
  readonly name: string
  readonly platform: EdgePlatform
  readonly capabilities: readonly EdgeCapability[]
  readonly brain?: EdgeBrainCapability
  readonly allowedRoots: readonly string[]
  readonly channels: readonly EdgeChannelState[]
  /** Hop count from the announcer to this node (`1` = direct neighbor of the announcer). */
  readonly hops: number
  /** Observed RTT in milliseconds from the announcer to this node. */
  readonly rttMs: number
}

/** Topology exchange frame advertising same-trust-group peers reachable through the sender. */
export interface PeerTopologyAnnounceFrame {
  readonly type: 'topology/announce'
  readonly peers: readonly TopologyPeerEntry[]
}

/** Multi-hop forwarded frame (`A -> B -> C`) with TTL and visited-node loop protection. */
export interface PeerRouteForwardFrame {
  readonly type: 'route/forward'
  readonly sourceNodeId: string
  readonly targetNodeId: string
  readonly ttl: number
  readonly visited: readonly string[]
  readonly inner: PeerRpcRequestFrame | PeerRpcStreamFrame | PeerRpcResponseFrame
}

/** Full-duplex RPC request frame from any peer to any connected peer. */
export interface PeerRpcRequestFrame {
  readonly type: 'rpc/request'
  readonly requestId: string
  readonly method: EdgeRpcMethod
  readonly params: Readonly<Record<string, unknown>>
}

/** Full-duplex RPC response frame correlated by `requestId`. */
export interface PeerRpcResponseFrame {
  readonly type: 'rpc/response'
  readonly requestId: string
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

/** Streaming text delta frame emitted by a remote peer during a long-running RPC (e.g. `brain.runTurn`). */
export interface PeerRpcStreamFrame {
  readonly type: 'rpc/stream'
  readonly requestId: string
  readonly delta: string
}

/** Asynchronous event broadcast frame (e.g. cross-node inbound events and future memory sync). */
export interface PeerSyncEventFrame {
  readonly type: 'sync/event'
  readonly event: InboundEvent
}

/** Union of all valid WebSocket frames on the symmetric peer mesh. */
export type PeerFrame =
  | PeerHelloFrame
  | PeerHeartbeatFrame
  | PeerHeartbeatAckFrame
  | PeerRpcRequestFrame
  | PeerRpcStreamFrame
  | PeerRpcResponseFrame
  | PeerSyncEventFrame
  | PeerTopologyAnnounceFrame
  | PeerRouteForwardFrame

/**
 * Parse and validate a raw UTF-8 JSON frame from a WebSocket peer.
 * @param raw - raw WebSocket payload string.
 * @returns validated {@link PeerFrame}, or undefined when malformed.
 */
export function parsePeerFrame(raw: string): PeerFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_err: unknown) {
    // Malformed JSON frames are ignored/rejected at the wire boundary.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  switch (rec.type) {
    case 'hello':
      if (
        typeof rec.nodeId !== 'string'
        || typeof rec.name !== 'string'
        || typeof rec.token !== 'string'
        || (rec.platform !== 'mac' && rec.platform !== 'win' && rec.platform !== 'linux')
        || !Array.isArray(rec.capabilities)
        || !Array.isArray(rec.allowedRoots)
      ) {
        return undefined
      }
      const parsedBrain = parseBrainCapability(rec.brain)
      return {
        type: 'hello',
        version: typeof rec.version === 'number' ? rec.version : 1,
        token: rec.token,
        nodeId: rec.nodeId,
        name: rec.name,
        platform: rec.platform,
        capabilities: rec.capabilities.filter((c): c is EdgeCapability => typeof c === 'string'),
        ...(parsedBrain === undefined ? {} : { brain: parsedBrain }),
        allowedRoots: rec.allowedRoots.filter((r): r is string => typeof r === 'string'),
        channels: Array.isArray(rec.channels) ? (rec.channels as EdgeChannelState[]) : [],
      }
    case 'heartbeat':
      if (typeof rec.sentAt !== 'number') return undefined
      return { type: 'heartbeat', sentAt: rec.sentAt }
    case 'heartbeat/ack':
      if (typeof rec.sentAt !== 'number') return undefined
      return { type: 'heartbeat/ack', sentAt: rec.sentAt }
    case 'topology/announce':
      if (!Array.isArray(rec.peers)) return undefined
      return {
        type: 'topology/announce',
        peers: rec.peers
          .map(parseTopologyPeerEntry)
          .filter((entry): entry is TopologyPeerEntry => entry !== undefined),
      }
    case 'route/forward': {
      if (
        typeof rec.sourceNodeId !== 'string'
        || typeof rec.targetNodeId !== 'string'
        || typeof rec.ttl !== 'number'
        || !Array.isArray(rec.visited)
        || typeof rec.inner !== 'object'
        || rec.inner === null
      ) {
        return undefined
      }
      const inner = parsePeerFrame(JSON.stringify(rec.inner))
      if (
        inner === undefined
        || (inner.type !== 'rpc/request' && inner.type !== 'rpc/stream' && inner.type !== 'rpc/response')
      ) {
        return undefined
      }
      return {
        type: 'route/forward',
        sourceNodeId: rec.sourceNodeId,
        targetNodeId: rec.targetNodeId,
        ttl: rec.ttl,
        visited: rec.visited.filter((v): v is string => typeof v === 'string'),
        inner,
      }
    }
    case 'rpc/request':
      if (
        typeof rec.requestId !== 'string'
        || (rec.method !== 'fs.listDir'
          && rec.method !== 'fs.readFile'
          && rec.method !== 'fs.writeFile'
          && rec.method !== 'brain.runTurn'
          && rec.method !== 'shell.exec'
          && rec.method !== 'gate.requestApproval')
        || typeof rec.params !== 'object'
        || rec.params === null
      ) {
        return undefined
      }
      return {
        type: 'rpc/request',
        requestId: rec.requestId,
        method: rec.method,
        params: rec.params as Record<string, unknown>,
      }
    case 'rpc/stream':
      if (typeof rec.requestId !== 'string' || typeof rec.delta !== 'string') return undefined
      return { type: 'rpc/stream', requestId: rec.requestId, delta: rec.delta }
    case 'rpc/response':
      if (typeof rec.requestId !== 'string' || typeof rec.ok !== 'boolean') return undefined
      return {
        type: 'rpc/response',
        requestId: rec.requestId,
        ok: rec.ok,
        ...(rec.result === undefined ? {} : { result: rec.result }),
        ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
      }
    case 'sync/event':
      if (typeof rec.event !== 'object' || rec.event === null) return undefined
      return { type: 'sync/event', event: rec.event as InboundEvent }
    default:
      return undefined
  }
}

function parseBrainCapability(raw: unknown): EdgeBrainCapability | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.enabled !== 'boolean' || typeof obj.priority !== 'number' || !Array.isArray(obj.models)) {
    return undefined
  }
  const models: EdgeBrainModelDescriptor[] = []
  for (const item of obj.models) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || rec.id.trim() === '') continue
    models.push({
      id: rec.id,
      ...(typeof rec.provider === 'string' ? { provider: rec.provider } : {}),
      ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
    })
  }
  return {
    enabled: obj.enabled,
    priority: obj.priority,
    models,
  }
}

function parseTopologyPeerEntry(raw: unknown): TopologyPeerEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.nodeId !== 'string'
    || typeof rec.name !== 'string'
    || (rec.platform !== 'mac' && rec.platform !== 'win' && rec.platform !== 'linux')
    || !Array.isArray(rec.capabilities)
    || !Array.isArray(rec.allowedRoots)
    || typeof rec.hops !== 'number'
    || typeof rec.rttMs !== 'number'
  ) {
    return undefined
  }
  const parsedBrain = parseBrainCapability(rec.brain)
  return {
    nodeId: rec.nodeId,
    name: rec.name,
    platform: rec.platform,
    capabilities: rec.capabilities.filter((c): c is EdgeCapability => typeof c === 'string'),
    ...(parsedBrain === undefined ? {} : { brain: parsedBrain }),
    allowedRoots: rec.allowedRoots.filter((r): r is string => typeof r === 'string'),
    channels: Array.isArray(rec.channels) ? (rec.channels as EdgeChannelState[]) : [],
    hops: rec.hops,
    rttMs: rec.rttMs,
  }
}
