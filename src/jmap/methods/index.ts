import type { MethodDef } from '../types.js'
import { coreEcho } from './core.js'
import { emailGet, emailQuery } from './email.js'
import { mailboxGet, mailboxQuery } from './mailbox.js'
import { threadGet } from './thread.js'

export const METHODS: Record<string, MethodDef> = {
  'Core/echo': coreEcho,
  'Mailbox/get': mailboxGet,
  'Mailbox/query': mailboxQuery,
  'Thread/get': threadGet,
  'Email/get': emailGet,
  'Email/query': emailQuery,
}
