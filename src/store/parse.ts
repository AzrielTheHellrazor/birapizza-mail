import { type AddressObject, type EmailAddress, simpleParser } from 'mailparser'
import type { Addr } from '../db/schema.js'

export interface ParsedMessage {
  messageIdHeader: string | null
  inReplyTo: string[]
  references: string[]
  subject: string | null
  sentAt: Date | null
  from: Addr[]
  to: Addr[]
  cc: Addr[]
  bcc: Addr[]
  replyTo: Addr[]
  preview: string
  hasAttachment: boolean
  text: string | null
  html: string | null
  attachments: {
    filename: string | null
    contentType: string
    size: number
    contentId: string | null
  }[]
}

const PREVIEW_LENGTH = 256

/** `<a@b> <c@d>` / `a@b` → `['a@b', 'c@d']` */
function msgIds(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value.join(' ') : (value ?? '')
  const ids = raw.match(/<[^<>\s]+>/g)?.map((s) => s.slice(1, -1))
  if (ids?.length) return ids
  return raw
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function flatten(list: EmailAddress[]): Addr[] {
  return list.flatMap((a) =>
    a.group
      ? flatten(a.group)
      : a.address
        ? [{ name: a.name || null, email: a.address.toLowerCase() }]
        : [],
  )
}

function addrs(value: AddressObject | AddressObject[] | undefined): Addr[] {
  if (!value) return []
  return (Array.isArray(value) ? value : [value]).flatMap((o) => flatten(o.value))
}

function previewOf(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH)
}

export async function parseMessage(raw: Buffer): Promise<ParsedMessage> {
  const mail = await simpleParser(raw, { skipHtmlToText: false })
  const attachments = mail.attachments.filter((a) => a.contentDisposition !== 'inline' || !a.cid)
  return {
    messageIdHeader: mail.messageId ? (msgIds(mail.messageId)[0] ?? null) : null,
    inReplyTo: msgIds(mail.inReplyTo),
    references: msgIds(mail.references),
    subject: mail.subject ?? null,
    sentAt: mail.date ?? null,
    from: addrs(mail.from),
    to: addrs(mail.to),
    cc: addrs(mail.cc),
    bcc: addrs(mail.bcc),
    replyTo: addrs(mail.replyTo),
    preview: previewOf(mail.text),
    hasAttachment: attachments.length > 0,
    text: mail.text ?? null,
    html: mail.html || null,
    attachments: mail.attachments.map((a) => ({
      filename: a.filename ?? null,
      contentType: a.contentType,
      size: a.size,
      contentId: a.cid ?? null,
    })),
  }
}
