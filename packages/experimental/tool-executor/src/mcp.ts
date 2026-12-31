/** The same tool table over the Model Context Protocol, for AI software that configures tools by address. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { toNodeHandler } from '@modelcontextprotocol/node'
import type { NodeIncomingMessageLike } from '@modelcontextprotocol/node'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { CallToolResult, Tool } from '@modelcontextprotocol/server'
import { ExecutorError } from './errors.ts'
import { guide } from './guide.ts'
import type { ReplyImage } from './images.ts'
import type { ToolExecutor } from './executor.ts'
import type { TerminalScreen } from './terminal.ts'
import type { CallResult } from './tools.ts'

/** Put what a model reads first into its own block, and the remaining fields into a JSON block after it. */
function content({ isError: _isError, text, screen, image, ...rest }: CallResult): CallToolResult['content'] {
  const blocks: CallToolResult['content'] = []
  if (typeof text === 'string') blocks.push({ type: 'text', text })
  if (screen !== undefined) {
    const { text: shown, ...position } = screen as TerminalScreen
    blocks.push({ type: 'text', text: shown })
    Object.assign(rest, { screen: position })
  }
  if (image !== undefined) {
    const { data, mediaType, ...facts } = image as ReplyImage
    blocks.push({ type: 'image', data, mimeType: mediaType })
    Object.assign(rest, { image: facts })
  }
  if (Object.keys(rest).length > 0) blocks.push({ type: 'text', text: JSON.stringify(rest) })
  return blocks
}

/**
 * Serve the executor's tools as an MCP server; every request stands alone, so a restart is invisible to clients.
 * @param executor - runs the calls.
 * @param maxRequestBytes - largest accepted request.
 * @param report - receives unexpected failures.
 * @returns a handler for authenticated requests.
 */
export function mcpHandler(
  executor: ToolExecutor, maxRequestBytes: number, report: (error: unknown) => void,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: 'dsh-tool-executor', version: '1' }, { capabilities: { tools: {} }, instructions: guide() })
    // The tools bring their own JSON Schema and checks, which registerTool() would replace with its own.
    const { server } = mcp
    server.setRequestHandler('tools/list', () => ({
      tools: executor.list().map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters as Tool['inputSchema'] })),
    }))
    server.setRequestHandler('tools/call', async ({ params }): Promise<CallToolResult> => {
      try {
        const result = await executor.call(params.name, params.arguments ?? {})
        return { isError: result.isError, content: content(result) }
      } catch (error) {
        if (error instanceof ExecutorError) return { isError: true, content: [{ type: 'text', text: `${error.code}: ${error.message}` }] }
        report(error)
        return { isError: true, content: [{ type: 'text', text: 'INTERNAL: the executor failed; check its log' }] }
      }
    })
    return mcp
  }, { maxRequestBodySize: maxRequestBytes })
  const handle = toNodeHandler(handler)
  // The adapter's type excludes explicit undefined on Node's optional HTTP fields.
  return async (request, response) => { await handle(request as NodeIncomingMessageLike, response) }
}
