import { MethodError, RequestError } from './errors.js'
import { CORE, type Invocation, type JmapContext, type MethodDef } from './types.js'

interface ResultReference {
  resultOf: string
  name: string
  path: string
}

function isReference(v: unknown): v is ResultReference {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.resultOf === 'string' && typeof r.name === 'string' && typeof r.path === 'string'
}

/** Evaluates a JSON Pointer with JMAP's `*` extension (RFC 8620 section 3.7). */
export function evaluatePointer(value: unknown, path: string): unknown {
  if (path === '') return value
  if (!path.startsWith('/')) throw new MethodError('invalidResultReference', `Bad path ${path}`)
  const tokens = path
    .slice(1)
    .split('/')
    .map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'))
  const walk = (v: unknown, i: number): unknown => {
    if (i === tokens.length) return v
    const token = tokens[i] as string
    if (Array.isArray(v)) {
      if (token === '*') {
        return v.flatMap((item) => {
          const r = walk(item, i + 1)
          return Array.isArray(r) ? r : [r]
        })
      }
      if (!/^\d+$/.test(token) || Number(token) >= v.length) {
        throw new MethodError('invalidResultReference', `No item ${token} in ${path}`)
      }
      return walk(v[Number(token)], i + 1)
    }
    if (v && typeof v === 'object' && Object.hasOwn(v, token)) {
      return walk((v as Record<string, unknown>)[token], i + 1)
    }
    throw new MethodError('invalidResultReference', `Path ${path} not found`)
  }
  return walk(value, 0)
}

function resolveReferences(
  args: Record<string, unknown>,
  responses: Invocation[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (!key.startsWith('#')) {
      out[key] = value
      continue
    }
    const plain = key.slice(1)
    if (Object.hasOwn(args, plain)) {
      throw new MethodError('invalidArguments', `Both ${key} and ${plain} given`)
    }
    if (!isReference(value)) throw new MethodError('invalidResultReference', `Bad ${key}`)
    const source = responses.find((r) => r[2] === value.resultOf && r[0] === value.name)
    if (!source) {
      throw new MethodError(
        'invalidResultReference',
        `No ${value.name} response for ${value.resultOf}`,
      )
    }
    out[plain] = evaluatePointer(source[1], value.path)
  }
  return out
}

export interface JmapRequest {
  using: string[]
  methodCalls: Invocation[]
  createdIds?: Record<string, string>
}

/** Checks the request shape (RFC 8620 section 3.3) or throws a request-level error. */
export function parseRequest(body: unknown, known: Set<string>, maxCalls: number): JmapRequest {
  const b = body as Partial<JmapRequest> | null
  const callsOk =
    Array.isArray(b?.methodCalls) &&
    b.methodCalls.every(
      (c) =>
        Array.isArray(c) &&
        c.length === 3 &&
        typeof c[0] === 'string' &&
        typeof c[2] === 'string' &&
        !!c[1] &&
        typeof c[1] === 'object' &&
        !Array.isArray(c[1]),
    )
  if (!b || typeof b !== 'object' || !Array.isArray(b.using) || !callsOk) {
    throw new RequestError('notRequest', 400, 'The body is not a valid JMAP request')
  }
  if (!b.using.every((u) => typeof u === 'string')) {
    throw new RequestError('notRequest', 400, '"using" must be a list of strings')
  }
  const unknown = b.using.filter((u) => !known.has(u))
  if (unknown.length > 0) {
    throw new RequestError('unknownCapability', 400, `Unknown capability: ${unknown.join(', ')}`)
  }
  if ((b.methodCalls as Invocation[]).length > maxCalls) {
    throw new RequestError('limit', 400, 'Too many method calls', { limit: 'maxCallsInRequest' })
  }
  return b as JmapRequest
}

/** Runs the method calls in order and collects their responses. */
export async function dispatch(
  request: JmapRequest,
  methods: Record<string, MethodDef>,
  ctx: JmapContext,
  onUnexpected: (err: unknown, method: string) => void,
): Promise<{ methodResponses: Invocation[]; createdIds?: Record<string, string> }> {
  for (const [k, v] of Object.entries(request.createdIds ?? {})) ctx.createdIds.set(k, v)
  const using = new Set([CORE, ...request.using])
  const responses: Invocation[] = []
  for (const [name, rawArgs, callId] of request.methodCalls) {
    try {
      const def = Object.hasOwn(methods, name) ? methods[name] : undefined
      if (!def || !using.has(def.capability)) {
        throw new MethodError('unknownMethod', `Unknown method ${name}`)
      }
      const args = resolveReferences(rawArgs, responses)
      ctx.implicit.length = 0
      const result = await def.handler(args, ctx)
      responses.push([name, result, callId])
      for (const [n, a] of ctx.implicit) responses.push([n, a, callId])
    } catch (err) {
      if (err instanceof MethodError) {
        responses.push(['error', err.toJSON(), callId])
        ctx.implicit.length = 0
      } else {
        onUnexpected(err, name)
        responses.push(['error', { type: 'serverFail' }, callId])
      }
    }
  }
  return {
    methodResponses: responses,
    ...(request.createdIds ? { createdIds: Object.fromEntries(ctx.createdIds) } : {}),
  }
}
