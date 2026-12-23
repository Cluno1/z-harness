/**
 * Pure brain routing engine over the network substrate's live node pool.
 *
 * Selects the optimal online brain node using strict precedence:
 * 1. `user-once` (one-shot node/model override for the next turn);
 * 2. `user-pinned` (persistent user pin to a node and/or model);
 * 3. `model-match` (explicit model requested, e.g. `llm2` -> Win);
 * 4. `greedy-auto` (highest advertised brain priority, e.g. JDC=100, automatically
 *    falling back to local Mac=50 or other online nodes when primary disconnects).
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type {
  BrainRouteCandidate,
  BrainRouteDecision,
  BrainRouteRequest,
  EdgeBrainDecisionSource,
  EdgeBrainModelDescriptor,
  EdgeBrainOverride,
  EdgeBrainPolicy,
  EdgeNodeSnapshot,
} from './types.ts'

const PRIORITY_WEIGHT = 1000
const LOAD_PENALTY = 100

/**
 * Resolve the best online brain candidate and ordered fallbacks across local and remote nodes.
 * @param nodes - current node snapshots from the hub.
 * @param request - per-turn routing hints (optional node or model).
 * @param policy - persistent user brain policy (`auto` or `pinned`).
 * @param nextTurnOverride - optional one-shot override applied to this turn only.
 * @returns brain route decision with ranked fallbacks and decision provenance.
 */
export function selectBrainRoute(
  nodes: readonly EdgeNodeSnapshot[],
  request: BrainRouteRequest,
  policy: EdgeBrainPolicy,
  nextTurnOverride?: EdgeBrainOverride,
): BrainRouteDecision {
  const { nodeFilter, modelFilter, decidedBy } = resolveEffectiveConstraints(request, policy, nextTurnOverride)

  const onlineBrains = nodes.filter(
    (node): node is EdgeNodeSnapshot & { readonly brain: NonNullable<EdgeNodeSnapshot['brain']> } =>
      node.online && node.brain?.enabled === true,
  )
  if (onlineBrains.length === 0) {
    return {
      fallbacks: [],
      decidedBy,
      reason: 'No online node currently has an enabled brain',
    }
  }

  let eligible = onlineBrains
  if (nodeFilter !== undefined) {
    eligible = eligible.filter(node => matchesNodeSelector(node, nodeFilter))
    if (eligible.length === 0) {
      return {
        fallbacks: [],
        decidedBy,
        reason: `No online brain node matches selector "${nodeFilter}"`,
      }
    }
  }

  if (modelFilter !== undefined) {
    eligible = eligible.filter(node => findMatchingModel(node.brain?.models ?? [], modelFilter) !== undefined)
    if (eligible.length === 0) {
      return {
        fallbacks: [],
        decidedBy,
        reason: `No online brain node provides model "${modelFilter}"`,
      }
    }
  }

  const ranked: BrainRouteCandidate[] = eligible.map((node) => {
    const brain = node.brain
    const matchedModel = modelFilter === undefined
      ? brain.models[0]?.id
      : findMatchingModel(brain.models, modelFilter)?.id
    const score = brain.priority * PRIORITY_WEIGHT - node.metrics.rttMs - node.metrics.load * LOAD_PENALTY
    return {
      nodeId: node.id,
      nodeName: node.name,
      platform: node.platform,
      isLocal: node.isLocal,
      priority: brain.priority,
      ...(matchedModel === undefined ? {} : { model: matchedModel }),
      rttMs: node.metrics.rttMs,
      load: node.metrics.load,
      score,
    }
  }).sort((a, b) => b.score - a.score || a.nodeName.localeCompare(b.nodeName))

  const [selected, ...fallbacks] = ranked
  return selected === undefined
    ? { fallbacks, decidedBy }
    : { selected, fallbacks, decidedBy }
}

/**
 * Find a matching model descriptor by id or concrete model name (case-insensitive).
 * @param models - advertised model descriptors on a node.
 * @param query - requested model id or alias.
 * @returns matching descriptor, or undefined if not advertised.
 */
export function findMatchingModel(
  models: readonly EdgeBrainModelDescriptor[],
  query: string,
): EdgeBrainModelDescriptor | undefined {
  const key = query.trim().toLowerCase()
  if (key === '') return undefined
  return models.find(m => m.id.toLowerCase() === key)
    ?? models.find(m => m.model?.toLowerCase() === key)
}

function resolveEffectiveConstraints(
  request: BrainRouteRequest,
  policy: EdgeBrainPolicy,
  nextTurnOverride?: EdgeBrainOverride,
): {
  readonly nodeFilter?: string
  readonly modelFilter?: string
  readonly decidedBy: EdgeBrainDecisionSource
} {
  if (nextTurnOverride !== undefined && (nextTurnOverride.node !== undefined || nextTurnOverride.model !== undefined)) {
    return {
      ...(nextTurnOverride.node === undefined ? {} : { nodeFilter: nextTurnOverride.node }),
      ...(nextTurnOverride.model === undefined ? {} : { modelFilter: nextTurnOverride.model }),
      decidedBy: 'user-once',
    }
  }

  if (policy.mode === 'pinned' && (policy.node !== undefined || policy.model !== undefined)) {
    return {
      ...(policy.node === undefined ? {} : { nodeFilter: policy.node }),
      ...(policy.model === undefined ? {} : { modelFilter: policy.model }),
      decidedBy: 'user-pinned',
    }
  }

  if (request.preferredNode !== undefined || request.model !== undefined) {
    return {
      ...(request.preferredNode === undefined ? {} : { nodeFilter: request.preferredNode }),
      ...(request.model === undefined ? {} : { modelFilter: request.model }),
      decidedBy: 'model-match',
    }
  }

  return { decidedBy: 'greedy-auto' }
}

function matchesNodeSelector(node: EdgeNodeSnapshot, selector: string): boolean {
  const key = selector.trim().toLowerCase()
  if (key === '' || key === 'local') return node.isLocal
  return node.id.toLowerCase() === key
    || node.name.toLowerCase() === key
    || node.platform === key
}
