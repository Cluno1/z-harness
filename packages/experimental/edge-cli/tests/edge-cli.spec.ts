import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as EdgeHubPlugin from '@deepseek-ai/dsh-edge-hub'
import { EdgeCliController } from '../src/index.ts'

describe('@deepseek-ai/dsh-edge-cli', () => {
  it('runs /net list, /net use, /net once, /mock inbound, and /quit over streams', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(EdgeHubPlugin, {
      localNodeName: 'test-mac',
      proxyScanPorts: [],
      autoDiscoverEgresses: true,
      enableMockMessaging: true,
      brainEnabled: true,
      brainPriority: 50,
      brainModels: ['mac-llm'],
    })
    await fiber

    ctx.edgeHub.registerLocalBrainExecutor(async ({ prompt, model, onDelta }) => {
      onDelta?.(`Echo(${model ?? 'default'}): ${prompt}`)
      return { text: `Echo(${model ?? 'default'}): ${prompt}`, model: model ?? 'mac-llm' }
    })

    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (buf: Buffer) => chunks.push(buf.toString('utf8')))

    const controller = new EdgeCliController(ctx, ctx.edgeHub, { input, output })
    const loopPromise = controller.runLoop('edge> ')

    input.write('/brain list\n')
    input.write('/brain model mac-llm\n')
    input.write('hello brain\n')
    input.write('/brain model auto\n')
    input.write('/net list\n')
    input.write('/net use local:direct\n')
    input.write('/net use auto\n')
    input.write('/net once local:direct\n')
    input.write('/edge nodes\n')
    input.write('/mock inbound email alice@mock.example Urgent update\n')
    input.write('/quit\n')
    input.end()

    await loopPromise
    const transcript = chunks.join('')

    expect(transcript).toContain('Brain mode: auto (greedy priority + failover)')
    expect(transcript).toContain('models=[mac-llm]')
    expect(transcript).toContain('Brain model pinned to mac-llm.')
    expect(transcript).toContain('Echo(mac-llm): hello brain')
    expect(transcript).toContain('[brain: test-mac / mac-llm]')
    expect(transcript).toContain('Brain model filter cleared (auto).')
    expect(transcript).toContain('Egress mode: auto (brain decides)')
    expect(transcript).toContain('local:direct')
    expect(transcript).toContain('Egress mode pinned to local:direct.')
    expect(transcript).toContain('Egress mode set to auto (brain decides).')
    expect(transcript).toContain('Next network action will force egress local:direct.')
    expect(transcript).toContain('test-mac')
    expect(transcript).toContain('[inbound/email] alice@mock.example: Urgent update')
    expect(transcript).toContain('Bye.')

    await fiber.dispose()
  })
})
