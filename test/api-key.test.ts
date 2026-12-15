import { describe, expect, it } from 'vitest'
import { generateApiKey, parseApiKey } from '../src/lib/api-key.js'
import { sha256Hex } from '../src/lib/crypto.js'

describe('api keys', () => {
  it('generates parseable keys whose hash matches', () => {
    const g = generateApiKey()
    expect(g.key).toMatch(/^bm_[A-Za-z0-9]{8}_[A-Za-z0-9]{40}$/)
    expect(parseApiKey(g.key)).toEqual({ prefix: g.prefix })
    expect(g.hash).toBe(sha256Hex(g.key))
  })

  it('generates unique keys', () => {
    const keys = new Set(Array.from({ length: 200 }, () => generateApiKey().key))
    expect(keys.size).toBe(200)
  })

  it.each(['', 'bm_short_x', `xx_abcdefgh_${'a'.repeat(40)}`, `bm_abcdefgh_${'a'.repeat(39)}`])(
    'rejects malformed key %j',
    (k) => expect(parseApiKey(k)).toBeNull(),
  )
})
