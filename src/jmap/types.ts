import type { Db } from '../db/client.js'
import type { App, MailAccount } from '../db/schema.js'
import type { Logger } from '../lib/logger.js'
import type { OutboundQueue } from '../outbound/queue.js'
import type { MessageStore } from '../services/messages.js'
import type { BlobStore } from '../store/blobs.js'

export type Invocation = [name: string, args: Record<string, unknown>, callId: string]

export const CORE = 'urn:ietf:params:jmap:core'
export const MAIL = 'urn:ietf:params:jmap:mail'
export const SUBMISSION = 'urn:ietf:params:jmap:submission'
export const QUOTA = 'urn:ietf:params:jmap:quota'
export const VACATION = 'urn:ietf:params:jmap:vacationresponse'

export interface JmapLimits {
  maxSizeUpload: number
  maxConcurrentUpload: number
  maxSizeRequest: number
  maxConcurrentRequests: number
  maxCallsInRequest: number
  maxObjectsInGet: number
  maxObjectsInSet: number
}

export const DEFAULT_LIMITS: JmapLimits = {
  maxSizeUpload: 50_000_000,
  maxConcurrentUpload: 4,
  maxSizeRequest: 10_000_000,
  maxConcurrentRequests: 4,
  maxCallsInRequest: 32,
  maxObjectsInGet: 500,
  maxObjectsInSet: 500,
}

/** What a method handler can use. One authenticated user owns exactly one mail account. */
export interface JmapContext {
  db: Db
  store: MessageStore
  blobs: BlobStore
  account: MailAccount
  app: App
  limits: JmapLimits
  logger: Logger
  /** Ids the client assigned with `#creationId`, filled by /set methods. */
  createdIds: Map<string, string>
  /** Responses a method adds after its own, like the implicit Email/set of EmailSubmission/set. */
  implicit: [name: string, args: Record<string, unknown>][]
  queue: OutboundQueue
}

export type MethodHandler = (
  args: Record<string, unknown>,
  ctx: JmapContext,
) => Promise<Record<string, unknown>>

/** A handler's declared capability: calls fail with unknownMethod unless the request uses it. */
export interface MethodDef {
  capability: string
  handler: MethodHandler
}
