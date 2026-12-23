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

/** Supported symmetric peer RPC methods executed between equal z-harness nodes. */
export type EdgeRpcMethod = 'fs.listDir' | 'fs.readFile'

/** Handler registered on the hub for dispatching an RPC call to a specific remote peer node. */
export type EdgePeerRpcInvoker = (
  method: EdgeRpcMethod,
  params: Readonly<Record<string, unknown>>,
  timeoutMs?: number,
) => Promise<unknown>
