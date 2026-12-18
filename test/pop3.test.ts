import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { type AddressInfo, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ImapStore } from '../src/imap/store.js'
import { AccountAuthenticator } from '../src/jmap/auth.js'
import { silentLogger } from '../src/lib/logger.js'
import { createPop3Server } from '../src/pop3/server.js'
import { MessageStore } from '../src/services/messages.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let store: MessageStore
let server: Server
let port: number
let stlsServer: Server
let stlsPort: number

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
  }
  server = createPop3Server({ ...common, allowInsecureAuth: true })
  port = await listen(server)
  const dir = mkdtempSync(join(tmpdir(), 'pop3-tls-'))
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
  stlsServer = createPop3Server({
    ...common,
    tls: { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) },
  })
  stlsPort = await listen(stlsServer)
})
beforeEach(() => t.reset())
afterAll(async () => {
  await new Promise((r) => server.close(r))
  await new Promise((r) => stlsServer.close(r))
  await t.close()
})

const PASSWORD = 'correct horse battery'

async function account() {
  const a = await t.appWithKey('popapp')
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: 'ali', password: PASSWORD },
  })
  const { account } = await res.json()
  return { ...a, account, address: account.address as string }
}

const mail = (subject: string, body: string) =>
  Buffer.from(
    `From: a@example.com\r\nTo: ali@popapp.mail.example.test\r\nSubject: ${subject}\r\n\r\n${body}\r\n`,
  )

/** Minimal POP3 client: sends a line, reads one response (multi-line when asked). */
class Client {
  private buf = ''
  private waiters: (() => void)[] = []
  constructor(public socket: Socket) {
    this.attach(socket)
  }
  attach(s: Socket) {
    this.socket = s
    s.on('data', (c: Buffer) => {
      this.buf += c.toString('latin1')
      for (const w of this.waiters.splice(0)) w()
    })
  }
  private async until(test: () => number): Promise<string> {
    for (;;) {
      const end = test()
      if (end >= 0) {
        const out = this.buf.slice(0, end)
        this.buf = this.buf.slice(end)
        return out
      }
      await new Promise<void>((r) => this.waiters.push(r))
    }
  }
  line() {
    return this.until(() => {
      const i = this.buf.indexOf('\r\n')
      return i === -1 ? -1 : i + 2
    }).then((l) => l.slice(0, -2))
  }
  async multi() {
    const first = await this.line()
    if (!first.startsWith('+OK')) return { first, lines: [] as string[] }
    const rest = await this.until(() => {
      if (this.buf.startsWith('.\r\n')) return 3
      const i = this.buf.indexOf('\r\n.\r\n')
      return i === -1 ? -1 : i + 5
    })
    const lines = rest === '.\r\n' ? [] : rest.slice(0, -5).split('\r\n')
    return { first, lines }
  }
  async cmd(line: string) {
    this.socket.write(`${line}\r\n`)
    return this.line()
  }
  async cmdMulti(line: string) {
    this.socket.write(`${line}\r\n`)
    return this.multi()
  }
}

async function open(p = port) {
  const c = new Client(connect(p, '127.0.0.1'))
  expect(await c.line()).toMatch(/^\+OK mx\.example\.test/)
  return c
}

describe('POP3', () => {
  it('lists, retrieves and deletes inbox messages on QUIT', async () => {
    const { account: acc, address } = await account()
    await store.deliver(acc.id, mail('Bir', 'ilk'))
    await store.deliver(acc.id, mail('Iki', '.nokta ile baslayan satir\r\nikinci'))

    const c = await open()
    const capa = await c.cmdMulti('CAPA')
    expect(capa.lines).toEqual(expect.arrayContaining(['TOP', 'UIDL', 'USER', 'SASL PLAIN']))
    expect(await c.cmd(`USER ${address}`)).toMatch(/^\+OK/)
    expect(await c.cmd(`PASS ${PASSWORD}`)).toBe('+OK 2 messages')
    expect(await c.cmd('STAT')).toMatch(/^\+OK 2 \d+$/)
    const list = await c.cmdMulti('LIST')
    expect(list.lines).toHaveLength(2)
    const uidl = await c.cmdMulti('UIDL')
    expect(uidl.lines[0]).toMatch(/^1 [0-9a-f-]{36}$/)

    const top = await c.cmdMulti('TOP 2 0')
    expect(top.lines).toContain('Subject: Iki')
    expect(top.lines).not.toContain('ikinci')
    const retr = await c.cmdMulti('RETR 2')
    expect(retr.lines).toContain('..nokta ile baslayan satir') // dot-stuffed
    expect(retr.lines).toContain('ikinci')

    expect(await c.cmd('DELE 1')).toMatch(/^\+OK/)
    expect(await c.cmd('RETR 1')).toMatch(/^-ERR/)
    expect(await c.cmd('STAT')).toMatch(/^\+OK 1 /)
    expect(await c.cmd('QUIT')).toMatch(/^\+OK/)

    const inbox = await new ImapStore(t.db, store).findMailbox(acc.id, 'INBOX')
    const left = await new ImapStore(t.db, store).entries(inbox?.id ?? '')
    expect(left).toHaveLength(1)
    expect(left[0]?.keywords).toContain('$seen')
    const c2 = await open()
    await c2.cmd(`USER ${address}`)
    expect(await c2.cmd(`PASS ${PASSWORD}`)).toBe('+OK 1 messages')
    // RETR marked message 2 read; DELE without QUIT keeps the message.
    expect(await c2.cmd('DELE 1')).toMatch(/^\+OK/)
    expect(await c2.cmd('RSET')).toBe('+OK 1 messages')
    c2.socket.destroy()
    const c3 = await open()
    await c3.cmd(`AUTH PLAIN ${Buffer.from(`\0${address}\0${PASSWORD}`).toString('base64')}`)
    expect(await c3.cmd('STAT')).toMatch(/^\+OK 1 /)
    await c3.cmd('QUIT')
  })

  it('refuses wrong passwords and commands before login', async () => {
    const { address } = await account()
    const c = await open()
    expect(await c.cmd('STAT')).toMatch(/^-ERR/)
    await c.cmd(`USER ${address}`)
    expect(await c.cmd('PASS wrong-password-here')).toMatch(/^-ERR \[AUTH\]/)
    await c.cmd('QUIT')
  })

  it('needs STLS before passwords on the plain port', async () => {
    const { address } = await account()
    const c = await open(stlsPort)
    const capa = await c.cmdMulti('CAPA')
    expect(capa.lines).toContain('STLS')
    expect(capa.lines).not.toContain('USER')
    expect(await c.cmd(`USER ${address}`)).toMatch(/^-ERR \[AUTH\]/)
    expect(await c.cmd('STLS')).toMatch(/^\+OK/)
    const plain = c.socket
    plain.removeAllListeners('data')
    const secure = tlsConnect({ socket: plain, rejectUnauthorized: false })
    await new Promise<void>((r) => secure.once('secureConnect', () => r()))
    c.attach(secure)
    expect(await c.cmd(`USER ${address}`)).toMatch(/^\+OK/)
    expect(await c.cmd(`PASS ${PASSWORD}`)).toBe('+OK 0 messages')
    await c.cmd('QUIT')
  })
})
