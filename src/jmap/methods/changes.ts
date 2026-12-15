import { accountOf } from '../args.js'
import { MethodError } from '../errors.js'
import { changesSince, type StateType } from '../state.js'
import { MAIL, type MethodDef } from '../types.js'

const COUNT_PROPERTIES = ['totalEmails', 'unreadEmails', 'totalThreads', 'unreadThreads']

function changes(type: StateType): MethodDef {
  return {
    capability: MAIL,
    async handler(args, ctx) {
      const c = await changesSince(ctx, type, args)
      return {
        accountId: ctx.account.id,
        oldState: c.oldState,
        newState: c.newState,
        hasMoreChanges: c.hasMoreChanges,
        created: c.created,
        updated: c.updated,
        destroyed: c.destroyed,
        ...(type === 'Mailbox'
          ? { updatedProperties: c.countsOnly ? COUNT_PROPERTIES : null }
          : {}),
      }
    },
  }
}

export const mailboxChanges = changes('Mailbox')
export const emailChanges = changes('Email')
export const threadChanges = changes('Thread')

/** Query results are not tracked: clients re-run the query (RFC 8620 section 5.6). */
export const queryChangesUnsupported: MethodDef = {
  capability: MAIL,
  async handler(args, ctx) {
    accountOf(args, ctx)
    throw new MethodError('cannotCalculateChanges', 'Re-run the query')
  },
}
