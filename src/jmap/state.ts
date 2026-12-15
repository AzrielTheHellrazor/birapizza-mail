import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { jmapChanges } from '../db/schema.js'
import { accountOf, uint } from './args.js'
import { invalidArguments, MethodError } from './errors.js'
import type { JmapContext } from './types.js'

export type StateType = 'Mailbox' | 'Email' | 'Thread' | 'EmailSubmission' | 'Identity'

/** Current state of a data type: the highest modseq of its changes, `0` before the first one. */
export async function currentState(ctx: JmapContext, type: StateType): Promise<string> {
  const [row] = await ctx.db
    .select({ max: sql<string | null>`max(${jmapChanges.modseq})` })
    .from(jmapChanges)
    .where(and(eq(jmapChanges.accountId, ctx.account.id), eq(jmapChanges.type, type)))
  return String(row?.max ?? 0)
}

export interface Changes {
  oldState: string
  newState: string
  hasMoreChanges: boolean
  created: string[]
  updated: string[]
  destroyed: string[]
  /** True when every update in the range only changed mailbox counts. */
  countsOnly: boolean
}

const DEFAULT_MAX_CHANGES = 500
/** Change rows read per call; one object usually has several rows. */
const ROW_CAP = 10_000

/** Collapses the change log since `sinceState` into created / updated / destroyed ids. */
export async function changesSince(
  ctx: JmapContext,
  type: StateType,
  args: Record<string, unknown>,
): Promise<Changes> {
  accountOf(args, ctx)
  const since = args.sinceState
  if (typeof since !== 'string' || !/^\d{1,19}$/.test(since)) {
    throw new MethodError('cannotCalculateChanges', 'Unknown state')
  }
  const maxChanges = uint(args.maxChanges, 'maxChanges', DEFAULT_MAX_CHANGES)
  if (args.maxChanges !== undefined && args.maxChanges !== null && maxChanges === 0) {
    throw invalidArguments('maxChanges must be positive')
  }
  const limit = Math.min(maxChanges || DEFAULT_MAX_CHANGES, DEFAULT_MAX_CHANGES)
  const current = Number(await currentState(ctx, type))
  if (Number(since) > current)
    throw new MethodError('cannotCalculateChanges', 'State is newer than ours')

  // Read a bounded batch and stop before the object that would pass the limit.
  const rows = await ctx.db
    .select()
    .from(jmapChanges)
    .where(
      and(
        eq(jmapChanges.accountId, ctx.account.id),
        eq(jmapChanges.type, type),
        gt(jmapChanges.modseq, Number(since)),
      ),
    )
    .orderBy(asc(jmapChanges.modseq))
    .limit(ROW_CAP + 1)

  const objects = new Map<string, { created: boolean; destroyed: boolean; counts: boolean }>()
  let newState = Number(since)
  let hasMore = rows.length > ROW_CAP
  for (const r of rows.slice(0, ROW_CAP)) {
    if (!objects.has(r.objectId) && objects.size >= limit) {
      hasMore = true
      break
    }
    const o = objects.get(r.objectId) ?? { created: false, destroyed: false, counts: true }
    if (r.change === 'created') o.created = true
    if (r.change === 'destroyed') o.destroyed = true
    if (!r.countsOnly) o.counts = false
    objects.set(r.objectId, o)
    newState = r.modseq
  }
  if (hasMore && newState === Number(since)) {
    throw new MethodError('cannotCalculateChanges', 'Too many changes')
  }
  const created: string[] = []
  const updated: string[] = []
  const destroyed: string[] = []
  let countsOnly = true
  for (const [id, o] of objects) {
    if (o.created && o.destroyed) continue
    if (o.destroyed) destroyed.push(id)
    else if (o.created) created.push(id)
    else {
      updated.push(id)
      if (!o.counts) countsOnly = false
    }
  }
  return {
    oldState: since,
    newState: String(newState),
    hasMoreChanges: hasMore,
    created,
    updated,
    destroyed,
    countsOnly: countsOnly && updated.length > 0,
  }
}
