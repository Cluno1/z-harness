/**
 * Symmetric full-duplex WebSocket frame protocol shared by peer `z-harness` instances.
 * Any peer can listen, connect, exchange `hello` metadata, invoke RPC methods in either
 * direction, and asynchronously broadcast `sync/event` updates.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type { EdgeCapability, EdgeChannelState, EdgePlatform, EdgeRpcMethod, InboundEvent } from './types.ts'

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
  readonly allowedRoots: readonly string[]
  readonly channels: readonly EdgeChannelState[]
}

/** Periodic liveness ping frame. */
export interface PeerHeartbeatFrame {
  readonly type: 'heartbeat'
  readonly sentAt: number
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

/** Asynchronous event broadcast frame (e.g. cross-node inbound events and future memory sync). */
export interface PeerSyncEventFrame {
  readonly type: 'sync/event'
  readonly event: InboundEvent
}

/** Union of all valid WebSocket frames on the symmetric peer mesh. */
export type PeerFrame =
  | PeerHelloFrame
  | PeerHeartbeatFrame
  | PeerRpcRequestFrame
  | PeerRpcResponseFrame
  | PeerSyncEventFrame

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
      return {
        type: 'hello',
        version: typeof rec.version === 'number' ? rec.version : 1,
        token: rec.token,
        nodeId: rec.nodeId,
        name: rec.name,
        platform: rec.platform,
        capabilities: rec.capabilities.filter((c): c is EdgeCapability => typeof c === 'string'),
        allowedRoots: rec.allowedRoots.filter((r): r is string => typeof r === 'string'),
        channels: Array.isArray(rec.channels) ? (rec.channels as EdgeChannelState[]) : [],
      }
    case 'heartbeat':
      if (typeof rec.sentAt !== 'number') return undefined
      return { type: 'heartbeat', sentAt: rec.sentAt }
    case 'rpc/request':
      if (
        typeof rec.requestId !== 'string'
        || (rec.method !== 'fs.listDir' && rec.method !== 'fs.readFile')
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
