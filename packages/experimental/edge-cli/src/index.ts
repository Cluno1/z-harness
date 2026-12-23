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

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { installModelSelection, type AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-commands'
import { edgeEgressId, emitMockInboundEvent, type EdgeChannelKind, type EdgeHubService } from '@deepseek-ai/dsh-edge-hub'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionId } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name. */
export const name = 'edge-cli'

/** Required core hub service; `agents` and `agentDefaultModel` are resolved lazily for LLM turns. */
export const inject = ['edgeHub'] as const

/** Configuration for the interactive CLI presentation plugin. */
export interface Config {
  /** Prompt string printed before each user input line. */
  prompt: string
  /** Automatically launch the interactive REPL on stdin/stdout when the profile finishes booting. */
  autoStart: boolean
}

/** Loader configuration schema and defaults. */
export const Config: z<Partial<Config>, Config> = z.object({
  prompt: z.string().default('edge> '),
  autoStart: z.boolean().default(true),
})

/** Stream pair used by {@link EdgeCliController} for testable terminal I/O. */
export interface EdgeCliIo {
  readonly input: Readable
  readonly output: Writable
}

/**
 * Interactive CLI presentation controller.
 * Processes slash commands directly against `ctx.edgeHub` (even without an LLM API key)
 * and forwards normal conversation lines to `ctx.agents` with live streaming output.
 */
export class EdgeCliController {
  private readonly ctx: Context
  private readonly hub: EdgeHubService
  private readonly io: EdgeCliIo
  private agentHandle: AgentHandle | undefined

  constructor(ctx: Context, hub: EdgeHubService, io: EdgeCliIo) {
    this.ctx = ctx
    this.hub = hub
    this.io = io
  }

  /**
   * Handle one line entered by the user.
   * @param rawLine - raw line from readline.
   * @returns `'continue'` to keep reading, or `'exit'` to end the session.
   */
  async handleLine(rawLine: string): Promise<'continue' | 'exit'> {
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

    if (line.startsWith('/net')) {
      return this.handleNetCommand(line.slice(4).trim())
    }

    if (line.startsWith('/edge')) {
      this.handleEdgeCommand(line.slice(5).trim())
      return 'continue'
    }

    if (line.startsWith('/mock')) {
      this.handleMockCommand(line.slice(5).trim())
      return 'continue'
    }

    await this.runAgentTurn(line)
    return 'continue'
  }

  /**
   * Start the interactive readline loop until `/quit` or EOF.
   * @param prompt - prompt string printed on each line.
   */
  async runLoop(prompt: string): Promise<void> {
    const disposeInbound = this.ctx.on('edge-hub/inbound-event', (event) => {
      this.writeLine(`\n[inbound/${event.channelKind}] ${event.from}: ${event.subject}`)
    })
    const disposeNode = this.ctx.on('edge-hub/node-changed', (node, action) => {
      this.writeLine(`\n[node/${action}] ${node.name} (${node.platform}, ${node.online ? 'online' : 'offline'})`)
    })

    const isTty = 'isTTY' in this.io.input && Boolean((this.io.input as { isTTY?: boolean }).isTTY)
    const rl = createInterface({ input: this.io.input, output: this.io.output, terminal: isTty })
    this.writeLine('z-harness edge-cli ready. Type /help for commands, /quit to exit.')
    try {
      this.io.output.write(prompt)
      for await (const answer of rl) {
        const next = await this.handleLine(answer)
        if (next === 'exit') break
        this.io.output.write(prompt)
      }
    } finally {
      rl.close()
      disposeInbound()
      disposeNode()
      if (this.agentHandle !== undefined) {
        await this.agentHandle.dispose()
        this.agentHandle = undefined
      }
    }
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

    this.writeLine('Usage: /net [list|refresh|probe <url>|use <egressId|auto>|once <egressId> [prompt]]')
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

  private async runAgentTurn(promptText: string): Promise<void> {
    const agents = this.ctx.get('agents')
    const defaultModel = this.ctx.get('agentDefaultModel')
    if (agents === undefined || defaultModel === undefined) {
      this.writeLine('(LLM brain unavailable in this profile; slash commands /net, /edge, /mock still work.)')
      return
    }

    if (this.agentHandle === undefined) {
      const selection = defaultModel.currentSelection()
      const sessionId = brandString<SessionId>(`edge-cli-${randomUUID()}`)
      this.agentHandle = await agents.create({
        sessionId,
        meta: { cwd: process.cwd() },
        agentOptions: { ...selection },
        setup: (agentCtx) => {
          installModelSelection(agentCtx)
        },
      })
    }

    const activeAgent = this.agentHandle.agent
    let streamed = false
    const disposeStream = this.ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent.session.id !== activeAgent.session.id) return
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
        streamed = true
        this.io.output.write(frame.chunk.text)
      }
    })
    let finalText = ''
    const disposeEvents = this.ctx.on('session/event', (session, event) => {
      if (session !== activeAgent.session) return
      if (event.type === 'assistant/message') {
        finalText = extractTextContent(event.data.message.content)
      }
    })

    try {
      activeAgent.followup(createUserMessage({
        content: [{ type: 'text', text: promptText }],
        source: { kind: 'user' },
      }))
      await activeAgent.whenIdle()
      if (streamed) {
        this.io.output.write('\n')
      } else if (finalText !== '') {
        this.writeLine(finalText)
      }
    } finally {
      disposeStream()
      disposeEvents()
    }
  }

  private writeLine(text: string): void {
    this.io.output.write(`${text}\n`)
  }
}

const HELP_TEXT = [
  'Commands:',
  '  /net list                      List auto-discovered local egresses and current mode',
  '  /net refresh                   Re-scan local interfaces and proxy ports',
  '  /net probe [url]               Measure real RTT across all egresses',
  '  /net use <egressId|auto>       Pin an egress or return decision to brain (auto)',
  '  /net once <egressId> [prompt]  Force one egress for the next action / inline prompt',
  '  /edge nodes                    List registered Win/Mac/Linux nodes',
  '  /edge events                   List recent aggregated inbound events',
  '  /mock contacts                 List mock contacts',
  '  /mock inbound <kind> <from> <subject>  Simulate a cross-node inbound event',
  '  /quit                          Exit the CLI session',
].join('\n')

/**
 * Mount the interactive CLI presentation layer and start its REPL after loader settlement
 * when `config.autoStart` is true.
 * @param ctx - Cordis context providing `edgeHub` and optional `agents` / `cmdline`.
 * @param config - validated plugin configuration.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.autoStart) return
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
  })
  const controller = new EdgeCliController(ctx, ctx.edgeHub, {
    input: process.stdin,
    output: process.stdout,
  })
  void (async () => {
    await ctx.get('loader')?.await()
    if (disposed) return
    await controller.runLoop(config.prompt)
    if (!disposed) ctx.get('appExit')?.(0)
  })()
}
