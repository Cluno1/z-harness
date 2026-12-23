/**
 * Symmetric peer-to-peer WebSocket mesh (`EdgePeerMesh`):
 * every `z-harness` instance runs the exact same role — it can simultaneously listen
 * for incoming peers AND connect out to configured peer URLs. Once connected and
 * authenticated with the shared token, a single full-duplex WebSocket carries:
 * - symmetric `hello` identity/capability exchange,
 * - periodic heartbeats,
 * - bidirectional RPC (`fs.listDir`, `fs.readFile`),
 * - asynchronous `sync/event` broadcasts.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { executeListDir, executeReadFile } from './fs-executor.ts'
import {
  EDGE_PEER_PROTOCOL_VERSION,
  parsePeerFrame,
  type PeerFrame,
  type PeerHelloFrame,
  type PeerRpcRequestFrame,
} from './protocol.ts'
import type { EdgeHubService } from './service.ts'
import { edgeNodeId, type EdgeNodeId, type EdgeRpcMethod, type InboundEvent } from './types.ts'

/** Configuration for {@link EdgePeerMesh}. */
export interface EdgePeerMeshOptions {
  /** Shared secret token required in `hello` frames (empty string disables auth check). */
  readonly token: string
  /** Optional port to listen on (`0` chooses an OS ephemeral port; omit to not listen). */
  readonly listenPort?: number
  /** Host interface to bind when listening (defaults to `0.0.0.0`). */
  readonly listenHost?: string
  /** Outbound peer WebSocket URLs to connect to (e.g. `ws://100.64.0.3:3099`). */
  readonly peers?: readonly string[]
  /** Heartbeat send interval in milliseconds (defaults to `10000`). */
  readonly heartbeatIntervalMs?: number
  /** Reconnect delay for outbound peers in milliseconds (defaults to `3000`). */
  readonly reconnectDelayMs?: number
  /** Default RPC timeout in milliseconds (defaults to `15000`). */
  readonly rpcTimeoutMs?: number
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActivePeerLink {
  readonly ws: WebSocket
  remoteNodeId?: EdgeNodeId | undefined
  disposeNode?: (() => void) | undefined
  disposeRpc?: (() => void) | undefined
  readonly pending: Map<string, PendingRpc>
  heartbeatTimer?: ReturnType<typeof setInterval> | undefined
}

/**
 * Full-duplex symmetric peer mesh binding an {@link EdgeHubService} to peer `z-harness` instances.
 */
export class EdgePeerMesh {
  private readonly hub: EdgeHubService
  private readonly options: EdgePeerMeshOptions
  private readonly links = new Set<ActivePeerLink>()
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

  /** Start the optional WebSocket listener, connect to configured outbound peers, and bridge inbound events. */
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
  }

  /** Gracefully close the listener, all peer WebSockets, and pending RPC timers. */
  async stop(): Promise<void> {
    this.closed = true
    this.disposeInboundForward?.()
    this.disposeInboundForward = undefined

    for (const timer of this.reconnectTimers) clearTimeout(timer)
    this.reconnectTimers.clear()

    for (const link of [...this.links]) {
      this.teardownLink(link)
      link.ws.close()
    }
    this.links.clear()

    const srv = this.server
    this.server = undefined
    if (srv !== undefined) {
      await new Promise<void>(resolve => srv.close(() => resolve()))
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
        this.attachSocket(ws)
      })
    })
  }

  private connectOutbound(url: string): void {
    if (this.closed) return
    const ws = new WebSocket(url)
    let opened = false

    ws.once('open', () => {
      opened = true
      this.attachSocket(ws, true)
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

  private attachSocket(ws: WebSocket, sendHelloImmediately = false): void {
    const link: ActivePeerLink = {
      ws,
      pending: new Map(),
    }
    this.links.add(link)

    const sendHello = (): void => {
      const local = this.hub.getLocalNode()
      if (local === undefined) return
      const frame: PeerHelloFrame = {
        type: 'hello',
        version: EDGE_PEER_PROTOCOL_VERSION,
        token: this.options.token,
        nodeId: local.peerNodeId ?? local.name,
        name: local.name,
        platform: local.platform,
        capabilities: [...local.capabilities],
        allowedRoots: [...(local.allowedRoots ?? [])],
        channels: [...local.channels],
      }
      this.sendFrame(ws, frame)
    }

    if (sendHelloImmediately) {
      sendHello()
    }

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
        this.registerRemotePeer(link, frame)
        return
      }

      // Require authenticated hello before handling any other frame.
      if (link.remoteNodeId === undefined) {
        ws.close(4002, 'Handshake required')
        return
      }

      if (frame.type === 'heartbeat') {
        this.hub.heartbeat(link.remoteNodeId)
        return
      }

      if (frame.type === 'rpc/request') {
        void this.handleIncomingRpc(ws, frame)
        return
      }

      if (frame.type === 'rpc/response') {
        const entry = link.pending.get(frame.requestId)
        if (entry === undefined) return
        link.pending.delete(frame.requestId)
        clearTimeout(entry.timer)
        if (frame.ok) {
          entry.resolve(frame.result)
        } else {
          entry.reject(new Error(frame.error ?? 'Remote peer RPC failed'))
        }
        return
      }

      if (frame.type === 'sync/event') {
        if (this.seenSyncEvents.has(frame.event.id)) return
        this.seenSyncEvents.add(frame.event.id)
        this.hub.publishInboundEvent(frame.event)
      }
    })

    ws.on('close', () => {
      this.teardownLink(link)
      this.links.delete(link)
    })

    ws.on('error', () => {
      this.teardownLink(link)
      this.links.delete(link)
    })
  }

  private registerRemotePeer(link: ActivePeerLink, hello: PeerHelloFrame): void {
    link.disposeNode?.()
    link.disposeRpc?.()
    if (link.heartbeatTimer !== undefined) clearInterval(link.heartbeatTimer)

    const remoteId = edgeNodeId(hello.nodeId)
    link.remoteNodeId = remoteId

    link.disposeNode = this.hub.registerNode({
      id: remoteId,
      name: hello.name,
      platform: hello.platform,
      isLocal: false,
      capabilities: hello.capabilities,
      allowedRoots: hello.allowedRoots,
      channels: hello.channels,
      metrics: { rttMs: 1, load: 0 },
      lastHeartbeatAt: Date.now(),
    })

    link.disposeRpc = this.hub.registerPeerRpc(remoteId, (method, params, timeoutMs) =>
      this.invokeRemoteRpc(link, method, params, timeoutMs),
    )

    const intervalMs = this.options.heartbeatIntervalMs ?? 10_000
    link.heartbeatTimer = setInterval(() => {
      if (link.ws.readyState === WebSocket.OPEN) {
        this.sendFrame(link.ws, { type: 'heartbeat', sentAt: Date.now() })
      }
    }, intervalMs)
    link.heartbeatTimer.unref()
  }

  private invokeRemoteRpc(
    link: ActivePeerLink,
    method: EdgeRpcMethod,
    params: Readonly<Record<string, unknown>>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (link.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Peer "${link.remoteNodeId ?? 'unknown'}" is not connected`))
    }
    const requestId = randomUUID()
    const limit = timeoutMs ?? this.options.rpcTimeoutMs ?? 15_000
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        link.pending.delete(requestId)
        reject(new Error(`RPC ${method} to peer "${link.remoteNodeId ?? 'unknown'}" timed out after ${limit}ms`))
      }, limit)
      timer.unref()
      link.pending.set(requestId, { resolve, reject, timer })
      this.sendFrame(link.ws, {
        type: 'rpc/request',
        requestId,
        method,
        params,
      })
    })
  }

  private async handleIncomingRpc(ws: WebSocket, req: PeerRpcRequestFrame): Promise<void> {
    const local = this.hub.getLocalNode()
    if (local === undefined) {
      this.sendFrame(ws, { type: 'rpc/response', requestId: req.requestId, ok: false, error: 'Local node unavailable' })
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
      } else {
        const targetPath = typeof req.params.path === 'string' ? req.params.path : ''
        const maxBytes = typeof req.params.maxBytes === 'number' ? req.params.maxBytes : undefined
        result = await executeReadFile({
          nodeId: local.id,
          nodeName: local.name,
          path: targetPath,
          allowedRoots: local.allowedRoots ?? [],
          ...(maxBytes === undefined ? {} : { maxBytes }),
        })
      }
      this.sendFrame(ws, { type: 'rpc/response', requestId: req.requestId, ok: true, result })
    } catch (err: unknown) {
      this.sendFrame(ws, {
        type: 'rpc/response',
        requestId: req.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private broadcastFrame(frame: PeerFrame): void {
    for (const link of this.links) {
      if (link.remoteNodeId !== undefined && link.ws.readyState === WebSocket.OPEN) {
        this.sendFrame(link.ws, frame)
      }
    }
  }

  private sendFrame(ws: WebSocket, frame: PeerFrame): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
    }
  }

  private teardownLink(link: ActivePeerLink): void {
    if (link.heartbeatTimer !== undefined) {
      clearInterval(link.heartbeatTimer)
      link.heartbeatTimer = undefined
    }
    for (const [, entry] of link.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Peer connection closed'))
    }
    link.pending.clear()
    link.disposeRpc?.()
    link.disposeRpc = undefined
    link.disposeNode?.()
    link.disposeNode = undefined
  }
}
