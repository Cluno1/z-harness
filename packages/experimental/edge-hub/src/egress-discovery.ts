/**
 * Cross-platform (Mac / Win / Linux) local network egress auto-discovery:
 * detects direct physical interfaces, virtual TUN/VPN interfaces, environment proxies,
 * OS system proxies (`scutil --proxy` on macOS), and listening local proxy ports via fast TCP checks.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { probeEgress } from './egress-executor.ts'
import {
  edgeEgressId,
  edgeNodeId,
  type EdgeEgressDescriptor,
  type EdgeEgressKind,
  type EdgeNodeId,
} from './types.ts'

const execFileAsync = promisify(execFile)

/** Default well-known local proxy ports scanned on `127.0.0.1` when auto-discovering egresses. */
export const DEFAULT_PROXY_SCAN_PORTS: readonly number[] = [7890, 7897, 7898, 1080, 1081, 8080, 17897]

/** Options controlling local egress auto-discovery. */
export interface DiscoverLocalEgressOptions {
  /** Owning node id (defaults to `local`). */
  readonly nodeId?: EdgeNodeId
  /** Environment variables to inspect for proxy URLs (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Candidate localhost ports to probe via TCP handshake. Pass `[]` to skip port scanning. */
  readonly scanPorts?: readonly number[]
  /** Per-port TCP handshake timeout in milliseconds (defaults to `150`). */
  readonly portScanTimeoutMs?: number
  /** Whether to verify open scanned ports with a real HTTP proxy probe (defaults to `true`). */
  readonly verifyScannedProxies?: boolean
  /** Target URL used to verify scanned proxy ports (defaults to `https://www.baidu.com`). */
  readonly proxyVerifyUrl?: string
  /** Timeout in milliseconds for verifying each scanned proxy port (defaults to `2500`). */
  readonly proxyVerifyTimeoutMs?: number
  /** Whether to query OS system proxy settings (defaults to `true`). */
  readonly inspectSystemProxy?: boolean
}

/**
 * Automatically discover all network egresses available on the current machine:
 * direct physical interface, active TUN/VPN interfaces, env proxies, system proxies,
 * and listening local proxy ports.
 * @param options - optional overrides for node id, env, and port scan bounds.
 * @returns deduplicated list of discovered egress descriptors.
 */
export async function discoverLocalEgresses(
  options: DiscoverLocalEgressOptions = {},
): Promise<readonly EdgeEgressDescriptor[]> {
  const nodeId = options.nodeId ?? edgeNodeId('local')
  const env = options.env ?? process.env
  const scanPorts = options.scanPorts ?? DEFAULT_PROXY_SCAN_PORTS
  const portTimeoutMs = options.portScanTimeoutMs ?? 150
  const verifyScannedProxies = options.verifyScannedProxies ?? true
  const proxyVerifyUrl = options.proxyVerifyUrl ?? 'https://www.baidu.com'
  const proxyVerifyTimeoutMs = options.proxyVerifyTimeoutMs ?? 2_500
  const inspectSystemProxy = options.inspectSystemProxy ?? true

  const results: EdgeEgressDescriptor[] = []
  const seenProxyUrls = new Set<string>()

  // 1. Physical & TUN interfaces via os.networkInterfaces()
  const { directDesc, tunDescs } = inspectNetworkInterfaces(nodeId)
  results.push(directDesc, ...tunDescs)

  // 2. Environment variable proxies (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY)
  const envVars = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']
  for (const key of envVars) {
    const raw = env[key]?.trim()
    if (!raw) continue
    const normalized = normalizeProxyUrl(raw)
    if (normalized === undefined || seenProxyUrls.has(normalized.url)) continue
    seenProxyUrls.add(normalized.url)
    const portSuffix = normalized.port ? `-${normalized.port}` : ''
    results.push({
      id: edgeEgressId(`${nodeId}:env-${normalized.kind}${portSuffix}`),
      nodeId,
      name: `Env proxy (${key} -> ${normalized.url})`,
      kind: normalized.kind,
      source: 'env',
      proxyUrl: normalized.url,
    })
  }

  // 3. OS system proxy (macOS scutil --proxy)
  if (inspectSystemProxy && process.platform === 'darwin') {
    const sysProxies = await readMacSystemProxies()
    for (const entry of sysProxies) {
      if (seenProxyUrls.has(entry.url)) continue
      seenProxyUrls.add(entry.url)
      results.push({
        id: edgeEgressId(`${nodeId}:sys-${entry.kind}-${entry.port}`),
        nodeId,
        name: `macOS system proxy (${entry.url})`,
        kind: entry.kind,
        source: 'system',
        proxyUrl: entry.url,
      })
    }
  }

  // 4. Fast localhost TCP scan + real HTTP proxy verification (filters out non-proxy services / dead forwards)
  if (scanPorts.length > 0) {
    const candidates = (await Promise.all(
      scanPorts.map(async port => ((await isLocalPortOpen(port, portTimeoutMs)) ? port : undefined)),
    )).filter((port): port is number => port !== undefined)

    const verified = await Promise.all(candidates.map(async (port): Promise<EdgeEgressDescriptor | undefined> => {
      const url = `http://127.0.0.1:${port}`
      if (seenProxyUrls.has(url)) return undefined
      const descriptor: EdgeEgressDescriptor = {
        id: edgeEgressId(`${nodeId}:proxy-${port}`),
        nodeId,
        name: `Local proxy (127.0.0.1:${port})`,
        kind: 'http-proxy',
        source: 'port-scan',
        proxyUrl: url,
      }
      if (!verifyScannedProxies) return descriptor
      const probe = await probeEgress(descriptor, proxyVerifyUrl, proxyVerifyTimeoutMs)
      if (!probe.reachable) return undefined
      return {
        ...descriptor,
        reachable: true,
        lastProbedAt: probe.probedAt,
        ...(probe.rttMs === undefined ? {} : { lastRttMs: probe.rttMs }),
      }
    }))

    for (const egress of verified) {
      if (egress === undefined || egress.proxyUrl === undefined || seenProxyUrls.has(egress.proxyUrl)) continue
      seenProxyUrls.add(egress.proxyUrl)
      results.push(egress)
    }
  }

  return results
}

function inspectNetworkInterfaces(nodeId: EdgeNodeId): {
  readonly directDesc: EdgeEgressDescriptor
  readonly tunDescs: readonly EdgeEgressDescriptor[]
} {
  const ifaces = networkInterfaces()
  let primaryIface: { readonly name: string; readonly address: string } | undefined
  const tunDescs: EdgeEgressDescriptor[] = []

  for (const [ifaceName, addrs] of Object.entries(ifaces)) {
    if (addrs === undefined) continue
    for (const addr of addrs) {
      if (addr.internal || addr.family !== 'IPv4') continue
      const isTun = /^(utun|tun|wg|tailscale|ppp)/i.test(ifaceName) || addr.address.startsWith('198.18.')
      if (isTun) {
        const fakeIpNote = addr.address.startsWith('198.18.')
          ? 'Fake-IP TUN active (system routing may intercept direct traffic)'
          : 'Virtual VPN/tunnel interface'
        tunDescs.push({
          id: edgeEgressId(`${nodeId}:tun-${ifaceName}`),
          nodeId,
          name: `TUN interface (${ifaceName} ${addr.address})`,
          kind: 'tun',
          source: 'local-interface',
          interfaceName: ifaceName,
          address: addr.address,
          note: fakeIpNote,
        })
      } else if (primaryIface === undefined) {
        primaryIface = { name: ifaceName, address: addr.address }
      }
    }
  }

  const hasFakeIpTun = tunDescs.some(d => d.address?.startsWith('198.18.'))
  const directDesc: EdgeEgressDescriptor = {
    id: edgeEgressId(`${nodeId}:direct`),
    nodeId,
    name: primaryIface === undefined ? 'Direct (no proxy)' : `Direct (${primaryIface.name} ${primaryIface.address})`,
    kind: 'direct',
    source: 'local-interface',
    ...(primaryIface === undefined ? {} : { interfaceName: primaryIface.name, address: primaryIface.address }),
    ...(hasFakeIpTun ? { note: 'Bypasses HTTP proxy env, though local Fake-IP TUN may still route at OS layer' } : {}),
  }

  return { directDesc, tunDescs }
}

function normalizeProxyUrl(raw: string): { readonly url: string; readonly kind: EdgeEgressKind; readonly port: string } | undefined {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const parsed = new URL(withScheme)
    const protocol = parsed.protocol.toLowerCase()
    const kind: EdgeEgressKind = protocol.startsWith('socks') ? 'socks-proxy' : 'http-proxy'
    const normalized = `${protocol}//${parsed.host}`
    return { url: normalized, kind, port: parsed.port || (protocol === 'https:' ? '443' : '80') }
  } catch (_err: unknown) {
    // Ignore malformed proxy environment strings rather than failing discovery.
    return undefined
  }
}

async function readMacSystemProxies(): Promise<readonly { readonly url: string; readonly kind: EdgeEgressKind; readonly port: string }[]> {
  try {
    const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 1_500 })
    const entries: { readonly url: string; readonly kind: EdgeEgressKind; readonly port: string }[] = []
    const getVal = (key: string): string | undefined => {
      const match = new RegExp(`\\b${key}\\s*:\\s*(\\S+)`, 'u').exec(stdout)
      return match?.[1]
    }
    if (getVal('HTTPEnable') === '1') {
      const host = getVal('HTTPProxy')
      const port = getVal('HTTPPort')
      if (host && port) entries.push({ url: `http://${host}:${port}`, kind: 'http-proxy', port })
    }
    if (getVal('HTTPSEnable') === '1') {
      const host = getVal('HTTPSProxy')
      const port = getVal('HTTPSPort')
      if (host && port) entries.push({ url: `http://${host}:${port}`, kind: 'http-proxy', port })
    }
    if (getVal('SOCKSEnable') === '1') {
      const host = getVal('SOCKSProxy')
      const port = getVal('SOCKSPort')
      if (host && port) entries.push({ url: `socks5://${host}:${port}`, kind: 'socks-proxy', port })
    }
    return entries
  } catch (_err: unknown) {
    // scutil unavailable or timed out; skip system proxy inspection.
    return []
  }
}

function isLocalPortOpen(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (open: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}
