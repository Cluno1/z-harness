/**
 * Model-facing tools exposing {@link EdgeHubService} node discovery and greedy routing.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { EdgeHubService } from './service.ts'
import type { EdgeChannelKind, EdgePlatform } from './types.ts'

/**
 * Create the `edge_list_nodes` read-only discovery tool.
 * @param hub - hub service owning node registrations.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createListNodesTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_list_nodes',
    description: 'List registered Win/Mac/Linux nodes, their online status, capabilities, and logged-in channels.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      onlineOnly: {
        type: 'boolean',
        description: 'When true, omit offline nodes whose heartbeat has expired.',
      },
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            name: { type: 'string', required: true },
            platform: { type: 'string', required: true },
            online: { type: 'boolean', required: true },
            isLocal: { type: 'boolean', required: true },
            capabilities: { type: 'array', items: { type: 'string' }, required: true },
          },
        },
      },
      render: (_args, nodes) => [{
        type: 'text',
        text: nodes.length === 0
          ? 'No edge nodes registered.'
          : nodes.map(n => `- ${n.name} (${n.id}, ${n.platform}, ${n.online ? 'online' : 'offline'}${n.isLocal ? ', local' : ''}): [${n.capabilities.join(', ')}]`).join('\n'),
      }],
    },
    execute: args => Promise.resolve(
      hub.listNodes(args.onlineOnly === undefined ? undefined : { onlineOnly: args.onlineOnly }).map(n => ({
        id: n.id,
        name: n.name,
        platform: n.platform,
        online: n.online,
        isLocal: n.isLocal,
        capabilities: [...n.capabilities],
      })),
    ),
  })
}

/**
 * Create the `edge_select_network_route` greedy network egress tool.
 * @param hub - hub service owning node metrics and routing.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createSelectNetworkRouteTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_select_network_route',
    description: 'Greedily select the lowest-latency online Win/Mac/Linux node to reach a network target.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'Target host, URL, or logical service name.',
      },
      preferredPlatform: {
        type: 'string',
        enum: ['mac', 'win', 'linux'],
        description: 'Optional OS preference.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          selectedNodeId: { type: 'string' },
          selectedNodeName: { type: 'string' },
          effectiveRttMs: { type: 'number' },
          fallbackCount: { type: 'number', required: true },
          reason: { type: 'string' },
        },
      },
      render: (_args, decision) => [{
        type: 'text',
        text: decision.selectedNodeId !== undefined
          ? `Route for ${decision.target}: ${decision.selectedNodeName} (${decision.selectedNodeId}, rtt=${decision.effectiveRttMs}ms, fallbacks=${decision.fallbackCount})`
          : `No route for ${decision.target}: ${decision.reason ?? 'unavailable'}`,
      }],
    },
    execute: (args) => {
      const preferredPlatform: EdgePlatform | undefined =
        args.preferredPlatform === 'mac' || args.preferredPlatform === 'win' || args.preferredPlatform === 'linux'
          ? args.preferredPlatform
          : undefined
      const decision = hub.selectNetworkRoute(
        preferredPlatform === undefined ? { target: args.target } : { target: args.target, preferredPlatform },
      )
      return Promise.resolve({
        target: decision.target,
        fallbackCount: decision.fallbacks.length,
        ...(decision.selected === undefined ? {} : {
          selectedNodeId: decision.selected.nodeId,
          selectedNodeName: decision.selected.nodeName,
          effectiveRttMs: decision.selected.effectiveRttMs,
        }),
        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      })
    },
  })
}

/**
 * Create the `edge_select_message_route` policy-weighted greedy messaging route tool.
 * @param hub - hub service owning contacts and node channel readiness.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createSelectMessageRouteTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_select_message_route',
    description: 'Select the best online node and logged-in channel to message a contact, with risk and confirmation metadata.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      contact: {
        type: 'string',
        required: true,
        description: 'Contact name or identifier registered in the hub.',
      },
      preferredChannel: {
        type: 'string',
        enum: ['email', 'qq', 'lark', 'webhook'],
        description: 'Optional channel family filter.',
      },
      urgency: {
        type: 'string',
        enum: ['instant', 'formal'],
        description: 'Optional urgency bias (instant prefers IM; formal prefers email).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          contact: { type: 'string', required: true },
          selectedNodeId: { type: 'string' },
          channelKind: { type: 'string' },
          address: { type: 'string' },
          requiresConfirmation: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
      render: (_args, decision) => [{
        type: 'text',
        text: decision.selectedNodeId !== undefined
          ? `Message route for ${decision.contact}: node=${decision.selectedNodeId}, channel=${decision.channelKind} (${decision.address}), confirm=${decision.requiresConfirmation}`
          : `No message route for ${decision.contact}: ${decision.reason ?? 'unavailable'}`,
      }],
    },
    execute: (args) => {
      const preferredChannel: EdgeChannelKind | undefined =
        args.preferredChannel === 'email' || args.preferredChannel === 'qq' || args.preferredChannel === 'lark' || args.preferredChannel === 'webhook'
          ? args.preferredChannel
          : undefined
      const urgency = args.urgency === 'instant' || args.urgency === 'formal' ? args.urgency : undefined
      const decision = hub.selectMessageRoute({
        contact: args.contact,
        ...(preferredChannel === undefined ? {} : { preferredChannel }),
        ...(urgency === undefined ? {} : { urgency }),
      })
      return Promise.resolve({
        contact: decision.contact,
        ...(decision.selected === undefined ? {} : {
          selectedNodeId: decision.selected.nodeId,
          channelKind: decision.selected.channelKind,
          address: decision.selected.address,
          requiresConfirmation: decision.selected.requiresConfirmation,
        }),
        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
      })
    },
  })
}
