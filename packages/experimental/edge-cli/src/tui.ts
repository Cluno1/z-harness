/**
 * Zero-dependency modern ANSI TUI rendering helpers inspired by Codex CLI / Claude Code / Gemini CLI.
 *
 * Automatically enables rich ANSI colors, rounded header cards, live instrument-cluster status lines,
 * Braille thinking spinners, and high-contrast approval boxes on TTY terminals while degrading
 * cleanly to plain readable text in non-TTY pipes and automated tests.
 *
 * @module @deepseek-ai/dsh-edge-cli
 */

import type { Writable } from 'node:stream'
import type { BrainTurnResult, EdgeHubService } from '@deepseek-ai/dsh-edge-hub'

/** Semantic terminal styling helpers (no-ops when color is disabled). */
export interface TerminalStyle {
  readonly enabled: boolean
  readonly bold: (s: string) => string
  readonly dim: (s: string) => string
  readonly cyan: (s: string) => string
  readonly green: (s: string) => string
  readonly yellow: (s: string) => string
  readonly red: (s: string) => string
  readonly blue: (s: string) => string
}

/**
 * Create a semantic ANSI color helper respecting TTY state and `NO_COLOR`.
 * @param isTty - whether the target output stream is an interactive TTY.
 * @returns {@link TerminalStyle} helper functions.
 */
export function createTerminalStyle(isTty: boolean): TerminalStyle {
  const enabled = isTty && process.env.NO_COLOR === undefined
  const wrap = (code: string) => (s: string): string => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s)
  return {
    enabled,
    bold: wrap('1'),
    dim: wrap('2'),
    cyan: wrap('36'),
    green: wrap('32'),
    yellow: wrap('33'),
    red: wrap('31'),
    blue: wrap('34'),
  }
}

/**
 * Render the compact Codex/Gemini-style startup header card summarizing the local node,
 * active primary brain, network substrate links, and local Execution Gateway tier.
 * @param hub - active {@link EdgeHubService}.
 * @param style - terminal style helpers.
 * @returns multi-line formatted banner card.
 */
export function renderBannerCard(hub: EdgeHubService, style: TerminalStyle): string {
  const local = hub.getLocalNode()
  const onlineNodes = hub.listNodes({ onlineOnly: true })
  const brainDecision = hub.selectBrainRoute()
  const brainLabel = brainDecision.selected !== undefined
    ? `${brainDecision.selected.nodeName}${brainDecision.selected.model ? ` / ${brainDecision.selected.model}` : ''}`
    : 'none'
  const gate = hub.executionGateway.getPolicy()
  const links = hub.listLinks()
  const relayLink = links.find(l => l.relayUrl !== undefined)

  const rows = [
    `${style.bold(style.cyan('z-harness edge-cli'))}  ${style.dim('Single System Image · Network Substrate')}`,
    `  ${style.dim('Node:')}   ${style.bold(local?.name ?? 'local')} (${local?.platform ?? process.platform})   ${style.dim('Online:')} ${style.green(String(onlineNodes.length))} node(s)`,
    `  ${style.dim('Brain:')}  ${style.cyan(brainLabel)} ${style.dim(`[${brainDecision.decidedBy}]`)}`,
    `  ${style.dim('Gate:')}   ${gate.mode === 'full-allow' ? style.yellow(gate.mode) : style.green(gate.mode)} ${style.dim('|')} dangerGuard=${gate.dangerGuard ? style.green('ON') : style.red('OFF')}`,
    ...(relayLink?.relayUrl ? [`  ${style.dim('Relay:')}  ${style.dim(relayLink.relayUrl)} (${relayLink.rttMs}ms)`] : []),
    `  ${style.dim('Tips:')}   /status  /ls /  /brain list  /net links  /gate  /help  /quit`,
  ]

  const borderTop = style.dim('╭──────────────────────────────────────────────────────────────────╮')
  const borderBot = style.dim('╰──────────────────────────────────────────────────────────────────╯')
  return [borderTop, ...rows.map(r => `${style.dim('│')} ${r}`), borderBot].join('\n')
}

/**
 * Render the concise Claude Code / Codex-style single-line status bar printed before each prompt.
 * @param hub - active {@link EdgeHubService}.
 * @param style - terminal style helpers.
 * @returns single-line instrument-cluster summary.
 */
export function renderStatusBar(hub: EdgeHubService, style: TerminalStyle): string {
  const onlineCount = hub.listNodes({ onlineOnly: true }).length
  const decision = hub.selectBrainRoute()
  const brainPart = decision.selected !== undefined
    ? `${style.green('●')} ${style.bold(decision.selected.nodeName)}${decision.selected.rttMs > 0 ? style.dim(` (${decision.selected.rttMs}ms)`) : ''} ${style.dim('│')} ${style.cyan(decision.selected.model ?? 'default')}`
    : `${style.yellow('○')} ${style.dim('no brain online')}`
  const gate = hub.executionGateway.getPolicy()
  const gateColor = gate.mode === 'full-allow' ? style.yellow : gate.mode === 'ask-always' ? style.cyan : style.green
  const gatePart = `gate:${gateColor(gate.mode)}`
  const nodesPart = `${onlineCount} online`
  return `${brainPart} ${style.dim('│')} ${gatePart} ${style.dim('│')} ${style.dim(nodesPart)}`
}

/**
 * Render the compact turn footer summarizing which brain answered, elapsed duration, and any failover.
 * @param result - settled {@link BrainTurnResult}.
 * @param style - terminal style helpers.
 * @returns single-line turn footer.
 */
export function renderBrainFooter(result: BrainTurnResult, style: TerminalStyle): string {
  const seconds = (result.rttMs / 1000).toFixed(result.rttMs >= 1000 ? 1 : 2)
  const modelPart = result.usedModel ? ` · ${result.usedModel}` : ''
  const failoverPart = result.failoversTried.length > 0
    ? `  ${style.yellow(`⚠ failover: ${result.failoversTried.join(' → ')} → ${result.usedNodeName ?? 'unknown'}`)}`
    : ''
  const statusMark = result.failoversTried.length > 0 ? style.yellow('⚠') : style.green('✓')
  return `${statusMark} ${style.dim(`[brain: ${result.usedNodeName ?? 'unknown'}${modelPart} · ${seconds}s]`)}${failoverPart}`
}

/**
 * Render a high-contrast terminal approval box when the local Execution Gateway requires confirmation.
 * @param request - approval request metadata.
 * @param style - terminal style helpers.
 * @returns formatted multi-line warning box.
 */
export function renderApprovalBox(
  request: {
    readonly kind: 'fs.writeFile' | 'shell.exec'
    readonly targetPath: string
    readonly command?: string
    readonly originNodeId?: string
    readonly targetNodeName?: string
    readonly dangerous: boolean
    readonly dangerRule?: string
    readonly reason: string
  },
  style: TerminalStyle,
): string {
  const accent = request.dangerous ? style.red : style.yellow
  const title = request.dangerous
    ? `⚠ DANGER GUARD INTERCEPTED${request.dangerRule ? ` (${request.dangerRule})` : ''}`
    : 'Execution Gateway Approval Required'
  const lines = [
    accent('┌──────────────────────────────────────────────────────────────────┐'),
    `${accent('│')} ${style.bold(accent(title))}`,
    ...(request.targetNodeName !== undefined ? [`${accent('│')} ${style.dim('Node:')}    ${style.bold(request.targetNodeName)}`] : []),
    `${accent('│')} ${style.dim('Origin:')}  ${request.originNodeId ?? 'local'}   ${style.dim('Action:')} ${request.kind}`,
    `${accent('│')} ${style.dim('Target:')}  ${request.targetPath}`,
    ...(request.command !== undefined ? [`${accent('│')} ${style.dim('Command:')} ${style.bold(request.command)}`] : []),
    `${accent('│')} ${style.dim('Reason:')}  ${request.reason}`,
    accent('└──────────────────────────────────────────────────────────────────┘'),
  ]
  return lines.join('\n')
}

/** Handle returned by {@link startThinkingSpinner} to stop and clear the spinner line. */
export interface ThinkingSpinner {
  /** Stop the animation and clear the temporary spinner line (idempotent). */
  stop(): void
}

const BRAILLE_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

/**
 * Start a lightweight Braille thinking spinner with live elapsed seconds on TTY outputs.
 * Returns a no-op handle on non-TTY streams so automated tests stay clean.
 * @param output - target writable stream.
 * @param label - contextual status label (e.g. `Thinking via jdc-hub`).
 * @param style - terminal style helpers.
 * @returns {@link ThinkingSpinner} stop handle.
 */
export function startThinkingSpinner(
  output: Writable,
  label: string,
  style: TerminalStyle,
): ThinkingSpinner {
  if (!style.enabled) {
    return { stop: () => {} }
  }
  const startedAt = Date.now()
  let frameIndex = 0
  let stopped = false

  const draw = (): void => {
    if (stopped) return
    const frame = BRAILLE_FRAMES[frameIndex % BRAILLE_FRAMES.length] ?? '⠋'
    frameIndex += 1
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    output.write(`\r\x1b[2K${style.cyan(frame)} ${style.dim(`${label} (${elapsed}s)...`)}`)
  }

  draw()
  const timer = setInterval(draw, 100)
  timer.unref()

  return {
    stop(): void {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      output.write('\r\x1b[2K')
    },
  }
}
