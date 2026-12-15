import { and, asc, eq, inArray } from 'drizzle-orm'
import { messages } from '../../db/schema.js'
import { accountOf, getIds } from '../args.js'
import { currentState } from '../state.js'
import { MAIL, type MethodDef } from '../types.js'
import { uuidsOnly } from './mailbox.js'

export const threadGet: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx) ?? []
    const valid = uuidsOnly(ids)
    const rows = valid.length
      ? await ctx.db
          .select({ id: messages.id, threadId: messages.threadId })
          .from(messages)
          .where(and(eq(messages.accountId, accountId), inArray(messages.threadId, valid)))
          .orderBy(asc(messages.receivedAt), asc(messages.id))
      : []
    const byThread = new Map<string, string[]>()
    for (const r of rows) byThread.set(r.threadId, [...(byThread.get(r.threadId) ?? []), r.id])
    return {
      accountId,
      state: await currentState(ctx, 'Thread'),
      list: ids.filter((id) => byThread.has(id)).map((id) => ({ id, emailIds: byThread.get(id) })),
      notFound: ids.filter((id) => !byThread.has(id)),
    }
  },
}
