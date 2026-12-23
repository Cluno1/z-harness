import { Context } from '@deepseek-ai/cordis'
import * as edgeHub from '@deepseek-ai/dsh-edge-hub'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, type RawData } from 'ws'
import {
  createWebDummyInput,
  EdgeCliController,
  EdgeWebServer,
} from '../src/index.ts'

async function createHubContext(): Promise<{ readonly ctx: Context; readonly dispose: () => Promise<void> }> {
  const ctx = new Context()
  const fiber = ctx.plugin(edgeHub, {
    localNodeName: 'test-web-node',
    proxyScanPorts: [],
    autoDiscoverEgresses: false,
    enableMockMessaging: false,
    brainEnabled: false,
  })
  await fiber
  return {
    ctx,
    dispose: async () => {
      await fiber.dispose()
    },
  }
}

function createMessageCollector(ws: WebSocket): {
  readonly messages: Record<string, unknown>[]
  waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>
} {
  const messages: Record<string, unknown>[] = []
  const waiters: {
    readonly predicate: (msg: Record<string, unknown>) => boolean
    readonly resolve: (msg: Record<string, unknown>) => void
  }[] = []

  const decodeRaw = (raw: RawData): string => {
    if (typeof raw === 'string') return raw
    if (Buffer.isBuffer(raw)) return raw.toString('utf8')
    if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8')
    return Buffer.from(raw).toString('utf8')
  }

  ws.on('message', (raw) => {
    const parsed = JSON.parse(decodeRaw(raw)) as Record<string, unknown>
    messages.push(parsed)
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]
      if (waiter !== undefined && waiter.predicate(parsed)) {
        waiters.splice(i, 1)
        waiter.resolve(parsed)
      }
    }
  })

  return {
    messages,
    waitFor(predicate, timeoutMs = 5_000) {
      const existing = messages.find(predicate)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const entry = { predicate, resolve }
        waiters.push(entry)
        setTimeout(() => {
          const idx = waiters.indexOf(entry)
          if (idx >= 0) {
            waiters.splice(idx, 1)
            reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`))
          }
        }, timeoutMs)
      })
    },
  }
}

describe('EdgeWebServer', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn()
    }
  })

  it('refuses to bind on non-loopback host without an auth token', async () => {
    const { ctx, dispose } = await createHubContext()
    cleanups.push(dispose)

    const server = new EdgeWebServer(ctx, ctx.edgeHub, {
      host: '0.0.0.0',
      port: 0,
      createRunner: output => new EdgeCliController(ctx, ctx.edgeHub, {
        input: createWebDummyInput(),
        output,
      }),
    })

    await expect(server.start()).rejects.toThrow(/non-loopback host/i)
  })

  it('serves SPA HTML, healthz JSON, enforces WS token auth, and streams slash commands', async () => {
    const { ctx, dispose } = await createHubContext()
    const server = new EdgeWebServer(ctx, ctx.edgeHub, {
      host: '127.0.0.1',
      port: 0,
      token: 'secret-web-token',
      title: 'JDC Web CLI',
      createRunner: output => new EdgeCliController(ctx, ctx.edgeHub, {
        input: createWebDummyInput(),
        output,
      }),
    })
    const info = await server.start()
    cleanups.push(async () => {
      await server.stop()
      await dispose()
    })

    const htmlRes = await fetch(info.url)
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).toContain('JDC Web CLI')
    expect(html).toContain('const REQUIRE_AUTH = true;')

    const healthRes = await fetch(`${info.url}/healthz`)
    expect(healthRes.status).toBe(200)
    const health = (await healthRes.json()) as { ok: boolean; localNode: string; clients: number }
    expect(health.ok).toBe(true)
    expect(health.localNode).toContain('test-web-node')
    expect(health.clients).toBe(0)

    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`)
    cleanups.push(async () => {
      ws.close()
    })
    const collector = createMessageCollector(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        resolve()
      })
      ws.once('error', reject)
    })

    await collector.waitFor(m => m.type === 'auth-required')

    ws.send(JSON.stringify({ type: 'auth', token: 'wrong-token' }))
    await collector.waitFor(m => m.type === 'auth-error')

    ws.send(JSON.stringify({ type: 'auth', token: 'secret-web-token' }))
    await collector.waitFor(m => m.type === 'auth-ok')
    const statusMsg = await collector.waitFor(m => m.type === 'status')
    expect((statusMsg.status as { localNode: string }).localNode).toContain('test-web-node')

    ws.send(JSON.stringify({ type: 'input', line: '/ls /' }))
    await collector.waitFor(m => m.type === 'turn-end')

    const combinedOutput = collector.messages
      .filter(m => m.type === 'output')
      .map(m => (typeof m.chunk === 'string' ? m.chunk : ''))
      .join('')
    expect(combinedOutput).toContain('/sys')
    expect(combinedOutput).toContain('/test-web-node')
  })

  it('fails closed without browser clients and resolves Execution Gateway approvals over WS', async () => {
    const { ctx, dispose } = await createHubContext()
    const server = new EdgeWebServer(ctx, ctx.edgeHub, {
      host: '127.0.0.1',
      port: 0,
      token: 'gate-token',
      createRunner: output => new EdgeCliController(ctx, ctx.edgeHub, {
        input: createWebDummyInput(),
        output,
      }),
    })
    const info = await server.start()
    cleanups.push(async () => {
      await server.stop()
      await dispose()
    })

    // No authenticated clients -> fail-closed false.
    const deniedWithoutClient = await server.requestApproval({
      kind: 'fs.writeFile',
      targetPath: '/tmp/.env',
      originNodeId: 'zld-win',
      dangerous: true,
      dangerRule: 'sensitive-credential-path',
      reason: 'High-risk target',
    })
    expect(deniedWithoutClient).toBe(false)

    // Connect an authenticated browser client via Authorization Bearer header.
    const ws = new WebSocket(`ws://127.0.0.1:${info.port}/ws`, {
      headers: { authorization: 'Bearer gate-token' },
    })
    cleanups.push(async () => {
      ws.close()
    })
    const collector = createMessageCollector(ws)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        resolve()
      })
      ws.once('error', reject)
    })
    await collector.waitFor(m => m.type === 'auth-ok')

    const approvalPromise = server.requestApproval({
      kind: 'shell.exec',
      targetPath: '/tmp',
      command: 'rm -rf /tmp/demo',
      originNodeId: 'mac-mini',
      dangerous: true,
      dangerRule: 'recursive-force-delete',
      reason: 'Recursive delete requires confirmation',
    })

    const reqMsg = await collector.waitFor(m => m.type === 'approval-request')
    const id = String(reqMsg.id)
    ws.send(JSON.stringify({ type: 'approval-response', id, approved: true }))

    await expect(approvalPromise).resolves.toBe(true)
    const resolvedMsg = await collector.waitFor(m => m.type === 'approval-resolved')
    expect(resolvedMsg.approved).toBe(true)
  })

  it('supports username+password login, issues a sessionToken for reconnect, and keeps token fallback', async () => {
    const { ctx, dispose } = await createHubContext()
    const server = new EdgeWebServer(ctx, ctx.edgeHub, {
      host: '127.0.0.1',
      port: 0,
      token: 'fallback-token',
      username: 'alice',
      password: 'PassWord.123',
      createRunner: output => new EdgeCliController(ctx, ctx.edgeHub, {
        input: createWebDummyInput(),
        output,
      }),
    })
    const info = await server.start()
    cleanups.push(async () => {
      await server.stop()
      await dispose()
    })

    const html = await (await fetch(info.url)).text()
    expect(html).toContain('const ALLOW_PASSWORD_AUTH = true;')
    expect(html).toContain('const ALLOW_TOKEN_AUTH = true;')

    const ws1 = new WebSocket(`ws://127.0.0.1:${info.port}/ws`)
    cleanups.push(async () => {
      ws1.close()
    })
    const c1 = createMessageCollector(ws1)
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => {
        resolve()
      })
      ws1.once('error', reject)
    })
    await c1.waitFor(m => m.type === 'auth-required')

    ws1.send(JSON.stringify({ type: 'auth', username: 'alice', password: 'wrong' }))
    await c1.waitFor(m => m.type === 'auth-error')

    ws1.send(JSON.stringify({ type: 'auth', username: 'alice', password: 'PassWord.123' }))
    const okMsg = await c1.waitFor(m => m.type === 'auth-ok')
    const sessionToken = typeof okMsg.sessionToken === 'string' ? okMsg.sessionToken : ''
    expect(sessionToken.length).toBeGreaterThan(16)

    // Reconnect using only the issued sessionToken (never storing plaintext password).
    const ws2 = new WebSocket(`ws://127.0.0.1:${info.port}/ws`)
    cleanups.push(async () => {
      ws2.close()
    })
    const c2 = createMessageCollector(ws2)
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => {
        resolve()
      })
      ws2.once('error', reject)
    })
    await c2.waitFor(m => m.type === 'auth-required')
    ws2.send(JSON.stringify({ type: 'auth', sessionToken }))
    await c2.waitFor(m => m.type === 'auth-ok')
  })
})
