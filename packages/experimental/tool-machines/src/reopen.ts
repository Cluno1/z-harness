/** Reopens Sessions with unfinished remote work when the hub starts, so that nobody has to open them. */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-auto-resume'
import type { WorkRecords } from './records.ts'

/**
 * Open every Session that has unfinished work; `RemoteWork` follows the work of each Agent that appears.
 * Does nothing when the previous hub process stopped soon after its start, so that a hub that keeps
 * crashing does not keep calling the model.
 * @param ctx - context providing `agents`, `sessionController` and `sessionAutoResume`.
 * @param records - durable records.
 * @param closing - aborted when the plugin stops.
 */
export async function reopenSessions(ctx: Context, records: WorkRecords, closing: AbortSignal): Promise<void> {
  const sessions = new Set(records.list().filter(record => !record.stopping).map(record => record.session))
  if (sessions.size === 0) return
  for await (const { previousRun } of ctx.sessionAutoResume.watch(closing)) {
    if (previousRun === 'settled') break
    ctx.logger.warn(`tool-machines: the previous hub process stopped soon after its start, so ${sessions.size} Session(s) with unfinished work stay closed until the user opens them`)
    return
  }
  for (const session of sessions) {
    if (closing.aborted) return
    const resolved = await ctx.agents.withoutInitiator(() => ctx.sessionController.resolveAgent(brandString<SessionId>(session)))
    // The record stays, so opening the Session later still picks the work up.
    if ('error' in resolved) ctx.logger.warn(`tool-machines: Session ${session} has unfinished work but could not be opened`, resolved.error)
  }
}
