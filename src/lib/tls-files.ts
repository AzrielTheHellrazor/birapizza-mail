import { existsSync, readFileSync, statSync } from 'node:fs'
import { createSecureContext } from 'node:tls'
import type { Logger } from './logger.js'

/** Key and certificate shared by every TLS listener. Updated in place on renewal. */
export interface TlsMaterial {
  key: Buffer
  cert: Buffer
}

/**
 * The PEM key and certificate of the mail listeners (MX STARTTLS, submission, IMAP), re-read when
 * the files change. Let's Encrypt certificates live 90 days, so without this the service would
 * keep serving an expired certificate until its next restart.
 *
 * `material` is one object that is mutated in place: code that reads `material.key` at handshake
 * time (IMAP STARTTLS) sees the new pair at once; servers that build their own context get
 * `onChange` callbacks.
 */
export class TlsFiles {
  readonly material: TlsMaterial
  private stamp: string
  private timer: NodeJS.Timeout | undefined
  private readonly listeners: Array<(m: TlsMaterial) => void> = []

  constructor(
    private readonly keyFile: string,
    private readonly certFile: string,
    private readonly logger: Logger,
  ) {
    this.material = this.read()
    this.stamp = this.fileStamp()
  }

  /** Called with the new pair after each successful reload. */
  onChange(fn: (m: TlsMaterial) => void): void {
    this.listeners.push(fn)
  }

  /** Checks the files every `intervalMs` (default hourly). */
  start(intervalMs = 60 * 60 * 1000): void {
    this.timer = setInterval(() => this.check(), intervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  /** Reloads when a file's size or mtime changed. Returns true when the pair was replaced. */
  check(): boolean {
    let stamp: string
    try {
      stamp = this.fileStamp()
    } catch (err) {
      this.logger.error('tls files unreadable', { error: String(err) })
      return false
    }
    if (stamp === this.stamp) return false
    let next: TlsMaterial
    try {
      next = this.read()
      // A half-written or mismatched pair must not replace a working one.
      createSecureContext(next)
    } catch (err) {
      this.logger.error('tls reload failed, keeping the old certificate', { error: String(err) })
      return false
    }
    this.stamp = stamp
    this.material.key = next.key
    this.material.cert = next.cert
    for (const fn of this.listeners) {
      try {
        fn(this.material)
      } catch (err) {
        this.logger.error('tls reload listener failed', { error: String(err) })
      }
    }
    this.logger.info('tls certificate reloaded', { cert: this.certFile })
    return true
  }

  private read(): TlsMaterial {
    return { key: readFileSync(this.keyFile), cert: readFileSync(this.certFile) }
  }

  private fileStamp(): string {
    return [this.keyFile, this.certFile]
      .map((f) => {
        const s = statSync(f)
        return `${s.size}:${s.mtimeMs}`
      })
      .join('|')
  }
}

/**
 * Waits until both files exist. On a fresh install the proxy fetches the mail host's
 * certificate only after DNS points to the server, so the mail listeners start a little later
 * instead of the service crashing in a loop.
 */
export async function waitForFiles(
  files: string[],
  logger: Logger,
  opts: { intervalMs?: number; exists?: (path: string) => boolean } = {},
): Promise<void> {
  const exists = opts.exists ?? ((p: string) => existsSync(p))
  const interval = opts.intervalMs ?? 10_000
  let waited = 0
  while (!files.every((f) => exists(f))) {
    if (waited % 60_000 === 0) {
      logger.warn('waiting for the mail TLS certificate; mail ports start once it exists', {
        files: files.filter((f) => !exists(f)),
      })
    }
    await new Promise((r) => setTimeout(r, interval))
    waited += interval
  }
}
