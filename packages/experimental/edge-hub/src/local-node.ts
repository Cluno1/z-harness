/**
 * Default single-machine node provider: detects the current OS (Mac / Win / Linux)
 * and registers the hub host itself as a local node so single-machine CLI works out of the box.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { hostname } from 'node:os'
import type { EdgeHubService } from './service.ts'
import {
  edgeNodeId,
  type EdgeBrainCapability,
  type EdgeCapability,
  type EdgeChannelState,
  type EdgePlatform,
} from './types.ts'

/** Options for registering the local machine as a node on {@link EdgeHubService}. */
export interface LocalNodeOptions {
  /** Override the local node display name (defaults to OS hostname). */
  readonly name?: string
  /** Override detected platform (useful in tests). */
  readonly platform?: EdgePlatform
  /** Override advertised capabilities (defaults to local execution and direct network). */
  readonly capabilities?: readonly EdgeCapability[]
  /** Optional local brain capability (enabled, priority, advertised models). */
  readonly brain?: EdgeBrainCapability
  /** Whitelisted local directories exposed to peer filesystem read tools. */
  readonly allowedRoots?: readonly string[]
  /** Optional local channels already configured on this machine. */
  readonly channels?: readonly EdgeChannelState[]
}

/**
 * Map Node's `process.platform` string onto the hub's supported desktop/server platforms.
 * @param platform - Node `process.platform` value.
 * @returns `'mac'`, `'win'`, or `'linux'`.
 */
export function detectEdgePlatform(platform: NodeJS.Platform = process.platform): EdgePlatform {
  if (platform === 'darwin') return 'mac'
  if (platform === 'win32') return 'win'
  return 'linux'
}

/**
 * Register the current machine as the default local node in {@link EdgeHubService}.
 * @param hub - target hub service.
 * @param options - optional display name, capabilities, and local channels.
 * @returns disposer that unregisters the local node.
 */
export function registerLocalNode(hub: EdgeHubService, options: LocalNodeOptions = {}): () => void {
  const platform = options.platform ?? detectEdgePlatform()
  const host = options.name?.trim() || hostname() || `local-${platform}`
  const allowedRoots = options.allowedRoots ?? []
  const baseCaps: readonly EdgeCapability[] = options.capabilities ?? ['exec.local', 'exec.shell', 'net.direct']
  const capabilities: EdgeCapability[] = [...baseCaps]
  if (allowedRoots.length > 0 && !capabilities.includes('fs.read')) {
    capabilities.push('fs.read')
  }
  if (options.brain?.enabled && !capabilities.includes('brain.llm')) {
    capabilities.push('brain.llm')
  }
  return hub.registerNode({
    id: edgeNodeId('local'),
    name: host,
    platform,
    isLocal: true,
    capabilities,
    ...(options.brain === undefined ? {} : { brain: options.brain }),
    ...(allowedRoots.length === 0 ? {} : { allowedRoots }),
    channels: options.channels ?? [],
    metrics: { rttMs: 0, load: 0 },
    lastHeartbeatAt: Date.now(),
  })
}
