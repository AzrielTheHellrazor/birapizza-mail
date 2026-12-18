import { jmapVacation, type VacationPatch, VacationService } from '../../services/vacation.js'
import { accountOf, getIds, propertyList } from '../args.js'
import { invalidArguments, MethodError } from '../errors.js'
import { SetError } from '../set.js'
import { type JmapContext, type MethodDef, VACATION } from '../types.js'

/** The only VacationResponse id (RFC 8621 8). */
const SINGLETON = 'singleton'
const PROPERTIES = [
  'id',
  'isEnabled',
  'fromDate',
  'toDate',
  'subject',
  'textBody',
  'htmlBody',
] as const

const stateOf = (updatedAt: Date) => String(updatedAt.getTime())

export const vacationGet: MethodDef = {
  capability: VACATION,
  async handler(args, ctx) {
    const accountId = accountOf(args, ctx)
    const ids = getIds(args, ctx) ?? [SINGLETON]
    const props = propertyList(args.properties, PROPERTIES, PROPERTIES)
    const v = await new VacationService(ctx.db).get(ctx.account.id)
    const full: Record<string, unknown> = jmapVacation(v)
    return {
      accountId,
      state: stateOf(v.updatedAt),
      list: ids.includes(SINGLETON)
        ? [Object.fromEntries(['id', ...props].map((p) => [p, full[p]]))]
        : [],
      notFound: ids.filter((id) => id !== SINGLETON),
    }
  },
}

function patchOf(obj: Record<string, unknown>): VacationPatch {
  const out: VacationPatch = {}
  const bad: string[] = []
  const text = (k: string, max: number) => {
    const v = obj[k]
    if (v !== null && (typeof v !== 'string' || v.length > max)) bad.push(k)
    return v as string | null
  }
  const date = (k: string) => {
    const v = obj[k]
    if (v === null) return null
    if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) {
      bad.push(k)
      return null
    }
    return new Date(v)
  }
  for (const k of Object.keys(obj)) {
    if (k === 'isEnabled') {
      if (typeof obj.isEnabled !== 'boolean') bad.push(k)
      out.isEnabled = obj.isEnabled as boolean
    } else if (k === 'fromDate') out.fromDate = date(k)
    else if (k === 'toDate') out.toDate = date(k)
    else if (k === 'subject') out.subject = text(k, 250)
    else if (k === 'textBody') out.textBody = text(k, 20_000)
    else if (k === 'htmlBody') out.htmlBody = text(k, 100_000)
    else if (k !== 'id') bad.push(k)
  }
  if (bad.length) throw new SetError('invalidProperties', 'Bad properties', bad)
  return out
}

/** Only `update: { singleton: {...} }` is allowed (RFC 8621 8.2). */
export const vacationSet: MethodDef = {
  capability: VACATION,
  async handler(args, ctx: JmapContext) {
    const accountId = accountOf(args, ctx)
    const service = new VacationService(ctx.db)
    const oldState = stateOf((await service.get(ctx.account.id)).updatedAt)
    if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) {
      throw new MethodError('stateMismatch')
    }
    const notCreated: Record<string, unknown> = {}
    const updated: Record<string, null> = {}
    const notUpdated: Record<string, unknown> = {}
    const notDestroyed: Record<string, unknown> = {}
    const create = (args.create ?? {}) as Record<string, unknown>
    const update = (args.update ?? {}) as Record<string, unknown>
    if (typeof create !== 'object' || typeof update !== 'object') {
      throw invalidArguments('create and update must be objects')
    }
    for (const cid of Object.keys(create)) {
      notCreated[cid] = { type: 'singleton', description: 'There is only one VacationResponse' }
    }
    for (const id of Array.isArray(args.destroy) ? (args.destroy as string[]) : []) {
      notDestroyed[id] = {
        type: 'singleton',
        description: 'The VacationResponse cannot be destroyed',
      }
    }
    let newState = oldState
    for (const [id, patch] of Object.entries(update)) {
      if (id !== SINGLETON) {
        notUpdated[id] = { type: 'notFound' }
        continue
      }
      try {
        if (!patch || typeof patch !== 'object') throw new SetError('invalidPatch')
        const v = await service.set(ctx.account.id, patchOf(patch as Record<string, unknown>))
        newState = stateOf(v.updatedAt)
        updated[id] = null
      } catch (err) {
        if (err instanceof SetError) notUpdated[id] = err.toJSON()
        else if (err instanceof RangeError) {
          notUpdated[id] = {
            type: 'invalidProperties',
            description: err.message,
            properties: ['toDate'],
          }
        } else throw err
      }
    }
    return {
      accountId,
      oldState,
      newState,
      created: null,
      updated: Object.keys(updated).length ? updated : null,
      destroyed: null,
      notCreated: Object.keys(notCreated).length ? notCreated : null,
      notUpdated: Object.keys(notUpdated).length ? notUpdated : null,
      notDestroyed: Object.keys(notDestroyed).length ? notDestroyed : null,
    }
  },
}
