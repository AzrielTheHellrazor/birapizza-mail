import { eq, sql } from 'drizzle-orm'
import type { Db, Listen } from '../db/client.js'
import { jmapChanges } from '../db/schema.js'
import type { Logger } from '../lib/logger.js'

type Listener = () => void

/**
 * Fans out change notifications (Postgres NOTIFY from the change log) to EventSource clients.
 * LISTEN starts with the first subscriber, so processes without push clients hold no extra
 * connection.
 */
export class PushHub {
  private readonly listeners = new Map<string, Set<Listener>>()
  private starting: Promise<void> | null = null

  constructor(
    private readonly listen: Listen | undefined,
    private readonly logger: Logger,
  ) {}

  async subscribe(accountId: string, fn: Listener): Promise<() => void> {
    await this.start()
    let set = this.listeners.get(accountId)
    if (!set) {
      set = new Set()
      this.listeners.set(accountId, set)
    }
    set.add(fn)
    return () => {
      set.delete(fn)
      if (set.size === 0) this.listeners.delete(accountId)
    }
  }

  count(accountId: string): number {
    return this.listeners.get(accountId)?.size ?? 0
  }

  /** Wakes the account's subscribers; the NOTIFY handler calls this. */
  notify(accountId: string): void {
    for (const fn of this.listeners.get(accountId) ?? []) {
      try {
        fn()
      } catch (err) {
        this.logger.error('push listener failed', { error: String(err) })
      }
    }
  }

  private start(): Promise<void> {
    if (!this.listen) return Promise.resolve()
    this.starting ??= this.listen('jmap_changes', (payload) => this.notify(payload))
      .then(() => undefined)
      .catch((err) => {
        this.starting = null
        throw err
      })
    return this.starting
  }
}

/** Current state of every type for the account. */
export async function allStates(db: Db, accountId: string): Promise<Record<string, string>> {
  const rows = await db
    .select({ type: jmapChanges.type, max: sql<string>`max(${jmapChanges.modseq})` })
    .from(jmapChanges)
    .where(eq(jmapChanges.accountId, accountId))
    .groupBy(jmapChanges.type)
  const out: Record<string, string> = {
    Mailbox: '0',
    Email: '0',
    Thread: '0',
    EmailSubmission: '0',
    Identity: '0',
  }
  for (const r of rows) out[r.type] = String(r.max)
  return out
}
