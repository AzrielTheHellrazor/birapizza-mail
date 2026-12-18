import { createHash } from 'node:crypto'
import type { MailAccount } from '../db/schema.js'
import { futureReleaseArgs, MAX_HOLD_SECONDS } from '../lib/release.js'
import { CORE, type JmapLimits, MAIL, QUOTA, SUBMISSION, VACATION } from './types.js'

export const EMAIL_SORT_OPTIONS = [
  'receivedAt',
  'sentAt',
  'size',
  'subject',
  'from',
  'to',
  'hasKeyword',
]

/** The JMAP Session resource (RFC 8620 section 2) for one account. */
export function sessionResource(
  account: MailAccount,
  baseUrl: string,
  limits: JmapLimits,
  maxMessageBytes: number,
) {
  const id = account.id
  const state = createHash('sha256').update(`${id}|${account.address}`).digest('hex').slice(0, 16)
  return {
    capabilities: {
      [CORE]: { ...limits, collationAlgorithms: ['i;ascii-casemap', 'i;unicode-casemap'] },
      [MAIL]: {},
      [SUBMISSION]: {},
      [QUOTA]: {},
      [VACATION]: {},
    },
    accounts: {
      [id]: {
        name: account.address,
        isPersonal: true,
        isReadOnly: false,
        accountCapabilities: {
          [CORE]: {},
          [MAIL]: {
            maxMailboxesPerEmail: null,
            maxMailboxDepth: 10,
            maxSizeMailboxName: 255,
            maxSizeAttachmentsPerEmail: maxMessageBytes,
            emailQuerySortOptions: EMAIL_SORT_OPTIONS,
            mayCreateTopLevelMailbox: true,
          },
          [SUBMISSION]: {
            maxDelayedSend: MAX_HOLD_SECONDS,
            submissionExtensions: { FUTURERELEASE: futureReleaseArgs() },
          },
          [QUOTA]: {},
          [VACATION]: {},
        },
      },
    },
    primaryAccounts: {
      [CORE]: id,
      [MAIL]: id,
      [SUBMISSION]: id,
      [QUOTA]: id,
      [VACATION]: id,
    },
    username: account.address,
    apiUrl: `${baseUrl}/jmap/api`,
    downloadUrl: `${baseUrl}/jmap/download/{accountId}/{blobId}/{name}?accept={type}`,
    uploadUrl: `${baseUrl}/jmap/upload/{accountId}`,
    eventSourceUrl: `${baseUrl}/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    state,
  }
}
