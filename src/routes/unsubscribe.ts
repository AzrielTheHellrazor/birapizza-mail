import { Hono } from 'hono'
import type { Db } from '../db/client.js'
import { suppressions } from '../db/schema.js'
import { language, t } from '../i18n/index.js'
import type { Logger } from '../lib/logger.js'
import type { UnsubscribeTokens } from '../unsubscribe/token.js'

const page = (body: string) =>
  `<!doctype html><html lang="${language()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t('Unsubscribe')}</title><body style="font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;line-height:1.5">${body}</body></html>`

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * Public one-click unsubscribe (RFC 8058). Mail clients POST `List-Unsubscribe=One-Click`;
 * a person opening the link gets a confirmation button, since link scanners follow GETs.
 * Unsubscribing puts the address on the app's suppression list.
 */
export function unsubscribeRoutes(db: Db, tokens: UnsubscribeTokens, logger: Logger) {
  return new Hono()
    .get('/:token', (c) => {
      const target = tokens.verify(c.req.param('token'))
      if (!target) return c.html(page(`<p>${t('This link is invalid.')}</p>`), 404)
      return c.html(
        page(
          `<p>${t('Stop mail from this sender to {address}?').replace('{address}', `<b>${escapeHtml(target.address)}</b>`)}</p>` +
            `<form method="post"><button type="submit" style="font-size:1rem;padding:.5rem 1rem">${t('Unsubscribe')}</button></form>`,
        ),
      )
    })
    .post('/:token', async (c) => {
      const target = tokens.verify(c.req.param('token'))
      if (!target) return c.html(page(`<p>${t('This link is invalid.')}</p>`), 404)
      await db
        .insert(suppressions)
        .values({
          appId: target.appId,
          address: target.address,
          reason: 'unsubscribe',
          detail: 'one-click unsubscribe',
        })
        .onConflictDoNothing()
      logger.info('unsubscribed', { app_id: target.appId })
      return c.html(
        page(
          `<p>${t('You are unsubscribed. You will not get mail from this sender any more.')}</p>`,
        ),
      )
    })
}
