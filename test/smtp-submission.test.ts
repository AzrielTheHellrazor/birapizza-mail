import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import nodemailer from 'nodemailer'
import type { SMTPServer } from 'smtp-server'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { outboundMessages, outboundRecipients } from '../src/db/schema.js'
import { AccountAuthenticator } from '../src/jmap/auth.js'
import { silentLogger } from '../src/lib/logger.js'
import { OutboundQueue } from '../src/outbound/queue.js'
import { createSubmissionSmtp } from '../src/smtp/submission.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
let plain: SMTPServer
let plainPort: number
let tlsServer: SMTPServer
let tlsPort: number

const listen = async (s: SMTPServer) => {
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
  return (s.server.address() as AddressInfo).port
}

beforeAll(async () => {
  t = await setupTestApp()
  const queue = new OutboundQueue(t.db, t.blobs)
  const common = {
    hostname: 'mx.example.test',
    maxMessageBytes: 64 * 1024,
    maxRecipients: 3,
    authenticator: new AccountAuthenticator(t.db),
    queue,
    logger: silentLogger,
  }
  plain = createSubmissionSmtp({ ...common, allowInsecureAuth: true })
  plainPort = await listen(plain)

  const dir = mkdtempSync(join(tmpdir(), 'sub-tls-'))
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
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  )
  tlsServer = createSubmissionSmtp({
    ...common,
    tls: { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) },
  })
  tlsPort = await listen(tlsServer)
})
beforeEach(() => t.reset())
afterAll(async () => {
  await new Promise<void>((r) => plain.close(() => r()))
  await new Promise<void>((r) => tlsServer.close(() => r()))
  await t.close()
})

const PASSWORD = 'correct horse battery'

async function account(slug: string, localPart: string) {
  const a = await t.appWithKey(slug)
  const res = await t.request('POST', '/v1/accounts', {
    token: a.key,
    body: { local_part: localPart, password: PASSWORD },
  })
  const { account } = await res.json()
  return { ...a, account, address: account.address as string }
}

function transport(opts: { user?: string; pass?: string; port?: number; tls?: boolean } = {}) {
  return nodemailer.createTransport({
    host: '127.0.0.1',
    port: opts.port ?? plainPort,
    secure: false,
    ignoreTLS: !opts.tls,
    requireTLS: opts.tls,
    tls: { rejectUnauthorized: false },
    auth: opts.user ? { user: opts.user, pass: opts.pass ?? PASSWORD } : undefined,
  })
}

describe('SMTP submission', () => {
  it('queues mail from an authenticated account with submission fixups', async () => {
    const a = await account('subapp', 'ali')
    const info = await transport({ user: a.address }).sendMail({
      envelope: { from: a.address, to: ['x@example.org', 'hidden@example.net'] },
      raw:
        `From: Ali <${a.address}>\r\nTo: x@example.org\r\nBcc: hidden@example.net\r\n` +
        'Subject: Merhaba\r\n\r\nGövde\r\n',
    })
    expect(info.response).toMatch(/^250 2\.0\.0 Queued as /)

    const [msg] = await t.db.select().from(outboundMessages)
    expect(msg).toMatchObject({
      appId: a.app.id,
      accountId: a.account.id,
      mailFrom: a.address,
      subject: 'Merhaba',
    })
    const recips = await t.db
      .select({ address: outboundRecipients.address })
      .from(outboundRecipients)
      .where(eq(outboundRecipients.messageId, msg?.id as string))
    expect(recips.map((r) => r.address).sort()).toEqual(['hidden@example.net', 'x@example.org'])

    const raw = (await t.blobs.get(msg?.blobId as string))?.toString() ?? ''
    expect(raw).toMatch(/^DKIM-Signature:/m)
    expect(raw).toMatch(/^Received: from authenticated-user by mx\.example\.test/m)
    expect(raw).not.toContain('127.0.0.1')
    expect(raw).toMatch(/^Date: /m)
    expect(raw).toMatch(/^Message-ID: <[^>]+@subapp\.mail\.example\.test>/m)
    expect(raw).not.toMatch(/^Bcc:/im)
  })

  it('requires authentication', async () => {
    const a = await account('subapp', 'ali')
    await expect(
      transport().sendMail({ from: a.address, to: 'x@example.org', subject: 's', text: 't' }),
    ).rejects.toMatchObject({ responseCode: 530 })
  })

  it('rejects wrong passwords and unknown users alike', async () => {
    const a = await account('subapp', 'ali')
    for (const user of [a.address, 'nobody@subapp.mail.example.test']) {
      await expect(
        transport({ user, pass: 'wrong password' }).sendMail({
          from: a.address,
          to: 'x@example.org',
          text: 't',
        }),
      ).rejects.toMatchObject({ responseCode: 535 })
    }
  })

  it('only lets an account send as itself', async () => {
    const a = await account('subapp', 'ali')
    await account('otherapp', 'veli')
    await expect(
      transport({ user: a.address }).sendMail({
        envelope: { from: 'veli@otherapp.mail.example.test', to: ['x@example.org'] },
        raw: 'From: veli@otherapp.mail.example.test\r\nTo: x@example.org\r\n\r\nx\r\n',
      }),
    ).rejects.toMatchObject({ responseCode: 553 })
    await expect(
      transport({ user: a.address }).sendMail({
        envelope: { from: a.address, to: ['x@example.org'] },
        raw: 'From: boss@example.org\r\nTo: x@example.org\r\n\r\nx\r\n',
      }),
    ).rejects.toMatchObject({ responseCode: 550 })
    expect(await t.db.select().from(outboundMessages)).toHaveLength(0)
  })

  it('refuses mail while the app is paused', async () => {
    const a = await account('subapp', 'ali')
    await t.admin('POST', `/admin/apps/${a.app.id}/pause`, { reason: 'test' })
    await expect(
      transport({ user: a.address }).sendMail({ from: a.address, to: 'x@example.org', text: 't' }),
    ).rejects.toMatchObject({ responseCode: 554 })
  })

  it('offers AUTH only after STARTTLS when TLS is configured', async () => {
    const a = await account('subapp', 'ali')
    await expect(
      transport({ user: a.address, port: tlsPort }).sendMail({
        from: a.address,
        to: 'x@example.org',
        text: 't',
      }),
    ).rejects.toThrow()
    const info = await transport({ user: a.address, port: tlsPort, tls: true }).sendMail({
      from: a.address,
      to: 'x@example.org',
      text: 't',
    })
    expect(info.accepted).toEqual(['x@example.org'])
  })
})

describe('FUTURERELEASE (RFC 4865)', () => {
  /** A raw SMTP dialog; returns everything the server said. */
  async function dialog(lines: string[]) {
    const { connect } = await import('node:net')
    const sock = connect(plainPort, '127.0.0.1')
    let buf = ''
    sock.on('data', (d) => {
      buf += d.toString()
    })
    const waitCount = async (n: number) => {
      for (let i = 0; i < 200; i++) {
        // Count final reply lines ("NNN " at line start).
        if ((buf.match(/^\d{3} /gm) ?? []).length >= n) return
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error(`timeout: ${buf}`)
    }
    await waitCount(1)
    for (const [i, line] of lines.entries()) {
      sock.write(`${line}\r\n`)
      await waitCount(i + 2)
    }
    sock.destroy()
    return buf
  }

  it('advertises FUTURERELEASE and holds mail with HOLDFOR', async () => {
    const a = await account('subapp', 'ali')
    const auth = Buffer.from(`\0${a.address}\0${PASSWORD}`).toString('base64')
    const out = await dialog([
      'EHLO client.example',
      `AUTH PLAIN ${auth}`,
      `MAIL FROM:<${a.address}> HOLDFOR=3600`,
      'RCPT TO:<x@example.org>',
      'DATA',
      `From: <${a.address}>\r\nTo: x@example.org\r\nSubject: Sonra\r\n\r\nGövde\r\n.`,
      'QUIT',
    ])
    expect(out).toMatch(/250[- ]FUTURERELEASE 2592000 \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/)
    expect(out).toMatch(/250 2\.0\.0 Held until /)
    const [msg] = await t.db.select().from(outboundMessages)
    const ahead = (msg?.scheduledAt?.getTime() ?? 0) - Date.now()
    expect(ahead).toBeGreaterThan(3500_000)
    expect(ahead).toBeLessThanOrEqual(3600_000)
    const [r] = await t.db.select().from(outboundRecipients)
    expect(r?.nextAttemptAt?.getTime()).toBe(msg?.scheduledAt?.getTime())
  })

  it('refuses bad holds', async () => {
    const a = await account('subapp', 'ali')
    const auth = Buffer.from(`\0${a.address}\0${PASSWORD}`).toString('base64')
    const out = await dialog([
      'EHLO client.example',
      `AUTH PLAIN ${auth}`,
      `MAIL FROM:<${a.address}> HOLDFOR=99999999`,
      `MAIL FROM:<${a.address}> HOLDUNTIL=yarin`,
      'QUIT',
    ])
    expect(out.match(/^501 5\.5\.4 /gm)).toHaveLength(2)
  })
})
