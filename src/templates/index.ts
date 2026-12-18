import { z } from 'zod'
import { language } from '../i18n/index.js'

/**
 * Ready-made transactional emails. Each template has a schema for its variables and English and
 * Turkish copy (default: DEFAULT_LANGUAGE); `render` returns subject, HTML and plain text. Variables are HTML-escaped, so app
 * data can never inject markup.
 */

export type Language = 'tr' | 'en'
export const LANGUAGES = ['tr', 'en'] as const

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c)

const url = z
  .url()
  .max(2000)
  .refine((v) => /^https?:\/\//i.test(v), 'must be an http(s) URL')
const shortText = z.string().trim().min(1).max(200)
const minutes = z.number().int().min(1).max(10_080)

/** Pieces a template is built from; the layout turns them into HTML and text. */
interface Content {
  subject: string
  heading: string
  paragraphs: string[]
  /** A large monospace code (verification codes, invite codes). */
  code?: string
  button?: { label: string; url: string }
  /** Small print under the main content. */
  note?: string
}

interface Template<S extends z.ZodType> {
  description: string
  variables: S
  content: (v: z.infer<S>, lang: Language, appName: string) => Content
}

const define = <S extends z.ZodType>(t: Template<S>) => t

const validFor = (lang: Language, m?: number) =>
  m === undefined ? '' : lang === 'tr' ? ` ${m} dakika geçerli.` : ` It is valid for ${m} minutes.`

export const TEMPLATES = {
  verify_email: define({
    description: 'Confirm an email address with a link',
    variables: z.object({ link: url, expires_in_minutes: minutes.optional() }),
    content: (v, lang, app) =>
      lang === 'tr'
        ? {
            subject: `${app}: e-posta adresini doğrula`,
            heading: 'E-posta adresini doğrula',
            paragraphs: [`${app} hesabını tamamlamak için adresini doğrula.`],
            button: { label: 'Adresimi doğrula', url: v.link },
            note: `Bu isteği sen yapmadıysan bu maili yok sayabilirsin.${validFor(lang, v.expires_in_minutes)}`,
          }
        : {
            subject: `${app}: verify your email address`,
            heading: 'Verify your email address',
            paragraphs: [`Confirm your address to finish setting up your ${app} account.`],
            button: { label: 'Verify my address', url: v.link },
            note: `If you did not ask for this, you can ignore this email.${validFor(lang, v.expires_in_minutes)}`,
          },
  }),
  verification_code: define({
    description: 'A short numeric code to type in (2FA, sign-in, confirmation)',
    variables: z.object({
      code: z.string().regex(/^[0-9A-Za-z]{4,10}$/, '4-10 letters or digits'),
      expires_in_minutes: minutes.optional(),
    }),
    content: (v, lang, app) =>
      lang === 'tr'
        ? {
            subject: `${app} doğrulama kodun: ${v.code}`,
            heading: 'Doğrulama kodun',
            paragraphs: ['Aşağıdaki kodu ekrana gir:'],
            code: v.code,
            note: `Kodu kimseyle paylaşma.${validFor(lang, v.expires_in_minutes)}`,
          }
        : {
            subject: `Your ${app} verification code: ${v.code}`,
            heading: 'Your verification code',
            paragraphs: ['Enter this code on the screen:'],
            code: v.code,
            note: `Do not share this code with anyone.${validFor(lang, v.expires_in_minutes)}`,
          },
  }),
  password_reset: define({
    description: 'A link to choose a new password',
    variables: z.object({ link: url, expires_in_minutes: minutes.optional() }),
    content: (v, lang, app) =>
      lang === 'tr'
        ? {
            subject: `${app}: şifre sıfırlama`,
            heading: 'Şifreni sıfırla',
            paragraphs: [`${app} hesabın için şifre sıfırlama isteği aldık.`],
            button: { label: 'Yeni şifre belirle', url: v.link },
            note: `Bu isteği sen yapmadıysan şifren değişmez, bu maili yok sayabilirsin.${validFor(lang, v.expires_in_minutes)}`,
          }
        : {
            subject: `${app}: reset your password`,
            heading: 'Reset your password',
            paragraphs: [`We received a request to reset the password of your ${app} account.`],
            button: { label: 'Choose a new password', url: v.link },
            note: `If you did not ask for this, your password stays the same.${validFor(lang, v.expires_in_minutes)}`,
          },
  }),
  magic_link: define({
    description: 'A one-time sign-in link (used by /v1/magic-links)',
    variables: z.object({ link: url, expires_in_minutes: minutes.optional() }),
    content: (v, lang, app) =>
      lang === 'tr'
        ? {
            subject: `${app}: giriş linkin`,
            heading: 'Giriş yap',
            paragraphs: [`${app} hesabına girmek için aşağıdaki butona tıkla.`],
            button: { label: 'Giriş yap', url: v.link },
            note: `Link yalnızca bir kez kullanılabilir.${validFor(lang, v.expires_in_minutes)} Bu isteği sen yapmadıysan bu maili yok sayabilirsin.`,
          }
        : {
            subject: `${app}: your sign-in link`,
            heading: 'Sign in',
            paragraphs: [`Click the button below to sign in to ${app}.`],
            button: { label: 'Sign in', url: v.link },
            note: `The link can be used once.${validFor(lang, v.expires_in_minutes)} If you did not ask for it, you can ignore this email.`,
          },
  }),
  invite: define({
    description: 'An invite code, optionally with a sign-up link (used by /v1/invites)',
    variables: z.object({
      code: z.string().max(64),
      signup_url: url.optional(),
      inviter: shortText.optional(),
    }),
    content: (v, lang, app) =>
      lang === 'tr'
        ? {
            subject: v.inviter ? `${v.inviter} seni ${app}'e davet etti` : `${app} davetin`,
            heading: `${app}'e davetlisin`,
            paragraphs: [
              v.inviter
                ? `${v.inviter} seni ${app}'e davet etti. Hesabını açarken bu kodu kullan:`
                : `Hesabını açarken bu davet kodunu kullan:`,
            ],
            code: v.code,
            ...(v.signup_url ? { button: { label: 'Hesap aç', url: v.signup_url } } : {}),
          }
        : {
            subject: v.inviter ? `${v.inviter} invited you to ${app}` : `Your ${app} invite`,
            heading: `You are invited to ${app}`,
            paragraphs: [
              v.inviter
                ? `${v.inviter} invited you to ${app}. Use this code when you sign up:`
                : 'Use this invite code when you sign up:',
            ],
            code: v.code,
            ...(v.signup_url ? { button: { label: 'Sign up', url: v.signup_url } } : {}),
          },
  }),
  notice: define({
    description: 'An important notice with an optional button',
    variables: z.object({
      title: shortText,
      message: z.string().trim().min(1).max(5000),
      action_url: url.optional(),
      action_label: shortText.optional(),
    }),
    content: (v, lang) => ({
      subject: v.title,
      heading: v.title,
      paragraphs: v.message.split(/\n{2,}/),
      ...(v.action_url
        ? {
            button: {
              label: v.action_label ?? (lang === 'tr' ? 'Görüntüle' : 'View'),
              url: v.action_url,
            },
          }
        : {}),
    }),
  }),
} as const

export type TemplateName = keyof typeof TEMPLATES
export const TEMPLATE_NAMES = Object.keys(TEMPLATES) as TemplateName[]

export class TemplateError extends Error {
  constructor(
    message: string,
    readonly issues: { path: string; message: string }[],
  ) {
    super(message)
  }
}

/** Plain HTML with inline styles; works in Gmail, Outlook and Apple Mail without remote assets. */
function layout(c: Content, appName: string): { html: string; text: string } {
  const p = (s: string) =>
    `<p style="margin:0 0 16px;font-size:15px;line-height:22px;color:#1f2328">${escapeHtml(s).replace(/\n/g, '<br>')}</p>`
  const html = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1"></head>',
    '<body style="margin:0;padding:24px 12px;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:8px;padding:32px">',
    `<tr><td style="font-size:13px;color:#59636e;padding-bottom:16px">${escapeHtml(appName)}</td></tr>`,
    `<tr><td><h1 style="margin:0 0 16px;font-size:20px;line-height:28px;color:#1f2328">${escapeHtml(c.heading)}</h1>`,
    ...c.paragraphs.map(p),
    c.code
      ? `<p style="margin:8px 0 24px;font-family:SFMono-Regular,Menlo,Consolas,monospace;font-size:28px;letter-spacing:4px;font-weight:600;color:#1f2328">${escapeHtml(c.code)}</p>`
      : '',
    c.button
      ? `<p style="margin:8px 0 24px"><a href="${escapeHtml(c.button.url)}" style="display:inline-block;background:#1f2328;color:#ffffff;text-decoration:none;font-size:15px;padding:12px 20px;border-radius:6px">${escapeHtml(c.button.label)}</a></p>` +
        `<p style="margin:0 0 16px;font-size:12px;line-height:18px;color:#59636e;word-break:break-all">${escapeHtml(c.button.url)}</p>`
      : '',
    c.note
      ? `<p style="margin:16px 0 0;font-size:12px;line-height:18px;color:#59636e">${escapeHtml(c.note)}</p>`
      : '',
    '</td></tr></table></td></tr></table></body></html>',
  ].join('')
  const text = [
    c.heading,
    '',
    ...c.paragraphs.flatMap((s) => [s, '']),
    ...(c.code ? [c.code, ''] : []),
    ...(c.button ? [`${c.button.label}: ${c.button.url}`, ''] : []),
    ...(c.note ? [c.note, ''] : []),
    `-- ${appName}`,
    '',
  ].join('\n')
  return { html, text }
}

export interface Rendered {
  subject: string
  html: string
  text: string
}

/** Renders a template; throws TemplateError for unknown names or bad variables. */
export function render(
  name: string,
  variables: unknown,
  opts: { language?: Language; appName: string },
): Rendered {
  const template = (TEMPLATES as Record<string, Template<z.ZodType>>)[name]
  if (!template) {
    throw new TemplateError(`Unknown template ${name}`, [
      { path: 'template.name', message: `One of: ${TEMPLATE_NAMES.join(', ')}` },
    ])
  }
  const parsed = template.variables.safeParse(variables ?? {})
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      path: ['template', 'variables', ...i.path.map(String)].join('.'),
      message: i.message,
    }))
    throw new TemplateError(`Invalid variables for template ${name}`, issues)
  }
  const content = template.content(parsed.data, opts.language ?? language(), opts.appName)
  return { subject: content.subject, ...layout(content, opts.appName) }
}

/** Template names with their variables, for `GET /v1/templates`. */
export function describeTemplates() {
  return TEMPLATE_NAMES.map((name) => {
    const t = TEMPLATES[name] as Template<z.ZodType>
    const schema = z.toJSONSchema(t.variables) as {
      properties?: Record<string, unknown>
      required?: string[]
    }
    return {
      name,
      description: t.description,
      languages: LANGUAGES,
      variables: Object.keys(schema.properties ?? {}).map((v) => ({
        name: v,
        required: schema.required?.includes(v) ?? false,
      })),
    }
  })
}
