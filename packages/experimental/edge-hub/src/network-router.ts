/**
 * Unified network substrate link router:
 * 1. Security hard floor (e.g. rejects `public-plaintext` by default);
 * 2. Task-profile weighting (`rpc`/`stream` favor low RTT; `bulk` favors high bandwidth);
 * 3. Hysteresis (only switches away from a healthy active link when the new link is
 *    meaningfully better — default >= 20% score improvement — preventing route flapping).
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type {
  EdgeLinkDescriptor,
  EdgeLinkSecurity,
  EdgeTaskProfile,
  NetworkLinkCandidate,
  NetworkLinkDecision,
  NetworkLinkSelectOptions,
} from './types.ts'

/** Default relative improvement threshold (20%) before switching away from a healthy active link. */
export const DEFAULT_HYSTERESIS_RATIO = 0.2

const SECURITY_RANK: Readonly<Record<EdgeLinkSecurity, number>> = {
  'public-plaintext': 0,
  'lan-local': 1,
  'tailscale-encrypted': 2,
  'tls-wss': 3,
  'e2ee-relay': 4,
}

/**
 * Compute a positive composite quality score for a link under the given task profile (higher is better).
 * @param link - link descriptor with RTT, bandwidth, hops, and administrative priority.
 * @param profile - traffic profile (`rpc`, `stream`, or `bulk`).
 * @returns strictly positive quality score.
 */
export function scoreSubstrateLink(link: EdgeLinkDescriptor, profile: EdgeTaskProfile = 'rpc'): number {
  const safeRtt = Math.max(1, link.rttMs)
  const safeBw = Math.max(1, link.bandwidthMbps)
  const hopFactor = 1 / (1 + Math.max(0, link.hops - 1) * 0.2)
  const priorityBoost = 1 + Math.max(0, link.priority) / 500

  let baseScore: number
  if (profile === 'bulk') {
    // Bulk transfers weight bandwidth heavily while still accounting for RTT.
    const bwTerm = Math.min(1000, safeBw) * 2
    const rttTerm = 200 / (1 + safeRtt / 50)
    baseScore = bwTerm + rttTerm
  } else if (profile === 'stream') {
    // Streaming balances low latency with steady throughput.
    const rttTerm = 1000 / (1 + safeRtt / 40)
    const bwTerm = Math.min(500, safeBw) * 0.6
    baseScore = rttTerm + bwTerm
  } else {
    // Small RPC commands strongly prefer lowest RTT.
    const rttTerm = 1200 / (1 + safeRtt / 30)
    const bwTerm = Math.min(200, safeBw) * 0.2
    baseScore = rttTerm + bwTerm
  }

  return Math.round(baseScore * hopFactor * priorityBoost * 100) / 100
}

/**
 * Select the best substrate link among candidates for a target node.
 * Applies security floor filtering, task-profile scoring, and hysteresis stabilization.
 * @param links - candidate links reaching the same target node.
 * @param currentActiveLinkId - currently active link id for hysteresis comparison, if any.
 * @param options - task profile, minimum security floor, and hysteresis ratio.
 * @returns selected link, ordered fallbacks, and whether hysteresis prevented flapping.
 */
export function selectSubstrateLink(
  links: readonly EdgeLinkDescriptor[],
  currentActiveLinkId?: string,
  options: NetworkLinkSelectOptions = {},
): NetworkLinkDecision {
  const profile: EdgeTaskProfile = options.taskProfile ?? 'rpc'
  const minSecurity: EdgeLinkSecurity = options.minSecurity ?? 'lan-local'
  const hysteresisRatio = options.hysteresisRatio ?? DEFAULT_HYSTERESIS_RATIO
  const minRank = SECURITY_RANK[minSecurity]

  const onlineLinks = links.filter(link => link.online)
  if (onlineLinks.length === 0) {
    return {
      fallbacks: [],
      keptByHysteresis: false,
      reason: 'No online substrate link available for target node',
    }
  }

  const secureLinks = onlineLinks.filter(link => SECURITY_RANK[link.security] >= minRank)
  if (secureLinks.length === 0) {
    return {
      fallbacks: [],
      keptByHysteresis: false,
      reason: `All online links failed minimum security requirement "${minSecurity}"`,
    }
  }

  const ranked: NetworkLinkCandidate[] = secureLinks
    .map(link => ({ link, score: scoreSubstrateLink(link, profile) }))
    .sort((a, b) => b.score - a.score || a.link.linkId.localeCompare(b.link.linkId))

  const best = ranked[0]
  if (best === undefined) {
    return { fallbacks: [], keptByHysteresis: false }
  }

  if (currentActiveLinkId !== undefined && best.link.linkId !== currentActiveLinkId) {
    const activeCandidate = ranked.find(c => c.link.linkId === currentActiveLinkId)
    if (activeCandidate !== undefined) {
      const improvement = (best.score - activeCandidate.score) / Math.max(1, activeCandidate.score)
      if (improvement < hysteresisRatio) {
        const rest = ranked.filter(c => c.link.linkId !== activeCandidate.link.linkId)
        return {
          selected: activeCandidate,
          fallbacks: rest,
          keptByHysteresis: true,
        }
      }
    }
  }

  return {
    selected: best,
    fallbacks: ranked.slice(1),
    keptByHysteresis: false,
  }
}

/**
 * Infer link security level from a WebSocket URL when not explicitly overridden.
 * @param url - target WebSocket URL.
 * @returns inferred {@link EdgeLinkSecurity}.
 */
export function inferWsLinkSecurity(url: string): EdgeLinkSecurity {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (_err: unknown) {
    // Unparseable URL is conservatively treated as public plaintext.
    return 'public-plaintext'
  }
  if (parsed.protocol === 'wss:') return 'tls-wss'
  const host = parsed.hostname.toLowerCase()
  if (
    host === '127.0.0.1'
    || host === 'localhost'
    || host === '::1'
    || host.startsWith('10.')
    || host.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || host.endsWith('.local')
  ) {
    return 'lan-local'
  }
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) {
    return 'tailscale-encrypted'
  }
  return 'public-plaintext'
}
