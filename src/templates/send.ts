import type { App, OutboundMessage } from '../db/schema.js'
import type { OutboundQueue } from '../outbound/queue.js'
import type { EmailService } from '../services/emails.js'
import type { Rendered } from './index.js'

/**
 * Sends a rendered template that carries a secret (sign-in link, invite code). It goes straight to
 * the queue, so no copy is filed in a Sent mailbox where the secret would stay readable.
 */
export async function sendSecret(
  emails: EmailService,
  queue: OutboundQueue,
  app: App,
  opts: {
    from?: string
    to: string
    rendered: Pick<Rendered, 'subject'> & Partial<Omit<Rendered, 'subject'>>
    category: string
    /** Delivery TTL in seconds (a sign-in link that arrives after it expired is useless). */
    ttlSeconds?: number
  },
): Promise<OutboundMessage> {
  const built = await emails.build(
    app,
    {
      from: opts.from ?? `no-reply@${app.mailDomain}`,
      to: opts.to,
      subject: opts.rendered.subject,
      text: opts.rendered.text,
      html: opts.rendered.html,
      tags: [{ name: 'category', value: opts.category }],
      // Mail carrying a secret is never tracked (decision Y5).
      tracking: { opens: false, clicks: false },
      ...(opts.ttlSeconds
        ? { ttl: Math.min(5 * 86_400, Math.max(60, Math.round(opts.ttlSeconds))) }
        : {}),
    },
    false,
  )
  const { message } = await queue.enqueue({
    app,
    accountId: null,
    mailFrom: built.mailFrom,
    recipients: built.recipients,
    raw: built.raw,
    expiresAt: built.expiresAt,
    summary: built.summary,
  })
  return message
}
