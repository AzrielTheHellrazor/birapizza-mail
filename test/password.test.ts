import { describe, expect, it } from 'vitest'
import { hashPassword, verifyPassword } from '../src/lib/password.js'

describe('password hashing', () => {
  it('verifies the right password only, with a fresh salt each time', async () => {
    const h1 = await hashPassword('correct horse battery staple')
    const h2 = await hashPassword('correct horse battery staple')
    expect(h1).not.toBe(h2)
    expect(await verifyPassword('correct horse battery staple', h1)).toBe(true)
    expect(await verifyPassword('correct horse battery stapl', h1)).toBe(false)
  })

  it('normalizes unicode', async () => {
    const h = await hashPassword('şifre-çok-uzun') // c + combining cedilla
    expect(await verifyPassword('şifre-çok-uzun', h)).toBe(true)
  })

  it('rejects malformed hashes', async () => {
    expect(await verifyPassword('x', 'not-a-hash')).toBe(false)
    expect(await verifyPassword('x', 'bcrypt$1$2$3$4$5')).toBe(false)
  })
})
