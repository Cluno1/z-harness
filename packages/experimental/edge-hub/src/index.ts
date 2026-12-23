/**
 * Cordis plugin mounting {@link EdgeHubService} (`ctx.edgeHub`), local-machine registration,
 * local network egress auto-discovery, optional mock messaging adapters, model-facing tools,
 * and `/edge`, `/net`, `/mock` commands for CLI and future UI layers.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { DEFAULT_PROXY_SCAN_PORTS } from './egress-discovery.ts'
import { DEFAULT_EXEC_ALLOW_LIST, DEFAULT_EXEC_DENY_LIST } from './execution-gateway.ts'
import { createLocalAgentBrainExecutor } from './local-brain.ts'
import { registerLocalNode } from './local-node.ts'
import { defaultMockLocalChannels, emitMockInboundEvent, registerMockMessaging } from './mock-messaging.ts'
import { EdgePeerMesh } from './peer-mesh.ts'
import { EdgeHubService } from './service.ts'
import {
  createFetchViaEgressTool,
  createListDirTool,
  createListEgressesTool,
  createListNodesTool,
  createProbeEgressesTool,
  createReadFileTool,
  createSelectMessageRouteTool,
  createSelectNetworkRouteTool,
  createSendMessageTool,
  createVfsExecTool,
  createVfsListTool,
  createVfsReadTool,
  createVfsWriteTool,
} from './tools.ts'
import {
  edgeEgressId,
  type EdgeBrainCapability,
  type EdgeBrainModelDescriptor,
  type EdgeChannelKind,
  type EdgeRelayEndpointConfig,
  type EdgeRiskLevel,
  type ExecutionPolicyMode,
} from './types.ts'

export { findMatchingModel, selectBrainRoute } from './brain-router.ts'
export {
  decryptPeerPayload,
  deriveGroupAesKey,
  deriveRelayRoomId,
  encryptPeerPayload,
  type EncryptedEnvelope,
} from './crypto-e2ee.ts'
export { DEFAULT_PROXY_SCAN_PORTS, discoverLocalEgresses, type DiscoverLocalEgressOptions } from './egress-discovery.ts'
export { DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS, executeFetchViaEgress, probeEgress } from './egress-executor.ts'
export {
  DEFAULT_EXEC_ALLOW_LIST,
  DEFAULT_EXEC_DENY_LIST,
  detectDangerousOperation,
  ExecutionGateway,
  resolveApprovalDelegates,
  type ApprovalDelegateCandidate,
} from './execution-gateway.ts'
export {
  DEFAULT_MAX_DIR_ENTRIES,
  DEFAULT_MAX_READ_BYTES,
  executeListDir,
  executeReadFile,
  executeWriteFile,
  resolveAllowedPath,
  resolveAllowedWritePath,
} from './fs-executor.ts'
export { createLocalAgentBrainExecutor } from './local-brain.ts'
export { detectEdgePlatform, registerLocalNode, type LocalNodeOptions } from './local-node.ts'
export {
  defaultMockLocalChannels,
  emitMockInboundEvent,
  MockChannelAdapter,
  registerMockMessaging,
  type MockSentMessage,
} from './mock-messaging.ts'
export {
  DEFAULT_HYSTERESIS_RATIO,
  inferWsLinkSecurity,
  scoreSubstrateLink,
  selectSubstrateLink,
} from './network-router.ts'
export { NetworkSubstrate, type NetworkSubstrateOptions } from './network-substrate.ts'
export { EdgePeerMesh, type EdgePeerMeshOptions } from './peer-mesh.ts'
export {
  EDGE_PEER_PROTOCOL_VERSION,
  parsePeerFrame,
  type PeerFrame,
  type PeerHeartbeatAckFrame,
  type PeerHelloFrame,
  type PeerRouteForwardFrame,
  type PeerRpcStreamFrame,
  type PeerTopologyAnnounceFrame,
  type TopologyPeerEntry,
} from './protocol.ts'
export {
  EdgeRelayServer,
  parseRelayWireFrame,
  type EdgeRelayServerOptions,
  type RelayWireFrame,
} from './relay-server.ts'
export { EdgeHubService, type EdgeHubServiceOptions } from './service.ts'
export {
  createFetchViaEgressTool,
  createListDirTool,
  createListEgressesTool,
  createListNodesTool,
  createProbeEgressesTool,
  createReadFileTool,
  createSelectMessageRouteTool,
  createSelectNetworkRouteTool,
  createSendMessageTool,
  createVfsExecTool,
  createVfsListTool,
  createVfsReadTool,
  createVfsWriteTool,
} from './tools.ts'
export {
  deriveMountRoots,
  diffVfsMaps,
  normalizeVfsPath,
  parseVfsPath,
  ReactiveVfsTree,
  resolveMountTarget,
  VFS_SYS_FILES,
  type ParsedVfsPath,
} from './vfs-tree.ts'
export {
  edgeChannelId,
  edgeEgressId,
  edgeEventId,
  edgeNodeId,
  type BrainRouteCandidate,
  type BrainRouteDecision,
  type BrainRouteRequest,
  type BrainTurnHistoryItem,
  type BrainTurnRequest,
  type BrainTurnResult,
  type ContactChannelEndpoint,
  type ContactRoute,
  type EdgeBrainCapability,
  type EdgeBrainDecisionSource,
  type EdgeBrainExecutor,
  type EdgeBrainModelDescriptor,
  type EdgeBrainOverride,
  type EdgeBrainPolicy,
  type EdgeCapability,
  type EdgeChannelAdapter,
  type EdgeChannelId,
  type EdgeChannelKind,
  type EdgeChannelState,
  type EdgeDirEntry,
  type EdgeEgressDecisionSource,
  type EdgeEgressDescriptor,
  type EdgeEgressId,
  type EdgeEgressKind,
  type EdgeEgressPolicy,
  type EdgeEgressProbeResult,
  type EdgeEgressSource,
  type EdgeEventId,
  type EdgeFetchRequest,
  type EdgeFetchResult,
  type EdgeLinkDescriptor,
  type EdgeLinkSecurity,
  type EdgeLinkTransportKind,
  type EdgeListDirResult,
  type EdgeMountRoot,
  type EdgeNodeDescriptor,
  type EdgeNodeId,
  type EdgeNodeMetrics,
  type EdgeNodeSnapshot,
  type EdgeNodeTransport,
  type EdgePeerRpcCallOptions,
  type EdgePeerRpcInvoker,
  type EdgePlatform,
  type EdgeReadFileResult,
  type EdgeRelayEndpointConfig,
  type EdgeRiskLevel,
  type EdgeRpcMethod,
  type EdgeSendMessageRequest,
  type EdgeSendMessageResult,
  type EdgeTaskProfile,
  type EdgeVfsEntry,
  type EdgeVfsExecRequest,
  type EdgeVfsExecResult,
  type EdgeVfsListResult,
  type EdgeVfsReadResult,
  type EdgeVfsWriteRequest,
  type EdgeVfsWriteResult,
  type EdgeWriteFileResult,
  type ExecutionApprover,
  type ExecutionGateDecision,
  type ExecutionGateRequest,
  type ExecutionGatewayPolicy,
  type ExecutionPolicyMode,
  type InboundEvent,
  type MessageRouteCandidate,
  type MessageRouteDecision,
  type MessageRouteRequest,
  type NetworkLinkCandidate,
  type NetworkLinkDecision,
  type NetworkLinkSelectOptions,
  type NetworkRouteCandidate,
  type NetworkRouteDecision,
  type NetworkRouteRequest,
  type VfsNodeKind,
  type VfsPatchOp,
  type VfsTreeNode,
  type VfsWatchListener,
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
  /** Optional override for the local node display name (empty string uses OS hostname). */
  localNodeName: string
  /** Automatically discover local direct, TUN, env/system proxy, and listening proxy egresses at startup. */
  autoDiscoverEgresses: boolean
  /** Localhost TCP ports scanned during local egress discovery. */
  proxyScanPorts: number[]
  /** Register mock messaging adapters and sample contacts (`alice`, `bob`) for local testing. */
  enableMockMessaging: boolean
  /** Whitelisted local directories exposed to peer `edge_list_dir` / `edge_read_file` calls. */
  allowedRoots: string[]
  /** TCP port for the symmetric peer WebSocket listener (`0` = disabled). */
  peerListenPort: number
  /** Bind address for the peer WebSocket listener. */
  peerListenHost: string
  /** Environment variable holding the shared peer authentication token. */
  peerTokenEnv: string
  /** Outbound peer WebSocket URLs to connect to symmetrically (e.g. `ws://100.64.0.3:3099`). */
  peers: string[]
  /** Zero-trust E2EE blind relay endpoints (e.g. user self-hosted hub priority=100, commercial fallback priority=10). */
  relays: EdgeRelayEndpointConfig[]
  /** Maximum hop count for same-trust-group multi-hop topology forwarding. */
  maxHops: number
  /** Whether this node advertises and serves a local LLM brain over the network substrate. */
  brainEnabled: boolean
  /** Brain selection priority under `auto` mode (higher wins, e.g. JDC=100, Mac=50, Win=40). */
  brainPriority: number
  /** Models or aliases advertised by this node's brain (e.g. `['llm1']` or `[{ id: 'llm2', provider: 'openai', model: 'gpt-4.1' }]`). */
  brainModels: Array<string | EdgeBrainModelDescriptor>
  /** Local Execution Layer Gateway mode (`ask-always` | `allow-list` | `full-allow`). */
  execPolicyMode: ExecutionPolicyMode
  /** Command prefixes permitted automatically under `allow-list` mode. */
  execAllowList: string[]
  /** Command prefixes unconditionally denied by the local execution gateway. */
  execDenyList: string[]
  /** When true, dangerous commands/paths always pause for human confirmation even under `full-allow`. */
  execDangerGuard: boolean
  /** Trusted node names/ids (or `'*'`) allowed to receive delegated approval prompts when no local approver is active. */
  execApprovalAllowNodes: string[]
  /** Node names/ids unconditionally blocked from receiving delegated approval prompts (overrides `execApprovalAllowNodes`). */
  execApprovalDenyNodes: string[]
}

/** Loader configuration schema and defaults. */
export const Config: z<Partial<Config>, Config> = z.object({
  heartbeatTimeoutMs: z.number().min(1000).default(30_000),
  requireConfirmationAtOrAbove: z.union(['low', 'medium', 'high'] as const).default('medium'),
  maxRecentEvents: z.number().min(1).default(100),
  registerLocalNode: z.boolean().default(true),
  localNodeName: z.string().default(''),
  autoDiscoverEgresses: z.boolean().default(true),
  proxyScanPorts: z.array(z.number().min(1).max(65535)).default([...DEFAULT_PROXY_SCAN_PORTS]),
  enableMockMessaging: z.boolean().default(true),
  allowedRoots: z.array(z.string()).default([]),
  peerListenPort: z.number().min(0).max(65535).default(0),
  peerListenHost: z.string().default('0.0.0.0'),
  peerTokenEnv: z.string().default('EDGE_HUB_TOKEN'),
  peers: z.array(z.string()).default([]),
  relays: z.array(
    z.object({
      url: z.string(),
      priority: z.number().default(10),
      label: z.string().required(false),
    }),
  ).default([]),
  maxHops: z.number().min(1).max(6).default(3),
  brainEnabled: z.boolean().default(true),
  brainPriority: z.number().default(50),
  brainModels: z.array(
    z.union([
      z.string(),
      z.object({
        id: z.string(),
        provider: z.string().required(false),
        model: z.string().required(false),
      }),
    ]),
  ).default([]),
  execPolicyMode: z.union(['ask-always', 'allow-list', 'full-allow'] as const).default('allow-list'),
  execAllowList: z.array(z.string()).default([...DEFAULT_EXEC_ALLOW_LIST]),
  execDenyList: z.array(z.string()).default([...DEFAULT_EXEC_DENY_LIST]),
  execDangerGuard: z.boolean().default(true),
  execApprovalAllowNodes: z.array(z.string()).default([]),
  execApprovalDenyNodes: z.array(z.string()).default([]),
})

/**
 * Mount {@link EdgeHubService}, register the local machine node and auto-discovered egresses,
 * optionally attach mock messaging adapters, and register model tools plus `/edge`, `/net`, `/mock` commands.
 * @param ctx - Cordis context owning the service and registrations.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const hub = new EdgeHubService(ctx, {
    heartbeatTimeoutMs: config.heartbeatTimeoutMs,
    requireConfirmationAtOrAbove: config.requireConfirmationAtOrAbove,
    maxRecentEvents: config.maxRecentEvents,
    executionPolicy: {
      mode: config.execPolicyMode,
      allowList: config.execAllowList,
      denyList: config.execDenyList,
      dangerGuard: config.execDangerGuard,
      approvalAllowNodes: config.execApprovalAllowNodes,
      approvalDenyNodes: config.execApprovalDenyNodes,
    },
  })

  const configuredBrainModels: EdgeBrainModelDescriptor[] = config.brainModels
    .map((entry): EdgeBrainModelDescriptor | undefined => {
      if (typeof entry === 'string') {
        const trimmed = entry.trim()
        return trimmed === '' ? undefined : { id: trimmed }
      }
      const trimmed = entry.id.trim()
      if (trimmed === '') return undefined
      return {
        id: trimmed,
        ...(entry.provider === undefined ? {} : { provider: entry.provider }),
        ...(entry.model === undefined ? {} : { model: entry.model }),
      }
    })
    .filter((m): m is EdgeBrainModelDescriptor => m !== undefined)

  const localBrain: EdgeBrainCapability = {
    enabled: config.brainEnabled,
    priority: config.brainPriority,
    models: configuredBrainModels,
  }

  if (config.registerLocalNode) {
    const localOptions = {
      ...(config.localNodeName.trim() === '' ? {} : { name: config.localNodeName }),
      brain: localBrain,
      ...(config.allowedRoots.length === 0 ? {} : { allowedRoots: config.allowedRoots }),
      ...(config.enableMockMessaging ? { channels: defaultMockLocalChannels() } : {}),
    }
    ctx.effect(() => registerLocalNode(hub, localOptions))
  }

  if (config.brainEnabled) {
    ctx.effect(() => hub.registerLocalBrainExecutor(createLocalAgentBrainExecutor(ctx, configuredBrainModels)))
  }

  if (config.enableMockMessaging) {
    ctx.effect(() => registerMockMessaging(hub))
  }

  if (config.autoDiscoverEgresses) {
    await hub.refreshLocalEgresses({ scanPorts: config.proxyScanPorts })
  }

  if (config.peerListenPort > 0 || config.peers.length > 0 || config.relays.length > 0) {
    const token = process.env[config.peerTokenEnv]?.trim() ?? ''
    const mesh = new EdgePeerMesh(hub, {
      token,
      ...(config.peerListenPort > 0 ? { listenPort: config.peerListenPort, listenHost: config.peerListenHost } : {}),
      peers: config.peers,
      relays: config.relays,
      maxHops: config.maxHops,
    })
    await mesh.start()
    ctx.effect(() => () => {
      void mesh.stop()
    })
  }

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => toolCtx.tools.register(createListNodesTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createListEgressesTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createProbeEgressesTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createFetchViaEgressTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createSelectNetworkRouteTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createSelectMessageRouteTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createSendMessageTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createListDirTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createReadFileTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createVfsListTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createVfsReadTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createVfsWriteTool(hub)))
    toolCtx.effect(() => toolCtx.tools.register(createVfsExecTool(hub)))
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

    cmdCtx.effect(() => cmdCtx.commands.register({
      name: 'net',
      description: 'Inspect auto-discovered network egresses, probe RTT, or pin an egress (default: auto brain decision).',
      handler: async (invocation) => {
        const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
        const action = parts[0] ?? 'list'

        if (action === 'list' || action === 'refresh') {
          const egresses = action === 'refresh'
            ? await hub.refreshLocalEgresses({ scanPorts: config.proxyScanPorts })
            : hub.listEgresses()
          const policy = hub.getEgressPolicy()
          const once = hub.getNextTurnEgressOverride()
          const header = once !== undefined
            ? `Mode: one-shot -> ${once} (fallback: ${policy.mode === 'pinned' ? policy.egressId : 'auto'})`
            : policy.mode === 'pinned'
              ? `Mode: pinned -> ${policy.egressId}`
              : 'Mode: auto (brain decides)'
          const lines = egresses.map((e) => {
            const rtt = e.lastRttMs === undefined ? '' : ` rtt=${e.lastRttMs}ms`
            const note = e.note === undefined ? '' : ` (${e.note})`
            return `  ${e.id}  [${e.kind}/${e.source}]  ${e.name}${rtt}${note}`
          })
          return { kind: 'success', text: [header, ...lines].join('\n') }
        }

        if (action === 'use') {
          const target = parts[1]
          if (!target) return { kind: 'error', text: 'Usage: /net use <egressId|auto>' }
          if (target === 'auto') {
            hub.setEgressPolicy({ mode: 'auto' })
            return { kind: 'success', text: 'Egress policy set to auto (brain decides).' }
          }
          try {
            hub.setEgressPolicy({ mode: 'pinned', egressId: edgeEgressId(target) })
            return { kind: 'success', text: `Egress policy pinned to ${target}.` }
          } catch (err: unknown) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        if (action === 'once') {
          const target = parts[1]
          if (!target) return { kind: 'error', text: 'Usage: /net once <egressId|clear>' }
          if (target === 'clear') {
            hub.setNextTurnEgressOverride(undefined)
            return { kind: 'success', text: 'Cleared one-shot egress override.' }
          }
          try {
            hub.setNextTurnEgressOverride(edgeEgressId(target))
            return { kind: 'success', text: `Next network request will force egress ${target}.` }
          } catch (err: unknown) {
            return { kind: 'error', text: err instanceof Error ? err.message : String(err) }
          }
        }

        if (action === 'probe') {
          const url = parts[1] ?? 'https://www.baidu.com'
          const results = await hub.probeEgresses(url)
          const text = [
            `Probe ${url}:`,
            ...results.map(r => r.reachable
              ? `  ${r.egressId}: OK (HTTP ${r.statusCode}, ${r.rttMs}ms)`
              : `  ${r.egressId}: FAIL (${r.error ?? 'unreachable'})`),
          ].join('\n')
          return { kind: 'success', text }
        }

        if (action === 'links') {
          const links = hub.listLinks()
          if (links.length === 0) {
            return { kind: 'success', text: 'No remote substrate links registered.' }
          }
          const lines = links.map((l) => {
            const active = hub.network.getActiveLinkId(l.targetNodeId) === l.linkId ? ' *active' : ''
            const via = l.viaNodeId ? ` via=${l.viaNodeId}` : l.relayUrl ? ` relay=${l.relayUrl}` : ''
            return `  ${l.targetNodeId}  [${l.transport}/${l.security}]  rtt=${l.rttMs}ms hops=${l.hops} prio=${l.priority}${via}${active}`
          })
          return { kind: 'success', text: ['Substrate links:', ...lines].join('\n') }
        }

        return { kind: 'error', text: 'Usage: /net [list|links|refresh|probe <url>|use <egressId|auto>|once <egressId>]' }
      },
    }))

    cmdCtx.effect(() => cmdCtx.commands.register({
      name: 'mock',
      description: 'Inspect mock contacts or simulate an inbound cross-node message event.',
      handler: (invocation) => {
        const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
        const action = parts[0] ?? 'contacts'
        if (action === 'contacts') {
          const contacts = hub.listContacts()
          const text = contacts.length === 0
            ? 'No contacts configured.'
            : contacts.map(c => `${c.contact}: ${c.endpoints.map(e => `${e.kind}=${e.address}(pref=${e.preference})`).join(', ')}`).join('\n')
          return { kind: 'success', text }
        }
        if (action === 'inbound') {
          const rawKind = parts[1] ?? 'email'
          const channelKind: EdgeChannelKind =
            rawKind === 'email' || rawKind === 'qq' || rawKind === 'lark' || rawKind === 'webhook'
              ? rawKind
              : 'email'
          const from = parts[2] ?? 'alice@mock.example'
          const subject = parts.slice(3).join(' ') || 'Mock inbound notification'
          const evt = emitMockInboundEvent(hub, { channelKind, from, subject })
          return { kind: 'success', text: `Emitted mock inbound event ${evt.id}: [${evt.channelKind}] ${evt.from} — ${evt.subject}` }
        }
        return { kind: 'error', text: 'Usage: /mock [contacts | inbound <email|qq|lark|webhook> <from> <subject>]' }
      },
    }))

    cmdCtx.effect(() => cmdCtx.commands.register({
      name: 'brain',
      description: 'Inspect available brain nodes/models, pin a brain node or model, or set a one-shot override.',
      handler: (invocation) => {
        const parts = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
        const action = parts[0] ?? 'list'

        if (action === 'list') {
          const policy = hub.getBrainPolicy()
          const once = hub.getNextTurnBrainOverride()
          const nodes = hub.listNodes().filter(n => n.brain?.enabled)
          const policyText = policy.mode === 'auto'
            ? 'auto (greedy priority + failover)'
            : `pinned (${[policy.node ? `node=${policy.node}` : '', policy.model ? `model=${policy.model}` : ''].filter(Boolean).join(', ')})`
          const header = once !== undefined
            ? `Brain mode: one-shot -> ${[once.node ? `node=${once.node}` : '', once.model ? `model=${once.model}` : ''].filter(Boolean).join(', ')} (fallback: ${policyText})`
            : `Brain mode: ${policyText}`
          const lines = nodes.map((n) => {
            const models = n.brain?.models.map(m => m.id).join(', ') || 'default'
            return `  ${n.name} (${n.platform}, ${n.online ? 'online' : 'offline'}, priority=${n.brain?.priority ?? 0}, rtt=${n.metrics.rttMs}ms) models=[${models}]`
          })
          return { kind: 'success', text: [header, ...(lines.length === 0 ? ['  (no brain nodes online)'] : lines)].join('\n') }
        }

        if (action === 'use') {
          const target = parts[1]
          if (!target) return { kind: 'error', text: 'Usage: /brain use <node|auto>' }
          if (target === 'auto') {
            hub.setBrainPolicy({ mode: 'auto' })
            return { kind: 'success', text: 'Brain policy set to auto (greedy priority + failover).' }
          }
          const prev = hub.getBrainPolicy()
          const model = prev.mode === 'pinned' ? prev.model : undefined
          hub.setBrainPolicy({ mode: 'pinned', node: target, ...(model === undefined ? {} : { model }) })
          return { kind: 'success', text: `Brain node pinned to ${target}.` }
        }

        if (action === 'model') {
          const target = parts[1]
          if (!target) return { kind: 'error', text: 'Usage: /brain model <model|auto>' }
          if (target === 'auto') {
            const prev = hub.getBrainPolicy()
            if (prev.mode === 'pinned' && prev.node !== undefined) {
              hub.setBrainPolicy({ mode: 'pinned', node: prev.node })
            } else {
              hub.setBrainPolicy({ mode: 'auto' })
            }
            return { kind: 'success', text: 'Brain model filter cleared (auto).' }
          }
          const prev = hub.getBrainPolicy()
          const node = prev.mode === 'pinned' ? prev.node : undefined
          hub.setBrainPolicy({ mode: 'pinned', ...(node === undefined ? {} : { node }), model: target })
          return { kind: 'success', text: `Brain model pinned to ${target}.` }
        }

        if (action === 'once') {
          const target = parts[1]
          if (!target) return { kind: 'error', text: 'Usage: /brain once <node|model|clear>' }
          if (target === 'clear') {
            hub.setNextTurnBrainOverride(undefined)
            return { kind: 'success', text: 'Cleared one-shot brain override.' }
          }
          const isNode = hub.resolveTargetNode(target) !== undefined
          hub.setNextTurnBrainOverride(isNode ? { node: target } : { model: target })
          return { kind: 'success', text: `Next turn will force brain ${isNode ? `node=${target}` : `model=${target}`}.` }
        }

        return { kind: 'error', text: 'Usage: /brain [list|use <node|auto>|model <model|auto>|once <node|model|clear>]' }
      },
    }))
  })
}
