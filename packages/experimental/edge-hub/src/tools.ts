/**
 * Model-facing tools exposing {@link EdgeHubService} node discovery, egress discovery/probing/fetching,
 * and greedy network/message routing to the LLM brain layer.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { EdgeHubService } from './service.ts'
import { edgeEgressId, type EdgeChannelKind, type EdgePlatform } from './types.ts'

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
            allowedRoots: { type: 'array', items: { type: 'string' }, required: true },
          },
        },
      },
      render: (_args, nodes) => [{
        type: 'text',
        text: nodes.length === 0
          ? 'No edge nodes registered.'
          : nodes.map((n) => {
            const roots = n.allowedRoots.length === 0 ? '' : `, allowedRoots=[${n.allowedRoots.join(', ')}]`
            return `- ${n.name} (${n.id}, ${n.platform}, ${n.online ? 'online' : 'offline'}${n.isLocal ? ', local' : ''}): [${n.capabilities.join(', ')}]${roots}`
          }).join('\n'),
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
        allowedRoots: [...(n.allowedRoots ?? [])],
      })),
    ),
  })
}

/**
 * Create the `edge_list_egresses` tool so the brain can inspect all auto-discovered local/remote egresses
 * (direct, env proxy, system proxy, local proxy ports, TUN) and the user's current egress policy.
 * @param hub - hub service owning egress discovery and policy.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createListEgressesTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_list_egresses',
    description: 'List all auto-discovered network egresses (direct, proxies, TUN) and whether the user pinned an egress or delegated choice to the brain (auto).',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      refresh: {
        type: 'boolean',
        description: 'When true, re-scan local interfaces and proxy ports before returning.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          policyMode: { type: 'string', required: true },
          pinnedEgressId: { type: 'string' },
          nextTurnOverride: { type: 'string' },
          egresses: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                source: { type: 'string', required: true },
                proxyUrl: { type: 'string' },
                lastRttMs: { type: 'number' },
                reachable: { type: 'boolean' },
                note: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, out) => {
        const header = out.nextTurnOverride !== undefined
          ? `Egress policy: one-shot user override -> ${out.nextTurnOverride}`
          : out.policyMode === 'pinned'
            ? `Egress policy: user pinned -> ${out.pinnedEgressId}`
            : 'Egress policy: auto (brain decides)'
        const lines = out.egresses.map((e) => {
          const rtt = e.lastRttMs === undefined ? '' : `, rtt=${e.lastRttMs}ms`
          const reach = e.reachable === undefined ? '' : `, reachable=${e.reachable}`
          const note = e.note === undefined ? '' : ` — ${e.note}`
          return `- ${e.id} [${e.kind}/${e.source}]: ${e.name}${rtt}${reach}${note}`
        })
        return [{ type: 'text', text: [header, ...lines].join('\n') }]
      },
    },
    execute: async (args) => {
      const egresses = args.refresh ? await hub.refreshLocalEgresses() : hub.listEgresses()
      const policy = hub.getEgressPolicy()
      const nextTurnOverride = hub.getNextTurnEgressOverride()
      return {
        policyMode: policy.mode,
        ...(policy.mode === 'pinned' ? { pinnedEgressId: policy.egressId } : {}),
        ...(nextTurnOverride === undefined ? {} : { nextTurnOverride }),
        egresses: egresses.map(e => ({
          id: e.id,
          name: e.name,
          kind: e.kind,
          source: e.source,
          ...(e.proxyUrl === undefined ? {} : { proxyUrl: e.proxyUrl }),
          ...(e.lastRttMs === undefined ? {} : { lastRttMs: e.lastRttMs }),
          ...(e.reachable === undefined ? {} : { reachable: e.reachable }),
          ...(e.note === undefined ? {} : { note: e.note }),
        })),
      }
    },
  })
}

/**
 * Create the `edge_probe_egresses` tool to measure live RTT and reachability across all egresses.
 * @param hub - hub service owning egress probers.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createProbeEgressesTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_probe_egresses',
    description: 'Probe real reachability and latency (RTT) to a target HTTP/HTTPS URL across all discovered egresses.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'Target HTTP/HTTPS URL to probe (e.g. https://www.google.com or https://www.baidu.com).',
      },
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            egressId: { type: 'string', required: true },
            reachable: { type: 'boolean', required: true },
            statusCode: { type: 'number' },
            rttMs: { type: 'number' },
            error: { type: 'string' },
          },
        },
      },
      render: (args, results) => [{
        type: 'text',
        text: [`Probe results for ${args.url}:`, ...results.map(r =>
          r.reachable
            ? `- ${r.egressId}: OK (HTTP ${r.statusCode}, ${r.rttMs}ms)`
            : `- ${r.egressId}: FAIL (${r.error ?? 'unreachable'})`,
        )].join('\n'),
      }],
    },
    execute: async (args) => {
      const results = await hub.probeEgresses(args.url)
      return results.map(r => ({
        egressId: r.egressId,
        reachable: r.reachable,
        ...(r.statusCode === undefined ? {} : { statusCode: r.statusCode }),
        ...(r.rttMs === undefined ? {} : { rttMs: r.rttMs }),
        ...(r.error === undefined ? {} : { error: r.error }),
      }))
    },
  })
}

/**
 * Create the `edge_fetch` tool allowing the brain to fetch a URL through a chosen or auto-selected egress
 * while strictly respecting any user egress pin or one-shot override.
 * @param hub - hub service owning egress execution.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createFetchViaEgressTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_fetch',
    description: 'Fetch an HTTP/HTTPS URL through the network egress layer. Omit egressId to use greedy auto-selection, or pass an egressId when policy is auto. Always honors user egress overrides.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'Target HTTP/HTTPS URL to fetch.',
      },
      egressId: {
        type: 'string',
        description: 'Optional egress id chosen by the brain (ignored if the user pinned an egress).',
      },
      method: {
        type: 'string',
        enum: ['GET', 'HEAD'],
        description: 'HTTP method (defaults to GET).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          ok: { type: 'boolean', required: true },
          usedEgressId: { type: 'string' },
          decidedBy: { type: 'string', required: true },
          statusCode: { type: 'number' },
          rttMs: { type: 'number' },
          bodyPreview: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, res) => [{
        type: 'text',
        text: res.ok
          ? `Fetched ${res.url} via ${res.usedEgressId} (decidedBy=${res.decidedBy}, HTTP ${res.statusCode}, ${res.rttMs}ms)\n${res.bodyPreview ?? ''}`
          : `Failed ${res.url} via ${res.usedEgressId ?? 'none'} (decidedBy=${res.decidedBy}): ${res.error ?? 'error'}`,
      }],
    },
    execute: async (args) => {
      const method = args.method === 'HEAD' || args.method === 'GET' ? args.method : undefined
      const res = await hub.fetch({
        url: args.url,
        ...(args.egressId === undefined ? {} : { egressId: edgeEgressId(args.egressId) }),
        ...(method === undefined ? {} : { method }),
      })
      return {
        url: res.url,
        ok: res.ok,
        decidedBy: res.decidedBy,
        ...(res.usedEgressId === undefined ? {} : { usedEgressId: res.usedEgressId }),
        ...(res.statusCode === undefined ? {} : { statusCode: res.statusCode }),
        ...(res.rttMs === undefined ? {} : { rttMs: res.rttMs }),
        ...(res.bodyPreview === undefined ? {} : { bodyPreview: res.bodyPreview }),
        ...(res.error === undefined ? {} : { error: res.error }),
      }
    },
  })
}

/**
 * Create the `edge_select_network_route` greedy network egress node tool.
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

/**
 * Create the `edge_send_message` tool that routes and sends a message via the registered (mock or real) adapter,
 * pausing with `needs-confirmation` when the chosen channel exceeds the risk threshold.
 * @param hub - hub service owning messaging routes and adapters.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createSendMessageTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_send_message',
    description: 'Route and send a message to a contact using the best online node and channel. High/medium-risk channels return needs-confirmation unless confirmed=true.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      contact: { type: 'string', required: true, description: 'Contact name in the hub.' },
      content: { type: 'string', required: true, description: 'Message text to send.' },
      subject: { type: 'string', description: 'Optional subject line for email.' },
      preferredChannel: { type: 'string', enum: ['email', 'qq', 'lark', 'webhook'], description: 'Optional channel filter.' },
      urgency: { type: 'string', enum: ['instant', 'formal'], description: 'Urgency bias.' },
      confirmed: { type: 'boolean', description: 'Set true only after explicit human confirmation.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', required: true },
          channelKind: { type: 'string' },
          address: { type: 'string' },
          messageId: { type: 'string' },
          mock: { type: 'boolean' },
          reason: { type: 'string' },
        },
      },
      render: (_args, res) => [{
        type: 'text',
        text: res.status === 'sent'
          ? `Sent (${res.mock ? 'mock' : 'live'}) via ${res.channelKind} to ${res.address} (id=${res.messageId})`
          : res.status === 'needs-confirmation'
            ? `Confirmation required before sending via ${res.channelKind} to ${res.address}: ${res.reason ?? ''}`
            : `Message unavailable: ${res.reason ?? 'no route'}`,
      }],
    },
    execute: async (args) => {
      const preferredChannel: EdgeChannelKind | undefined =
        args.preferredChannel === 'email' || args.preferredChannel === 'qq' || args.preferredChannel === 'lark' || args.preferredChannel === 'webhook'
          ? args.preferredChannel
          : undefined
      const urgency = args.urgency === 'instant' || args.urgency === 'formal' ? args.urgency : undefined
      const res = await hub.sendMessage({
        contact: args.contact,
        content: args.content,
        ...(args.subject === undefined ? {} : { subject: args.subject }),
        ...(preferredChannel === undefined ? {} : { preferredChannel }),
        ...(urgency === undefined ? {} : { urgency }),
        ...(args.confirmed === undefined ? {} : { confirmed: args.confirmed }),
      })
      return {
        status: res.status,
        ...(res.route === undefined ? {} : { channelKind: res.route.channelKind, address: res.route.address }),
        ...(res.messageId === undefined ? {} : { messageId: res.messageId }),
        ...(res.mock === undefined ? {} : { mock: res.mock }),
        ...(res.reason === undefined ? {} : { reason: res.reason }),
      }
    },
  })
}

/**
 * Create the `edge_list_dir` tool for listing a whitelisted directory on any local or peer node (`win` / `mac` / `linux`).
 * @param hub - hub service owning local and peer RPC dispatch.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createListDirTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_list_dir',
    description: 'List files and subdirectories inside a whitelisted folder on a target machine (e.g. node="win", "mac", "linux", "local", or a node id). Local filesystem calls need no network proxy (egress="none").',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      node: {
        type: 'string',
        required: true,
        description: 'Target machine environment: "local", "win", "mac", "linux", or a specific node id/name from edge_list_nodes.',
      },
      path: {
        type: 'string',
        required: true,
        description: 'Directory path on the target node (use "." for its first allowed root, or a path inside allowedRoots).',
      },
      egress: {
        type: 'string',
        description: 'Proxy requirement metadata (default "none" for local/LAN peer filesystem reads).',
      },
      maxEntries: {
        type: 'number',
        description: 'Optional maximum number of directory entries to return.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string', required: true },
          nodeName: { type: 'string', required: true },
          resolvedPath: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                sizeBytes: { type: 'number' },
              },
            },
          },
        },
      },
      render: (_args, out) => [{
        type: 'text',
        text: [
          `[${out.nodeName}] ${out.resolvedPath} (${out.entries.length} entries${out.truncated ? ', truncated' : ''}):`,
          ...out.entries.map(e => e.kind === 'directory'
            ? `  [dir]  ${e.name}/`
            : `  [${e.kind}] ${e.name}${e.sizeBytes === undefined ? '' : ` (${e.sizeBytes} B)`}`),
        ].join('\n'),
      }],
    },
    execute: async (args) => {
      const res = await hub.listDir({
        node: args.node,
        path: args.path,
        ...(args.maxEntries === undefined ? {} : { maxEntries: args.maxEntries }),
      })
      return {
        nodeId: res.nodeId,
        nodeName: res.nodeName,
        resolvedPath: res.resolvedPath,
        truncated: res.truncated,
        entries: res.entries.map(e => ({
          name: e.name,
          kind: e.kind,
          ...(e.sizeBytes === undefined ? {} : { sizeBytes: e.sizeBytes }),
        })),
      }
    },
  })
}

/**
 * Create the `edge_read_file` tool for reading a whitelisted UTF-8 text file on any local or peer node (`win` / `mac` / `linux`).
 * @param hub - hub service owning local and peer RPC dispatch.
 * @returns tool definition registered on `ctx.tools`.
 */
export function createReadFileTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_read_file',
    description: 'Read a UTF-8 text file inside a whitelisted folder on a target machine (e.g. node="win", "mac", "linux", "local", or a node id).',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      node: {
        type: 'string',
        required: true,
        description: 'Target machine environment: "local", "win", "mac", "linux", or a specific node id/name.',
      },
      path: {
        type: 'string',
        required: true,
        description: 'File path inside allowedRoots on the target node.',
      },
      egress: {
        type: 'string',
        description: 'Proxy requirement metadata (default "none" for local/LAN peer filesystem reads).',
      },
      maxBytes: {
        type: 'number',
        description: 'Optional maximum bytes to read (defaults to 65536).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          nodeId: { type: 'string', required: true },
          nodeName: { type: 'string', required: true },
          resolvedPath: { type: 'string', required: true },
          content: { type: 'string', required: true },
          totalBytes: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, out) => [{
        type: 'text',
        text: `[${out.nodeName}] ${out.resolvedPath} (${out.totalBytes} B${out.truncated ? ', truncated' : ''}):\n${out.content}`,
      }],
    },
    execute: async (args) => {
      const res = await hub.readFile({
        node: args.node,
        path: args.path,
        ...(args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes }),
      })
      return {
        nodeId: res.nodeId,
        nodeName: res.nodeName,
        resolvedPath: res.resolvedPath,
        content: res.content,
        totalBytes: res.totalBytes,
        truncated: res.truncated,
      }
    },
  })
}

/**
 * Create the unified `edge_vfs_list` tool presenting all online machines and `/sys/*`
 * as a single POSIX virtual directory tree (`/` -> `/<node>/<alias>/...`).
 * @param hub - target {@link EdgeHubService}.
 * @returns model-facing tool definition.
 */
export function createVfsListTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_vfs_list',
    description:
      'List entries in the unified Single-System-Image virtual filesystem (`/` lists online machines and `/sys`, `/<node>` lists mounted roots, `/<node>/<alias>/...` lazily lists files over the network substrate).',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      path: {
        type: 'string',
        description: 'Unified virtual path (e.g. `/`, `/sys`, `/win`, `/win/Desktop`, `/mac/code`). Defaults to `/`.',
      },
      maxEntries: {
        type: 'number',
        description: 'Optional maximum entries to return (default 200).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          vpath: { type: 'string', required: true },
          nodeName: { type: 'string' },
          truncated: { type: 'boolean', required: true },
          entries: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                vpath: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                sizeBytes: { type: 'number' },
              },
            },
          },
        },
      },
      render: (_args, out) => {
        const lines = out.entries.length === 0
          ? [`${out.vpath} (empty)`]
          : [
            `${out.vpath} (${out.entries.length} entries${out.truncated ? ', truncated' : ''}):`,
            ...out.entries.map(e => `  [${e.kind}] ${e.vpath}${e.sizeBytes === undefined ? '' : ` (${e.sizeBytes} B)`}`),
          ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args) => {
      const res = await hub.vfsList(args.path ?? '/', {
        ...(args.maxEntries === undefined ? {} : { maxEntries: args.maxEntries }),
      })
      return {
        vpath: res.vpath,
        ...(res.nodeName === undefined ? {} : { nodeName: res.nodeName }),
        truncated: res.truncated,
        entries: res.entries.map(e => ({
          name: e.name,
          vpath: e.vpath,
          kind: e.kind,
          ...(e.sizeBytes === undefined ? {} : { sizeBytes: e.sizeBytes }),
        })),
      }
    },
  })
}

/**
 * Create the unified `edge_vfs_read` tool for reading files across any online machine
 * or virtual status files (`/sys/nodes`, `/sys/links`, `/sys/brains`).
 * @param hub - target {@link EdgeHubService}.
 * @returns model-facing tool definition.
 */
export function createVfsReadTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_vfs_read',
    description:
      'Read a UTF-8 text file from any online machine via its unified virtual path (e.g. `/win/Desktop/plan.txt`) or read live cluster state from `/sys/nodes`, `/sys/links`, `/sys/brains`.',
    host: 'independent',
    isConcurrencySafe: () => true,
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Unified virtual file path (e.g. `/win/Desktop/note.md` or `/sys/brains`).',
      },
      maxBytes: {
        type: 'number',
        description: 'Optional maximum bytes to read (default 65536).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          vpath: { type: 'string', required: true },
          nodeName: { type: 'string' },
          content: { type: 'string', required: true },
          totalBytes: { type: 'number', required: true },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, out) => [{
        type: 'text',
        text: `${out.vpath} (${out.totalBytes} B${out.truncated ? ', truncated' : ''}):\n${out.content}`,
      }],
    },
    execute: async (args) => {
      const res = await hub.vfsRead(args.path, {
        ...(args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes }),
      })
      return {
        vpath: res.vpath,
        ...(res.nodeName === undefined ? {} : { nodeName: res.nodeName }),
        content: res.content,
        totalBytes: res.totalBytes,
        truncated: res.truncated,
      }
    },
  })
}

/**
 * Create the unified `edge_vfs_exec` tool that executes a command inside a whitelisted virtual
 * working directory on the owning machine, reusing that machine's native `ctx.shell` OS sandbox.
 * @param hub - target {@link EdgeHubService}.
 * @returns model-facing tool definition.
 */
export function createVfsExecTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_vfs_exec',
    description:
      'Execute a shell command inside a mounted virtual working directory (e.g. `/win/Desktop` or `/mac/code`) on the owning machine, confined by that machine\'s native OS sandbox (`ctx.shell`).',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      cwd: {
        type: 'string',
        required: true,
        description: 'Unified virtual working directory inside a mounted root (e.g. `/win/Desktop`).',
      },
      command: {
        type: 'string',
        required: true,
        description: 'Shell command to execute under the target machine\'s sandboxed shell.',
      },
      timeoutMs: {
        type: 'number',
        description: 'Optional command timeout in milliseconds.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          vpath: { type: 'string', required: true },
          nodeName: { type: 'string', required: true },
          exitCode: { type: 'number' },
          timedOut: { type: 'boolean', required: true },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          sandboxMode: { type: 'string' },
          sandboxDenied: { type: 'boolean' },
        },
      },
      render: (_args, out) => {
        const sandboxTag = out.sandboxMode ? ` sandbox=${out.sandboxMode}${out.sandboxDenied ? ' DENIED' : ''}` : ''
        const header = `[${out.nodeName}] ${out.vpath} exit=${out.exitCode ?? 'null'}${out.timedOut ? ' timedOut' : ''}${sandboxTag}`
        const body = [out.stdout, out.stderr ? `stderr:\n${out.stderr}` : ''].filter(Boolean).join('\n')
        return [{ type: 'text', text: body ? `${header}\n${body}` : header }]
      },
    },
    execute: async (args) => {
      const res = await hub.vfsExec({
        cwd: args.cwd,
        command: args.command,
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      })
      return {
        vpath: res.vpath,
        nodeName: res.nodeName,
        ...(res.exitCode === null ? {} : { exitCode: res.exitCode }),
        timedOut: res.timedOut,
        stdout: res.stdout,
        stderr: res.stderr,
        ...(res.sandboxMode === undefined ? {} : { sandboxMode: res.sandboxMode }),
        ...(res.sandboxDenied === undefined ? {} : { sandboxDenied: res.sandboxDenied }),
      }
    },
  })
}

/**
 * Create the unified `edge_vfs_write` tool that writes or appends UTF-8 text to a file
 * inside a mounted virtual root on any online machine, gated by that machine's local ExecutionGateway.
 * @param hub - target {@link EdgeHubService}.
 * @returns model-facing tool definition.
 */
export function createVfsWriteTool(hub: EdgeHubService): ToolDefinition {
  return defineTool({
    name: 'edge_vfs_write',
    description:
      'Write or append UTF-8 text to a file inside a mounted virtual path (e.g. `/win/Desktop/notes.txt`), subject to the target machine\'s local Execution Gateway policy, danger guard, and allowedRoots boundary.',
    host: 'independent',
    isConcurrencySafe: () => false,
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Unified virtual file path inside a mounted root (e.g. `/win/Desktop/output.md`).',
      },
      content: {
        type: 'string',
        required: true,
        description: 'UTF-8 text content to write.',
      },
      append: {
        type: 'boolean',
        description: 'Append to the file instead of overwriting (default false).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          vpath: { type: 'string', required: true },
          nodeName: { type: 'string', required: true },
          bytesWritten: { type: 'number', required: true },
        },
      },
      render: (_args, out) => [{
        type: 'text',
        text: `[${out.nodeName}] wrote ${out.bytesWritten} B -> ${out.vpath}`,
      }],
    },
    execute: async (args) => {
      const res = await hub.vfsWrite({
        path: args.path,
        content: args.content,
        ...(args.append === undefined ? {} : { append: args.append }),
      })
      return {
        vpath: res.vpath,
        nodeName: res.nodeName,
        bytesWritten: res.bytesWritten,
      }
    },
  })
}
