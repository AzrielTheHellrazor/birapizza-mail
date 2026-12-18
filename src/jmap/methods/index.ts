import { type MethodDef, SUBMISSION } from '../types.js'
import { emailChanges, mailboxChanges, queryChangesUnsupported, threadChanges } from './changes.js'
import { coreEcho } from './core.js'
import { emailGet, emailQuery } from './email.js'
import { emailImport, emailSet } from './email-set.js'
import { mailboxGet, mailboxQuery } from './mailbox.js'
import { mailboxSet } from './mailbox-set.js'
import { quotaChanges, quotaGet, quotaQuery, quotaQueryChanges } from './quota.js'
import { searchSnippetGet } from './snippet.js'
import {
  identityChanges,
  identityGet,
  identitySet,
  submissionChanges,
  submissionGet,
  submissionQuery,
  submissionSet,
} from './submission.js'
import { threadGet } from './thread.js'
import { vacationGet, vacationSet } from './vacation.js'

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
  'SearchSnippet/get': searchSnippetGet,
  'Identity/get': identityGet,
  'Identity/changes': identityChanges,
  'Identity/set': identitySet,
  'EmailSubmission/get': submissionGet,
  'EmailSubmission/changes': submissionChanges,
  'EmailSubmission/query': submissionQuery,
  'EmailSubmission/queryChanges': { ...queryChangesUnsupported, capability: SUBMISSION },
  'EmailSubmission/set': submissionSet,
  'Quota/get': quotaGet,
  'Quota/changes': quotaChanges,
  'Quota/query': quotaQuery,
  'Quota/queryChanges': quotaQueryChanges,
  'VacationResponse/get': vacationGet,
  'VacationResponse/set': vacationSet,
}
