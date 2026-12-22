/**
 * Concrete HTTP/HTTPS egress prober and request executor built on `undici`.
 * Uses a dedicated `Agent` for `direct` (bypassing ambient proxy env) and `ProxyAgent`
 * for explicit HTTP proxy egresses so every request honors the exact chosen egress.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { Agent, ProxyAgent, request as undiciRequest, type Dispatcher } from 'undici'
import type { EdgeEgressDescriptor, EdgeEgressProbeResult } from './types.ts'

/** Default per-probe timeout in milliseconds. */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

/** Default per-fetch timeout in milliseconds. */
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000

/**
 * Probe reachability and round-trip latency to `targetUrl` over one specific egress.
 * @param egress - egress descriptor to test.
 * @param targetUrl - HTTP or HTTPS URL to probe.
 * @param timeoutMs - probe timeout in milliseconds.
 * @returns structured probe result with RTT or error diagnostics.
 */
export async function probeEgress(
  egress: EdgeEgressDescriptor,
  targetUrl: string,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<EdgeEgressProbeResult> {
  const probedAt = Date.now()
  if (egress.kind === 'tun') {
    return {
      egressId: egress.id,
      egressName: egress.name,
      targetUrl,
      reachable: false,
      error: 'TUN interface is an OS-level routing entry, not a direct HTTP proxy dispatcher',
      probedAt,
    }
  }
  if (egress.kind === 'socks-proxy') {
    return {
      egressId: egress.id,
      egressName: egress.name,
      targetUrl,
      reachable: false,
      error: 'SOCKS5 proxy probing is not yet implemented in undici HTTP dispatcher',
      probedAt,
    }
  }

  const dispatcher = createEgressDispatcher(egress, timeoutMs)
  const started = performance.now()
  try {
    const res = await undiciRequest(targetUrl, {
      method: 'HEAD',
      dispatcher,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    })
    await res.body.dump()
    const rttMs = Math.max(1, Math.round(performance.now() - started))
    return {
      egressId: egress.id,
      egressName: egress.name,
      targetUrl,
      reachable: true,
      statusCode: res.statusCode,
      rttMs,
      probedAt: Date.now(),
    }
  } catch (err: unknown) {
    return {
      egressId: egress.id,
      egressName: egress.name,
      targetUrl,
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
      probedAt: Date.now(),
    }
  } finally {
    await dispatcher.close()
  }
}

/**
 * Execute an HTTP/HTTPS request through one specific egress descriptor.
 * @param egress - egress descriptor to route through.
 * @param url - target HTTP/HTTPS URL.
 * @param options - HTTP method, timeout, and max body preview length.
 * @returns status, latency, and truncated text preview.
 */
export async function executeFetchViaEgress(
  egress: EdgeEgressDescriptor,
  url: string,
  options: {
    readonly method?: 'GET' | 'HEAD'
    readonly timeoutMs?: number
    readonly maxBodyChars?: number
  } = {},
): Promise<{
  readonly ok: boolean
  readonly statusCode?: number
  readonly rttMs: number
  readonly bodyPreview?: string
  readonly error?: string
}> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const maxBodyChars = options.maxBodyChars ?? 2_000
  const method = options.method ?? 'GET'

  if (egress.kind === 'tun' || egress.kind === 'socks-proxy') {
    return {
      ok: false,
      rttMs: 0,
      error: `Egress "${egress.id}" (${egress.kind}) does not support HTTP dispatcher fetch directly`,
    }
  }

  const dispatcher = createEgressDispatcher(egress, timeoutMs)
  const started = performance.now()
  try {
    const res = await undiciRequest(url, {
      method,
      dispatcher,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    })
    const rawText = method === 'HEAD' ? '' : await res.body.text()
    const bodyPreview = rawText.length > maxBodyChars ? `${rawText.slice(0, maxBodyChars)}... (truncated)` : rawText
    const rttMs = Math.max(1, Math.round(performance.now() - started))
    return {
      ok: true,
      statusCode: res.statusCode,
      rttMs,
      bodyPreview,
    }
  } catch (err: unknown) {
    const rttMs = Math.max(1, Math.round(performance.now() - started))
    return {
      ok: false,
      rttMs,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    await dispatcher.close()
  }
}

function createEgressDispatcher(egress: EdgeEgressDescriptor, timeoutMs: number): Dispatcher {
  if (egress.kind === 'http-proxy' && egress.proxyUrl !== undefined) {
    return new ProxyAgent({
      uri: egress.proxyUrl,
      connectTimeout: timeoutMs,
    })
  }
  return new Agent({
    connectTimeout: timeoutMs,
  })
}
