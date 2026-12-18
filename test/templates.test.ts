import { eq } from 'drizzle-orm'
import { simpleParser } from 'mailparser'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { outboundMessages } from '../src/db/schema.js'
import { setLanguage } from '../src/i18n/index.js'
import { render, TEMPLATE_NAMES } from '../src/templates/index.js'
import { setupTestApp } from './helpers.js'

let t: Awaited<ReturnType<typeof setupTestApp>>
beforeAll(async () => {
  t = await setupTestApp()
})
beforeEach(() => t.reset())
afterAll(() => t.close())

async function mail(id: string) {
  const [m] = await t.db.select().from(outboundMessages).where(eq(outboundMessages.id, id))
  return simpleParser((await t.blobs.get(m?.blobId ?? '')) ?? Buffer.alloc(0))
}

describe('template rendering', () => {
  it('renders every template in both languages', () => {
    const vars: Record<string, Record<string, unknown>> = {
      verify_email: { link: 'https://a.example/v?t=1' },
      verification_code: { code: '482913', expires_in_minutes: 10 },
      password_reset: { link: 'https://a.example/r' },
      magic_link: { link: 'https://a.example/m', expires_in_minutes: 15 },
      invite: { code: 'ABCD-EFGH-JKMN', inviter: 'Batu' },
      notice: { title: 'Bakım', message: 'Yarın 10:00 bakım var.' },
    }
    for (const name of TEMPLATE_NAMES) {
      for (const language of ['tr', 'en'] as const) {
        const r = render(name, vars[name], { language, appName: 'Shop' })
        expect(r.subject.length).toBeGreaterThan(3)
        expect(r.html).toContain('<!DOCTYPE html>')
        expect(r.text).toContain('-- Shop')
      }
    }
    // English unless the request or DEFAULT_LANGUAGE says otherwise.
    const code = render('verification_code', vars.verification_code, { appName: 'Shop' })
    expect(code.subject).toBe('Your Shop verification code: 482913')
    expect(code.text).toContain('482913')
    expect(code.text).toContain('valid for 10 minutes')
    const tr = render('verification_code', vars.verification_code, {
      appName: 'Shop',
      language: 'tr',
    })
    expect(tr.subject).toBe('Shop doğrulama kodun: 482913')
    expect(tr.text).toContain('10 dakika geçerli')
    setLanguage('tr')
    try {
      expect(render('verification_code', vars.verification_code, { appName: 'Shop' }).subject).toBe(
        'Shop doğrulama kodun: 482913',
      )
    } finally {
      setLanguage('en')
    }
  })

  it('escapes variables in HTML', () => {
    const r = render(
      'notice',
      {
        title: '<b>x</b>',
        message: '<script>alert(1)</script>',
        action_url: 'https://a.example/?a=1&b="2"',
      },
      { appName: 'A & B' },
    )
    expect(r.html).not.toContain('<script>')
    expect(r.html).toContain('&lt;script&gt;')
    expect(r.html).toContain('href="https://a.example/?a=1&amp;b=&quot;2&quot;"')
    expect(r.html).toContain('A &amp; B')
    expect(r.text).toContain('<script>alert(1)</script>')
  })

  it('rejects unknown templates and bad variables', () => {
    expect(() => render('nope', {}, { appName: 'A' })).toThrow('Unknown template')
    expect(() => render('verification_code', { code: '12' }, { appName: 'A' })).toThrow(
      'Invalid variables',
    )
    expect(() =>
      render('verify_email', { link: 'javascript:alert(1)' }, { appName: 'A' }),
    ).toThrow()
  })
})

describe('template API', () => {
  it('lists templates and previews them', async () => {
    const shop = await t.appWithKey('shop')
    const list = await (await t.request('GET', '/v1/templates', { token: shop.key })).json()
    expect(list.templates.map((x: { name: string }) => x.name)).toEqual(TEMPLATE_NAMES)
    expect(
      list.templates.find((x: { name: string }) => x.name === 'verification_code').variables,
    ).toEqual([
      { name: 'code', required: true },
      { name: 'expires_in_minutes', required: false },
    ])

    const ok = await t.request('POST', '/v1/templates/verification_code/preview', {
      token: shop.key,
      body: { variables: { code: '123456' }, language: 'en' },
    })
    expect(ok.status).toBe(200)
    expect((await ok.json()).subject).toMatch(/verification code: 123456$/)
    const bad = await t.request('POST', '/v1/templates/verification_code/preview', {
      token: shop.key,
      body: { variables: {} },
    })
    expect(bad.status).toBe(422)
  })

  it('sends with a template through /v1/emails and /v1/emails/batch', async () => {
    const shop = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/emails', {
      token: shop.key,
      body: {
        from: 'no-reply@shop.mail.example.test',
        to: 'ayse@example.com',
        template: { name: 'password_reset', variables: { link: 'https://shop.example/r?t=9' } },
      },
    })
    expect(res.status).toBe(200)
    const m = await mail((await res.json()).id)
    expect(m.subject).toMatch(/reset your password$/)
    expect(m.html).toContain('href="https://shop.example/r?t=9"')
    expect(m.text).toContain('https://shop.example/r?t=9')

    const batch = await t.request('POST', '/v1/emails/batch', {
      token: shop.key,
      body: [
        {
          from: 'no-reply@shop.mail.example.test',
          to: 'a@example.com',
          subject: 'Özel konu',
          template: { name: 'notice', variables: { title: 'T', message: 'M' } },
        },
        { from: 'no-reply@shop.mail.example.test', to: 'b@example.com', subject: 's', text: 'x' },
      ],
    })
    expect(batch.status).toBe(200)
    const first = await mail((await batch.json()).data[0].id)
    expect(first.subject).toBe('Özel konu')
  })

  it('rejects bad template requests', async () => {
    const shop = await t.appWithKey('shop')
    const send = (body: Record<string, unknown>) =>
      t.request('POST', '/v1/emails', {
        token: shop.key,
        body: { from: 'no-reply@shop.mail.example.test', to: 'a@example.com', ...body },
      })
    const both = await send({
      text: 'x',
      template: { name: 'notice', variables: { title: 'a', message: 'b' } },
    })
    expect(both.status).toBe(400)
    const unknown = await send({ template: { name: 'nope' } })
    expect(unknown.status).toBe(400)
    const vars = await send({ template: { name: 'verification_code', variables: { code: '1' } } })
    expect(vars.status).toBe(400)
    expect(JSON.stringify(await vars.json())).toContain('template.variables.code')
  })
})

describe('invite emails', () => {
  it('mails the invite code with the template', async () => {
    const shop = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/invites', {
      token: shop.key,
      body: {
        send: {
          email: 'ayse@example.com',
          inviter: 'Batu',
          signup_url: 'https://shop.example/kayit',
        },
      },
    })
    expect(res.status).toBe(201)
    const body = await res.json()
    const m = await mail(body.email_id)
    expect(m.subject).toBe('Batu invited you to shop')
    expect(m.text).toContain(body.code)
    expect(m.html).toContain('href="https://shop.example/kayit"')
  })

  it('does not keep an invite whose email could not be sent', async () => {
    const shop = await t.appWithKey('shop')
    const res = await t.request('POST', '/v1/invites', {
      token: shop.key,
      body: { send: { email: 'ayse@example.com', from: 'x@other.example.com' } },
    })
    expect(res.status).toBe(422)
    const list = await (await t.request('GET', '/v1/invites', { token: shop.key })).json()
    expect(list.invites).toEqual([])
  })
})
