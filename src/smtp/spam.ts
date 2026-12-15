/** Rspamd's recommended actions (https://rspamd.com/doc/developers/protocol.html). */
export type RspamdAction =
  'no action' | 'greylist' | 'add header' | 'rewrite subject' | 'soft reject' | 'reject'

export interface SpamResult {
  action: RspamdAction
  score: number
  requiredScore: number
  /** Symbol names with their scores, highest first. */
  symbols: { name: string; score: number }[]
}

export interface SpamCheckInput {
  raw: Buffer
  ip: string
  helo: string
  /** MAIL FROM, empty for bounces. */
  from: string
  rcpt: string[]
  queueId: string
  /** Our host name, used by Rspamd in its own results. */
  mta: string
  /** Authenticated sender: marks the scan as outbound (Rspamd skips inbound-only checks). */
  user?: string
}

export type SpamVerdict =
  | { action: 'accept' }
  | { action: 'junk' }
  /** Temporary refusal: greylisting or Rspamd's own rate limits. */
  | { action: 'defer'; message: string }
  | { action: 'reject'; message: string }

export interface SpamChecker {
  check(input: SpamCheckInput): Promise<SpamResult>
}

/** Client for the scanner worker of an Rspamd sidecar (`POST /checkv2`). */
export class RspamdClient implements SpamChecker {
  private readonly url: string

  constructor(
    baseUrl: string,
    private readonly timeoutMs = 15_000,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.url = `${baseUrl.replace(/\/+$/, '')}/checkv2`
  }

  async check(input: SpamCheckInput): Promise<SpamResult> {
    const headers = new Headers({
      IP: input.ip,
      Helo: input.helo || 'unknown',
      From: input.from,
      'Queue-Id': input.queueId,
      'MTA-Name': input.mta,
      'Content-Type': 'message/rfc822',
    })
    if (input.user) headers.set('User', input.user)
    for (const r of input.rcpt) headers.append('Rcpt', r)
    const res = await this.fetchFn(this.url, {
      method: 'POST',
      headers,
      body: new Uint8Array(input.raw),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) throw new Error(`rspamd answered ${res.status}`)
    return parseRspamdReply(await res.json())
  }
}

const ACTIONS = new Set<string>([
  'no action',
  'greylist',
  'add header',
  'rewrite subject',
  'soft reject',
  'reject',
])

export function parseRspamdReply(body: unknown): SpamResult {
  const b = (body ?? {}) as Record<string, unknown>
  const action = typeof b.action === 'string' ? b.action : ''
  if (!ACTIONS.has(action)) throw new Error(`unknown rspamd action ${JSON.stringify(b.action)}`)
  const symbols = Object.values(
    (b.symbols ?? {}) as Record<string, { name?: string; score?: number }>,
  )
    .map((s) => ({ name: String(s.name ?? ''), score: Number(s.score ?? 0) }))
    .filter((s) => s.name)
    .sort((a, b) => b.score - a.score)
  return {
    action: action as RspamdAction,
    score: Number(b.score ?? 0),
    requiredScore: Number(b.required_score ?? 0),
    symbols,
  }
}

export function spamVerdict(result: SpamResult): SpamVerdict {
  switch (result.action) {
    case 'reject':
      return { action: 'reject', message: '5.7.1 Message rejected as spam' }
    case 'soft reject':
      return { action: 'defer', message: '4.7.1 Try again later' }
    case 'greylist':
      return { action: 'defer', message: '4.7.1 Greylisted, try again later' }
    case 'add header':
    case 'rewrite subject':
      return { action: 'junk' }
    default:
      return { action: 'accept' }
  }
}

/** Headers recording the scan, CRLF terminated. Symbols are capped so the header stays short. */
export function spamHeaders(result: SpamResult, junk: boolean): string {
  const score = `${result.score.toFixed(2)} / ${result.requiredScore.toFixed(2)}`
  const names = result.symbols
    .filter((s) => s.score !== 0)
    .slice(0, 20)
    .map((s) => `${s.name}(${s.score.toFixed(2)})`)
  const folded = names.length ? `\r\n\t${names.join(',\r\n\t')}` : ' none'
  return (
    `X-Spam: ${junk ? 'Yes' : 'No'}\r\n` +
    `X-Spam-Score: ${score}\r\n` +
    `X-Rspamd-Action: ${result.action}\r\n` +
    `X-Rspamd-Symbols:${folded}\r\n`
  )
}
