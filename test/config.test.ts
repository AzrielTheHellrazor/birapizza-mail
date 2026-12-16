import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

const base = { DATABASE_URL: 'postgres://u:p@localhost/db', ADMIN_TOKEN: 'a'.repeat(32) }

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(base)).toMatchObject({ PORT: 3000, MAIL_BASE_DOMAIN: 'mail.bira.pizza' })
  })
  it('rejects a short admin token', () => {
    expect(() => loadConfig({ ...base, ADMIN_TOKEN: 'short' })).toThrow(/ADMIN_TOKEN/)
  })
  it('requires TLS files for submission ports', () => {
    expect(() => loadConfig({ ...base, SUBMISSION_PORT: '587' })).toThrow(/only over TLS/)
    expect(() => loadConfig({ ...base, IMAPS_PORT: '993' })).toThrow(/IMAP_PORT\/IMAPS_PORT/)
    expect(
      loadConfig({
        ...base,
        SUBMISSIONS_PORT: '465',
        SMTP_TLS_KEY_FILE: '/k.pem',
        SMTP_TLS_CERT_FILE: '/c.pem',
      }).SUBMISSIONS_PORT,
    ).toBe(465)
  })
  it('requires SMTP TLS key and cert together', () => {
    expect(() => loadConfig({ ...base, SMTP_TLS_KEY_FILE: '/k.pem' })).toThrow(/go together/)
  })
})
