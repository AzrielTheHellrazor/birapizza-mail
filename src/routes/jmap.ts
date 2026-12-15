import type { Context } from 'hono'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Db } from '../db/client.js'
import { type App, jmapUploads, type MailAccount } from '../db/schema.js'
import { AccountAuthenticator } from '../jmap/auth.js'
import { readBlob } from '../jmap/blobs.js'
import { dispatch, parseRequest } from '../jmap/dispatch.js'
import { RequestError } from '../jmap/errors.js'
import { METHODS } from '../jmap/methods/index.js'
import { sessionResource } from '../jmap/session.js'
import { CORE, DEFAULT_LIMITS, type JmapLimits, MAIL, SUBMISSION } from '../jmap/types.js'
import type { Logger } from '../lib/logger.js'
import type { OutboundQueue } from '../outbound/queue.js'
import type { MessageStore } from '../services/messages.js'
import type { BlobStore } from '../store/blobs.js'

type JmapEnv = { Variables: { account: MailAccount; app: App } }

export interface JmapDeps {
  db: Db
  store: MessageStore
  blobs: BlobStore
  logger: Logger
  maxMessageBytes: number
  queue: OutboundQueue
  limits?: JmapLimits
}

const KNOWN = new Set([CORE, MAIL, SUBMISSION])

/** Public base URL as the client sees it (Traefik terminates TLS and sets X-Forwarded-*). */
function baseUrl(c: Context): string {
  const url = new URL(c.req.url)
  const proto =
    c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.slice(0, -1)
  const host =
    c.req.header('x-forwarded-host')?.split(',')[0]?.trim() || c.req.header('host') || url.host
  return `${proto}://${host}`
}

function problem(c: Context, err: RequestError) {
  return c.body(JSON.stringify(err.toJSON()), err.status as 400, {
    'content-type': 'application/problem+json',
  })
}

const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp)|text\/plain|application\/pdf)$/

/**
 * JMAP (RFC 8620 core, RFC 8621 mail) for desktop and web clients. Users log in with their mail
 * address and password (HTTP Basic); each login sees exactly one account, its own.
 */
export function jmapRoutes(deps: JmapDeps) {
  const limits = deps.limits ?? DEFAULT_LIMITS
  const auth = new AccountAuthenticator(deps.db)
  const app = new Hono<JmapEnv>()

  app.use(
    '*',
    cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type'], maxAge: 86400 }),
  )

  app.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return next()
    const result = await auth.authenticate(c.req.header('authorization'))
    if (!result.ok) {
      const status = result.reason === 'locked' ? 429 : result.reason === 'suspended' ? 403 : 401
      return c.json(
        {
          type: 'about:blank',
          status,
          detail: status === 401 ? 'Invalid credentials' : result.reason,
        },
        status,
        status === 401 ? { 'WWW-Authenticate': 'Basic realm="biramail", charset="UTF-8"' } : {},
      )
    }
    c.set('account', result.account)
    c.set('app', result.app)
    await next()
  })

  const session = (c: Context<JmapEnv>) =>
    c.json(sessionResource(c.get('account'), baseUrl(c), limits, deps.maxMessageBytes), 200, {
      'cache-control': 'no-cache, no-store',
    })
  app.get('/session', session)

  app.post('/api', async (c) => {
    const length = Number(c.req.header('content-length') ?? 0)
    if (length > limits.maxSizeRequest) {
      return problem(
        c,
        new RequestError('limit', 400, 'Request too large', { limit: 'maxSizeRequest' }),
      )
    }
    const text = await c.req.text()
    if (Buffer.byteLength(text) > limits.maxSizeRequest) {
      return problem(
        c,
        new RequestError('limit', 400, 'Request too large', { limit: 'maxSizeRequest' }),
      )
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return problem(c, new RequestError('notJSON', 400, 'The body is not valid JSON'))
    }
    let request: ReturnType<typeof parseRequest>
    try {
      request = parseRequest(body, KNOWN, limits.maxCallsInRequest)
    } catch (err) {
      if (err instanceof RequestError) return problem(c, err)
      throw err
    }
    const account = c.get('account')
    const result = await dispatch(
      request,
      METHODS,
      {
        db: deps.db,
        store: deps.store,
        blobs: deps.blobs,
        account,
        app: c.get('app'),
        limits,
        logger: deps.logger,
        createdIds: new Map(),
        implicit: [],
        queue: deps.queue,
      },
      (err, method) =>
        deps.logger.error('jmap method failed', {
          method,
          account_id: account.id,
          error: String(err),
          stack: (err as Error)?.stack,
        }),
    )
    const s = sessionResource(account, baseUrl(c), limits, deps.maxMessageBytes)
    return c.json({ ...result, sessionState: s.state })
  })

  app.post('/upload/:accountId', async (c) => {
    const account = c.get('account')
    if (c.req.param('accountId') !== account.id) {
      return c.json({ type: 'about:blank', status: 404, detail: 'Account not found' }, 404)
    }
    const tooLarge = () =>
      problem(c, new RequestError('limit', 400, 'Upload too large', { limit: 'maxSizeUpload' }))
    if (Number(c.req.header('content-length') ?? 0) > limits.maxSizeUpload) return tooLarge()
    const data = Buffer.from(await c.req.arrayBuffer())
    if (data.length > limits.maxSizeUpload) return tooLarge()
    const requested = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    const type = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(requested)
      ? requested
      : 'application/octet-stream'
    const blobId = await deps.blobs.put(data)
    await deps.db
      .insert(jmapUploads)
      .values({ accountId: account.id, blobId, type, size: data.length })
      .onConflictDoNothing()
    return c.json({ accountId: account.id, blobId, type, size: data.length }, 201)
  })

  app.get('/download/:accountId/:blobId/:name', async (c) => {
    const account = c.get('account')
    const { accountId, blobId, name } = c.req.param()
    const notFound = () =>
      c.json({ type: 'about:blank', status: 404, detail: 'Blob not found' }, 404)
    if (accountId !== account.id) return notFound()
    const data = await readBlob(deps.db, deps.blobs, account.id, blobId)
    if (!data) return notFound()
    const requested = c.req.query('accept') || 'application/octet-stream'
    const type = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(requested)
      ? requested.toLowerCase()
      : 'application/octet-stream'
    // Never let a downloaded blob render as active content on our origin.
    const disposition = SAFE_INLINE.test(type) ? 'inline' : 'attachment'
    return c.body(new Uint8Array(data), 200, {
      'content-type': type,
      'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'private, immutable, max-age=31536000',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    })
  })

  return app
}
