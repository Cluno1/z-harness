/**
 * Core layered abstractions for the single-hub multi-node runtime (Win / Mac / Linux).
 *
 * Defines node identity, capability/channel descriptors, greedy network and message routing
 * requests/results, inbound event aggregation, and pluggable transport/adapter interfaces
 * so single-machine CLI and future multi-machine remote providers share one surface.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { brandString, type Branded } from '@deepseek-ai/dsh-brand'

/** Opaque identifier of a registered machine node. */
export type EdgeNodeId = Branded<'EdgeNodeId'>

/** Opaque identifier of a communication channel instance on a node. */
export type EdgeChannelId = Branded<'EdgeChannelId'>

/** Opaque identifier of a normalized cross-node inbound event. */
export type EdgeEventId = Branded<'EdgeEventId'>

/** Opaque identifier of a discovered or configured network egress. */
export type EdgeEgressId = Branded<'EdgeEgressId'>

/**
 * Brand a validated egress identifier string.
 * @param id - non-empty egress identifier.
 * @returns branded egress id.
 */
export function edgeEgressId(id: string): EdgeEgressId {
  return brandString<EdgeEgressId>(id)
}

/**
 * Brand a validated node identifier string.
 * @param id - non-empty node identifier.
 * @returns branded node id.
 */
export function edgeNodeId(id: string): EdgeNodeId {
  return brandString<EdgeNodeId>(id)
}

/**
 * Brand a validated channel identifier string.
 * @param id - non-empty channel identifier.
 * @returns branded channel id.
 */
export function edgeChannelId(id: string): EdgeChannelId {
  return brandString<EdgeChannelId>(id)
}

/**
 * Brand a validated inbound event identifier string.
 * @param id - non-empty event identifier.
 * @returns branded event id.
 */
export function edgeEventId(id: string): EdgeEventId {
  return brandString<EdgeEventId>(id)
}

/** Supported desktop/server operating systems managed by the hub. */
export type EdgePlatform = 'mac' | 'win' | 'linux'

/** Standard capability tags advertised by a node. Custom strings are allowed for domain extensions. */
export type EdgeCapability =
  | 'brain.llm'
  | 'exec.local'
  | 'exec.shell'
  | 'exec.sandbox'
  | 'net.direct'
  | 'net.proxy'
  | 'channel.email'
  | 'channel.qq'
  | 'channel.lark'
  | 'channel.webhook'
  | (string & {})

/** Supported outbound/inbound communication channel families. */
export type EdgeChannelKind = 'email' | 'qq' | 'lark' | 'webhook'

/** Risk tier used to weight message routing and decide whether human confirmation is required. */
export type EdgeRiskLevel = 'low' | 'medium' | 'high'

/** Runtime readiness of one channel on a specific node. */
export interface EdgeChannelState {
  /** Stable identifier of this channel on the node. */
  readonly id: EdgeChannelId
  /** Channel family. */
  readonly kind: EdgeChannelKind
  /** Whether the account/session is currently authenticated and ready to send. */
  readonly loggedIn: boolean
  /** Risk tier for automated sends (e.g. SMTP email is low, desktop IM automation is high). */
  readonly riskLevel: EdgeRiskLevel
  /** Optional account label (e.g. email address or QQ handle). */
  readonly account?: string
}

/** Runtime health metrics reported by a node heartbeat. */
export interface EdgeNodeMetrics {
  /** Observed round-trip latency in milliseconds to the hub or default target. */
  readonly rttMs: number
  /** Normalized node load in `[0, 1]` where lower is less busy. */
  readonly load: number
  /** Optional per-target RTT measurements in milliseconds, keyed by host or target name. */
  readonly targetRttMs?: Readonly<Record<string, number>>
}

/** One LLM model or alias advertised by a node's local brain. */
export interface EdgeBrainModelDescriptor {
  /** Logical model id or alias used for routing (e.g. `llm1`, `llm2`, `deepseek-v4-pro`). */
  readonly id: string
  /** Optional provider name on that node (e.g. `openai`, `anthropic`, `deepseek`). */
  readonly provider?: string
  /** Optional concrete upstream model name when `id` is a user-facing alias. */
  readonly model?: string
}

/** Brain capability metadata advertised by a node over the network substrate. */
export interface EdgeBrainCapability {
  /** Whether this node currently serves LLM brain turns. */
  readonly enabled: boolean
  /** Higher priority wins under `auto` mode when online (e.g. JDC=100, Mac=50, Win=40). */
  readonly priority: number
  /** Models/aliases available on this node's brain. */
  readonly models: readonly EdgeBrainModelDescriptor[]
}

/** Descriptor of one machine registered with the single hub. */
export interface EdgeNodeDescriptor {
  /** Unique node identifier. */
  readonly id: EdgeNodeId
  /** Human-readable display name (e.g. `local-mac`, `win-desktop`, `dev25-linux`). */
  readonly name: string
  /** Operating system family. */
  readonly platform: EdgePlatform
  /** Whether this descriptor represents the hub machine itself. */
  readonly isLocal: boolean
  /** Capabilities currently offered by this node. */
  readonly capabilities: readonly EdgeCapability[]
  /** Optional brain capability advertised by this node (priority and available models). */
  readonly brain?: EdgeBrainCapability
  /** Whitelisted local filesystem directories this node exposes to peer read tools. */
  readonly allowedRoots?: readonly string[]
  /** Communication channels currently hosted on this node. */
  readonly channels: readonly EdgeChannelState[]
  /** Latest latency and load metrics. */
  readonly metrics: EdgeNodeMetrics
  /** Unix epoch timestamp (ms) of the latest heartbeat. */
  readonly lastHeartbeatAt: number
}

/** Live view of a node with computed online status at query time. */
export interface EdgeNodeSnapshot extends EdgeNodeDescriptor {
  /** True when the latest heartbeat is within the hub's configured timeout window. */
  readonly online: boolean
}

/** One reachable endpoint for a contact in the hub's contact routing table. */
export interface ContactChannelEndpoint {
  /** Channel family. */
  readonly kind: EdgeChannelKind
  /** Recipient address or identifier on that channel. */
  readonly address: string
  /** Relative preference weight in `[0, 100]` where higher is preferred. */
  readonly preference: number
}

/** Contact routing entry mapping a recipient name/id to reachable channel endpoints. */
export interface ContactRoute {
  /** Logical contact identifier or name. */
  readonly contact: string
  /** Reachable endpoints ordered or scored by preference. */
  readonly endpoints: readonly ContactChannelEndpoint[]
}

/** Request to greedily select the best network egress node for a target. */
export interface NetworkRouteRequest {
  /** Target host, URL, or logical service name. */
  readonly target: string
  /** Capability required on the egress node (defaults to `net.proxy`, falling back to `net.direct` if requested). */
  readonly requiredCapability?: EdgeCapability
  /** Optional platform filter when the caller needs a specific OS. */
  readonly preferredPlatform?: EdgePlatform
}

/** One ranked candidate in a network route decision. */
export interface NetworkRouteCandidate {
  /** Selected node id. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Node OS platform. */
  readonly platform: EdgePlatform
  /** Effective RTT in milliseconds used for ranking. */
  readonly effectiveRttMs: number
  /** Node load used as secondary tie-breaker. */
  readonly load: number
  /** Combined greedy score (lower is better). */
  readonly score: number
}

/** Result of greedy network egress selection. */
export interface NetworkRouteDecision {
  /** Target that was routed. */
  readonly target: string
  /** Best candidate, or undefined when no online node satisfies the constraints. */
  readonly selected?: NetworkRouteCandidate
  /** Ordered fallback candidates after `selected`. */
  readonly fallbacks: readonly NetworkRouteCandidate[]
  /** Short diagnostic reason when `selected` is undefined. */
  readonly reason?: string
}

/** Request to select the best `(node, channel)` for sending a message to a contact. */
export interface MessageRouteRequest {
  /** Logical contact name/id in the contact table. */
  readonly contact: string
  /** Optional explicit channel filter. */
  readonly preferredChannel?: EdgeChannelKind
  /** Whether the message is formal (biases toward email) or instant (biases toward IM). */
  readonly urgency?: 'instant' | 'formal'
}

/** One ranked candidate for sending a message. */
export interface MessageRouteCandidate {
  /** Node hosting the logged-in channel. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Channel identifier on the node. */
  readonly channelId: EdgeChannelId
  /** Channel family. */
  readonly channelKind: EdgeChannelKind
  /** Recipient address on the channel. */
  readonly address: string
  /** Risk tier of the channel. */
  readonly riskLevel: EdgeRiskLevel
  /** Whether sending through this candidate should ask for human confirmation first. */
  readonly requiresConfirmation: boolean
  /** Policy-weighted greedy score (higher is better). */
  readonly score: number
}

/** Result of policy-weighted greedy message routing. */
export interface MessageRouteDecision {
  /** Target contact. */
  readonly contact: string
  /** Best `(node, channel)` candidate, or undefined when no logged-in route exists. */
  readonly selected?: MessageRouteCandidate
  /** Ordered fallback candidates after `selected`. */
  readonly fallbacks: readonly MessageRouteCandidate[]
  /** Short diagnostic reason when `selected` is undefined. */
  readonly reason?: string
}

/** Normalized inbound event reported by any node (local or remote) to the hub. */
export interface InboundEvent {
  /** Unique event identifier. */
  readonly id: EdgeEventId
  /** Node that observed or received the event. */
  readonly sourceNodeId: EdgeNodeId
  /** Channel or subsystem that produced the event. */
  readonly channelKind: EdgeChannelKind
  /** Sender or origin summary. */
  readonly from: string
  /** Short human-readable title or subject. */
  readonly subject: string
  /** Body text or preview snippet. */
  readonly body: string
  /** Unix epoch timestamp (ms) when the event was received. */
  readonly receivedAt: number
}

/**
 * Pluggable transport abstraction for future multi-machine providers (WS / SSH / Tailscale).
 * Single-machine mode uses the built-in local provider; remote providers implement this interface.
 */
export interface EdgeNodeTransport {
  /** Stable provider name (e.g. `local`, `ws-agent`, `ssh-tunnel`). */
  readonly name: string
  /** Probe a target from a specific node and return observed RTT in milliseconds, or undefined if unreachable. */
  probeTarget?(nodeId: EdgeNodeId, target: string, signal?: AbortSignal): Promise<number | undefined>
}

/** Category of a network egress on a node. */
export type EdgeEgressKind = 'direct' | 'http-proxy' | 'socks-proxy' | 'tun'

/** How an egress was discovered or registered. */
export type EdgeEgressSource = 'local-interface' | 'env' | 'system' | 'port-scan' | 'manual'

/** Descriptor of one concrete network egress (direct, local proxy, system proxy, or TUN interface). */
export interface EdgeEgressDescriptor {
  /** Unique egress identifier (e.g. `local:direct`, `local:proxy-7897`). */
  readonly id: EdgeEgressId
  /** Node that owns this egress. */
  readonly nodeId: EdgeNodeId
  /** Human-readable display label. */
  readonly name: string
  /** Egress transport kind. */
  readonly kind: EdgeEgressKind
  /** Discovery source. */
  readonly source: EdgeEgressSource
  /** Proxy URL when `kind` is `http-proxy` or `socks-proxy`. */
  readonly proxyUrl?: string
  /** OS network interface name when discovered from interfaces (e.g. `en1`, `utun4`). */
  readonly interfaceName?: string
  /** Local IP address of the interface, when known. */
  readonly address?: string
  /** Additional operator/brain hint (e.g. active Fake-IP TUN notice). */
  readonly note?: string
  /** Latest measured RTT in milliseconds, if probed. */
  readonly lastRttMs?: number
  /** Latest reachability result, if probed. */
  readonly reachable?: boolean
  /** Unix epoch timestamp (ms) of the latest probe. */
  readonly lastProbedAt?: number
}

/** User-controlled egress policy: either delegated to the agent brain (`auto`) or pinned to one egress. */
export type EdgeEgressPolicy =
  | { readonly mode: 'auto' }
  | { readonly mode: 'pinned'; readonly egressId: EdgeEgressId }

/** Outcome of probing one egress against a target URL. */
export interface EdgeEgressProbeResult {
  /** Egress that was probed. */
  readonly egressId: EdgeEgressId
  /** Egress display name. */
  readonly egressName: string
  /** Target URL probed. */
  readonly targetUrl: string
  /** Whether the target responded over this egress. */
  readonly reachable: boolean
  /** HTTP status code when reachable. */
  readonly statusCode?: number
  /** Round-trip time in milliseconds when reachable. */
  readonly rttMs?: number
  /** Diagnostic error message when unreachable. */
  readonly error?: string
  /** Unix epoch timestamp (ms) when the probe completed. */
  readonly probedAt: number
}

/** Request to fetch a URL through the hub's network egress layer. */
export interface EdgeFetchRequest {
  /** Target HTTP/HTTPS URL. */
  readonly url: string
  /** HTTP method (defaults to `GET`). */
  readonly method?: 'GET' | 'HEAD'
  /** Optional egress chosen by the brain when user policy is `auto`. */
  readonly egressId?: EdgeEgressId
  /** Maximum response body characters to retain in `bodyPreview`. */
  readonly maxBodyChars?: number
  /** Timeout in milliseconds. */
  readonly timeoutMs?: number
}

/** Who determined the egress used for a fetch call. */
export type EdgeEgressDecisionSource = 'user-once' | 'user-pinned' | 'brain' | 'greedy-auto'

/** Structured outcome of fetching a URL through the hub's network egress layer. */
export interface EdgeFetchResult {
  /** Target URL fetched. */
  readonly url: string
  /** Whether the request succeeded. */
  readonly ok: boolean
  /** Egress id actually used. */
  readonly usedEgressId?: EdgeEgressId
  /** Egress display name actually used. */
  readonly usedEgressName?: string
  /** Whether user override, brain choice, or greedy fallback determined the egress. */
  readonly decidedBy: EdgeEgressDecisionSource
  /** HTTP status code when `ok` is true. */
  readonly statusCode?: number
  /** Round-trip time in milliseconds. */
  readonly rttMs?: number
  /** Truncated UTF-8 text preview of the response body. */
  readonly bodyPreview?: string
  /** Diagnostic error message when `ok` is false. */
  readonly error?: string
  /** Other egress ids attempted before succeeding or failing. */
  readonly fallbacksTried: readonly EdgeEgressId[]
}

/** Black-box messaging channel adapter implemented by mock or real IM/email providers. */
export interface EdgeChannelAdapter {
  /** Channel family served by this adapter. */
  readonly kind: EdgeChannelKind
  /** Deliver one message through the specified node and recipient address. */
  send(request: {
    readonly nodeId: EdgeNodeId
    readonly channelId: EdgeChannelId
    readonly address: string
    readonly content: string
    readonly subject?: string
  }): Promise<{ readonly messageId: string; readonly deliveredAt: number; readonly mock?: boolean }>
}

/** Request to route and optionally send a message to a contact. */
export interface EdgeSendMessageRequest {
  /** Contact identifier in the hub's contact table. */
  readonly contact: string
  /** Message text body. */
  readonly content: string
  /** Optional subject line (used by email channels). */
  readonly subject?: string
  /** Optional explicit channel filter. */
  readonly preferredChannel?: EdgeChannelKind
  /** Urgency bias (`instant` prefers IM, `formal` prefers email). */
  readonly urgency?: 'instant' | 'formal'
  /** Set true only after the user explicitly confirms sending over a confirmation-gated channel. */
  readonly confirmed?: boolean
}

/** Outcome of attempting to route and send a message through the messaging layer. */
export interface EdgeSendMessageResult {
  /** Delivery outcome. */
  readonly status: 'sent' | 'needs-confirmation' | 'unavailable'
  /** Selected route candidate, if any. */
  readonly route?: MessageRouteCandidate
  /** Adapter receipt id when `status === 'sent'`. */
  readonly messageId?: string
  /** Whether the send was handled by a mock adapter. */
  readonly mock?: boolean
  /** Human-readable explanation when confirmation is required or delivery is unavailable. */
  readonly reason?: string
}

/** One filesystem entry returned by `fs.listDir`. */
export interface EdgeDirEntry {
  /** Entry basename. */
  readonly name: string
  /** Entry kind. */
  readonly kind: 'file' | 'directory' | 'other'
  /** File size in bytes when `kind === 'file'`. */
  readonly sizeBytes?: number
}

/** Result of listing a directory on a local or peer node. */
export interface EdgeListDirResult {
  /** Node id that executed the directory listing. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Resolved path on that node. */
  readonly resolvedPath: string
  /** Entries inside the directory, capped by `maxEntries`. */
  readonly entries: readonly EdgeDirEntry[]
  /** True when more entries existed than `maxEntries`. */
  readonly truncated: boolean
}

/** Result of reading a text file on a local or peer node. */
export interface EdgeReadFileResult {
  /** Node id that executed the file read. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Resolved file path on that node. */
  readonly resolvedPath: string
  /** UTF-8 file text content (possibly truncated at `maxBytes`). */
  readonly content: string
  /** Total byte size of the file on disk. */
  readonly totalBytes: number
  /** True when the returned content was truncated to `maxBytes`. */
  readonly truncated: boolean
}

/** Persistent brain routing policy controlled by the user. */
export type EdgeBrainPolicy =
  | { readonly mode: 'auto' }
  | {
    readonly mode: 'pinned'
    /** Optional pinned node selector (id, display name, `'local'`, or platform). */
    readonly node?: string
    /** Optional pinned model id or alias (e.g. `llm2`). */
    readonly model?: string
  }

/** One-shot brain routing override applied only to the next turn. */
export interface EdgeBrainOverride {
  /** Optional target node selector for the next turn. */
  readonly node?: string
  /** Optional target model id or alias for the next turn. */
  readonly model?: string
}

/** Who determined the brain node/model used for a turn. */
export type EdgeBrainDecisionSource = 'user-once' | 'user-pinned' | 'model-match' | 'greedy-auto'

/** One ranked candidate in a brain route decision. */
export interface BrainRouteCandidate {
  /** Selected node id. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Node OS platform. */
  readonly platform: EdgePlatform
  /** Whether this candidate executes locally on the current machine. */
  readonly isLocal: boolean
  /** Advertised brain priority (higher is preferred). */
  readonly priority: number
  /** Resolved model id or alias to run on this node, if any. */
  readonly model?: string
  /** Observed RTT in milliseconds. */
  readonly rttMs: number
  /** Node load in `[0, 1]`. */
  readonly load: number
  /** Combined greedy score (higher is better). */
  readonly score: number
}

/** Request to select the best online brain node for a turn. */
export interface BrainRouteRequest {
  /** Optional explicit node selector (`'local'`, node id, name, or platform). */
  readonly preferredNode?: string
  /** Optional required model id or alias (e.g. `llm2`). */
  readonly model?: string
}

/** Result of brain route selection across local and peer nodes. */
export interface BrainRouteDecision {
  /** Best candidate, or undefined when no online brain satisfies the constraints. */
  readonly selected?: BrainRouteCandidate
  /** Ordered fallback candidates after `selected`. */
  readonly fallbacks: readonly BrainRouteCandidate[]
  /** Which rule produced this decision. */
  readonly decidedBy: EdgeBrainDecisionSource
  /** Short diagnostic reason when `selected` is undefined. */
  readonly reason?: string
}

/** Lightweight conversation history entry carried across brain switches while memory layer is empty. */
export interface BrainTurnHistoryItem {
  /** Turn author role. */
  readonly role: 'user' | 'assistant'
  /** Plain text message content. */
  readonly text: string
}

/** Request submitted by a presentation layer to the brain abstraction layer. */
export interface BrainTurnRequest {
  /** Current user prompt text. */
  readonly prompt: string
  /** Optional required model id or alias (e.g. `llm2`). */
  readonly model?: string
  /** Optional explicit target node selector. */
  readonly preferredNode?: string
  /** Optional recent conversation history to preserve continuity across failover switches. */
  readonly history?: readonly BrainTurnHistoryItem[]
  /** Optional streaming callback invoked as text chunks arrive from local or remote brain. */
  readonly onDelta?: (delta: string) => void
  /** Optional timeout in milliseconds for remote brain execution. */
  readonly timeoutMs?: number
}

/** Structured result returned by the brain abstraction layer. */
export interface BrainTurnResult {
  /** Whether the turn completed successfully. */
  readonly ok: boolean
  /** Final assembled assistant text. */
  readonly text: string
  /** Node id that actually executed the turn. */
  readonly usedNodeId?: EdgeNodeId
  /** Display name of the node that executed the turn. */
  readonly usedNodeName?: string
  /** Model id or alias actually used, if reported. */
  readonly usedModel?: string
  /** Which routing rule selected the brain. */
  readonly decidedBy: EdgeBrainDecisionSource
  /** Total elapsed latency in milliseconds. */
  readonly rttMs: number
  /** Nodes that failed before succeeding or giving up (empty when primary succeeded). */
  readonly failoversTried: readonly string[]
  /** Diagnostic error message when `ok` is false. */
  readonly error?: string
}

/** Local brain execution callback registered on a node (backed by `ctx.agents` or a test double). */
export type EdgeBrainExecutor = (request: {
  readonly prompt: string
  readonly model?: string
  readonly history?: readonly BrainTurnHistoryItem[]
  readonly onDelta?: (delta: string) => void
}) => Promise<{ readonly text: string; readonly model?: string }>

/** Supported symmetric peer RPC methods executed between equal z-harness nodes. */
export type EdgeRpcMethod =
  | 'fs.listDir'
  | 'fs.readFile'
  | 'fs.writeFile'
  | 'brain.runTurn'
  | 'shell.exec'
  | 'gate.requestApproval'

/** Options for invoking a remote peer RPC over the network substrate. */
export interface EdgePeerRpcCallOptions {
  /** Optional timeout in milliseconds. */
  readonly timeoutMs?: number
  /** Optional callback invoked for each streaming chunk emitted by the remote RPC. */
  readonly onStream?: (delta: string) => void
}

/** Handler registered on the hub for dispatching an RPC call to a specific remote peer node. */
export type EdgePeerRpcInvoker = (
  method: EdgeRpcMethod,
  params: Readonly<Record<string, unknown>>,
  options?: number | EdgePeerRpcCallOptions,
) => Promise<unknown>

/** Transport mechanism backing one substrate link to a remote node. */
export type EdgeLinkTransportKind = 'direct-ws' | 'relay-e2ee' | 'indirect-hop'

/** Security level of a substrate link (used as a hard floor in link selection). */
export type EdgeLinkSecurity =
  | 'public-plaintext'
  | 'lan-local'
  | 'tailscale-encrypted'
  | 'tls-wss'
  | 'e2ee-relay'

/** Traffic profile used to weight latency vs bandwidth during link selection. */
export type EdgeTaskProfile = 'rpc' | 'stream' | 'bulk'

/** Descriptor of one concrete substrate link reaching a remote node. */
export interface EdgeLinkDescriptor {
  /** Unique identifier of this link (e.g. `direct:mac-1`, `relay:jdc->win`, `hop:B->C`). */
  readonly linkId: string
  /** Remote node id reachable through this link. */
  readonly targetNodeId: EdgeNodeId
  /** Transport mechanism of this link. */
  readonly transport: EdgeLinkTransportKind
  /** Security level of this link. */
  readonly security: EdgeLinkSecurity
  /** Observed round-trip latency in milliseconds (EWMA-smoothed). */
  readonly rttMs: number
  /** Estimated available bandwidth in Mbps (higher is better for bulk transfers). */
  readonly bandwidthMbps: number
  /** Number of logical hops (1 = direct, 2 = single relay or 1 intermediate peer). */
  readonly hops: number
  /** Administrative priority (higher is preferred, e.g. self-hosted hub relay > commercial relay). */
  readonly priority: number
  /** Whether this link is currently connected and usable. */
  readonly online: boolean
  /** Intermediate peer node id when `transport === 'indirect-hop'`. */
  readonly viaNodeId?: EdgeNodeId
  /** Relay server URL when `transport === 'relay-e2ee'`. */
  readonly relayUrl?: string
}

/** Configuration for one external or self-hosted relay endpoint used by the network substrate. */
export interface EdgeRelayEndpointConfig {
  /** WebSocket URL of the relay server (e.g. `wss://relay.example.com`). */
  readonly url: string
  /** Selection priority (higher wins, e.g. user self-hosted hub=100, commercial fallback=10). */
  readonly priority: number
  /** Optional human-readable label (e.g. `self-hosted-jdc`, `commercial-relay`). */
  readonly label?: string
}

/** Options controlling substrate link selection for one operation. */
export interface NetworkLinkSelectOptions {
  /** Traffic profile determining latency vs bandwidth weights (defaults to `'rpc'`). */
  readonly taskProfile?: EdgeTaskProfile
  /** Minimum acceptable security level (defaults to `'lan-local'`, rejecting `'public-plaintext'`). */
  readonly minSecurity?: EdgeLinkSecurity
  /** Relative score improvement required before switching away from an active healthy link (defaults to `0.2`). */
  readonly hysteresisRatio?: number
}

/** Scored candidate link returned by the network substrate router. */
export interface NetworkLinkCandidate {
  /** Underlying link descriptor. */
  readonly link: EdgeLinkDescriptor
  /** Computed composite quality score (higher is better). */
  readonly score: number
}

/** Result of selecting the optimal substrate link to a remote node. */
export interface NetworkLinkDecision {
  /** Selected link candidate, or undefined when no link meets the security floor. */
  readonly selected?: NetworkLinkCandidate
  /** Remaining eligible candidates ordered by descending score. */
  readonly fallbacks: readonly NetworkLinkCandidate[]
  /** True when hysteresis kept the previously active link despite a small score lead by another link. */
  readonly keptByHysteresis: boolean
  /** Diagnostic reason when `selected` is undefined. */
  readonly reason?: string
}

/** Named or raw whitelisted root directory mounted into the unified virtual filesystem tree. */
export interface EdgeMountRoot {
  /** Short POSIX-safe mount alias (e.g. `Desktop`, `code`). */
  readonly alias: string
  /** Concrete local absolute path on the owning machine. */
  readonly path: string
}

/** Node kind inside the reactive VFS skeleton tree. */
export type VfsNodeKind = 'root' | 'sys' | 'sys-file' | 'machine' | 'mount' | 'directory' | 'file'

/** Lightweight VNode representing one entry in the top-level reactive virtual mount tree. */
export interface VfsTreeNode {
  /** Canonical POSIX virtual path (e.g. `/`, `/sys/brains`, `/zld-win`, `/zld-win/Desktop`). */
  readonly vpath: string
  /** Entry display name. */
  readonly name: string
  /** Semantic kind of this virtual node. */
  readonly kind: VfsNodeKind
  /** Owning node id for machine and mount nodes. */
  readonly nodeId?: EdgeNodeId
  /** Platform for machine nodes. */
  readonly platform?: EdgePlatform
  /** Whether the backing node is online. */
  readonly online?: boolean
  /** Child VNodes when this node is a skeleton container. */
  readonly children?: readonly VfsTreeNode[]
}

/** Minimal incremental diff patch emitted when the reactive VFS mount tree changes. */
export interface VfsPatchOp {
  /** Diff operation kind. */
  readonly type: 'add' | 'remove' | 'update'
  /** Affected canonical virtual path. */
  readonly vpath: string
  /** Updated VNode payload (present for `add` and `update`). */
  readonly node?: VfsTreeNode
}

/** Reactive watcher callback invoked when VFS nodes matching a watched prefix change. */
export type VfsWatchListener = (patches: readonly VfsPatchOp[]) => void

/** One entry returned by unified `vfsList`. */
export interface EdgeVfsEntry {
  /** Entry name. */
  readonly name: string
  /** Canonical virtual path of this entry. */
  readonly vpath: string
  /** Entry kind. */
  readonly kind: VfsNodeKind | 'other'
  /** File size in bytes when `kind === 'file'`. */
  readonly sizeBytes?: number
}

/** Structured result of listing a unified virtual path (`/` | `/sys` | `/<node>/<alias>/...`). */
export interface EdgeVfsListResult {
  /** Canonical virtual path listed. */
  readonly vpath: string
  /** Target node name when resolved to a physical machine. */
  readonly nodeName?: string
  /** Listed entries. */
  readonly entries: readonly EdgeVfsEntry[]
  /** True when physical directory entries were truncated at `maxEntries`. */
  readonly truncated: boolean
}

/** Structured result of reading a file or virtual `/sys/*` state node via unified VFS path. */
export interface EdgeVfsReadResult {
  /** Canonical virtual path read. */
  readonly vpath: string
  /** Target node name when resolved to a physical machine. */
  readonly nodeName?: string
  /** UTF-8 text content. */
  readonly content: string
  /** Total byte size. */
  readonly totalBytes: number
  /** True when truncated to `maxBytes`. */
  readonly truncated: boolean
}

/** Request to execute a sandboxed shell command at a unified virtual working directory. */
export interface EdgeVfsExecRequest {
  /** Virtual working directory (must resolve inside a whitelisted mount on a local or remote node). */
  readonly cwd: string
  /** Shell command to run through the target machine's `ctx.shell` sandboxed executor. */
  readonly command: string
  /** Optional timeout in milliseconds. */
  readonly timeoutMs?: number
}

/** Result of executing a sandboxed shell command over the unified execution layer. */
export interface EdgeVfsExecResult {
  /** Canonical virtual working directory used. */
  readonly vpath: string
  /** Node name that executed the command. */
  readonly nodeName: string
  /** Process exit code, or null when terminated by signal/timeout. */
  readonly exitCode: number | null
  /** True when the command hit its deadline. */
  readonly timedOut: boolean
  /** Captured standard output text. */
  readonly stdout: string
  /** Captured standard error text. */
  readonly stderr: string
  /** Sandbox mode enforced by the target machine's `ctx.shell`, when sandboxed. */
  readonly sandboxMode?: string
  /** True when the target machine's OS sandbox denied a file effect. */
  readonly sandboxDenied?: boolean
}

/** Result of writing a UTF-8 text file on a local or peer node. */
export interface EdgeWriteFileResult {
  /** Node id that executed the write. */
  readonly nodeId: EdgeNodeId
  /** Node display name. */
  readonly nodeName: string
  /** Resolved local path written on that node. */
  readonly resolvedPath: string
  /** Number of UTF-8 bytes written. */
  readonly bytesWritten: number
}

/** Request to write a UTF-8 text file via the unified virtual filesystem. */
export interface EdgeVfsWriteRequest {
  /** Unified virtual file path inside a mounted root (e.g. `/win/Desktop/notes.txt`). */
  readonly path: string
  /** UTF-8 text content to write. */
  readonly content: string
  /** Append instead of overwriting when true. */
  readonly append?: boolean
}

/** Structured result of writing a file through the unified execution layer. */
export interface EdgeVfsWriteResult {
  /** Canonical virtual file path written. */
  readonly vpath: string
  /** Node name that executed the write. */
  readonly nodeName: string
  /** Number of UTF-8 bytes written. */
  readonly bytesWritten: number
}

/** Three-tier per-machine execution gateway policy mode. */
export type ExecutionPolicyMode = 'ask-always' | 'allow-list' | 'full-allow'

/** Per-machine execution gateway configuration. */
export interface ExecutionGatewayPolicy {
  /** Enforcement tier for incoming write and shell execution requests. */
  readonly mode: ExecutionPolicyMode
  /** Command prefixes automatically allowed under `allow-list` mode (e.g. `ls`, `git status`, `rg`). */
  readonly allowList: readonly string[]
  /** Command prefixes unconditionally denied regardless of mode (e.g. `shutdown`, `reboot`). */
  readonly denyList: readonly string[]
  /** When true (default), dangerous commands/paths always pause for human confirmation even under `full-allow`. */
  readonly dangerGuard: boolean
  /** Trusted node names/ids (or `'*'`) allowed to receive delegated approval prompts when no local approver is active. */
  readonly approvalAllowNodes: readonly string[]
  /** Node names/ids unconditionally blocked from receiving delegated approval prompts (overrides `approvalAllowNodes`). */
  readonly approvalDenyNodes: readonly string[]
}

/** Action descriptor evaluated by a machine's local {@link ExecutionGateway}. */
export interface ExecutionGateRequest {
  /** Operation kind. */
  readonly kind: 'fs.writeFile' | 'shell.exec'
  /** Target path (file path for write, or working directory for shell exec). */
  readonly targetPath: string
  /** Shell command text when `kind === 'shell.exec'`. */
  readonly command?: string
  /** Optional originating peer node id or name (`'local'` for local origin). */
  readonly originNodeId?: string
  /** Target machine name where the action will execute (populated for cross-node delegated approval prompts). */
  readonly targetNodeName?: string
}

/** Outcome returned by {@link ExecutionGateway.authorize}. */
export interface ExecutionGateDecision {
  /** Whether the operation is allowed to proceed into the local executor/sandbox. */
  readonly allowed: boolean
  /** Detailed authorization status. */
  readonly status: 'allowed' | 'denied' | 'needs-confirmation'
  /** True when the independent danger guard flagged this operation. */
  readonly dangerous: boolean
  /** Name of the triggered danger rule, if any. */
  readonly dangerRule?: string
  /** Human-readable reason explaining the decision. */
  readonly reason: string
}

/** Local operator approval callback registered on a node (CLI `[y/N]` prompt or Web approval dialog). */
export type ExecutionApprover = (request: ExecutionGateRequest & {
  readonly dangerous: boolean
  readonly dangerRule?: string
  readonly reason: string
}) => Promise<boolean>
