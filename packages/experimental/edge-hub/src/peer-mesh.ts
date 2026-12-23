/**
 * Symmetric peer-to-peer WebSocket mesh (`EdgePeerMesh`):
 * every `z-harness` instance runs the exact same role — it can simultaneously:
 * - listen for incoming direct peers and connect out to configured `peers`;
 * - connect to multiple zero-trust E2EE blind relays (`relays`, e.g. self-hosted hub + commercial fallback);
 * - measure real RTT via `heartbeat` / `heartbeat/ack` and `relay/ping` / `relay/pong`;
 * - exchange same-trust-group reachability via `topology/announce` and forward multi-hop RPCs (`route/forward`)
 *   with TTL & visited-node loop protection so `A <-> B` and `B <-> C` automatically connect `A <-> C`.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { decryptPeerPayload, deriveRelayRoomId, encryptPeerPayload } from './crypto-e2ee.ts'
import { executeListDir, executeReadFile } from './fs-executor.ts'
import { inferWsLinkSecurity } from './network-router.ts'
import {
  EDGE_PEER_PROTOCOL_VERSION,
  parsePeerFrame,
  type PeerFrame,
  type PeerHelloFrame,
  type PeerRouteForwardFrame,
  type PeerRpcRequestFrame,
  type PeerTopologyAnnounceFrame,
  type TopologyPeerEntry,
} from './protocol.ts'
import { parseRelayWireFrame, type RelayWireFrame } from './relay-server.ts'
import type { EdgeHubService } from './service.ts'
import {
  edgeNodeId,
  type BrainTurnHistoryItem,
  type EdgeLinkSecurity,
  type EdgeNodeId,
  type EdgePeerRpcCallOptions,
  type EdgeRelayEndpointConfig,
  type EdgeRpcMethod,
  type InboundEvent,
} from './types.ts'

/** Configuration for {@link EdgePeerMesh}. */
export interface EdgePeerMeshOptions {
  /** Shared trust-group secret used for direct peer auth and E2EE relay encryption. */
  readonly token: string
  /** Optional port to listen on (`0` chooses an OS ephemeral port; omit to not listen). */
  readonly listenPort?: number
  /** Host interface to bind when listening (defaults to `0.0.0.0`). */
  readonly listenHost?: string
  /** Outbound direct peer WebSocket URLs (e.g. `ws://100.64.0.3:3099`). */
  readonly peers?: readonly string[]
  /** Zero-trust blind relay endpoints (e.g. self-hosted hub priority=100, commercial fallback priority=10). */
  readonly relays?: readonly EdgeRelayEndpointConfig[]
  /** Maximum hop count for multi-hop topology forwarding (defaults to `3`). */
  readonly maxHops?: number
  /** Heartbeat send interval in milliseconds (defaults to `10000`). */
  readonly heartbeatIntervalMs?: number
  /** Reconnect delay for outbound peers and relays in milliseconds (defaults to `3000`). */
  readonly reconnectDelayMs?: number
  /** Default RPC timeout in milliseconds (defaults to `15000`). */
  readonly rpcTimeoutMs?: number
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
  readonly onStream?: (delta: string) => void
}

interface ActiveDirectLink {
  readonly ws: WebSocket
  readonly security: EdgeLinkSecurity
  readonly linkId: string
  remoteNodeId?: EdgeNodeId | undefined
  disposeLink?: (() => void) | undefined
  readonly pending: Map<string, PendingRpc>
  heartbeatTimer?: ReturnType<typeof setInterval> | undefined
  rttMs: number
}

interface ActiveRelayConnection {
  readonly config: EdgeRelayEndpointConfig
  readonly ws: WebSocket
  readonly roomId: string
  readonly remoteLinks: Map<EdgeNodeId, {
    readonly linkId: string
    readonly disposeLink: () => void
    readonly pending: Map<string, PendingRpc>
  }>
  pingTimer?: ReturnType<typeof setInterval> | undefined
  rttMs: number
}

interface IndirectRouteRecord {
  readonly targetNodeId: EdgeNodeId
  readonly viaNodeId: EdgeNodeId
  readonly linkId: string
  readonly hops: number
  readonly rttMs: number
  readonly disposeLink: () => void
}

/**
 * Full-duplex symmetric peer mesh binding an {@link EdgeHubService} to direct peers,
 * zero-trust E2EE relays, and multi-hop topology routes.
 */
export class EdgePeerMesh {
  private readonly hub: EdgeHubService
  private readonly options: EdgePeerMeshOptions
  private readonly directLinks = new Set<ActiveDirectLink>()
  private readonly relayConns = new Set<ActiveRelayConnection>()
  private readonly indirectRoutes = new Map<string, IndirectRouteRecord>()
  private readonly pendingForwarded = new Map<string, PendingRpc>()
  private readonly nodeLinkRefs = new Map<EdgeNodeId, { count: number; disposeNode: () => void }>()
  private readonly reconnectTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly seenSyncEvents = new Set<string>()
  private server: WebSocketServer | undefined
  private disposeInboundForward: (() => void) | undefined
  private closed = false

  constructor(hub: EdgeHubService, options: EdgePeerMeshOptions) {
    this.hub = hub
    this.options = options
  }

  /** Actual listening TCP port once `start()` completes, or undefined if not listening. */
  get listeningPort(): number | undefined {
    const addr = this.server?.address()
    if (addr !== undefined && addr !== null && typeof addr === 'object') {
      return (addr as AddressInfo).port
    }
    return undefined
  }

  /** Start the optional WebSocket listener, connect to direct peers and relays, and bridge events. */
  async start(): Promise<void> {
    if (this.options.listenPort !== undefined) {
      await this.startServer(this.options.listenHost ?? '0.0.0.0', this.options.listenPort)
    }

    // Asynchronously broadcast locally published inbound events to all connected peers.
    this.disposeInboundForward = this.hub.onInboundEvent((event: InboundEvent) => {
      if (this.seenSyncEvents.has(event.id)) return
      this.seenSyncEvents.add(event.id)
      this.broadcastFrame({ type: 'sync/event', event })
    })

    for (const url of this.options.peers ?? []) {
      this.connectOutbound(url)
    }

    for (const relay of this.options.relays ?? []) {
      this.connectRelay(relay)
    }
  }

  /** Gracefully close the listener, direct peers, relay connections, indirect routes, and timers. */
  async stop(): Promise<void> {
    this.closed = true
    this.disposeInboundForward?.()
    this.disposeInboundForward = undefined

    for (const timer of this.reconnectTimers) clearTimeout(timer)
    this.reconnectTimers.clear()

    for (const [, entry] of this.pendingForwarded) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Peer mesh stopped'))
    }
    this.pendingForwarded.clear()

    for (const route of [...this.indirectRoutes.values()]) {
      route.disposeLink()
      this.releaseNodeRef(route.targetNodeId)
    }
    this.indirectRoutes.clear()

    for (const link of [...this.directLinks]) {
      this.teardownDirectLink(link)
      link.ws.close()
    }
    this.directLinks.clear()

    for (const conn of [...this.relayConns]) {
      this.teardownRelayConnection(conn)
      conn.ws.close()
    }
    this.relayConns.clear()

    const srv = this.server
    this.server = undefined
    if (srv !== undefined) {
      await new Promise<void>(resolve => srv.close(() => resolve()))
    }
  }

  private getLocalPeerId(): string {
    const local = this.hub.getLocalNode()
    return local?.peerNodeId ?? local?.name ?? 'local'
  }

  private buildHelloFrame(): PeerHelloFrame | undefined {
    const local = this.hub.getLocalNode()
    if (local === undefined) return undefined
    return {
      type: 'hello',
      version: EDGE_PEER_PROTOCOL_VERSION,
      token: this.options.token,
      nodeId: this.getLocalPeerId(),
      name: local.name,
      platform: local.platform,
      capabilities: [...local.capabilities],
      ...(local.brain === undefined ? {} : { brain: local.brain }),
      allowedRoots: [...(local.allowedRoots ?? [])],
      channels: [...local.channels],
    }
  }

  private startServer(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host, port })
      wss.once('listening', () => {
        this.server = wss
        resolve()
      })
      wss.once('error', (err) => {
        if (this.server === undefined) reject(err)
      })
      wss.on('connection', (ws) => {
        this.attachDirectSocket(ws, 'lan-local', false)
      })
    })
  }

  private connectOutbound(url: string): void {
    if (this.closed) return
    const ws = new WebSocket(url)
    const security = inferWsLinkSecurity(url)
    let opened = false

    ws.once('open', () => {
      opened = true
      this.attachDirectSocket(ws, security, true)
    })

    const scheduleReconnect = (): void => {
      if (this.closed) return
      const delay = this.options.reconnectDelayMs ?? 3_000
      const timer = setTimeout(() => {
        this.reconnectTimers.delete(timer)
        this.connectOutbound(url)
      }, delay)
      timer.unref()
      this.reconnectTimers.add(timer)
    }

    ws.once('error', () => {
      if (!opened) {
        ws.terminate()
        scheduleReconnect()
      }
    })
    ws.once('close', () => {
      if (opened) scheduleReconnect()
    })
  }

  private attachDirectSocket(ws: WebSocket, security: EdgeLinkSecurity, sendHelloImmediately: boolean): void {
    const link: ActiveDirectLink = {
      ws,
      security,
      linkId: `direct:${randomUUID()}`,
      pending: new Map(),
      rttMs: 1,
    }
    this.directLinks.add(link)

    const sendHello = (): void => {
      const hello = this.buildHelloFrame()
      if (hello !== undefined) this.sendDirectFrame(ws, hello)
    }

    if (sendHelloImmediately) sendHello()
    let helloSent = sendHelloImmediately

    ws.on('message', (data) => {
      const raw = typeof data === 'string' ? data : data.toString('utf8')
      const frame = parsePeerFrame(raw)
      if (frame === undefined) return

      if (frame.type === 'hello') {
        if (this.options.token !== '' && frame.token !== this.options.token) {
          ws.close(4001, 'Invalid peer token')
          return
        }
        if (!helloSent) {
          helloSent = true
          sendHello()
        }
        this.registerDirectPeer(link, frame)
        return
      }

      if (link.remoteNodeId === undefined) {
        ws.close(4002, 'Handshake required')
        return
      }

      if (frame.type === 'heartbeat') {
        this.hub.heartbeat(link.remoteNodeId)
        this.sendDirectFrame(ws, { type: 'heartbeat/ack', sentAt: frame.sentAt })
        return
      }

      if (frame.type === 'heartbeat/ack') {
        const sampleRtt = Math.max(1, Date.now() - frame.sentAt)
        const smoothed = this.hub.network.recordLinkRtt(link.linkId, sampleRtt) ?? sampleRtt
        link.rttMs = smoothed
        this.hub.heartbeat(link.remoteNodeId, { rttMs: smoothed })
        return
      }

      if (frame.type === 'rpc/request') {
        void this.handleIncomingRpc(frame, reply => this.sendDirectFrame(ws, reply))
        return
      }

      if (frame.type === 'rpc/stream') {
        link.pending.get(frame.requestId)?.onStream?.(frame.delta)
        return
      }

      if (frame.type === 'rpc/response') {
        this.settlePendingRpc(link.pending, frame.requestId, frame.ok, frame.result, frame.error)
        return
      }

      if (frame.type === 'sync/event') {
        this.handleIncomingSyncEvent(frame.event)
        return
      }

      if (frame.type === 'topology/announce') {
        this.handleTopologyAnnounce(link.remoteNodeId, link.rttMs, frame)
        return
      }

      if (frame.type === 'route/forward') {
        void this.handleRouteForward(frame, link.remoteNodeId)
      }
    })

    ws.on('close', () => {
      this.teardownDirectLink(link)
      this.directLinks.delete(link)
    })

    ws.on('error', () => {
      this.teardownDirectLink(link)
      this.directLinks.delete(link)
    })
  }

  private registerDirectPeer(link: ActiveDirectLink, hello: PeerHelloFrame): void {
    if (link.remoteNodeId !== undefined) {
      link.disposeLink?.()
      this.releaseNodeRef(link.remoteNodeId)
    }
    if (link.heartbeatTimer !== undefined) clearInterval(link.heartbeatTimer)

    const remoteId = edgeNodeId(hello.nodeId)
    link.remoteNodeId = remoteId

    this.retainNodeRef(remoteId, {
      id: remoteId,
      name: hello.name,
      platform: hello.platform,
      isLocal: false,
      capabilities: hello.capabilities,
      ...(hello.brain === undefined ? {} : { brain: hello.brain }),
      allowedRoots: hello.allowedRoots,
      channels: hello.channels,
      metrics: { rttMs: link.rttMs, load: 0 },
      lastHeartbeatAt: Date.now(),
    })

    link.disposeLink = this.hub.registerSubstrateLink(
      {
        linkId: link.linkId,
        targetNodeId: remoteId,
        transport: 'direct-ws',
        security: link.security,
        rttMs: link.rttMs,
        bandwidthMbps: link.security === 'lan-local' ? 500 : 100,
        hops: 1,
        priority: 100,
        online: true,
      },
      (method, params, options) => this.invokeDirectRpc(link, method, params, options),
    )

    // Trigger an immediate RTT ping and periodic heartbeats.
    this.sendDirectFrame(link.ws, { type: 'heartbeat', sentAt: Date.now() })
    const intervalMs = this.options.heartbeatIntervalMs ?? 10_000
    link.heartbeatTimer = setInterval(() => {
      if (link.ws.readyState === WebSocket.OPEN) {
        this.sendDirectFrame(link.ws, { type: 'heartbeat', sentAt: Date.now() })
      }
    }, intervalMs)
    link.heartbeatTimer.unref()

    this.broadcastTopologyAnnounce()
  }

  private invokeDirectRpc(
    link: ActiveDirectLink,
    method: EdgeRpcMethod,
    params: Readonly<Record<string, unknown>>,
    options?: number | EdgePeerRpcCallOptions,
  ): Promise<unknown> {
    if (link.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Peer "${link.remoteNodeId ?? 'unknown'}" is not connected`))
    }
    const callOptions: EdgePeerRpcCallOptions = typeof options === 'number' ? { timeoutMs: options } : (options ?? {})
    const requestId = randomUUID()
    const defaultTimeout = method === 'brain.runTurn' ? 120_000 : (this.options.rpcTimeoutMs ?? 15_000)
    const limit = callOptions.timeoutMs ?? defaultTimeout
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        link.pending.delete(requestId)
        reject(new Error(`RPC ${method} to peer "${link.remoteNodeId ?? 'unknown'}" timed out after ${limit}ms`))
      }, limit)
      timer.unref()
      link.pending.set(requestId, {
        resolve,
        reject,
        timer,
        ...(callOptions.onStream === undefined ? {} : { onStream: callOptions.onStream }),
      })
      this.sendDirectFrame(link.ws, {
        type: 'rpc/request',
        requestId,
        method,
        params,
      })
    })
  }

  // ---------------------------------------------------------------------------
  // Zero-trust E2EE blind relay client (Phase B)
  // ---------------------------------------------------------------------------

  private connectRelay(config: EdgeRelayEndpointConfig): void {
    if (this.closed) return
    const ws = new WebSocket(config.url)
    const roomId = deriveRelayRoomId(this.options.token)
    let opened = false

    const scheduleReconnect = (): void => {
      if (this.closed) return
      const delay = this.options.reconnectDelayMs ?? 3_000
      const timer = setTimeout(() => {
        this.reconnectTimers.delete(timer)
        this.connectRelay(config)
      }, delay)
      timer.unref()
      this.reconnectTimers.add(timer)
    }

    ws.once('open', () => {
      opened = true
      const conn: ActiveRelayConnection = {
        config,
        ws,
        roomId,
        remoteLinks: new Map(),
        rttMs: 20,
      }
      this.relayConns.add(conn)

      this.sendRelayWire(ws, {
        type: 'relay/register',
        roomId,
        nodeId: this.getLocalPeerId(),
      })

      this.sendRelayWire(ws, { type: 'relay/ping', sentAt: Date.now() })
      const intervalMs = this.options.heartbeatIntervalMs ?? 10_000
      conn.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          this.sendRelayWire(ws, { type: 'relay/ping', sentAt: Date.now() })
        }
      }, intervalMs)
      conn.pingTimer.unref()

      ws.on('message', (data) => {
        const raw = typeof data === 'string' ? data : data.toString('utf8')
        const wire = parseRelayWireFrame(raw)
        if (wire === undefined) return
        this.handleRelayWireFrame(conn, wire)
      })

      ws.on('close', () => {
        this.teardownRelayConnection(conn)
        this.relayConns.delete(conn)
        scheduleReconnect()
      })

      ws.on('error', () => {
        this.teardownRelayConnection(conn)
        this.relayConns.delete(conn)
      })
    })

    ws.once('error', () => {
      if (!opened) {
        ws.terminate()
        scheduleReconnect()
      }
    })
  }

  private handleRelayWireFrame(conn: ActiveRelayConnection, wire: RelayWireFrame): void {
    if (wire.type === 'relay/pong') {
      const sampleRtt = Math.max(1, Date.now() - wire.sentAt)
      conn.rttMs = sampleRtt
      for (const [remoteId, entry] of conn.remoteLinks) {
        const smoothed = this.hub.network.recordLinkRtt(entry.linkId, sampleRtt) ?? sampleRtt
        this.hub.heartbeat(remoteId, { rttMs: smoothed })
      }
      return
    }

    if (wire.type === 'relay/registered') {
      const hello = this.buildHelloFrame()
      if (hello !== undefined && wire.peers.length > 0) {
        for (const peerId of wire.peers) {
          this.sendEncryptedOverRelay(conn, peerId, hello)
        }
      }
      return
    }

    if (wire.type === 'relay/peer-joined') {
      const hello = this.buildHelloFrame()
      if (hello !== undefined) {
        this.sendEncryptedOverRelay(conn, wire.nodeId, hello)
      }
      return
    }

    if (wire.type === 'relay/peer-left') {
      const remoteId = edgeNodeId(wire.nodeId)
      this.removeRelayPeer(conn, remoteId)
      return
    }

    if (wire.type === 'relay/forward') {
      let plaintext: string
      try {
        plaintext = decryptPeerPayload(this.options.token, {
          iv: wire.iv,
          tag: wire.tag,
          ciphertext: wire.ciphertext,
        })
      } catch (_err: unknown) {
        // Ciphertext failed GCM authentication (wrong group secret or tampered frame); drop silently.
        return
      }
      const frame = parsePeerFrame(plaintext)
      if (frame === undefined) return
      const senderId = edgeNodeId(wire.fromNodeId)

      if (frame.type === 'hello') {
        if (this.options.token !== '' && frame.token !== this.options.token) return
        const alreadyKnown = conn.remoteLinks.has(senderId)
        this.registerRelayPeer(conn, frame)
        if (!alreadyKnown) {
          const replyHello = this.buildHelloFrame()
          if (replyHello !== undefined) {
            this.sendEncryptedOverRelay(conn, frame.nodeId, replyHello)
          }
        }
        return
      }

      if (frame.type === 'rpc/request') {
        void this.handleIncomingRpc(frame, reply => this.sendEncryptedOverRelay(conn, wire.fromNodeId, reply))
        return
      }

      if (frame.type === 'rpc/stream') {
        conn.remoteLinks.get(senderId)?.pending.get(frame.requestId)?.onStream?.(frame.delta)
        return
      }

      if (frame.type === 'rpc/response') {
        const remote = conn.remoteLinks.get(senderId)
        if (remote !== undefined) {
          this.settlePendingRpc(remote.pending, frame.requestId, frame.ok, frame.result, frame.error)
        }
        return
      }

      if (frame.type === 'sync/event') {
        this.handleIncomingSyncEvent(frame.event)
        return
      }

      if (frame.type === 'topology/announce') {
        this.handleTopologyAnnounce(senderId, conn.rttMs, frame)
        return
      }

      if (frame.type === 'route/forward') {
        void this.handleRouteForward(frame, senderId)
      }
    }
  }

  private registerRelayPeer(conn: ActiveRelayConnection, hello: PeerHelloFrame): void {
    const remoteId = edgeNodeId(hello.nodeId)
    if (conn.remoteLinks.has(remoteId)) {
      this.hub.heartbeat(remoteId, { rttMs: conn.rttMs })
      return
    }

    this.retainNodeRef(remoteId, {
      id: remoteId,
      name: hello.name,
      platform: hello.platform,
      isLocal: false,
      capabilities: hello.capabilities,
      ...(hello.brain === undefined ? {} : { brain: hello.brain }),
      allowedRoots: hello.allowedRoots,
      channels: hello.channels,
      metrics: { rttMs: conn.rttMs, load: 0 },
      lastHeartbeatAt: Date.now(),
    })

    const linkId = `relay:${conn.config.url}->${remoteId}`
    const pending = new Map<string, PendingRpc>()
    const disposeLink = this.hub.registerSubstrateLink(
      {
        linkId,
        targetNodeId: remoteId,
        transport: 'relay-e2ee',
        security: 'e2ee-relay',
        rttMs: conn.rttMs,
        bandwidthMbps: 50,
        hops: 2,
        priority: conn.config.priority,
        online: true,
        relayUrl: conn.config.url,
      },
      (method, params, options) => this.invokeRelayRpc(conn, remoteId, pending, method, params, options),
    )

    conn.remoteLinks.set(remoteId, { linkId, disposeLink, pending })
    this.broadcastTopologyAnnounce()
  }

  private invokeRelayRpc(
    conn: ActiveRelayConnection,
    targetNodeId: EdgeNodeId,
    pending: Map<string, PendingRpc>,
    method: EdgeRpcMethod,
    params: Readonly<Record<string, unknown>>,
    options?: number | EdgePeerRpcCallOptions,
  ): Promise<unknown> {
    if (conn.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Relay "${conn.config.url}" is not connected`))
    }
    const callOptions: EdgePeerRpcCallOptions = typeof options === 'number' ? { timeoutMs: options } : (options ?? {})
    const requestId = randomUUID()
    const defaultTimeout = method === 'brain.runTurn' ? 120_000 : (this.options.rpcTimeoutMs ?? 15_000)
    const limit = callOptions.timeoutMs ?? defaultTimeout
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error(`Relay RPC ${method} to "${targetNodeId}" timed out after ${limit}ms`))
      }, limit)
      timer.unref()
      pending.set(requestId, {
        resolve,
        reject,
        timer,
        ...(callOptions.onStream === undefined ? {} : { onStream: callOptions.onStream }),
      })
      this.sendEncryptedOverRelay(conn, targetNodeId, {
        type: 'rpc/request',
        requestId,
        method,
        params,
      })
    })
  }

  private removeRelayPeer(conn: ActiveRelayConnection, remoteId: EdgeNodeId): void {
    const entry = conn.remoteLinks.get(remoteId)
    if (entry === undefined) return
    conn.remoteLinks.delete(remoteId)
    for (const [, pending] of entry.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error(`Peer "${remoteId}" disconnected from relay`))
    }
    entry.pending.clear()
    entry.disposeLink()
    this.releaseNodeRef(remoteId)
    this.pruneIndirectRoutesVia(remoteId)
    if (!this.closed) this.broadcastTopologyAnnounce()
  }

  private sendEncryptedOverRelay(conn: ActiveRelayConnection, toNodeId: string, frame: PeerFrame): void {
    if (conn.ws.readyState !== WebSocket.OPEN) return
    const encrypted = encryptPeerPayload(this.options.token, JSON.stringify(frame))
    this.sendRelayWire(conn.ws, {
      type: 'relay/forward',
      roomId: conn.roomId,
      fromNodeId: this.getLocalPeerId(),
      toNodeId,
      iv: encrypted.iv,
      tag: encrypted.tag,
      ciphertext: encrypted.ciphertext,
    })
  }

  // ---------------------------------------------------------------------------
  // Same-trust-group topology exchange & multi-hop forwarding (Phase C)
  // ---------------------------------------------------------------------------

  private broadcastTopologyAnnounce(): void {
    const maxHops = this.options.maxHops ?? 3
    const localPeerId = this.getLocalPeerId()
    const allNodes = this.hub.listNodes({ onlineOnly: true }).filter(n => !n.isLocal)

    const buildEntriesForNeighbor = (neighborId: EdgeNodeId): TopologyPeerEntry[] => {
      const result: TopologyPeerEntry[] = []
      for (const node of allNodes) {
        if (node.id === neighborId || node.id === localPeerId) continue
        // Split Horizon: never advertise a node back to the neighbor we learned it through.
        const links = this.hub.network.listLinks(node.id).filter(l => l.online && l.viaNodeId !== neighborId)
        const bestHops = links.reduce((min, l) => Math.min(min, l.hops), Number.POSITIVE_INFINITY)
        if (!Number.isFinite(bestHops) || bestHops >= maxHops) continue
        result.push({
          nodeId: node.id,
          name: node.name,
          platform: node.platform,
          capabilities: [...node.capabilities],
          ...(node.brain === undefined ? {} : { brain: node.brain }),
          allowedRoots: [...(node.allowedRoots ?? [])],
          channels: [...node.channels],
          hops: bestHops,
          rttMs: node.metrics.rttMs,
        })
      }
      return result
    }

    for (const link of this.directLinks) {
      if (link.remoteNodeId === undefined || link.ws.readyState !== WebSocket.OPEN) continue
      this.sendDirectFrame(link.ws, {
        type: 'topology/announce',
        peers: buildEntriesForNeighbor(link.remoteNodeId),
      })
    }

    for (const conn of this.relayConns) {
      if (conn.ws.readyState !== WebSocket.OPEN) continue
      for (const remoteId of conn.remoteLinks.keys()) {
        this.sendEncryptedOverRelay(conn, remoteId, {
          type: 'topology/announce',
          peers: buildEntriesForNeighbor(remoteId),
        })
      }
    }
  }

  private handleTopologyAnnounce(
    viaNodeId: EdgeNodeId,
    viaRttMs: number,
    frame: PeerTopologyAnnounceFrame,
  ): void {
    const maxHops = this.options.maxHops ?? 3
    const localPeerId = this.getLocalPeerId()
    let changed = false
    const announcedKeys = new Set<string>()

    for (const entry of frame.peers) {
      if (entry.nodeId === localPeerId) continue
      const totalHops = entry.hops + 1
      if (totalHops > maxHops) continue

      const targetId = edgeNodeId(entry.nodeId)
      const routeKey = `${viaNodeId}->${targetId}`
      announcedKeys.add(routeKey)
      const totalRtt = Math.max(1, viaRttMs + entry.rttMs)

      const existing = this.indirectRoutes.get(routeKey)
      if (existing !== undefined) {
        this.hub.network.updateLink(existing.linkId, { rttMs: totalRtt, hops: totalHops, online: true })
        continue
      }

      this.retainNodeRef(targetId, {
        id: targetId,
        name: entry.name,
        platform: entry.platform,
        isLocal: false,
        capabilities: entry.capabilities,
        ...(entry.brain === undefined ? {} : { brain: entry.brain }),
        allowedRoots: entry.allowedRoots,
        channels: entry.channels,
        metrics: { rttMs: totalRtt, load: 0 },
        lastHeartbeatAt: Date.now(),
      })

      const linkId = `hop:${viaNodeId}->${targetId}`
      const disposeLink = this.hub.registerSubstrateLink(
        {
          linkId,
          targetNodeId: targetId,
          transport: 'indirect-hop',
          security: 'e2ee-relay',
          rttMs: totalRtt,
          bandwidthMbps: 40,
          hops: totalHops,
          priority: Math.max(1, 30 - totalHops * 5),
          online: true,
          viaNodeId,
        },
        (method, params, options) => this.invokeForwardedRpc(targetId, viaNodeId, method, params, options),
      )

      this.indirectRoutes.set(routeKey, {
        targetNodeId: targetId,
        viaNodeId,
        linkId,
        hops: totalHops,
        rttMs: totalRtt,
        disposeLink,
      })
      changed = true
    }

    // Route withdraw: remove previously learned indirect routes from this neighbor that disappeared.
    for (const [key, route] of [...this.indirectRoutes]) {
      if (route.viaNodeId === viaNodeId && !announcedKeys.has(key)) {
        route.disposeLink()
        this.releaseNodeRef(route.targetNodeId)
        this.indirectRoutes.delete(key)
        changed = true
      }
    }

    if (changed) {
      this.broadcastTopologyAnnounce()
    }
  }

  private invokeForwardedRpc(
    targetNodeId: EdgeNodeId,
    viaNodeId: EdgeNodeId,
    method: EdgeRpcMethod,
    params: Readonly<Record<string, unknown>>,
    options?: number | EdgePeerRpcCallOptions,
  ): Promise<unknown> {
    const callOptions: EdgePeerRpcCallOptions = typeof options === 'number' ? { timeoutMs: options } : (options ?? {})
    const requestId = randomUUID()
    const defaultTimeout = method === 'brain.runTurn' ? 120_000 : (this.options.rpcTimeoutMs ?? 15_000)
    const limit = callOptions.timeoutMs ?? defaultTimeout
    const localPeerId = this.getLocalPeerId()

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingForwarded.delete(requestId)
        reject(new Error(`Multi-hop RPC ${method} to "${targetNodeId}" via "${viaNodeId}" timed out after ${limit}ms`))
      }, limit)
      timer.unref()

      this.pendingForwarded.set(requestId, {
        resolve,
        reject,
        timer,
        ...(callOptions.onStream === undefined ? {} : { onStream: callOptions.onStream }),
      })

      const delivered = this.sendFrameToNeighbor(viaNodeId, {
        type: 'route/forward',
        sourceNodeId: localPeerId,
        targetNodeId,
        ttl: this.options.maxHops ?? 3,
        visited: [localPeerId],
        inner: {
          type: 'rpc/request',
          requestId,
          method,
          params,
        },
      })

      if (!delivered) {
        clearTimeout(timer)
        this.pendingForwarded.delete(requestId)
        reject(new Error(`Next-hop peer "${viaNodeId}" is unreachable`))
      }
    })
  }

  private async handleRouteForward(frame: PeerRouteForwardFrame, arrivedFrom: EdgeNodeId): Promise<void> {
    const localPeerId = this.getLocalPeerId()

    if (frame.targetNodeId === localPeerId) {
      if (frame.inner.type === 'rpc/request') {
        await this.handleIncomingRpc(frame.inner, (reply) => {
          if (reply.type !== 'rpc/stream' && reply.type !== 'rpc/response') return
          this.sendFrameToNeighbor(arrivedFrom, {
            type: 'route/forward',
            sourceNodeId: localPeerId,
            targetNodeId: frame.sourceNodeId,
            ttl: this.options.maxHops ?? 3,
            visited: [localPeerId],
            inner: reply,
          })
        })
        return
      }

      if (frame.inner.type === 'rpc/stream') {
        this.pendingForwarded.get(frame.inner.requestId)?.onStream?.(frame.inner.delta)
        return
      }

      if (frame.inner.type === 'rpc/response') {
        this.settlePendingRpc(
          this.pendingForwarded,
          frame.inner.requestId,
          frame.inner.ok,
          frame.inner.result,
          frame.inner.error,
        )
      }
      return
    }

    // Intermediate hop: enforce TTL and visited-node loop protection before forwarding.
    if (frame.ttl <= 1 || frame.visited.includes(localPeerId)) {
      return
    }

    const nextFrame: PeerRouteForwardFrame = {
      ...frame,
      ttl: frame.ttl - 1,
      visited: [...frame.visited, localPeerId],
    }

    const targetId = edgeNodeId(frame.targetNodeId)
    if (this.sendFrameToNeighbor(targetId, nextFrame)) {
      return
    }

    // Fall back to a learned indirect route if target is multiple hops away.
    for (const route of this.indirectRoutes.values()) {
      if (route.targetNodeId === targetId && route.viaNodeId !== arrivedFrom && !frame.visited.includes(route.viaNodeId)) {
        if (this.sendFrameToNeighbor(route.viaNodeId, nextFrame)) return
      }
    }
  }

  private sendFrameToNeighbor(nodeId: EdgeNodeId, frame: PeerFrame): boolean {
    for (const link of this.directLinks) {
      if (link.remoteNodeId === nodeId && link.ws.readyState === WebSocket.OPEN) {
        this.sendDirectFrame(link.ws, frame)
        return true
      }
    }
    const sortedRelays = [...this.relayConns].sort((a, b) => b.config.priority - a.config.priority)
    for (const conn of sortedRelays) {
      if (conn.remoteLinks.has(nodeId) && conn.ws.readyState === WebSocket.OPEN) {
        this.sendEncryptedOverRelay(conn, nodeId, frame)
        return true
      }
    }
    return false
  }

  private pruneIndirectRoutesVia(viaNodeId: EdgeNodeId): void {
    for (const [key, route] of [...this.indirectRoutes]) {
      if (route.viaNodeId === viaNodeId) {
        route.disposeLink()
        this.releaseNodeRef(route.targetNodeId)
        this.indirectRoutes.delete(key)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Shared RPC handler, node ref-counting, and cleanup
  // ---------------------------------------------------------------------------

  private async handleIncomingRpc(
    req: PeerRpcRequestFrame,
    reply: (frame: PeerFrame) => void,
  ): Promise<void> {
    const local = this.hub.getLocalNode()
    if (local === undefined) {
      reply({ type: 'rpc/response', requestId: req.requestId, ok: false, error: 'Local node unavailable' })
      return
    }

    try {
      let result: unknown
      if (req.method === 'fs.listDir') {
        const targetPath = typeof req.params.path === 'string' ? req.params.path : '.'
        const maxEntries = typeof req.params.maxEntries === 'number' ? req.params.maxEntries : undefined
        result = await executeListDir({
          nodeId: local.id,
          nodeName: local.name,
          path: targetPath,
          allowedRoots: local.allowedRoots ?? [],
          ...(maxEntries === undefined ? {} : { maxEntries }),
        })
      } else if (req.method === 'fs.readFile') {
        const targetPath = typeof req.params.path === 'string' ? req.params.path : ''
        const maxBytes = typeof req.params.maxBytes === 'number' ? req.params.maxBytes : undefined
        result = await executeReadFile({
          nodeId: local.id,
          nodeName: local.name,
          path: targetPath,
          allowedRoots: local.allowedRoots ?? [],
          ...(maxBytes === undefined ? {} : { maxBytes }),
        })
      } else if (req.method === 'fs.writeFile') {
        const targetPath = typeof req.params.path === 'string' ? req.params.path : ''
        const content = typeof req.params.content === 'string' ? req.params.content : ''
        const append = typeof req.params.append === 'boolean' ? req.params.append : undefined
        const originNodeId = typeof req.params.originNodeId === 'string' ? req.params.originNodeId : 'remote'
        result = await this.hub.executeLocalWriteFile({
          path: targetPath,
          content,
          originNodeId,
          ...(append === undefined ? {} : { append }),
        })
      } else if (req.method === 'shell.exec') {
        const workdir = typeof req.params.workdir === 'string' ? req.params.workdir : '.'
        const command = typeof req.params.command === 'string' ? req.params.command : ''
        const timeoutMs = typeof req.params.timeoutMs === 'number' ? req.params.timeoutMs : undefined
        const originNodeId = typeof req.params.originNodeId === 'string' ? req.params.originNodeId : 'remote'
        result = await this.hub.executeLocalShellCommand({
          workdir,
          command,
          originNodeId,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        })
      } else if (req.method === 'gate.requestApproval') {
        const kind = req.params.kind === 'shell.exec' ? 'shell.exec' : 'fs.writeFile'
        const targetPath = typeof req.params.targetPath === 'string' ? req.params.targetPath : ''
        const command = typeof req.params.command === 'string' ? req.params.command : undefined
        const originNodeId = typeof req.params.originNodeId === 'string' ? req.params.originNodeId : undefined
        const targetNodeName = typeof req.params.targetNodeName === 'string' ? req.params.targetNodeName : undefined
        const dangerous = req.params.dangerous === true
        const dangerRule = typeof req.params.dangerRule === 'string' ? req.params.dangerRule : undefined
        const reason = typeof req.params.reason === 'string' ? req.params.reason : 'Delegated approval required'
        result = await this.hub.handleDelegatedApprovalRequest({
          kind,
          targetPath,
          ...(command === undefined ? {} : { command }),
          ...(originNodeId === undefined ? {} : { originNodeId }),
          ...(targetNodeName === undefined ? {} : { targetNodeName }),
          dangerous,
          ...(dangerRule === undefined ? {} : { dangerRule }),
          reason,
        })
      } else {
        const prompt = typeof req.params.prompt === 'string' ? req.params.prompt : ''
        const model = typeof req.params.model === 'string' ? req.params.model : undefined
        const history = parseHistoryParam(req.params.history)
        result = await this.hub.executeLocalBrainTurn({
          prompt,
          ...(model === undefined ? {} : { model }),
          ...(history === undefined ? {} : { history }),
          onDelta: (delta) => {
            reply({ type: 'rpc/stream', requestId: req.requestId, delta })
          },
        })
      }
      reply({ type: 'rpc/response', requestId: req.requestId, ok: true, result })
    } catch (err: unknown) {
      reply({
        type: 'rpc/response',
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private handleIncomingSyncEvent(event: InboundEvent): void {
    if (this.seenSyncEvents.has(event.id)) return
    this.seenSyncEvents.add(event.id)
    this.hub.publishInboundEvent(event)
  }

  private retainNodeRef(
    nodeId: EdgeNodeId,
    descriptor: Parameters<EdgeHubService['registerNode']>[0],
  ): void {
    const existing = this.nodeLinkRefs.get(nodeId)
    if (existing !== undefined) {
      existing.count += 1
      this.hub.registerNode(descriptor)
      return
    }
    const disposeNode = this.hub.registerNode(descriptor)
    this.nodeLinkRefs.set(nodeId, { count: 1, disposeNode })
  }

  private releaseNodeRef(nodeId: EdgeNodeId): void {
    const existing = this.nodeLinkRefs.get(nodeId)
    if (existing === undefined) return
    existing.count -= 1
    if (existing.count <= 0) {
      this.nodeLinkRefs.delete(nodeId)
      existing.disposeNode()
    }
  }

  private settlePendingRpc(
    pending: Map<string, PendingRpc>,
    requestId: string,
    ok: boolean,
    result: unknown,
    error?: string,
  ): void {
    const entry = pending.get(requestId)
    if (entry === undefined) return
    pending.delete(requestId)
    clearTimeout(entry.timer)
    if (ok) {
      entry.resolve(result)
    } else {
      entry.reject(new Error(error ?? 'Remote peer RPC failed'))
    }
  }

  private broadcastFrame(frame: PeerFrame): void {
    for (const link of this.directLinks) {
      if (link.remoteNodeId !== undefined && link.ws.readyState === WebSocket.OPEN) {
        this.sendDirectFrame(link.ws, frame)
      }
    }
    for (const conn of this.relayConns) {
      if (conn.ws.readyState === WebSocket.OPEN) {
        this.sendEncryptedOverRelay(conn, '*', frame)
      }
    }
  }

  private sendDirectFrame(ws: WebSocket, frame: PeerFrame): void {
    this.sendJsonFrame(ws, frame)
  }

  private sendRelayWire(ws: WebSocket, frame: RelayWireFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return
    this.sendJsonFrame(ws, frame)
  }

  private sendJsonFrame(ws: WebSocket, frame: PeerFrame | RelayWireFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
    }
  }

  private teardownDirectLink(link: ActiveDirectLink): void {
    if (link.heartbeatTimer !== undefined) {
      clearInterval(link.heartbeatTimer)
      link.heartbeatTimer = undefined
    }
    for (const [, entry] of link.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Peer connection closed'))
    }
    link.pending.clear()
    link.disposeLink?.()
    link.disposeLink = undefined
    if (link.remoteNodeId !== undefined) {
      const removedId = link.remoteNodeId
      link.remoteNodeId = undefined
      this.releaseNodeRef(removedId)
      this.pruneIndirectRoutesVia(removedId)
      if (!this.closed) this.broadcastTopologyAnnounce()
    }
  }

  private teardownRelayConnection(conn: ActiveRelayConnection): void {
    if (conn.pingTimer !== undefined) {
      clearInterval(conn.pingTimer)
      conn.pingTimer = undefined
    }
    for (const remoteId of [...conn.remoteLinks.keys()]) {
      this.removeRelayPeer(conn, remoteId)
    }
  }
}

function parseHistoryParam(raw: unknown): readonly BrainTurnHistoryItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: BrainTurnHistoryItem[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    if ((rec.role !== 'user' && rec.role !== 'assistant') || typeof rec.text !== 'string') continue
    items.push({ role: rec.role, text: rec.text })
  }
  return items.length === 0 ? undefined : items
}
