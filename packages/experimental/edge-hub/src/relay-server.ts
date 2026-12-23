/**
 * Minimal, stateless, zero-trust blind relay server (`EdgeRelayServer`) designed for
 * standalone deployment on a public/commercial server OR a user's self-hosted public hub.
 *
 * Responsibilities:
 * - Accept WebSocket connections and group them by opaque `roomId`;
 * - Enforce per-room connection caps, per-connection message rate limits, and payload size caps;
 * - Blindly forward end-to-end encrypted (`iv`, `tag`, `ciphertext`) envelopes between peers
 *   in the same room without ever inspecting or storing plaintext user data.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'

/** Wire frames exchanged between a client node and an {@link EdgeRelayServer}. */
export type RelayWireFrame =
  | {
    readonly type: 'relay/register'
    readonly roomId: string
    readonly nodeId: string
  }
  | {
    readonly type: 'relay/registered'
    readonly roomId: string
    readonly nodeId: string
    readonly peers: readonly string[]
  }
  | {
    readonly type: 'relay/peer-joined'
    readonly roomId: string
    readonly nodeId: string
  }
  | {
    readonly type: 'relay/peer-left'
    readonly roomId: string
    readonly nodeId: string
  }
  | {
    readonly type: 'relay/forward'
    readonly roomId: string
    readonly fromNodeId: string
    readonly toNodeId: string
    readonly iv: string
    readonly tag: string
    readonly ciphertext: string
  }
  | {
    readonly type: 'relay/ping'
    readonly sentAt: number
  }
  | {
    readonly type: 'relay/pong'
    readonly sentAt: number
  }
  | {
    readonly type: 'relay/error'
    readonly code: 'room-full' | 'rate-limited' | 'payload-too-large' | 'unregistered'
    readonly message: string
  }

/** Configuration options for {@link EdgeRelayServer}. */
export interface EdgeRelayServerOptions {
  /** TCP port to listen on (`0` chooses an OS ephemeral port). */
  readonly port: number
  /** Host interface to bind (defaults to `'0.0.0.0'`). */
  readonly host?: string
  /** Maximum concurrent peer nodes allowed per `roomId` (defaults to `32`). */
  readonly maxPeersPerRoom?: number
  /** Maximum forwarded messages per connection per second (defaults to `100`). */
  readonly maxMessagesPerSecond?: number
  /** Maximum raw WebSocket frame size in bytes (defaults to `262144` = 256 KiB). */
  readonly maxPayloadBytes?: number
  /** Optional observer callback invoked with every raw forwarded string (for metrics/testing). */
  readonly onRawFrame?: (raw: string) => void
}

interface RelayClientSession {
  readonly ws: WebSocket
  roomId?: string | undefined
  nodeId?: string | undefined
  windowStartMs: number
  windowCount: number
}

/**
 * Standalone zero-trust blind relay server for multi-machine `z-harness` peering.
 */
export class EdgeRelayServer {
  private readonly options: EdgeRelayServerOptions
  private readonly rooms = new Map<string, Map<string, RelayClientSession>>()
  private server: WebSocketServer | undefined

  constructor(options: EdgeRelayServerOptions) {
    this.options = options
  }

  /** Actual bound TCP port once `start()` resolves. */
  get listeningPort(): number | undefined {
    const addr = this.server?.address()
    if (addr !== undefined && addr !== null && typeof addr === 'object') {
      return (addr as AddressInfo).port
    }
    return undefined
  }

  /** Start listening for WebSocket relay connections. */
  async start(): Promise<void> {
    const host = this.options.host ?? '0.0.0.0'
    const maxPayload = this.options.maxPayloadBytes ?? 262_144
    await new Promise<void>((resolve, reject) => {
      const wss = new WebSocketServer({ host, port: this.options.port, maxPayload })
      wss.once('listening', () => {
        this.server = wss
        resolve()
      })
      wss.once('error', (err) => {
        if (this.server === undefined) reject(err)
      })
      wss.on('connection', (ws) => {
        this.attachClient(ws)
      })
    })
  }

  /** Gracefully close all connected relay clients and stop the WebSocket server. */
  async stop(): Promise<void> {
    for (const peers of this.rooms.values()) {
      for (const session of peers.values()) {
        session.ws.close()
      }
    }
    this.rooms.clear()

    const srv = this.server
    this.server = undefined
    if (srv !== undefined) {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  }

  private attachClient(ws: WebSocket): void {
    const session: RelayClientSession = {
      ws,
      windowStartMs: Date.now(),
      windowCount: 0,
    }
    const maxPeersPerRoom = this.options.maxPeersPerRoom ?? 32
    const maxMsgPerSec = this.options.maxMessagesPerSecond ?? 100

    ws.on('message', (data) => {
      const raw = typeof data === 'string' ? data : data.toString('utf8')
      this.options.onRawFrame?.(raw)

      const now = Date.now()
      if (now - session.windowStartMs >= 1_000) {
        session.windowStartMs = now
        session.windowCount = 0
      }
      session.windowCount += 1
      if (session.windowCount > maxMsgPerSec) {
        this.send(ws, {
          type: 'relay/error',
          code: 'rate-limited',
          message: `Exceeded relay rate limit (${maxMsgPerSec} msg/s)`,
        })
        return
      }

      const frame = parseRelayWireFrame(raw)
      if (frame === undefined) return

      if (frame.type === 'relay/ping') {
        this.send(ws, { type: 'relay/pong', sentAt: frame.sentAt })
        return
      }

      if (frame.type === 'relay/register') {
        this.removeSession(session)
        let room = this.rooms.get(frame.roomId)
        if (room === undefined) {
          room = new Map()
          this.rooms.set(frame.roomId, room)
        }
        if (!room.has(frame.nodeId) && room.size >= maxPeersPerRoom) {
          this.send(ws, {
            type: 'relay/error',
            code: 'room-full',
            message: `Relay room has reached its max peer limit (${maxPeersPerRoom})`,
          })
          ws.close(4003, 'Room full')
          return
        }

        const existingPeers = [...room.keys()].filter(id => id !== frame.nodeId)
        session.roomId = frame.roomId
        session.nodeId = frame.nodeId
        room.set(frame.nodeId, session)

        this.send(ws, {
          type: 'relay/registered',
          roomId: frame.roomId,
          nodeId: frame.nodeId,
          peers: existingPeers,
        })

        for (const [peerId, peerSession] of room) {
          if (peerId === frame.nodeId) continue
          this.send(peerSession.ws, {
            type: 'relay/peer-joined',
            roomId: frame.roomId,
            nodeId: frame.nodeId,
          })
        }
        return
      }

      if (frame.type === 'relay/forward') {
        if (session.roomId === undefined || session.nodeId === undefined || session.roomId !== frame.roomId) {
          this.send(ws, {
            type: 'relay/error',
            code: 'unregistered',
            message: 'Client must register in the target room before forwarding',
          })
          return
        }
        const room = this.rooms.get(session.roomId)
        if (room === undefined) return

        const outbound: RelayWireFrame = {
          type: 'relay/forward',
          roomId: session.roomId,
          fromNodeId: session.nodeId,
          toNodeId: frame.toNodeId,
          iv: frame.iv,
          tag: frame.tag,
          ciphertext: frame.ciphertext,
        }

        if (frame.toNodeId === '*') {
          for (const [peerId, peerSession] of room) {
            if (peerId === session.nodeId) continue
            this.send(peerSession.ws, outbound)
          }
        } else {
          const target = room.get(frame.toNodeId)
          if (target !== undefined) {
            this.send(target.ws, outbound)
          }
        }
      }
    })

    ws.on('close', () => {
      this.removeSession(session)
    })
    ws.on('error', () => {
      this.removeSession(session)
    })
  }

  private removeSession(session: RelayClientSession): void {
    if (session.roomId === undefined || session.nodeId === undefined) return
    const room = this.rooms.get(session.roomId)
    if (room === undefined) return
    if (room.get(session.nodeId) === session) {
      room.delete(session.nodeId)
      for (const peerSession of room.values()) {
        this.send(peerSession.ws, {
          type: 'relay/peer-left',
          roomId: session.roomId,
          nodeId: session.nodeId,
        })
      }
      if (room.size === 0) {
        this.rooms.delete(session.roomId)
      }
    }
    session.roomId = undefined
    session.nodeId = undefined
  }

  private send(ws: WebSocket, frame: RelayWireFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
    }
  }
}

/**
 * Parse and validate a raw relay wire frame string.
 * @param raw - raw UTF-8 WebSocket message.
 * @returns validated {@link RelayWireFrame}, or undefined if malformed.
 */
export function parseRelayWireFrame(raw: string): RelayWireFrame | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (_err: unknown) {
    // Malformed JSON frames are ignored at the wire boundary.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  switch (rec.type) {
    case 'relay/register':
      if (typeof rec.roomId !== 'string' || typeof rec.nodeId !== 'string' || rec.roomId === '' || rec.nodeId === '') {
        return undefined
      }
      return { type: 'relay/register', roomId: rec.roomId, nodeId: rec.nodeId }
    case 'relay/registered':
      if (typeof rec.roomId !== 'string' || typeof rec.nodeId !== 'string' || !Array.isArray(rec.peers)) {
        return undefined
      }
      return {
        type: 'relay/registered',
        roomId: rec.roomId,
        nodeId: rec.nodeId,
        peers: rec.peers.filter((p): p is string => typeof p === 'string'),
      }
    case 'relay/peer-joined':
      if (typeof rec.roomId !== 'string' || typeof rec.nodeId !== 'string') return undefined
      return { type: 'relay/peer-joined', roomId: rec.roomId, nodeId: rec.nodeId }
    case 'relay/peer-left':
      if (typeof rec.roomId !== 'string' || typeof rec.nodeId !== 'string') return undefined
      return { type: 'relay/peer-left', roomId: rec.roomId, nodeId: rec.nodeId }
    case 'relay/forward':
      if (
        typeof rec.roomId !== 'string'
        || typeof rec.fromNodeId !== 'string'
        || typeof rec.toNodeId !== 'string'
        || typeof rec.iv !== 'string'
        || typeof rec.tag !== 'string'
        || typeof rec.ciphertext !== 'string'
      ) {
        return undefined
      }
      return {
        type: 'relay/forward',
        roomId: rec.roomId,
        fromNodeId: rec.fromNodeId,
        toNodeId: rec.toNodeId,
        iv: rec.iv,
        tag: rec.tag,
        ciphertext: rec.ciphertext,
      }
    case 'relay/ping':
      if (typeof rec.sentAt !== 'number') return undefined
      return { type: 'relay/ping', sentAt: rec.sentAt }
    case 'relay/pong':
      if (typeof rec.sentAt !== 'number') return undefined
      return { type: 'relay/pong', sentAt: rec.sentAt }
    case 'relay/error':
      if (typeof rec.code !== 'string' || typeof rec.message !== 'string') return undefined
      if (
        rec.code !== 'room-full'
        && rec.code !== 'rate-limited'
        && rec.code !== 'payload-too-large'
        && rec.code !== 'unregistered'
      ) {
        return undefined
      }
      return { type: 'relay/error', code: rec.code, message: rec.message }
    default:
      return undefined
  }
}
