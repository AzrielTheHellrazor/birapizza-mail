import { accountOf } from './args.js'
import { invalidArguments, MethodError } from './errors.js'
import { currentState, type StateType } from './state.js'
import type { JmapContext } from './types.js'

/** A per-object failure of a /set call (RFC 8620 section 5.3). */
export class SetError extends Error {
  constructor(
    readonly type: string,
    description?: string,
    readonly properties?: string[],
  ) {
    super(description ?? type)
  }

  toJSON(): Record<string, unknown> {
    return {
      type: this.type,
      ...(this.message !== this.type ? { description: this.message } : {}),
      ...(this.properties ? { properties: this.properties } : {}),
    }
  }
}

export const invalidProps = (props: string[], description?: string) =>
  new SetError('invalidProperties', description, props)

export interface SetHandlers {
  create?: (creationId: string, obj: Record<string, unknown>) => Promise<Record<string, unknown>>
  update?: (id: string, patch: Record<string, unknown>) => Promise<Record<string, unknown> | null>
  destroy?: (id: string) => Promise<void>
}

function objectMap(v: unknown, name: string): Record<string, Record<string, unknown>> {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw invalidArguments(`${name} must be an object`)
  for (const [k, o] of Object.entries(v)) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      throw invalidArguments(`${name}.${k} must be an object`)
    }
  }
  return v as Record<string, Record<string, unknown>>
}

/** `#creationId` → the id created earlier in this request. */
export function resolveId(ctx: JmapContext, id: string): string | null {
  return id.startsWith('#') ? (ctx.createdIds.get(id.slice(1)) ?? null) : id
}

/**
 * Runs a standard /set call: creates, then updates, then destroys (RFC 8620 section 5.3), each
 * object on its own so one failure does not stop the rest.
 */
export async function runSet(
  args: Record<string, unknown>,
  ctx: JmapContext,
  type: StateType,
  handlers: SetHandlers,
): Promise<Record<string, unknown>> {
  const accountId = accountOf(args, ctx)
  const create = objectMap(args.create, 'create')
  const update = objectMap(args.update, 'update')
  const destroy = args.destroy ?? []
  if (!Array.isArray(destroy) || !destroy.every((d) => typeof d === 'string')) {
    throw invalidArguments('destroy must be a list of ids')
  }
  const total = Object.keys(create).length + Object.keys(update).length + destroy.length
  if (total > ctx.limits.maxObjectsInSet) throw new MethodError('requestTooLarge')

  const oldState = await currentState(ctx, type)
  if (args.ifInState !== undefined && args.ifInState !== null && args.ifInState !== oldState) {
    throw new MethodError('stateMismatch')
  }

  const fail = (err: unknown): Record<string, unknown> => {
    if (err instanceof SetError) return err.toJSON()
    ctx.logger.error('jmap set failed', { type, error: String(err), stack: (err as Error)?.stack })
    return { type: 'serverFail' }
  }

  const created: Record<string, unknown> = {}
  const notCreated: Record<string, unknown> = {}
  for (const [cid, obj] of Object.entries(create)) {
    try {
      if (!handlers.create) throw new SetError('forbidden', 'Create is not supported')
      const result = await handlers.create(cid, obj)
      created[cid] = result
      ctx.createdIds.set(cid, String(result.id))
    } catch (err) {
      notCreated[cid] = fail(err)
    }
  }
  const updated: Record<string, unknown> = {}
  const notUpdated: Record<string, unknown> = {}
  for (const [rawId, patch] of Object.entries(update)) {
    const id = resolveId(ctx, rawId)
    try {
      if (!id) throw new SetError('notFound')
      if (!handlers.update) throw new SetError('forbidden', 'Update is not supported')
      updated[id] = await handlers.update(id, patch)
    } catch (err) {
      notUpdated[rawId] = fail(err)
    }
  }
  const destroyed: string[] = []
  const notDestroyed: Record<string, unknown> = {}
  for (const rawId of destroy as string[]) {
    const id = resolveId(ctx, rawId)
    try {
      if (!id) throw new SetError('notFound')
      if (!handlers.destroy) throw new SetError('forbidden', 'Destroy is not supported')
      await handlers.destroy(id)
      destroyed.push(id)
    } catch (err) {
      notDestroyed[rawId] = fail(err)
    }
  }
  const has = (o: Record<string, unknown>) => (Object.keys(o).length ? o : null)
  return {
    accountId,
    oldState,
    newState: await currentState(ctx, type),
    created: has(created),
    updated: has(updated),
    destroyed: destroyed.length ? destroyed : null,
    notCreated: has(notCreated),
    notUpdated: has(notUpdated),
    notDestroyed: has(notDestroyed),
  }
}

/**
 * Applies a JMAP PatchObject to a map property like `keywords` or `mailboxIds`: either the whole
 * value (`keywords`) or single entries (`keywords/$seen`: true | null).
 */
export function patchMap(
  current: Set<string>,
  patch: Record<string, unknown>,
  prop: string,
): Set<string> | null {
  let next: Set<string> | null = null
  const whole = patch[prop]
  if (whole !== undefined) {
    if (!whole || typeof whole !== 'object' || Array.isArray(whole)) throw invalidProps([prop])
    if (!Object.values(whole).every((v) => v === true)) throw invalidProps([prop])
    next = new Set(Object.keys(whole))
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!key.startsWith(`${prop}/`)) continue
    if (whole !== undefined) throw new SetError('invalidPatch', `${prop} set twice`)
    next ??= new Set(current)
    const entry = key
      .slice(prop.length + 1)
      .replace(/~1/g, '/')
      .replace(/~0/g, '~')
    if (value === true) next.add(entry)
    else if (value === null) next.delete(entry)
    else throw invalidProps([key])
  }
  return next
}
