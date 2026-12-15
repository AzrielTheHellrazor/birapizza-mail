import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Content-addressed storage for raw messages and other binary data. Blob id = SHA-256 hex. */
export interface BlobStore {
  put(data: Uint8Array): Promise<string>
  get(id: string): Promise<Buffer | null>
}

const BLOB_ID = /^[0-9a-f]{64}$/

/**
 * Blobs on the local filesystem under `<root>/<id[0:2]>/<id[2:4]>/<id>`. Writes are atomic
 * (temp file + rename) and identical content is stored once.
 */
export class FsBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private path(id: string) {
    return join(this.root, id.slice(0, 2), id.slice(2, 4), id)
  }

  async put(data: Uint8Array): Promise<string> {
    const id = createHash('sha256').update(data).digest('hex')
    const target = this.path(id)
    const exists = await stat(target).then(
      () => true,
      () => false,
    )
    if (exists) return id
    await mkdir(join(this.root, id.slice(0, 2), id.slice(2, 4)), { recursive: true })
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmp, data, { flag: 'wx' })
    await rename(tmp, target)
    return id
  }

  async get(id: string): Promise<Buffer | null> {
    if (!BLOB_ID.test(id)) return null
    try {
      return await readFile(this.path(id))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }
}
