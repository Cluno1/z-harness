/**
 * Interactive CLI presentation layer for `@deepseek-ai/dsh-edge-hub`.
 *
 * Strictly a presentation consumer: drives `ctx.agents` for LLM turns, dispatches
 * slash commands (`/net`, `/edge`, `/mock`, `/help`, `/quit`), and renders real-time
 * `edge-hub/inbound-event` and `edge-hub/node-changed` notifications to the terminal.
 * Future Web (`:3001`) or desktop UIs can mount alongside or replace this plugin
 * without changing `edge-hub` or any underlying layer.
 *
 * @module @deepseek-ai/dsh-edge-cli
 */

import { createInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-commands'
import {
  edgeEgressId,
  emitMockInboundEvent,
  type BrainTurnHistoryItem,
  type EdgeChannelKind,
  type EdgeHubService,
  type ExecutionApprover,
} from '@deepseek-ai/dsh-edge-hub'
import z from '@deepseek-ai/schemastery'
import {
  createTerminalStyle,
  renderApprovalBox,
  renderBannerCard,
  renderBrainFooter,
  renderStatusBar,
  startThinkingSpinner,
  type TerminalStyle,
} from './tui.ts'
import {
  createWebDummyInput,
  EdgeWebServer,
} from './web-server.ts'

export {
  createTerminalStyle,
  renderApprovalBox,
  renderBannerCard,
  renderBrainFooter,
  renderStatusBar,
  startThinkingSpinner,
  type TerminalStyle,
  type ThinkingSpinner,
} from './tui.ts'
export {
  buildWebStatusSnapshot,
  createWebDummyInput,
  EdgeWebServer,
  isLoopbackHost,
  type EdgeWebListenInfo,
  type EdgeWebServerOptions,
  type WebCliRunnerFactory,
  type WebCliSessionRunner,
  type WebCliStatusSnapshot,
  type WebExecutionApprovalRequest,
} from './web-server.ts'
export { renderWebCliHtml, type WebCliHtmlOptions } from './web-ui.ts'

/** Cordis plugin name. */
export const name = 'edge-cli'

/** Required core hub service; `agents` and `agentDefaultModel` are resolved lazily for LLM turns. */
export const inject = ['edgeHub'] as const

/** Configuration for the interactive CLI and optional Web CLI presentation plugin. */
export interface Config {
  /** Prompt string printed before each user input line. */
  prompt: string
  /** Automatically launch the interactive REPL on stdin/stdout when the profile finishes booting. */
  autoStart: boolean
  /** TCP port for the optional CLI-like Web UI (`0` disables the HTTP/WebSocket server). */
  webPort: number
  /** Bind address for the optional Web UI server (defaults to loopback `'127.0.0.1'`). */
  webHost: string
  /** Environment variable holding the Web UI access token (falls back to `EDGE_HUB_TOKEN`). */
  webTokenEnv: string
  /** Environment variable holding the optional Web UI login username. */
  webUsernameEnv: string
  /** Environment variable holding the optional Web UI login password. */
  webPasswordEnv: string
  /** Browser tab title shown by the Web CLI page. */
  webTitle: string
}

/** Loader configuration schema and defaults. */
export const Config: z<Partial<Config>, Config> = z.object({
  prompt: z.string().default('❯ '),
  autoStart: z.boolean().default(true),
  webPort: z.number().default(0),
  webHost: z.string().default('127.0.0.1'),
  webTokenEnv: z.string().default('EDGE_WEB_TOKEN'),
  webUsernameEnv: z.string().default('EDGE_WEB_USERNAME'),
  webPasswordEnv: z.string().default('EDGE_WEB_PASSWORD'),
  webTitle: z.string().default('z-harness Web CLI'),
})

/** Stream pair used by {@link EdgeCliController} for testable terminal I/O. */
export interface EdgeCliIo {
  readonly input: Readable
  readonly output: Writable
}

/**
 * Interactive CLI presentation controller.
 * Processes slash commands directly against `ctx.edgeHub` (even without an LLM API key)
 * and forwards normal conversation lines to the distributed brain abstraction layer (`hub.runBrainTurn`)
 * with live streaming output and transparent failover visibility.
 */
export class EdgeCliController {
  private readonly ctx: Context
  private readonly hub: EdgeHubService
  private readonly io: EdgeCliIo
  private readonly style: TerminalStyle
  private readonly isTty: boolean
  private readonly recentHistory: BrainTurnHistoryItem[] = []
  private readonly maxHistoryItems = 12
  private pendingApprovalResolve: ((approved: boolean) => void) | undefined

  constructor(ctx: Context, hub: EdgeHubService, io: EdgeCliIo) {
    this.ctx = ctx
    this.hub = hub
    this.io = io
    this.isTty = 'isTTY' in io.output && Boolean((io.output as { isTTY?: boolean }).isTTY)
    this.style = createTerminalStyle(this.isTty)
  }

  /**
   * Handle one line entered by the user.
   * @param rawLine - raw line from readline.
   * @returns `'continue'` to keep reading, or `'exit'` to end the session.
   */
  async handleLine(rawLine: string): Promise<'continue' | 'exit'> {
    if (this.pendingApprovalResolve !== undefined) {
      const resolve = this.pendingApprovalResolve
      this.pendingApprovalResolve = undefined
      const normalized = rawLine.trim().toLowerCase()
      const approved = normalized === 'y' || normalized === 'yes'
      this.writeLine(approved ? this.style.green('✓ Approved once.') : this.style.yellow('✗ Rejected.'))
      resolve(approved)
      return 'continue'
    }

    const line = rawLine.trim()
    if (line === '') return 'continue'

    if (line === '/quit' || line === '/exit') {
      this.writeLine('Bye.')
      return 'exit'
    }

    if (line === '/help') {
      this.writeLine(HELP_TEXT)
      return 'continue'
    }

    if (line === '/status') {
      this.writeLine(renderBannerCard(this.hub, this.style))
      return 'continue'
    }

    if (line.startsWith('/net')) {
      return this.handleNetCommand(line.slice(4).trim())
    }

    if (line.startsWith('/brain')) {
      return this.handleBrainCommand(line.slice(6).trim())
    }

    if (line.startsWith('/edge')) {
      this.handleEdgeCommand(line.slice(5).trim())
      return 'continue'
    }

    if (line.startsWith('/mock')) {
      this.handleMockCommand(line.slice(5).trim())
      return 'continue'
    }

    if (line === '/ls' || line.startsWith('/ls ')) {
      await this.handleLsCommand(line.slice(3).trim())
      return 'continue'
    }

    if (line === '/cat' || line.startsWith('/cat ')) {
      await this.handleCatCommand(line.slice(4).trim())
      return 'continue'
    }

    if (line === '/gate' || line.startsWith('/gate ')) {
      this.handleGateCommand(line.slice(5).trim())
      return 'continue'
    }

    await this.runAgentTurn(line)
    return 'continue'
  }

  /**
   * Prompt the local terminal operator for one-time execution approval.
   * @param req - execution approval context from `ExecutionGateway`.
   * @returns true if approved once, false if rejected or cancelled.
   */
  promptApproval(req: Parameters<ExecutionApprover>[0]): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.writeLine(`\n${renderApprovalBox(req, this.style)}`)
      this.pendingApprovalResolve = resolve
      this.io.output.write(this.style.bold('Allow once? [y/N]: '))
    })
  }

  /** Cancel any pending terminal approval prompt (for example, when resolved by Web CLI). */
  cancelPendingApproval(approved: boolean): void {
    if (this.pendingApprovalResolve === undefined) return
    const resolve = this.pendingApprovalResolve
    this.pendingApprovalResolve = undefined
    this.writeLine(approved ? this.style.green('\n[web] Approved once.') : this.style.yellow('\n[web] Rejected.'))
    resolve(approved)
  }

  /**
   * Start the interactive readline loop until `/quit` or EOF.
   * @param prompt - prompt string printed on each line.
   * @param options - optional lifecycle toggles (`registerApprover` defaults to true).
   */
  async runLoop(prompt: string, options?: { readonly registerApprover?: boolean }): Promise<void> {
    const disposeInbound = this.ctx.on('edge-hub/inbound-event', (event) => {
      this.writeLine(`\n${this.style.cyan(`[inbound/${event.channelKind}]`)} ${this.style.bold(event.from)}: ${event.subject}`)
    })
    // Denoise high-frequency heartbeat `updated` events; only surface real join/leave transitions.
    const disposeNode = this.ctx.on('edge-hub/node-changed', (node, action) => {
      if (action === 'updated') return
      const badge = action === 'registered'
        ? this.style.green(`+ ${node.name} (${node.platform}) online`)
        : this.style.yellow(`- ${node.name} (${node.platform}) offline`)
      this.writeLine(`\n${badge}`)
    })
    // Wire interactive terminal approval into the local Execution Layer Gateway unless managed externally.
    const disposeApprover = options?.registerApprover === false
      ? () => {}
      : this.hub.registerExecutionApprover(req => this.promptApproval(req))

    const inputIsTty = 'isTTY' in this.io.input && Boolean((this.io.input as { isTTY?: boolean }).isTTY)
    const rl = createInterface({ input: this.io.input, output: this.io.output, terminal: inputIsTty })
    this.writeLine(renderBannerCard(this.hub, this.style))
    try {
      this.writePrompt(prompt)
      for await (const answer of rl) {
        const next = await this.handleLine(answer)
        if (next === 'exit') break
        if (this.pendingApprovalResolve === undefined) {
          this.writePrompt(prompt)
        }
      }
    } finally {
      if (this.pendingApprovalResolve !== undefined) {
        const resolve = this.pendingApprovalResolve
        this.pendingApprovalResolve = undefined
        resolve(false)
      }
      rl.close()
      disposeApprover()
      disposeInbound()
      disposeNode()
    }
  }

  private writePrompt(prompt: string): void {
    if (this.isTty) {
      this.writeLine('')
      this.writeLine(renderStatusBar(this.hub, this.style))
    }
    this.io.output.write(this.style.cyan(prompt))
  }

  private async handleBrainCommand(argText: string): Promise<'continue' | 'exit'> {
    const parts = argText.split(/\s+/).filter(Boolean)
    const action = parts[0] ?? 'list'

    if (action === 'list') {
      const policy = this.hub.getBrainPolicy()
      const once = this.hub.getNextTurnBrainOverride()
      const policyText = policy.mode === 'auto'
        ? 'auto (greedy priority + failover)'
        : `pinned (${[policy.node ? `node=${policy.node}` : '', policy.model ? `model=${policy.model}` : ''].filter(Boolean).join(', ')})`
      const header = once !== undefined
        ? `Brain mode: one-shot -> ${[once.node ? `node=${once.node}` : '', once.model ? `model=${once.model}` : ''].filter(Boolean).join(', ')} (fallback: ${policyText})`
        : `Brain mode: ${policyText}`
      this.writeLine(header)
      const nodes = this.hub.listNodes().filter(n => n.brain?.enabled)
      if (nodes.length === 0) {
        this.writeLine('  (no brain nodes available)')
        return 'continue'
      }
      for (const n of nodes) {
        const models = n.brain?.models.map(m => m.id).join(', ') || 'default'
        this.writeLine(
          `  ${n.name} (${n.platform}, ${n.online ? 'online' : 'offline'}, priority=${n.brain?.priority ?? 0}, rtt=${n.metrics.rttMs}ms) models=[${models}]`,
        )
      }
      return 'continue'
    }

    if (action === 'use') {
      const target = parts[1]
      if (!target) {
        this.writeLine('Usage: /brain use <node|auto>')
        return 'continue'
      }
      if (target === 'auto') {
        this.hub.setBrainPolicy({ mode: 'auto' })
        this.writeLine('Brain mode set to auto (greedy priority + failover).')
        return 'continue'
      }
      const prev = this.hub.getBrainPolicy()
      const model = prev.mode === 'pinned' ? prev.model : undefined
      this.hub.setBrainPolicy({ mode: 'pinned', node: target, ...(model === undefined ? {} : { model }) })
      this.writeLine(`Brain node pinned to ${target}.`)
      return 'continue'
    }

    if (action === 'model') {
      const target = parts[1]
      if (!target) {
        this.writeLine('Usage: /brain model <model|auto>')
        return 'continue'
      }
      if (target === 'auto') {
        const prev = this.hub.getBrainPolicy()
        if (prev.mode === 'pinned' && prev.node !== undefined) {
          this.hub.setBrainPolicy({ mode: 'pinned', node: prev.node })
        } else {
          this.hub.setBrainPolicy({ mode: 'auto' })
        }
        this.writeLine('Brain model filter cleared (auto).')
        return 'continue'
      }
      const prev = this.hub.getBrainPolicy()
      const node = prev.mode === 'pinned' ? prev.node : undefined
      this.hub.setBrainPolicy({ mode: 'pinned', ...(node === undefined ? {} : { node }), model: target })
      this.writeLine(`Brain model pinned to ${target}.`)
      return 'continue'
    }

    if (action === 'once') {
      const target = parts[1]
      if (!target) {
        this.writeLine('Usage: /brain once <node|model|clear> [prompt]')
        return 'continue'
      }
      if (target === 'clear') {
        this.hub.setNextTurnBrainOverride(undefined)
        this.writeLine('Cleared one-shot brain override.')
        return 'continue'
      }
      const isNode = this.hub.resolveTargetNode(target) !== undefined
      this.hub.setNextTurnBrainOverride(isNode ? { node: target } : { model: target })
      const inlinePrompt = parts.slice(2).join(' ').trim()
      if (inlinePrompt !== '') {
        this.writeLine(`One-shot brain set to ${isNode ? `node=${target}` : `model=${target}`}; running turn...`)
        await this.runAgentTurn(inlinePrompt)
      } else {
        this.writeLine(`Next turn will force brain ${isNode ? `node=${target}` : `model=${target}`}.`)
      }
      return 'continue'
    }

    this.writeLine('Usage: /brain [list|use <node|auto>|model <model|auto>|once <node|model|clear> [prompt]]')
    return 'continue'
  }

  private async handleNetCommand(argText: string): Promise<'continue' | 'exit'> {
    const parts = argText.split(/\s+/).filter(Boolean)
    const action = parts[0] ?? 'list'

    if (action === 'list' || action === 'refresh') {
      const egresses = action === 'refresh' ? await this.hub.refreshLocalEgresses() : this.hub.listEgresses()
      const policy = this.hub.getEgressPolicy()
      const once = this.hub.getNextTurnEgressOverride()
      const header = once !== undefined
        ? `Egress mode: one-shot -> ${once} (fallback: ${policy.mode === 'pinned' ? policy.egressId : 'auto'})`
        : policy.mode === 'pinned'
          ? `Egress mode: pinned -> ${policy.egressId}`
          : 'Egress mode: auto (brain decides)'
      this.writeLine(header)
      for (const e of egresses) {
        const rtt = e.lastRttMs === undefined ? '' : ` rtt=${e.lastRttMs}ms`
        const note = e.note === undefined ? '' : ` — ${e.note}`
        this.writeLine(`  ${e.id}  [${e.kind}/${e.source}]  ${e.name}${rtt}${note}`)
      }
      return 'continue'
    }

    if (action === 'use') {
      const target = parts[1]
      if (!target) {
        this.writeLine('Usage: /net use <egressId|auto>')
        return 'continue'
      }
      if (target === 'auto') {
        this.hub.setEgressPolicy({ mode: 'auto' })
        this.writeLine('Egress mode set to auto (brain decides).')
        return 'continue'
      }
      try {
        this.hub.setEgressPolicy({ mode: 'pinned', egressId: edgeEgressId(target) })
        this.writeLine(`Egress mode pinned to ${target}.`)
      } catch (err: unknown) {
        this.writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
      }
      return 'continue'
    }

    if (action === 'once') {
      const target = parts[1]
      if (!target) {
        this.writeLine('Usage: /net once <egressId> [prompt]')
        return 'continue'
      }
      try {
        this.hub.setNextTurnEgressOverride(edgeEgressId(target))
        const inlinePrompt = parts.slice(2).join(' ').trim()
        if (inlinePrompt !== '') {
          this.writeLine(`One-shot egress set to ${target}; running turn...`)
          await this.runAgentTurn(inlinePrompt)
        } else {
          this.writeLine(`Next network action will force egress ${target}.`)
        }
      } catch (err: unknown) {
        this.writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
      }
      return 'continue'
    }

    if (action === 'probe') {
      const url = parts[1] ?? 'https://www.baidu.com'
      this.writeLine(`Probing ${url}...`)
      const results = await this.hub.probeEgresses(url)
      for (const r of results) {
        this.writeLine(
          r.reachable
            ? `  ${r.egressId}: OK (HTTP ${r.statusCode}, ${r.rttMs}ms)`
            : `  ${r.egressId}: FAIL (${r.error ?? 'unreachable'})`,
        )
      }
      return 'continue'
    }

    if (action === 'links') {
      const links = this.hub.listLinks()
      if (links.length === 0) {
        this.writeLine('No remote substrate links registered.')
        return 'continue'
      }
      this.writeLine('Substrate links:')
      for (const l of links) {
        const active = this.hub.network.getActiveLinkId(l.targetNodeId) === l.linkId ? ' *active' : ''
        const via = l.viaNodeId ? ` via=${l.viaNodeId}` : l.relayUrl ? ` relay=${l.relayUrl}` : ''
        this.writeLine(
          `  ${l.targetNodeId}  [${l.transport}/${l.security}]  rtt=${l.rttMs}ms hops=${l.hops} prio=${l.priority}${via}${active}`,
        )
      }
      return 'continue'
    }

    this.writeLine('Usage: /net [list|links|refresh|probe <url>|use <egressId|auto>|once <egressId> [prompt]]')
    return 'continue'
  }

  private handleEdgeCommand(argText: string): void {
    const sub = argText.trim()
    if (sub === '' || sub === 'nodes') {
      const nodes = this.hub.listNodes()
      if (nodes.length === 0) {
        this.writeLine('No edge nodes registered.')
        return
      }
      for (const n of nodes) {
        const roots = n.allowedRoots && n.allowedRoots.length > 0 ? ` roots=[${n.allowedRoots.join(', ')}]` : ''
        this.writeLine(`  ${n.name} (${n.id}, ${n.platform}, ${n.online ? 'online' : 'offline'}) [${n.capabilities.join(', ')}]${roots}`)
      }
      return
    }
    if (sub === 'events') {
      const events = this.hub.listRecentEvents(10)
      if (events.length === 0) {
        this.writeLine('No inbound events recorded.')
        return
      }
      for (const e of events) {
        this.writeLine(`  [${e.channelKind}] ${e.from}: ${e.subject}`)
      }
      return
    }
    this.writeLine('Usage: /edge [nodes|events]')
  }

  private handleMockCommand(argText: string): void {
    const parts = argText.split(/\s+/).filter(Boolean)
    const action = parts[0] ?? 'contacts'
    if (action === 'contacts') {
      const contacts = this.hub.listContacts()
      if (contacts.length === 0) {
        this.writeLine('No mock contacts registered.')
        return
      }
      for (const c of contacts) {
        this.writeLine(`  ${c.contact}: ${c.endpoints.map(e => `${e.kind}=${e.address}(pref=${e.preference})`).join(', ')}`)
      }
      return
    }
    if (action === 'inbound') {
      const rawKind = parts[1] ?? 'email'
      const channelKind: EdgeChannelKind =
        rawKind === 'email' || rawKind === 'qq' || rawKind === 'lark' || rawKind === 'webhook'
          ? rawKind
          : 'email'
      const from = parts[2] ?? 'alice@mock.example'
      const subject = parts.slice(3).join(' ') || 'Mock inbound notification'
      emitMockInboundEvent(this.hub, { channelKind, from, subject })
      return
    }
    this.writeLine('Usage: /mock [contacts | inbound <email|qq|lark|webhook> <from> <subject>]')
  }

  private async handleLsCommand(argText: string): Promise<void> {
    const targetPath = argText.trim() || '/'
    try {
      const res = await this.hub.vfsList(targetPath)
      if (res.entries.length === 0) {
        this.writeLine(`${res.vpath} (empty)`)
        return
      }
      this.writeLine(`${res.vpath}:`)
      for (const e of res.entries) {
        const size = e.sizeBytes === undefined ? '' : ` (${e.sizeBytes} B)`
        this.writeLine(`  [${e.kind}] ${e.vpath}${size}`)
      }
    } catch (err: unknown) {
      this.writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async handleCatCommand(argText: string): Promise<void> {
    const targetPath = argText.trim()
    if (targetPath === '') {
      this.writeLine('Usage: /cat <vpath>  (e.g. /sys/brains or /win/Desktop/plan.txt)')
      return
    }
    try {
      const res = await this.hub.vfsRead(targetPath)
      this.writeLine(res.content)
    } catch (err: unknown) {
      this.writeLine(`Error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private handleGateCommand(argText: string): void {
    const parts = argText.split(/\s+/).filter(Boolean)
    const action = parts[0] ?? 'status'

    if (action === 'status' || action === 'show') {
      const p = this.hub.executionGateway.getPolicy()
      this.writeLine(`Execution Gateway: mode=${p.mode}, dangerGuard=${p.dangerGuard ? 'on' : 'off'}`)
      this.writeLine(`  allowList:          [${p.allowList.join(', ')}]`)
      this.writeLine(`  denyList:           [${p.denyList.join(', ')}]`)
      this.writeLine(`  approvalAllowNodes: [${p.approvalAllowNodes.join(', ')}]`)
      this.writeLine(`  approvalDenyNodes:  [${p.approvalDenyNodes.join(', ')}]`)
      return
    }

    if (action === 'mode') {
      const nextMode = parts[1]
      if (nextMode !== 'ask-always' && nextMode !== 'allow-list' && nextMode !== 'full-allow') {
        this.writeLine('Usage: /gate mode <ask-always|allow-list|full-allow>')
        return
      }
      this.hub.executionGateway.setMode(nextMode)
      this.writeLine(`Execution Gateway mode set to ${nextMode} (dangerGuard remains ${this.hub.executionGateway.getPolicy().dangerGuard ? 'on' : 'off'}).`)
      return
    }

    this.writeLine('Usage: /gate [status | mode <ask-always|allow-list|full-allow>]')
  }

  private async runAgentTurn(promptText: string): Promise<void> {
    const previewRoute = this.hub.selectBrainRoute()
    const spinnerLabel = previewRoute.selected !== undefined
      ? `Thinking via ${previewRoute.selected.nodeName}`
      : 'Routing brain turn'
    const spinner = startThinkingSpinner(this.io.output, spinnerLabel, this.style)
    const turnState = { streamed: false }
    let result
    try {
      result = await this.hub.runBrainTurn({
        prompt: promptText,
        history: this.recentHistory,
        onDelta: (delta) => {
          if (!turnState.streamed) {
            spinner.stop()
            turnState.streamed = true
          }
          this.io.output.write(delta)
        },
      })
    } finally {
      spinner.stop()
    }

    if (!result.ok) {
      this.writeLine(this.style.red(`(Brain unavailable: ${result.error ?? 'unknown error'}; slash commands /status, /brain, /net, /ls, /gate still work.)`))
      return
    }

    if (turnState.streamed) {
      this.io.output.write('\n')
    } else if (result.text !== '') {
      this.writeLine(result.text)
    }

    this.writeLine(renderBrainFooter(result, this.style))

    this.recentHistory.push({ role: 'user', text: promptText }, { role: 'assistant', text: result.text })
    if (this.recentHistory.length > this.maxHistoryItems) {
      this.recentHistory.splice(0, this.recentHistory.length - this.maxHistoryItems)
    }
  }

  private writeLine(text: string): void {
    this.io.output.write(`${text}\n`)
  }
}

const HELP_TEXT = [
  'Commands:',
  '  /status                            Show dashboard card (node, brain, relay, execution gateway)',
  '  /brain list                        List online brain nodes, priorities, and available models',
  '  /brain use <node|auto>             Pin a brain node or restore greedy auto failover',
  '  /brain model <model|auto>          Pin a model/alias (e.g. llm2) or clear model filter',
  '  /brain once <node|model> [prompt]  Force one brain node/model for the next turn',
  '  /net list                          List auto-discovered local egresses and current mode',
  '  /net links                         List multi-path peer substrate links, RTT, hops, and security',
  '  /net refresh                       Re-scan local interfaces and proxy ports',
  '  /net probe [url]                   Measure real RTT across all egresses',
  '  /net use <egressId|auto>           Pin an egress or return decision to brain (auto)',
  '  /net once <egressId> [prompt]      Force one egress for the next action / inline prompt',
  '  /edge nodes                        List registered Win/Mac/Linux nodes',
  '  /edge events                       List recent aggregated inbound events',
  '  /mock contacts                     List mock contacts',
  '  /mock inbound <kind> <from> <subject>  Simulate a cross-node inbound event',
  '  /ls [vpath]                        List unified virtual filesystem (/, /sys, /win/Desktop, ...)',
  '  /cat <vpath>                       Read a file or virtual state node (/sys/brains, /win/Desktop/...)',
  '  /gate [status|mode <tier>]         Inspect or switch local Execution Gateway (ask-always|allow-list|full-allow)',
  '  /quit                              Exit the CLI session',
].join('\n')

/**
 * Mount the interactive CLI and/or port-hosted Web CLI presentation layer.
 * Starts the terminal REPL when `config.autoStart` is true, and starts the HTTP/WebSocket
 * terminal server when `config.webPort > 0`.
 * @param ctx - Cordis context providing `edgeHub` and optional `agents` / `cmdline`.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const enableCli = config.autoStart
  const enableWeb = config.webPort > 0
  if (!enableCli && !enableWeb) return

  const lifecycle = { disposed: false }
  const isDisposed = (): boolean => lifecycle.disposed
  let webServer: EdgeWebServer | undefined
  let disposeCombinedApprover: (() => void) | undefined

  const controller = enableCli
    ? new EdgeCliController(ctx, ctx.edgeHub, {
      input: process.stdin,
      output: process.stdout,
    })
    : undefined

  if (enableWeb) {
    const token = (process.env[config.webTokenEnv] ?? process.env.EDGE_HUB_TOKEN ?? '').trim()
    const username = (process.env[config.webUsernameEnv] ?? '').trim()
    const password = process.env[config.webPasswordEnv] ?? ''
    webServer = new EdgeWebServer(ctx, ctx.edgeHub, {
      host: config.webHost,
      port: config.webPort,
      ...(token === '' ? {} : { token }),
      ...(username !== '' && password !== '' ? { username, password } : {}),
      title: config.webTitle,
      createRunner: output => new EdgeCliController(ctx, ctx.edgeHub, {
        input: createWebDummyInput(),
        output,
      }),
    })

    if (controller !== undefined) {
      // Both terminal CLI and Web CLI are active: race whichever operator decides first.
      const wsRef = webServer
      disposeCombinedApprover = ctx.edgeHub.registerExecutionApprover((req) => {
        if (wsRef.getAuthenticatedClientCount() === 0) {
          return controller.promptApproval(req)
        }
        return new Promise<boolean>((resolve) => {
          let settled = false
          const finish = (approved: boolean, source: 'cli' | 'web') => {
            if (settled) return
            settled = true
            if (source === 'cli') {
              wsRef.resolveAllPendingApprovals(approved)
            } else {
              controller.cancelPendingApproval(approved)
            }
            resolve(approved)
          }
          void controller.promptApproval(req).then((ok) => {
            finish(ok, 'cli')
          })
          void wsRef.requestApproval(req).then((ok) => {
            finish(ok, 'web')
          })
        })
      })
    } else {
      const wsRef = webServer
      disposeCombinedApprover = ctx.edgeHub.registerExecutionApprover(req => wsRef.requestApproval(req))
    }
  }

  ctx.effect(() => () => {
    lifecycle.disposed = true
    disposeCombinedApprover?.()
    if (webServer !== undefined) {
      void webServer.stop()
    }
  })

  void (async () => {
    await ctx.get('loader')?.await()
    if (isDisposed()) return

    if (webServer !== undefined) {
      try {
        const info = await webServer.start()
        const hasToken = Boolean((process.env[config.webTokenEnv] ?? process.env.EDGE_HUB_TOKEN ?? '').trim())
        const hasPassword = Boolean((process.env[config.webUsernameEnv] ?? '').trim() && (process.env[config.webPasswordEnv] ?? ''))
        const authLabel = hasPassword && hasToken
          ? 'password+token'
          : hasPassword
            ? 'password'
            : hasToken
              ? 'token'
              : 'loopback-open'
        process.stderr.write(
          `[edge-cli] Web CLI listening on ${info.url} (bind=${info.host}:${info.port}, auth=${authLabel})\n`,
        )
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        process.stderr.write(`[edge-cli] Failed to start Web CLI: ${message}\n`)
      }
    }

    if (controller !== undefined && !isDisposed()) {
      await controller.runLoop(config.prompt, { registerApprover: !enableWeb })
      if (!isDisposed()) ctx.get('appExit')?.(0)
    }
  })()
}
