import { and, eq } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { jmapUploads, messages } from '../db/schema.js'
import type { BlobStore } from '../store/blobs.js'
import { decodedContent, numberParts, parseMime } from './mime.js'

const BLOB = /^([0-9a-f]{64})(?:_(\d{1,4}))?$/

/** Whether the account may read this blob: one of its messages, or something it uploaded. */
async function owns(db: Db, accountId: string, sha: string): Promise<boolean> {
  const [msg] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.accountId, accountId), eq(messages.blobId, sha)))
    .limit(1)
  if (msg) return true
  const [up] = await db
    .select({ blobId: jmapUploads.blobId })
    .from(jmapUploads)
    .where(and(eq(jmapUploads.accountId, accountId), eq(jmapUploads.blobId, sha)))
    .limit(1)
  return Boolean(up)
}

/**
 * Bytes of a blob id the account may read. `<sha>` is a stored message or upload,
 * `<sha>_<n>` the decoded content of part n of the message `<sha>`.
 */
export async function readBlob(
  db: Db,
  blobs: BlobStore,
  accountId: string,
  blobId: string,
): Promise<Buffer | null> {
  const m = BLOB.exec(blobId)
  if (!m) return null
  const sha = m[1] as string
  if (!(await owns(db, accountId, sha))) return null
  const raw = await blobs.get(sha)
  if (!raw || !m[2]) return raw
  const part = numberParts(parseMime(raw)).get(m[2])
  return part ? decodedContent(part) : null
}
