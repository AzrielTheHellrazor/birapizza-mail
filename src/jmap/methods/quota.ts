import { QUOTA_WARN_RATIO, QuotaService } from '../../services/quota.js'
import { accountOf, getIds, propertyList } from '../args.js'
import { MethodError } from '../errors.js'
import { type JmapContext, type MethodDef, QUOTA } from '../types.js'

/** The one quota of an account: its storage (RFC 9425). */
const QUOTA_ID = 'storage'
const PROPERTIES = [
  'id',
  'name',
  'resourceType',
  'scope',
  'used',
  'hardLimit',
  'warnLimit',
  'softLimit',
  'types',
  'description',
] as const

async function load(ctx: JmapContext) {
  const u = await new QuotaService(ctx.db).usage(ctx.account.id)
  const quota = {
    id: QUOTA_ID,
    name: 'Mail storage',
    resourceType: 'octets',
    scope: 'account',
    used: u.usedBytes,
    hardLimit: u.limitBytes,
    warnLimit: Math.floor(u.limitBytes * QUOTA_WARN_RATIO),
    softLimit: null,
    types: ['Email'],
    description: null,
  }
  // Opaque, but changes exactly when the quota object does.
  return { quota, state: `${u.usedBytes}.${u.limitBytes}` }
}

export const quotaGet: MethodDef = {
  capability: QUOTA,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx) ?? [QUOTA_ID]
    const props = propertyList(args.properties, PROPERTIES, PROPERTIES)
    const { quota, state } = await load(ctx)
    const pick = (q: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(q).filter(([k]) => k === 'id' || props.includes(k)))
    return {
      accountId,
      state,
      list: ids.includes(QUOTA_ID) ? [pick(quota)] : [],
      notFound: ids.filter((id) => id !== QUOTA_ID),
    }
  },
}

export const quotaChanges: MethodDef = {
  capability: QUOTA,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    if (typeof args.sinceState !== 'string') throw new MethodError('invalidArguments', 'sinceState')
    const { state } = await load(ctx)
    return {
      accountId,
      oldState: args.sinceState,
      newState: state,
      hasMoreChanges: false,
      created: [],
      updated: args.sinceState === state ? [] : [QUOTA_ID],
      destroyed: [],
    }
  },
}

export const quotaQuery: MethodDef = {
  capability: QUOTA,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const { state } = await load(ctx)
    return {
      accountId,
      queryState: state,
      canCalculateChanges: false,
      position: 0,
      ids: [QUOTA_ID],
      total: 1,
    }
  },
}

export const quotaQueryChanges: MethodDef = {
  capability: QUOTA,
  async handler(args, ctx) {
    accountOf(args, ctx)
    throw new MethodError('cannotCalculateChanges', 'Re-run the query')
  },
}
