/**
 * Default local brain executor backed by `ctx.agents` and `ctx.agentDefaultModel`.
 *
 * Allows any `z-harness` node (JDC, Mac, Win) to serve both local turns and inbound
 * remote `brain.runTurn` RPC calls with real-time `onDelta` streaming.
 *
 * @module @deepseek-ai/dsh-edge-hub
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { findMatchingModel } from './brain-router.ts'
import type { BrainTurnHistoryItem, EdgeBrainExecutor, EdgeBrainModelDescriptor } from './types.ts'

/**
 * Create an {@link EdgeBrainExecutor} backed by the local `ctx.agents` service.
 * @param ctx - Cordis context providing `agents` and `agentDefaultModel`.
 * @param configuredModels - optional alias-to-provider/model descriptors declared on this node.
 * @returns local brain executor function.
 */
export function createLocalAgentBrainExecutor(
  ctx: Context,
  configuredModels: readonly EdgeBrainModelDescriptor[] = [],
): EdgeBrainExecutor {
  return async ({ prompt, model, history, onDelta }) => {
    const agents = ctx.get('agents')
    const defaultModel = ctx.get('agentDefaultModel')
    if (agents === undefined || defaultModel === undefined) {
      throw new Error('Local LLM brain is unavailable in this profile (missing ctx.agents or ctx.agentDefaultModel)')
    }

    const baseSelection = defaultModel.currentSelection()
    const mapped = model === undefined ? undefined : findMatchingModel(configuredModels, model)
    const provider = mapped?.provider ?? baseSelection.provider
    const resolvedModel = mapped?.model ?? (model ?? baseSelection.model)
    const agentOptions = {
      ...baseSelection,
      ...(provider === undefined ? {} : { provider }),
      ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
    }

    const sessionId = brandString<SessionId>(`edge-brain-${randomUUID()}`)
    const handle = await agents.create({
      sessionId,
      meta: { cwd: process.cwd() },
      agentOptions,
      setup: (agentCtx) => {
        installModelSelection(agentCtx)
      },
    })

    const activeAgent = handle.agent
    let streamedText = ''
    const disposeStream = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (agent.session.id !== activeAgent.session.id) return
      if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') {
        streamedText += frame.chunk.text
        onDelta?.(frame.chunk.text)
      }
    })

    let finalText = ''
    const disposeEvents = ctx.on('session/event', (session, event) => {
      if (session !== activeAgent.session) return
      if (event.type === 'assistant/message') {
        finalText = extractTextContent(event.data.message.content)
      }
    })

    try {
      const fullPrompt = formatPromptWithHistory(prompt, history)
      activeAgent.followup(createUserMessage({
        content: [{ type: 'text', text: fullPrompt }],
        source: { kind: 'user' },
      }))
      await activeAgent.whenIdle()
      return {
        text: finalText !== '' ? finalText : streamedText,
        ...(mapped?.id !== undefined ? { model: mapped.id } : resolvedModel !== undefined ? { model: resolvedModel } : {}),
      }
    } finally {
      disposeStream()
      disposeEvents()
      await handle.dispose()
    }
  }
}

function formatPromptWithHistory(prompt: string, history?: readonly BrainTurnHistoryItem[]): string {
  if (history === undefined || history.length === 0) return prompt
  const lines = history.map(item => `${item.role === 'user' ? 'User' : 'Assistant'}: ${item.text}`)
  return `[Recent conversation context]\n${lines.join('\n')}\n\n[Current user message]\n${prompt}`
}
