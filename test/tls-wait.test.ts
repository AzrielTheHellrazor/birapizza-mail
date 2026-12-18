import { describe, expect, it } from 'vitest'
import { waitForFiles } from '../src/lib/tls-files.js'

describe('waitForFiles', () => {
  it('waits until every file exists and logs while it waits', async () => {
    let checks = 0
    const warnings: string[] = []
    const logger = { debug() {}, info() {}, warn: (m: string) => warnings.push(m), error() {} }
    await waitForFiles(['/k.pem', '/c.pem'], logger as never, {
      intervalMs: 1,
      exists: (p) => p === '/k.pem' || ++checks > 3,
    })
    expect(checks).toBeGreaterThan(3)
    expect(warnings[0]).toMatch(/waiting for the mail TLS certificate/)
  })
})
