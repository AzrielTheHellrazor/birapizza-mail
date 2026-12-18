import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { type AddressInfo, connect, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ImapFlow } from 'imapflow'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mailAccounts } from '../src/db/schema.js'
import { createImapServer } from '../src/imap/server.js'
import { ImapStore } from '../src/imap/store.js'
import { AccountAuthenticator } from '../src/jmap/auth.js'
import { PushHub } from '../src/jmap/push.js'
import { silentLogger } from '../src/lib/logger.js'
import { MessageStore } from '../src/services/messages.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let store: MessageStore
let server: Server
let port: number
let tlsServer: Server
let tlsPort: number
const clients: ImapFlow[] = []

/** imapflow returns `false` on failure. */
function must<T>(v: T | false | undefined): T {
  if (v === false || v === undefined) throw new Error('IMAP call failed')
  return v
}

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))
  return (s.address() as AddressInfo).port
}

beforeAll(async () => {
  t = await setupTestApp()
  store = new MessageStore(t.db, t.blobs)
  const common = {
    hostname: 'mx.example.test',
    store: new ImapStore(t.db, store),
    authenticator: new AccountAuthenticator(t.db),
    logger: silentLogger,
    maxMessageBytes: 64 * 1024,
  }
  // Push via LISTEN needs the real listener; the helper exposes the db only, so build one.
  const { createDb } = await import('../src/db/client.js')
  const url =
    process.env.TEST_DATABASE_URL ?? 'postgres://biramail:biramail@localhost:5432/biramail_test'
  const { listen: pgListen } = createDb(url, { max: 1 })
  server = createImapServer({
    ...common,
    allowInsecureAuth: true,
    push: new PushHub(pgListen, silentLogger),
  })
  port = await listen(server)

  const dir = mkdtempSync(join(tmpdir(), 'imap-tls-'))
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=mx.example.test',
      '-keyout',
      join(dir, 'k.pem'),
      '-out',
      join(dir, 'c.pem'),
    ],
    { stdio: 'ignore' },
  )
  tlsServer = createImapServer({
    ...common,
    tls: { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) },
  })
  tlsPort = await listen(tlsServer)
})
beforeEach(() => t.reset())
afterAll(async () => {
  for (const c of clients) await c.logout().catch(() => {})
  await new Promise((r) => server.close(r))
  await new Promise((r) => tlsServer.close(r))
  await t.close()
})

const PASSWORD = 'correct horse battery'

async function account(slug = 'imapapp', local = 'ali') {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: local, password: PASSWORD },
  })
  const { account } = await res.json()
  return { ...a, account, address: account.address as string }
}

async function client(user: string, opts: { port?: number; starttls?: boolean } = {}) {
  const c = new ImapFlow({
    host: '127.0.0.1',
    port: opts.port ?? port,
    secure: false,
    doSTARTTLS: opts.starttls ?? false,
    tls: { rejectUnauthorized: false },
    auth: { user, pass: PASSWORD },
    logger: false,
  })
  await c.connect()
  clients.push(c)
  return c
}

const mail = (subject: string, body = 'Merhaba dünya', extra = '') =>
  Buffer.from(
    `From: Veli <veli@example.org>\r\nTo: ali@imapapp.mail.example.test\r\nSubject: ${subject}\r\n` +
      `Date: Tue, 15 Dec 2026 19:00:00 +0000\r\nMessage-ID: <${subject}@example.org>\r\n${extra}` +
      `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${body}\r\n`,
  )

/** Raw protocol access for edge cases. */
async function rawSession(p = port) {
  const sock = connect(p, '127.0.0.1')
  let buf = ''
  sock.on('data', (d) => {
    buf += d.toString()
  })
  const waitFor = async (re: RegExp) => {
    for (let i = 0; i < 100; i++) {
      if (re.test(buf)) return buf
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error(`timeout waiting for ${re}: ${buf}`)
  }
  await waitFor(/^\* OK/)
  return {
    send: (s: string) => sock.write(s),
    waitFor,
    take: () => {
      const b = buf
      buf = ''
      return b
    },
    close: () => sock.destroy(),
  }
}

describe('IMAP', () => {
  it('lists mailboxes with special-use attributes', async () => {
    const a = await account()
    const c = await client(a.address)
    const boxes = await c.list()
    const byPath = Object.fromEntries(boxes.map((b) => [b.path, b.specialUse ?? null]))
    expect(byPath).toMatchObject({
      INBOX: '\\Inbox',
      Sent: '\\Sent',
      Drafts: '\\Drafts',
      Junk: '\\Junk',
      Trash: '\\Trash',
    })
  })

  it('rejects bad passwords', async () => {
    const a = await account()
    const c = new ImapFlow({
      host: '127.0.0.1',
      port,
      secure: false,
      auth: { user: a.address, pass: 'nope' },
      logger: false,
    })
    await expect(c.connect()).rejects.toThrow()
  })

  it('fetches delivered mail: envelope, structure, body, flags', async () => {
    const a = await account()
    await store.deliver(a.account.id, mail('first'))
    await store.deliver(a.account.id, mail('second', 'ikinci', 'Cc: x@example.net\r\n'))
    const c = await client(a.address)
    const box = await c.mailboxOpen('INBOX')
    expect(box.exists).toBe(2)
    expect(box.uidNext).toBe(3)

    const msgs = await c.fetchAll('1:*', {
      uid: true,
      envelope: true,
      flags: true,
      bodyStructure: true,
      size: true,
      internalDate: true,
    })
    expect(msgs.map((m) => m.uid)).toEqual([1, 2])
    expect(msgs[1]?.envelope?.subject).toBe('second')
    expect(msgs[1]?.envelope?.from?.[0]).toMatchObject({
      name: 'Veli',
      address: 'veli@example.org',
    })
    expect(msgs[1]?.envelope?.cc?.[0]?.address).toBe('x@example.net')
    expect(msgs[0]?.bodyStructure?.type).toBe('text/plain')
    expect(msgs[0]?.flags?.size).toBe(0)

    const one = await c.fetchOne('2', { source: true, bodyParts: ['1'] }, {})
    expect(must(one).source?.toString()).toContain('Subject: second')
    expect(must(one).bodyParts?.get('1')?.toString()).toBe('ikinci\r\n')

    // The client uses BODY.PEEK, so nothing is marked seen.
    const after = await c.fetchOne('2', { flags: true })
    expect(after && [...(after.flags ?? [])]).toEqual([])
  })

  it('stores flags, searches, copies, moves and expunges with UIDPLUS', async () => {
    const a = await account()
    for (const s of ['a', 'b', 'c']) await store.deliver(a.account.id, mail(s, `gövde ${s}`))
    const c = await client(a.address)
    await c.mailboxOpen('INBOX')
    await c.messageFlagsAdd('1:2', ['\\Flagged', '$Work'], { uid: true })

    expect(await c.search({ flagged: true }, { uid: true })).toEqual([1, 2])
    expect(await c.search({ keyword: '$work' })).toEqual([1, 2])
    expect(await c.search({ seen: false, subject: 'c' })).toEqual([3])
    expect(await c.search({ body: 'gövde b' })).toEqual([2])
    expect(await c.search({ from: 'veli' })).toEqual([1, 2, 3])
    expect(await c.search({ or: [{ uid: '1' }, { uid: '3' }] }, { uid: true })).toEqual([1, 3])
    expect(await c.search({ not: { flagged: true } })).toEqual([3])

    await c.mailboxCreate('Projeler/2026')
    const copied = await c.messageCopy('1', 'Projeler/2026', { uid: true })
    expect(must(copied).uidMap?.get(1)).toBe(1)
    const moved = await c.messageMove('3', 'Archive', { uid: true })
    expect(must(moved).uidMap?.get(3)).toBe(1)
    expect(must(c.mailbox).exists).toBe(2)

    // Deleting (flag + expunge) only removes the INBOX copy of uid 1; it stays in the folder.
    await c.messageDelete('1', { uid: true })
    const st = await c.status('Projeler/2026', { messages: true, unseen: true, uidNext: true })
    expect(st).toMatchObject({ messages: 1, unseen: 1, uidNext: 2 })
    const inbox = await c.status('INBOX', { messages: true })
    expect(must(inbox).messages).toBe(1)
  })

  it('appends to Sent and reports APPENDUID', async () => {
    const a = await account()
    const c = await client(a.address)
    const res = await c.append(
      'Sent',
      mail('sent one'),
      ['\\Seen'],
      new Date('2026-12-01T10:00:00Z'),
    )
    expect(must(res).uid).toBe(1)
    await c.mailboxOpen('Sent')
    const m = await c.fetchOne('1', { flags: true, internalDate: true, envelope: true })
    expect(must(m).envelope?.subject).toBe('sent one')
    expect(m && new Date(m.internalDate as Date).toISOString()).toBe('2026-12-01T10:00:00.000Z')
    expect(m && [...(m.flags ?? [])]).toEqual(['\\Seen'])
  })

  it('renames and deletes folders, but not special ones', async () => {
    const a = await account()
    const c = await client(a.address)
    await c.mailboxCreate('Eski')
    await c.mailboxRename('Eski', 'Yeni/Alt')
    const paths = (await c.list()).map((b) => b.path)
    expect(paths).toContain('Yeni/Alt')
    expect(paths).not.toContain('Eski')
    await c.mailboxDelete('Yeni/Alt')
    await expect(c.mailboxDelete('Sent')).rejects.toThrow()
  })

  it('handles non-ASCII folder names', async () => {
    const a = await account()
    const c = await client(a.address)
    await c.mailboxCreate('Gönderilenler Eski')
    expect((await c.list()).map((b) => b.path)).toContain('Gönderilenler Eski')
  })

  it('reports new mail during IDLE', async () => {
    const a = await account()
    const c = await client(a.address)
    await c.mailboxOpen('INBOX')
    const exists = new Promise<number>((resolve) =>
      c.on('exists', (d: { count: number }) => resolve(d.count)),
    )
    const idling = c.idle()
    await new Promise((r) => setTimeout(r, 100))
    await store.deliver(a.account.id, mail('während idle'))
    expect(await exists).toBe(1)
    await c.noop()
    await idling
  })

  it('keeps accounts apart', async () => {
    const a = await account('one-app', 'ali')
    const b = await account('two-app', 'ali')
    await store.deliver(b.account.id, mail('secret'))
    const c = await client(a.address)
    const box = await c.mailboxOpen('INBOX')
    expect(box.exists).toBe(0)
  })

  it('needs TLS before LOGIN when TLS is configured, and works after STARTTLS', async () => {
    const a = await account()
    const s = await rawSession(tlsPort)
    s.send('a1 CAPABILITY\r\n')
    const caps = await s.waitFor(/a1 OK/)
    expect(caps).toContain('STARTTLS')
    expect(caps).toContain('LOGINDISABLED')
    s.send(`a2 LOGIN ${a.address} "${PASSWORD}"\r\n`)
    expect(await s.waitFor(/a2 NO/)).toContain('PRIVACYREQUIRED')
    s.close()

    const c = await client(a.address, { port: tlsPort, starttls: true })
    expect(c.secureConnection).toBe(true)
    expect((await c.mailboxOpen('INBOX')).exists).toBe(0)
  })

  it('answers protocol errors with BAD and survives literals', async () => {
    const a = await account()
    const s = await rawSession()
    s.send('x1 FETCH 1 FLAGS\r\n')
    expect(await s.waitFor(/x1 BAD/)).toContain('Log in first')
    s.send(`x2 LOGIN {${a.address.length}}\r\n`)
    await s.waitFor(/\+ Ready/)
    s.send(`${a.address} {${PASSWORD.length}+}\r\n${PASSWORD}\r\n`)
    expect(await s.waitFor(/x2 OK/)).toContain('Logged in')
    s.send('x3 SELECT INBOX\r\nx4 FETCH 1 (FLAGS)\r\nx5 BOGUS\r\nx6 UID FETCH 1:* (FLAGS)\r\n')
    const out = await s.waitFor(/x6 OK/)
    expect(out).toContain('x3 OK [READ-WRITE]')
    expect(out).toMatch(/x4 BAD/)
    expect(out).toMatch(/x5 BAD/)
    // BODY[...] without PEEK marks the message seen and reports the new flags.
    await store.deliver(a.account.id, mail('peek'))
    s.send('x8 NOOP\r\n')
    expect(await s.waitFor(/x8 OK/)).toContain('* 1 EXISTS')
    s.send('x9 FETCH 1 (BODY[HEADER.FIELDS (SUBJECT)] BODY[TEXT]<0.4>)\r\n')
    const fetched = await s.waitFor(/x9 OK/)
    expect(fetched).toContain('BODY[HEADER.FIELDS (SUBJECT)] {17}\r\nSubject: peek\r\n\r\n')
    expect(fetched).toContain('BODY[TEXT]<0> {4}\r\nMerh')
    expect(fetched).toContain('FLAGS (\\Seen)')
    s.send('x7 LOGOUT\r\n')
    expect(await s.waitFor(/x7 OK/)).toContain('* BYE')
  })
})

describe('IMAP extensions', () => {
  const open: { close(): void }[] = []
  afterEach(() => {
    for (const s of open.splice(0)) s.close()
  })
  async function loggedIn() {
    const a = await account()
    const s = await rawSession()
    open.push(s)
    s.send(`a LOGIN ${a.address} "${PASSWORD}"\r\n`)
    await s.waitFor(/a OK/)
    s.take()
    return { a, s }
  }

  it('LIST-STATUS, LIST-EXTENDED selection and return options', async () => {
    const { a, s } = await loggedIn()
    await store.deliver(a.account.id, mail('one'))
    s.send('b LIST "" "*" RETURN (SUBSCRIBED STATUS (MESSAGES UNSEEN SIZE))\r\n')
    const out = await s.waitFor(/b OK/)
    expect(out).toMatch(
      /\* LIST \(\\HasNoChildren \\Subscribed\) "\/" "INBOX"\r\n\* STATUS "INBOX" \(MESSAGES 1 UNSEEN 1 SIZE \d+\)/,
    )
    expect(out).toContain('* STATUS "Sent" (MESSAGES 0 UNSEEN 0 SIZE 0)')
    s.take()
    s.send('c LIST (SPECIAL-USE) "" "*"\r\n')
    const special = await s.waitFor(/c OK/)
    expect(special).not.toContain('"INBOX"')
    expect(special).toContain('\\Sent')
    expect(special).toContain('\\Trash')
  })

  it('ESEARCH and SEARCHRES', async () => {
    const { a, s } = await loggedIn()
    for (const subject of ['alpha', 'beta', 'alpha again']) {
      await store.deliver(a.account.id, mail(subject))
    }
    s.send('b SELECT INBOX\r\n')
    await s.waitFor(/b OK/)
    s.take()
    s.send('c UID SEARCH RETURN (MIN MAX COUNT ALL) SUBJECT alpha\r\n')
    expect(await s.waitFor(/c OK/)).toContain('* ESEARCH (TAG "c") UID MIN 1 MAX 3 ALL 1,3 COUNT 2')
    s.take()
    s.send('d SEARCH RETURN () ALL\r\n')
    expect(await s.waitFor(/d OK/)).toContain('* ESEARCH (TAG "d") ALL 1:3')
    s.take()
    s.send('e SEARCH RETURN (SAVE) SUBJECT beta\r\n')
    const saved = await s.waitFor(/e OK/)
    expect(saved).not.toContain('* SEARCH')
    expect(saved).not.toContain('* ESEARCH')
    s.take()
    s.send('f UID FETCH $ (FLAGS)\r\n')
    expect(await s.waitFor(/f OK/)).toMatch(/\* 2 FETCH \(UID 2 FLAGS \(\)\)/)
  })

  it('SORT by subject and reverse size', async () => {
    const { a, s } = await loggedIn()
    await store.deliver(a.account.id, mail('Re: banana'))
    await store.deliver(a.account.id, mail('apple', 'a much longer body than the others here'))
    await store.deliver(a.account.id, mail('cherry'))
    s.send('b SELECT INBOX\r\n')
    await s.waitFor(/b OK/)
    s.take()
    s.send('c SORT (SUBJECT) UTF-8 ALL\r\n')
    expect(await s.waitFor(/c OK/)).toContain('* SORT 2 1 3')
    s.take()
    s.send('d UID SORT (REVERSE SIZE) UTF-8 ALL\r\n')
    expect(await s.waitFor(/d OK/)).toMatch(/\* SORT 2 /)
  })

  it('CREATE-SPECIAL-USE refuses a second mailbox for a role', async () => {
    const { s } = await loggedIn()
    s.send('b CREATE "Old Sent" (USE (\\Sent))\r\n')
    expect(await s.waitFor(/b (OK|NO)/)).toMatch(/b NO \[USEATTR\]/)
    s.take()
    s.send('c CREATE "Plain" (USE (\\Flagged))\r\n')
    expect(await s.waitFor(/c (OK|NO)/)).toMatch(/c NO \[USEATTR\]/)
    s.take()
    s.send('d CAPABILITY\r\n')
    expect(await s.waitFor(/d OK/)).toMatch(/LIST-STATUS.*ESEARCH.*SORT/)
  })

  it('CONDSTORE: HIGHESTMODSEQ, CHANGEDSINCE, UNCHANGEDSINCE and SEARCH MODSEQ', async () => {
    const { a, s } = await loggedIn()
    await store.deliver(a.account.id, mail('one'))
    await store.deliver(a.account.id, mail('two'))
    s.send('b SELECT INBOX (CONDSTORE)\r\n')
    const sel = await s.waitFor(/b OK/)
    const highest = Number(/HIGHESTMODSEQ (\d+)/.exec(sel)?.[1])
    expect(highest).toBeGreaterThan(1)
    s.take()
    s.send('c STORE 1 +FLAGS (\\Flagged)\r\n')
    const stored = await s.waitFor(/c OK/)
    const mod1 = Number(/\* 1 FETCH \(FLAGS \(\\Flagged\) MODSEQ \((\d+)\)\)/.exec(stored)?.[1])
    expect(mod1).toBeGreaterThan(highest)
    s.take()
    s.send(`d UID FETCH 1:* (FLAGS) (CHANGEDSINCE ${highest})\r\n`)
    const changed = await s.waitFor(/d OK/)
    expect(changed).toContain(`* 1 FETCH (UID 1 FLAGS (\\Flagged) MODSEQ (${mod1}))`)
    expect(changed).not.toContain('* 2 FETCH')
    s.take()
    s.send(`e STORE 1,2 (UNCHANGEDSINCE ${highest}) +FLAGS.SILENT (\\Seen)\r\n`)
    const cond = await s.waitFor(/e OK/)
    expect(cond).toContain('e OK [MODIFIED 1]')
    expect(cond).toMatch(/\* 2 FETCH \(MODSEQ \(\d+\)\)/)
    s.take()
    s.send(`f SEARCH MODSEQ ${mod1}\r\n`)
    expect(await s.waitFor(/f OK/)).toMatch(/\* SEARCH 1 2 \(MODSEQ \d+\)/)
  })

  it('QRESYNC: VANISHED on expunge and on resync', async () => {
    const { a, s } = await loggedIn()
    for (const subject of ['one', 'two', 'three']) await store.deliver(a.account.id, mail(subject))
    s.send('b ENABLE QRESYNC\r\n')
    expect(await s.waitFor(/b OK/)).toContain('* ENABLED QRESYNC')
    s.send('c SELECT INBOX\r\n')
    const sel = await s.waitFor(/c OK/)
    const validity = Number(/UIDVALIDITY (\d+)/.exec(sel)?.[1])
    const before = Number(/HIGHESTMODSEQ (\d+)/.exec(sel)?.[1])
    s.take()
    s.send('d UID STORE 2 +FLAGS.SILENT (\\Deleted)\r\n')
    await s.waitFor(/d OK/)
    s.send('e EXPUNGE\r\n')
    const exp = await s.waitFor(/e OK/)
    expect(exp).toContain('* VANISHED 2')
    expect(exp).not.toContain('EXPUNGE\r\n*')
    s.send('f UNSELECT\r\n')
    await s.waitFor(/f OK/)
    s.take()
    s.send(`g SELECT INBOX (QRESYNC (${validity} ${before} 1:3))\r\n`)
    const resync = await s.waitFor(/g OK/)
    expect(resync).toContain('* VANISHED (EARLIER) 2')
    s.take()
    s.send(`h UID FETCH 1:* (FLAGS) (CHANGEDSINCE ${before} VANISHED)\r\n`)
    expect(await s.waitFor(/h OK/)).toContain('* VANISHED (EARLIER) 2')
  })

  it('QUOTA: GETQUOTAROOT, GETQUOTA, DELETED-STORAGE and APPEND over quota', async () => {
    const { a, s } = await loggedIn()
    await store.deliver(a.account.id, mail('one', 'x'.repeat(3000)))
    s.send('b GETQUOTAROOT INBOX\r\n')
    const out = await s.waitFor(/b OK/)
    expect(out).toContain('* QUOTAROOT "INBOX" ""')
    expect(out).toMatch(/\* QUOTA "" \(STORAGE \d+ 1048576\)/)
    s.take()
    s.send('c GETQUOTA ""\r\n')
    expect(await s.waitFor(/c OK/)).toContain('* QUOTA ""')
    s.take()
    s.send('d SETQUOTA "" (STORAGE 1)\r\n')
    expect(await s.waitFor(/d NO/)).toContain('[NOPERM]')
    s.take()
    s.send('e STATUS INBOX (DELETED DELETED-STORAGE)\r\n')
    expect(await s.waitFor(/e OK/)).toContain('(DELETED 0 DELETED-STORAGE 0)')
    s.take()
    await t.db
      .update(mailAccounts)
      .set({ quotaBytes: 1000 })
      .where(eq(mailAccounts.id, a.account.id))
    const msg = mail('two').toString()
    s.send(`f APPEND INBOX {${Buffer.byteLength(msg)}+}\r\n${msg}\r\n`)
    expect(await s.waitFor(/f NO/)).toContain('[OVERQUOTA]')
  })
})
