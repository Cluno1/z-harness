/**
 * Cordis plugin mounting {@link EdgeHubService} (`ctx.edgeHub`), optional local-machine registration,
 * model-facing discovery/routing tools, and the `/edge` command for CLI and future UI layers.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { registerLocalNode } from './local-node.ts'
import { EdgeHubService } from './service.ts'
import { createListNodesTool, createSelectMessageRouteTool, createSelectNetworkRouteTool } from './tools.ts'
import type { EdgeRiskLevel } from './types.ts'

export { detectEdgePlatform, registerLocalNode, type LocalNodeOptions } from './local-node.ts'
export { EdgeHubService, type EdgeHubServiceOptions } from './service.ts'
export { createListNodesTool, createSelectMessageRouteTool, createSelectNetworkRouteTool } from './tools.ts'
export {
  edgeChannelId,
  edgeEventId,
  edgeNodeId,
  type ContactChannelEndpoint,
  type ContactRoute,
  type EdgeCapability,
  type EdgeChannelId,
  type EdgeChannelKind,
  type EdgeChannelState,
  type EdgeEventId,
  type EdgeNodeDescriptor,
  type EdgeNodeId,
  type EdgeNodeMetrics,
  type EdgeNodeSnapshot,
  type EdgeNodeTransport,
  type EdgePlatform,
  type EdgeRiskLevel,
  type InboundEvent,
  type MessageRouteCandidate,
  type MessageRouteDecision,
  type MessageRouteRequest,
  type NetworkRouteCandidate,
  type NetworkRouteDecision,
  type NetworkRouteRequest,
} from './types.ts'

/** Cordis plugin name. */
export const name = 'edge-hub'

/** Configuration for the single-hub edge orchestration plugin. */
export interface Config {
  /** Heartbeat age limit in milliseconds before a remote node is considered offline. */
  heartbeatTimeoutMs: number
  /** Lowest channel risk level requiring human confirmation before sending. */
  requireConfirmationAtOrAbove: EdgeRiskLevel
  /** Maximum number of recent inbound events retained in memory. */
  maxRecentEvents: number
  /** Automatically register the current Win/Mac/Linux host as the default local node. */
  registerLocalNode: boolean
  /** Optional override for the local node display name. */
  localNodeName?: string
}

/** Loader configuration schema and defaults. */
export const Config: z<Partial<Config>, Config> = z.object({
  heartbeatTimeoutMs: z.number().min(1000).default(30_000),
  requireConfirmationAtOrAbove: z.union(['low', 'medium', 'high'] as const).default('medium'),
  maxRecentEvents: z.number().min(1).default(100),
  registerLocalNode: z.boolean().default(true),
  localNodeName: z.string(),
})

/**
 * Mount {@link EdgeHubService}, register the local machine node when enabled,
 * and attach model tools and the `/edge` command if the profile provides those registries.
 * @param ctx - Cordis context owning the service and registrations.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const hub = new EdgeHubService(ctx, {
    heartbeatTimeoutMs: config.heartbeatTimeoutMs,
    requireConfirmationAtOrAbove: config.requireConfirmationAtOrAbove,
    maxRecentEvents: config.maxRecentEvents,
  })

  if (config.registerLocalNode) {
    const localOptions = config.localNodeName === undefined ? {} : { name: config.localNodeName }
    ctx.effect(() => registerLocalNode(hub, localOptions))
  }

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(createListNodesTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createSelectNetworkRouteTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createSelectMessageRouteTool(hub)))
  })

  ctx.inject(['commands'], (cmdCtx) => {
    cmdCtx.effect(() => cmdCtx.commands.register({
      name: 'edge',
      description: 'Inspect registered Win/Mac/Linux nodes and recent aggregated inbound events.',
      handler: (invocation) => {
        const sub = invocation.rawInput.trim()
        if (sub === '' || sub === 'nodes') {
          const nodes = hub.listNodes()
          const text = nodes.length === 0
            ? 'No edge nodes registered.'
            : nodes.map(n => `${n.name} (${n.id}, ${n.platform}, ${n.online ? 'online' : 'offline'}) [${n.capabilities.join(', ')}]`).join('\n')
          return { kind: 'success', text }
        }
        if (sub === 'events') {
          const events = hub.listRecentEvents(10)
          const text = events.length === 0
            ? 'No inbound events recorded.'
            : events.map(e => `[${e.channelKind}] ${e.from}: ${e.subject}`).join('\n')
          return { kind: 'success', text }
        }
        return { kind: 'error', text: `Unknown /edge subcommand "${sub}". Use "nodes" or "events".` }
      },
    }))
  })
}
