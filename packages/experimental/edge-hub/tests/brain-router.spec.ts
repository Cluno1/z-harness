import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EdgeHubService,
  EdgePeerMesh,
  registerLocalNode,
} from '../src/index.ts'

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for peer mesh brain sync')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('Distributed switchable brain abstraction over EdgePeerMesh', () => {
  it('routes to primary JDC by default, fails over to local Mac on disconnect/error, and routes llm2 to Win with streaming', async () => {
    // 1. JDC primary brain node (priority=100, models=[llm1])
    const jdcCtx = new Context()
    const jdcHub = new EdgeHubService(jdcCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(jdcHub, {
      name: 'jdc-hub',
      platform: 'linux',
      brain: {
        enabled: true,
        priority: 100,
        models: [{ id: 'llm1', provider: 'deepseek', model: 'deepseek-v4-pro' }],
      },
    })
    let jdcShouldFail = false
    jdcHub.registerLocalBrainExecutor(async ({ prompt, model, onDelta }) => {
      if (jdcShouldFail) throw new Error('JDC upstream gateway timeout')
      onDelta?.('JDC:')
      onDelta?.(prompt)
      return { text: `JDC:${prompt}`, model: model ?? 'llm1' }
    })
    const jdcMesh = new EdgePeerMesh(jdcHub, {
      token: 'brain-mesh-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await jdcMesh.start()
    const jdcPort = jdcMesh.listeningPort!

    // 2. Win specialized brain node (priority=40, models=[llm2])
    const winCtx = new Context()
    const winHub = new EdgeHubService(winCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(winHub, {
      name: 'zld-win',
      platform: 'win',
      brain: {
        enabled: true,
        priority: 40,
        models: [{ id: 'llm2', provider: 'local', model: 'qwen-local' }],
      },
    })
    let winSeenHistoryCount = 0
    winHub.registerLocalBrainExecutor(async ({ prompt, model, history, onDelta }) => {
      winSeenHistoryCount = history?.length ?? 0
      onDelta?.('WIN-LLM2:')
      onDelta?.(prompt)
      return { text: `WIN-LLM2:${prompt}`, model: model ?? 'llm2' }
    })
    const winMesh = new EdgePeerMesh(winHub, {
      token: 'brain-mesh-secret',
      listenPort: 0,
      listenHost: '127.0.0.1',
    })
    await winMesh.start()
    const winPort = winMesh.listeningPort!

    // 3. Mac user-facing node (priority=50, local fallback brain), connected to both JDC and Win
    const macCtx = new Context()
    const macHub = new EdgeHubService(macCtx, {
      heartbeatTimeoutMs: 30_000,
      requireConfirmationAtOrAbove: 'medium',
      maxRecentEvents: 20,
    })
    registerLocalNode(macHub, {
      name: 'mac-mini',
      platform: 'mac',
      brain: {
        enabled: true,
        priority: 50,
        models: [{ id: 'mac-default' }],
      },
    })
    macHub.registerLocalBrainExecutor(async ({ prompt, onDelta }) => {
      onDelta?.('MAC-FALLBACK:')
      onDelta?.(prompt)
      return { text: `MAC-FALLBACK:${prompt}`, model: 'mac-default' }
    })
    const macMesh = new EdgePeerMesh(macHub, {
      token: 'brain-mesh-secret',
      peers: [`ws://127.0.0.1:${jdcPort}`, `ws://127.0.0.1:${winPort}`],
      reconnectDelayMs: 60_000,
    })
    await macMesh.start()

    onTestFinished(async () => {
      await macMesh.stop()
      await winMesh.stop()
      await jdcMesh.stop()
    })

    await waitFor(() => macHub.listNodes().some(n => n.name === 'jdc-hub'))
    await waitFor(() => macHub.listNodes().some(n => n.name === 'zld-win'))

    // Case A: Auto mode selects JDC (highest priority=100) and streams deltas over Peer Mesh
    const jdcDeltas: string[] = []
    const resA = await macHub.runBrainTurn({
      prompt: 'hello-default',
      onDelta: d => jdcDeltas.push(d),
    })
    expect(resA.ok).toBe(true)
    expect(resA.usedNodeName).toBe('jdc-hub')
    expect(resA.usedModel).toBe('llm1')
    expect(resA.decidedBy).toBe('greedy-auto')
    expect(resA.failoversTried).toEqual([])
    expect(jdcDeltas).toEqual(['JDC:', 'hello-default'])

    // Case B: Explicit model request `llm2` automatically routes to Win with history preserved
    const winDeltas: string[] = []
    const resB = await macHub.runBrainTurn({
      prompt: 'use-win-model',
      model: 'llm2',
      history: [
        { role: 'user', text: 'hello-default' },
        { role: 'assistant', text: 'JDC:hello-default' },
      ],
      onDelta: d => winDeltas.push(d),
    })
    expect(resB.ok).toBe(true)
    expect(resB.usedNodeName).toBe('zld-win')
    expect(resB.usedModel).toBe('llm2')
    expect(resB.decidedBy).toBe('model-match')
    expect(winSeenHistoryCount).toBe(2)
    expect(winDeltas).toEqual(['WIN-LLM2:', 'use-win-model'])

    // Case C: Runtime error on JDC triggers automatic failover to local Mac in `auto` mode
    jdcShouldFail = true
    const failoverRes = await macHub.runBrainTurn({ prompt: 'recover-me' })
    expect(failoverRes.ok).toBe(true)
    expect(failoverRes.usedNodeName).toBe('mac-mini')
    expect(failoverRes.text).toBe('MAC-FALLBACK:recover-me')
    expect(failoverRes.failoversTried).toEqual(['jdc-hub'])

    // Case D: User-pinned JDC does NOT silently fail over when JDC errors
    macHub.setBrainPolicy({ mode: 'pinned', node: 'jdc-hub' })
    const pinnedRes = await macHub.runBrainTurn({ prompt: 'must-use-jdc' })
    expect(pinnedRes.ok).toBe(false)
    expect(pinnedRes.decidedBy).toBe('user-pinned')
    expect(pinnedRes.error).toContain('JDC upstream gateway timeout')

    // Reset to auto, then simulate JDC hard disconnect -> Mac automatically takes over
    macHub.setBrainPolicy({ mode: 'auto' })
    await jdcMesh.stop()
    await waitFor(() => !macHub.listNodes().some(n => n.name === 'jdc-hub'))

    const disconnectRes = await macHub.runBrainTurn({ prompt: 'jdc-is-gone' })
    expect(disconnectRes.ok).toBe(true)
    expect(disconnectRes.usedNodeName).toBe('mac-mini')
    expect(disconnectRes.text).toBe('MAC-FALLBACK:jdc-is-gone')
    expect(disconnectRes.failoversTried).toEqual([])
  })
})
