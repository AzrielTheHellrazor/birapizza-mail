import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { setupTestApp } from './helpers.js'
import { jmapAccount } from './jmap-helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(async () => {
  await t.reset()
})
afterAll(async () => {
  await t.close()
})

/** Reads SSE events off a streaming response. */
function events(res: Response) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  return async function next(timeoutMs = 3000): Promise<{ event: string; data: unknown }> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end !== -1) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message'
        const data = /^data: (.*)$/m.exec(block)?.[1] ?? 'null'
        return { event, data: JSON.parse(data) }
      }
      const left = deadline - Date.now()
      if (left <= 0) throw new Error('no event')
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('no event')), left)),
      ])
      if (chunk.done) throw new Error('stream ended')
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  }
}

describe('JMAP push', () => {
  it('sends the current state, then each change', async () => {
    const s = await jmapAccount(t)
    const abort = new AbortController()
    const res = await t.app.request('/jmap/eventsource?types=*&closeafter=no&ping=0', {
      headers: { authorization: s.auth },
      signal: abort.signal,
    })
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/)
    const next = events(res)
    const first = await next()
    expect(first.event).toBe('state')
    const initial = (first.data as { changed: Record<string, Record<string, string>> }).changed[
      s.account.id
    ]
    expect(initial).toMatchObject({ Email: '0', Mailbox: expect.any(String) })

    await s.deliver('From: veli@example.com\r\nSubject: push\r\n\r\nselam\r\n')
    const second = await next()
    const changed = (second.data as { changed: Record<string, Record<string, string>> }).changed[
      s.account.id
    ]
    expect(Object.keys(changed ?? {}).sort()).toEqual(['Email', 'Mailbox', 'Thread'])
    const [, emails] = await s.call('Email/get', { ids: [] })
    expect(changed?.Email).toBe(emails.state)
    abort.abort()
  })

  it('filters types and can close after the first state', async () => {
    const s = await jmapAccount(t)
    const res = await t.app.request('/jmap/eventsource?types=Email&closeafter=state&ping=0', {
      headers: { authorization: s.auth },
    })
    const next = events(res)
    const first = await next()
    expect((first.data as { changed: Record<string, object> }).changed[s.account.id]).toEqual({
      Email: '0',
    })
    await expect(next(500)).rejects.toThrow(/stream ended|no event/)
  })
})
