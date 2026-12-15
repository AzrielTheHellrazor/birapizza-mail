import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { silentLogger } from '../src/lib/logger.js'
import { categoryOf, LogSink, teeLogger } from '../src/logs/sink.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let sink: LogSink
beforeAll(async () => {
  // The sink needs the db, which setupTestApp creates; route the app's logger through a
  // late-bound tee so the app logs into the sink under test.
  const late: { sink?: LogSink } = {}
  const logger = {
    ...silentLogger,
    info: (m: string, f?: Record<string, unknown>) => late.sink?.push('info', m, f),
    warn: (m: string, f?: Record<string, unknown>) => late.sink?.push('warn', m, f),
    error: (m: string, f?: Record<string, unknown>) => late.sink?.push('error', m, f),
  }
  t = await setupTestApp({ logger })
  sink = new LogSink(t.db, { retentionDays: 30 })
  late.sink = sink
})
beforeEach(async () => {
  await sink.flush()
  await t.reset()
})
afterAll(() => t.close())

const logs = async (query = '') => {
  await sink.flush()
  const res = await t.admin('GET', `/admin/logs${query}`)
  expect(res.status).toBe(200)
  return res.json()
}

describe('log sink', () => {
  it('maps messages to categories', () => {
    expect(categoryOf('request')).toBe('http')
    expect(categoryOf('smtp delivered')).toBe('smtp_in')
    expect(categoryOf('outbound result')).toBe('outbound')
    expect(categoryOf('webhook gave up')).toBe('webhook')
    expect(categoryOf('listening')).toBe('system')
  })

  it('stores events with app and account ids pulled out of the fields', async () => {
    const appId = '11111111-1111-4111-8111-111111111111'
    sink.push('warn', 'outbound result', {
      app_id: appId,
      account_id: 'not-a-uuid',
      to: 'a@b.test',
      raw: Buffer.from('xyz'),
      err: new Error('boom'),
    })
    const { events } = await logs()
    const e = events.find((x: { message: string }) => x.message === 'outbound result')
    expect(e).toMatchObject({
      level: 'warn',
      category: 'outbound',
      app_id: appId,
      account_id: null,
      fields: { to: 'a@b.test', raw: '<3 bytes>', err: 'boom' },
    })
  })

  it('logs API requests with the app id, admin writes, but not health checks or admin reads', async () => {
    const { app, key } = await t.appWithKey('logged')
    await t.admin('GET', `/admin/apps/${app.id}`)
    await t.request('GET', '/v1/app', { token: key })
    await t.request('GET', '/health')
    await t.admin('GET', '/admin/logs')
    await t.admin('POST', '/admin/apps', { slug: 'audited-app', name: 'A' })
    const { events } = await logs('?category=http')
    const paths = events.map((e: { fields: { path: string } }) => e.fields.path)
    expect(paths).toContain('/v1/app')
    expect(paths).not.toContain('/health')
    expect(paths).not.toContain('/admin/logs')
    expect(paths).not.toContain(`/admin/apps/${app.id}`)
    expect(paths).toContain('/admin/apps')
    const v1 = events.find((e: { fields: { path: string } }) => e.fields.path === '/v1/app')
    expect(v1.app_id).toBe(app.id)
  })

  it('filters by level, category, app, text and time, and pages with before/after', async () => {
    const a = '22222222-2222-4222-8222-222222222222'
    for (let i = 0; i < 5; i++) sink.push('info', 'outbound result', { app_id: a, n: i })
    sink.push('error', 'smtp delivery failed', { error: 'disk full' })
    sink.push('warn', 'webhook gave up', { delivery_id: 'd1' })

    expect(
      (await logs('?level=warn')).events.map((e: { level: string }) => e.level).sort(),
    ).toEqual(['error', 'warn'])
    expect((await logs('?category=smtp_in,webhook')).events).toHaveLength(2)
    expect((await logs(`?app_id=${a}`)).events).toHaveLength(5)
    expect((await logs('?q=DISK')).events[0].message).toBe('smtp delivery failed')
    expect((await logs('?q=50%25')).events).toHaveLength(0)
    expect((await logs('?until=2000-01-01T00:00:00Z')).events).toHaveLength(0)

    const page1 = await logs(`?app_id=${a}&limit=3`)
    expect(page1.events).toHaveLength(3)
    expect(page1.next_before).toBe(page1.events[2].id)
    const page2 = await logs(`?app_id=${a}&limit=3&before=${page1.next_before}`)
    expect(page2.events).toHaveLength(2)
    expect(page2.next_before).toBeNull()

    const newest = page1.events[0].id
    sink.push('info', 'outbound result', { app_id: a, n: 99 })
    const tail = await logs(`?app_id=${a}&after=${newest}`)
    expect(tail.events.map((e: { fields: { n: number } }) => e.fields.n)).toEqual([99])
  })

  it('rejects bad filters', async () => {
    expect((await t.admin('GET', '/admin/logs?level=debug')).status).toBe(400)
    expect((await t.admin('GET', '/admin/logs?category=nope')).status).toBe(400)
    expect((await t.request('GET', '/admin/logs')).status).toBe(401)
  })

  it('counts events per level and category', async () => {
    sink.push('error', 'smtp delivery failed')
    sink.push('error', 'smtp delivery failed')
    await sink.flush()
    const res = await t.admin('GET', '/admin/logs/stats?hours=1')
    const { counts } = await res.json()
    expect(counts).toContainEqual({ level: 'error', category: 'smtp_in', count: 2 })
  })

  it('prunes events older than the retention window', async () => {
    sink.push('info', 'old one')
    sink.push('info', 'new one')
    await sink.flush()
    await t.db.execute(
      sql`update log_events set time = now() - interval '40 days' where message = 'old one'`,
    )
    expect(await sink.prune()).toBe(1)
    const { events } = await logs('?category=system')
    expect(events.map((e: { message: string }) => e.message)).toEqual(['new one'])
  })

  it('drops events past the buffer limit and records how many', async () => {
    const small = new LogSink(t.db, { maxBuffer: 2 })
    for (let i = 0; i < 5; i++) small.push('info', 'spam', { i })
    await small.flush()
    const { events } = await logs('?category=system')
    expect(events.filter((e: { message: string }) => e.message === 'spam')).toHaveLength(2)
    expect(
      events.find((e: { message: string }) => e.message.startsWith('log events dropped')).fields,
    ).toEqual({ count: 3 })
  })

  it('tee logger writes to both', async () => {
    const seen: string[] = []
    const base = { ...silentLogger, info: (m: string) => void seen.push(m) }
    teeLogger(base, sink).info('hello tee')
    expect(seen).toEqual(['hello tee'])
    expect((await logs('?q=hello%20tee')).events).toHaveLength(1)
  })
})
