/**
 * Port-hosted CLI-like Web UI server for `@deepseek-ai/dsh-edge-cli`.
 *
 * Serves a zero-build dark terminal SPA over HTTP and streams interactive slash commands,
 * distributed brain turns, live VFS/node updates, and Execution Gateway approval prompts
 * over an authenticated WebSocket channel (`/ws`).
 *
 * @module @deepseek-ai/dsh-edge-cli/web-server
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { PassThrough, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { EdgeHubService, ExecutionApprover } from '@deepseek-ai/dsh-edge-hub'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import { createTerminalStyle, renderBannerCard } from './tui.ts'
import { renderWebCliHtml } from './web-ui.ts'

/** Approval request payload passed to Web CLI browser operators. */
export type WebExecutionApprovalRequest = Parameters<ExecutionApprover>[0]

/** Minimal controller interface executed by each authenticated Web CLI session. */
export interface WebCliSessionRunner {
  handleLine(rawLine: string): Promise<'continue' | 'exit'>
}

/** Factory creating a per-connection CLI runner writing plain-text output chunks to `output`. */
export type WebCliRunnerFactory = (output: Writable) => WebCliSessionRunner

/** Configuration options for {@link EdgeWebServer}. */
export interface EdgeWebServerOptions {
  /** Bind address (defaults to `'127.0.0.1'`). Non-loopback binds require `token` or `username`+`password`. */
  readonly host: string
  /** TCP listen port (`0` selects an ephemeral OS port). */
  readonly port: number
  /** Shared secret accepted for `/ws` token authentication. */
  readonly token?: string
  /** Optional login username for `/ws` account+password authentication (must pair with `password`). */
  readonly username?: string
  /** Optional login password for `/ws` account+password authentication (must pair with `username`). */
  readonly password?: string
  /** Optional browser tab title. */
  readonly title?: string
  /** Factory producing a session runner for each authenticated browser client. */
  readonly createRunner: WebCliRunnerFactory
}

/** Live status snapshot pushed to connected Web CLI clients. */
export interface WebCliStatusSnapshot {
  readonly localNode: string
  readonly activeBrain: string
  readonly onlineNodes: number
  readonly totalNodes: number
  readonly gateMode: string
  readonly dangerGuard: boolean
  readonly vfsNodes: readonly {
    readonly name: string
    readonly platform: string
    readonly roots: readonly string[]
  }[]
}

/** Listen address returned by {@link EdgeWebServer.start}. */
export interface EdgeWebListenInfo {
  readonly host: string
  readonly port: number
  readonly url: string
}

interface ClientState {
  readonly socket: WebSocket
  authenticated: boolean
  runner: WebCliSessionRunner | undefined
  queue: Promise<void>
}

interface PendingApproval {
  readonly id: string
  readonly resolve: (approved: boolean) => void
}

/**
 * Determine whether a bind host refers strictly to the local loopback interface.
 * @param host - bind host string.
 * @returns true when the host is loopback (`127.0.0.1`, `localhost`, or `::1`).
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

function decodeRawData(raw: RawData): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
  return Buffer.from(raw).toString('utf8')
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim()
}

function parseRootAlias(rawRoot: string): string {
  const eqIdx = rawRoot.indexOf('=')
  if (eqIdx > 0) return rawRoot.slice(0, eqIdx).trim()
  const cleaned = rawRoot.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? 'root'
}

/**
 * Build a live status snapshot from `hub` for Web CLI header telemetry and VFS sidebar.
 * @param hub - active EdgeHubService instance.
 * @returns serializable status payload.
 */
export function buildWebStatusSnapshot(hub: EdgeHubService): WebCliStatusSnapshot {
  const local = hub.getLocalNode()
  const nodes = hub.listNodes()
  const online = nodes.filter(n => n.online)
  const route = hub.selectBrainRoute()
  const gate = hub.executionGateway.getPolicy()
  const activeBrain = route.selected === undefined
    ? 'none'
    : `${route.selected.nodeName}${route.selected.isLocal ? ' (local)' : ` (${route.selected.rttMs}ms)`}`

  const vfsNodes = online.map(n => ({
    name: n.name,
    platform: n.platform,
    roots: (n.allowedRoots ?? []).map(parseRootAlias),
  }))

  return {
    localNode: local ? `${local.name} (${local.platform})` : 'detached',
    activeBrain,
    onlineNodes: online.length,
    totalNodes: nodes.length,
    gateMode: gate.mode,
    dangerGuard: gate.dangerGuard,
    vfsNodes,
  }
}

/**
 * HTTP + WebSocket server hosting the CLI-like browser presentation layer.
 */
export class EdgeWebServer {
  private readonly ctx: Context
  private readonly hub: EdgeHubService
  private readonly options: EdgeWebServerOptions
  private readonly plainStyle = createTerminalStyle(false)
  private readonly clients = new Set<ClientState>()
  private readonly sessionTokens = new Set<string>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly disposers: (() => void)[] = []
  private httpServer: Server | undefined
  private wss: WebSocketServer | undefined
  private listenInfo: EdgeWebListenInfo | undefined

  constructor(ctx: Context, hub: EdgeHubService, options: EdgeWebServerOptions) {
    this.ctx = ctx
    this.hub = hub
    this.options = options
  }

  /** Return the active listen metadata when started, or undefined when stopped. */
  getListenInfo(): EdgeWebListenInfo | undefined {
    return this.listenInfo
  }

  /** Return the number of currently authenticated Web CLI browser clients. */
  getAuthenticatedClientCount(): number {
    let count = 0
    for (const c of this.clients) {
      if (c.authenticated && c.socket.readyState === WebSocket.OPEN) count++
    }
    return count
  }

  /**
   * Start listening on the configured host and port and subscribe to live hub events.
   * Rejects non-loopback binds when no auth token is configured (fail-closed).
   * @returns resolved host, actual port, and HTTP URL.
   */
  async start(): Promise<EdgeWebListenInfo> {
    if (this.listenInfo !== undefined) return this.listenInfo
    const token = this.options.token?.trim()
    const username = this.options.username?.trim()
    const password = this.options.password
    const hasTokenAuth = Boolean(token && token.length > 0)
    const hasPasswordAuth = Boolean(username && username.length > 0 && password !== undefined && password.length > 0)
    const requireAuth = hasTokenAuth || hasPasswordAuth

    if (!isLoopbackHost(this.options.host) && !requireAuth) {
      throw new Error(
        `Refusing to bind EdgeWebServer on non-loopback host "${this.options.host}" without auth credentials. Set EDGE_WEB_TOKEN / EDGE_HUB_TOKEN or EDGE_WEB_USERNAME + EDGE_WEB_PASSWORD.`,
      )
    }

    const html = renderWebCliHtml({
      title: this.options.title ?? 'z-harness Web CLI',
      requireAuth,
      allowPasswordAuth: hasPasswordAuth,
      allowTokenAuth: hasTokenAuth,
    })

    const server = createServer((req, res) => {
      this.handleHttp(req, res, html)
    })
    const wss = new WebSocketServer({ noServer: true })

    server.on('upgrade', (req, socket, head) => {
      const urlPath = (req.url ?? '/').split('?')[0]
      if (urlPath !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient(ws, req, {
          ...(hasTokenAuth && token !== undefined ? { token } : {}),
          ...(hasPasswordAuth && username !== undefined && password !== undefined ? { username, password } : {}),
        })
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.options.port, this.options.host, () => {
        server.off('error', reject)
        resolve()
      })
    })

    const addr = server.address()
    const actualPort = typeof addr === 'object' && addr !== null ? addr.port : this.options.port
    const urlHost = this.options.host === '0.0.0.0' ? '127.0.0.1' : this.options.host
    this.httpServer = server
    this.wss = wss
    this.listenInfo = {
      host: this.options.host,
      port: actualPort,
      url: `http://${urlHost}:${actualPort}`,
    }

    this.subscribeHubEvents()
    return this.listenInfo
  }

  /**
   * Broadcast an Execution Gateway approval prompt to all authenticated Web CLI clients.
   * Returns `false` immediately (fail-closed) if no authenticated browser client is connected.
   * @param request - approval context from `ExecutionGateway`.
   * @returns true if a browser operator approved once, false otherwise.
   */
  requestApproval(request: WebExecutionApprovalRequest): Promise<boolean> {
    if (this.getAuthenticatedClientCount() === 0) {
      return Promise.resolve(false)
    }
    const id = randomBytes(8).toString('hex')
    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(id, { id, resolve })
      this.broadcast({
        type: 'approval-request',
        id,
        request,
      })
    })
  }

  /**
   * Cancel a pending browser approval prompt (e.g. when resolved first by the local terminal CLI).
   * @param id - approval id, or omit to reject all pending approvals.
   * @param approved - final decision to display to browser clients.
   */
  resolveAllPendingApprovals(approved: boolean): void {
    for (const [id, entry] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id)
      this.broadcast({ type: 'approval-resolved', id, approved })
      entry.resolve(approved)
    }
  }

  /** Stop the HTTP/WebSocket server, reject pending approvals, and release all hub subscriptions. */
  async stop(): Promise<void> {
    for (const dispose of this.disposers.splice(0)) {
      dispose()
    }
    this.resolveAllPendingApprovals(false)
    for (const client of this.clients) {
      client.socket.close(1001, 'Server shutting down')
    }
    this.clients.clear()
    this.sessionTokens.clear()
    const wss = this.wss
    const server = this.httpServer
    this.wss = undefined
    this.httpServer = undefined
    this.listenInfo = undefined
    if (wss !== undefined) {
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve()
        })
      })
    }
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse, html: string): void {
    const urlPath = (req.url ?? '/').split('?')[0]
    if (req.method === 'GET' && (urlPath === '/' || urlPath === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(html)
      return
    }
    if (req.method === 'GET' && urlPath === '/healthz') {
      const status = buildWebStatusSnapshot(this.hub)
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({
        ok: true,
        localNode: status.localNode,
        onlineNodes: status.onlineNodes,
        clients: this.getAuthenticatedClientCount(),
      }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  }

  private attachClient(
    socket: WebSocket,
    req: IncomingMessage,
    authConfig: { readonly token?: string; readonly username?: string; readonly password?: string },
  ): void {
    const state: ClientState = {
      socket,
      authenticated: false,
      runner: undefined,
      queue: Promise.resolve(),
    }
    this.clients.add(state)

    const requireAuth = Boolean(authConfig.token || (authConfig.username && authConfig.password))
    const headerToken = extractBearerToken(req)
    if (!requireAuth) {
      this.activateClient(state, undefined)
    } else if (headerToken !== undefined && authConfig.token !== undefined && safeTokenEqual(headerToken, authConfig.token)) {
      this.activateClient(state, this.issueSessionToken())
    } else {
      this.send(socket, { type: 'auth-required' })
    }

    socket.on('message', (raw) => {
      const text = decodeRawData(raw)
      let msg: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed !== 'object' || parsed === null) return
        msg = parsed as Record<string, unknown>
      } catch {
        return
      }
      this.handleClientMessage(state, msg, authConfig)
    })

    socket.on('close', () => {
      this.clients.delete(state)
      if (this.getAuthenticatedClientCount() === 0 && this.pendingApprovals.size > 0) {
        this.resolveAllPendingApprovals(false)
      }
    })
  }

  private issueSessionToken(): string {
    const token = randomBytes(24).toString('hex')
    this.sessionTokens.add(token)
    if (this.sessionTokens.size > 64) {
      const oldest = this.sessionTokens.values().next().value
      if (oldest !== undefined) this.sessionTokens.delete(oldest)
    }
    return token
  }

  private verifySessionToken(candidate: string): boolean {
    for (const active of this.sessionTokens) {
      if (safeTokenEqual(candidate, active)) return true
    }
    return false
  }

  private activateClient(state: ClientState, sessionToken: string | undefined): void {
    state.authenticated = true
    const output = new Writable({
      write: (chunk, _enc, cb) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        this.send(state.socket, { type: 'output', chunk: text })
        cb()
      },
    })
    state.runner = this.options.createRunner(output)
    this.send(state.socket, {
      type: 'auth-ok',
      ...(sessionToken === undefined ? {} : { sessionToken }),
    })
    this.send(state.socket, { type: 'status', status: buildWebStatusSnapshot(this.hub) })
    this.send(state.socket, { type: 'output', chunk: `${renderBannerCard(this.hub, this.plainStyle)}\n` })
  }

  private handleClientMessage(
    state: ClientState,
    msg: Record<string, unknown>,
    authConfig: { readonly token?: string; readonly username?: string; readonly password?: string },
  ): void {
    const type = msg.type
    if (type === 'auth') {
      const requireAuth = Boolean(authConfig.token || (authConfig.username && authConfig.password))
      if (!requireAuth) {
        if (!state.authenticated) this.activateClient(state, undefined)
        return
      }
      const providedSession = typeof msg.sessionToken === 'string' ? msg.sessionToken.trim() : ''
      if (providedSession !== '' && this.verifySessionToken(providedSession)) {
        if (!state.authenticated) this.activateClient(state, providedSession)
        return
      }
      const providedToken = typeof msg.token === 'string' ? msg.token.trim() : ''
      if (providedToken !== '' && authConfig.token !== undefined && safeTokenEqual(providedToken, authConfig.token)) {
        if (!state.authenticated) this.activateClient(state, this.issueSessionToken())
        return
      }
      const providedUser = typeof msg.username === 'string' ? msg.username.trim() : ''
      const providedPass = typeof msg.password === 'string' ? msg.password : ''
      if (
        authConfig.username !== undefined
        && authConfig.password !== undefined
        && safeTokenEqual(providedUser, authConfig.username)
        && safeTokenEqual(providedPass, authConfig.password)
      ) {
        if (!state.authenticated) this.activateClient(state, this.issueSessionToken())
        return
      }
      this.send(state.socket, { type: 'auth-error', error: 'Invalid credentials.' })
      return
    }

    if (!state.authenticated || state.runner === undefined) {
      this.send(state.socket, { type: 'auth-required' })
      return
    }

    if (type === 'approval-response') {
      const id = typeof msg.id === 'string' ? msg.id : ''
      const approved = msg.approved === true
      const pending = this.pendingApprovals.get(id)
      if (pending !== undefined) {
        this.pendingApprovals.delete(id)
        this.broadcast({ type: 'approval-resolved', id, approved })
        pending.resolve(approved)
      }
      return
    }

    if (type === 'input') {
      const line = typeof msg.line === 'string' ? msg.line : ''
      const runner = state.runner
      state.queue = state.queue
        .then(async () => {
          this.send(state.socket, { type: 'turn-start', line })
          try {
            await runner.handleLine(line)
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)
            this.send(state.socket, { type: 'event', level: 'error', text: `Error: ${message}` })
          } finally {
            this.send(state.socket, { type: 'turn-end' })
            this.send(state.socket, { type: 'status', status: buildWebStatusSnapshot(this.hub) })
          }
        })
        .catch(() => {
          // Keep the per-client serial queue alive after unexpected errors.
        })
    }
  }

  private subscribeHubEvents(): void {
    const disposeInbound = this.ctx.on('edge-hub/inbound-event', (event) => {
      this.broadcast({
        type: 'event',
        level: 'info',
        text: `[inbound/${event.channelKind}] ${event.from}: ${event.subject}`,
      })
    })
    const disposeNode = this.ctx.on('edge-hub/node-changed', (node, action) => {
      if (action === 'updated') return
      const text = action === 'registered'
        ? `+ ${node.name} (${node.platform}) online`
        : `- ${node.name} (${node.platform}) offline`
      this.broadcast({
        type: 'event',
        level: action === 'registered' ? 'info' : 'warn',
        text,
      })
      this.broadcast({ type: 'status', status: buildWebStatusSnapshot(this.hub) })
    })
    const disposeVfs = this.hub.vfs.watch('/', () => {
      this.broadcast({ type: 'status', status: buildWebStatusSnapshot(this.hub) })
    })
    this.disposers.push(disposeInbound, disposeNode, disposeVfs)
  }

  private send(socket: WebSocket, payload: Record<string, unknown>): void {
    if (socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify(payload))
  }

  private broadcast(payload: Record<string, unknown>): void {
    const encoded = JSON.stringify(payload)
    for (const client of this.clients) {
      if (client.authenticated && client.socket.readyState === WebSocket.OPEN) {
        client.socket.send(encoded)
      }
    }
  }
}

/**
 * Create a dummy non-blocking readable stream for headless {@link EdgeCliController} web sessions.
 * @returns paused PassThrough stream.
 */
export function createWebDummyInput(): PassThrough {
  const input = new PassThrough()
  input.pause()
  return input
}
