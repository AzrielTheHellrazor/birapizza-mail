import type { MethodDef } from '../types.js'
import { emailChanges, mailboxChanges, queryChangesUnsupported, threadChanges } from './changes.js'
import { coreEcho } from './core.js'
import { emailGet, emailQuery } from './email.js'
import { emailImport, emailSet } from './email-set.js'
import { mailboxGet, mailboxQuery } from './mailbox.js'
import { mailboxSet } from './mailbox-set.js'
import { threadGet } from './thread.js'

export const METHODS: Record<string, MethodDef> = {
  'Core/echo': coreEcho,
  'Mailbox/get': mailboxGet,
  'Mailbox/changes': mailboxChanges,
  'Mailbox/query': mailboxQuery,
  'Mailbox/queryChanges': queryChangesUnsupported,
  'Mailbox/set': mailboxSet,
  'Thread/get': threadGet,
  'Thread/changes': threadChanges,
  'Email/get': emailGet,
  'Email/changes': emailChanges,
  'Email/query': emailQuery,
  'Email/queryChanges': queryChangesUnsupported,
  'Email/set': emailSet,
  'Email/import': emailImport,
}
