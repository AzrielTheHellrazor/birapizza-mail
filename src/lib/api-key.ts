import { randomBase62, sha256Hex } from './crypto.js'

/**
 * API key format: `bm_<8 char id>_<40 char secret>` (base62).
 * The `bm_<id>` part is the public prefix used for lookup; only a hash of the whole key is stored.
 */
const KEY_PATTERN = /^(bm_[A-Za-z0-9]{8})_[A-Za-z0-9]{40}$/

export interface GeneratedKey {
  key: string
  prefix: string
  hash: string
}

export function generateApiKey(): GeneratedKey {
  const prefix = `bm_${randomBase62(8)}`
  const key = `${prefix}_${randomBase62(40)}`
  return { key, prefix, hash: sha256Hex(key) }
}

/** Returns the lookup prefix of a well-formed key, or null. */
export function parseApiKey(key: string): { prefix: string } | null {
  const match = KEY_PATTERN.exec(key)
  return match?.[1] ? { prefix: match[1] } : null
}
