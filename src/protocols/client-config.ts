import { createHash } from 'node:crypto'
import { brandName } from '../lib/brand.js'

/**
 * Mail client self-configuration documents: Thunderbird autoconfig (config-v1.1), Outlook
 * POX autodiscover and Apple configuration profiles (.mobileconfig). All of them describe the
 * same servers: IMAP (and POP3 when it is on) for reading, submission for sending, the full
 * address as the user name and the account password over TLS.
 */

export interface ClientServers {
  /** Host name clients connect to, e.g. mail.example.com. */
  host: string
  /** Offer POP3 next to IMAP. */
  pop3?: boolean
  /** Name shown by clients for the provider. */
  providerName?: string
}

/** Public ports. The container listens on high ports; the host maps the standard ones. */
export const CLIENT_PORTS = {
  imaps: 993,
  imap: 143,
  pop3s: 995,
  submissions: 465,
  submission: 587,
} as const

const xmlEscape = (s: string) =>
  s.replace(
    /[<>&'"]/g,
    (c) => `&${{ '<': 'lt', '>': 'gt', '&': 'amp', "'": 'apos', '"': 'quot' }[c]};`,
  )

/** Thunderbird autoconfig, https://wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat */
export function thunderbirdConfig(domain: string, s: ClientServers): string {
  const name = xmlEscape(s.providerName ?? brandName())
  const host = xmlEscape(s.host)
  const server = (tag: string, type: string, port: number, socket: string) =>
    `    <${tag} type="${type}">\n` +
    `      <hostname>${host}</hostname>\n` +
    `      <port>${port}</port>\n` +
    `      <socketType>${socket}</socketType>\n` +
    `      <authentication>password-cleartext</authentication>\n` +
    `      <username>%EMAILADDRESS%</username>\n` +
    `    </${tag}>\n`
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<clientConfig version="1.1">\n` +
    `  <emailProvider id="${xmlEscape(domain)}">\n` +
    `    <domain>${xmlEscape(domain)}</domain>\n` +
    `    <displayName>${name}</displayName>\n` +
    `    <displayShortName>${name}</displayShortName>\n` +
    server('incomingServer', 'imap', CLIENT_PORTS.imaps, 'SSL') +
    server('incomingServer', 'imap', CLIENT_PORTS.imap, 'STARTTLS') +
    (s.pop3 ? server('incomingServer', 'pop3', CLIENT_PORTS.pop3s, 'SSL') : '') +
    server('outgoingServer', 'smtp', CLIENT_PORTS.submissions, 'SSL') +
    server('outgoingServer', 'smtp', CLIENT_PORTS.submission, 'STARTTLS') +
    `  </emailProvider>\n` +
    `</clientConfig>\n`
  )
}

/** The address an autodiscover request asks about (`<EMailAddress>` in the POX request body). */
export function autodiscoverEmail(body: string): string | null {
  const m = /<EMailAddress>\s*([^<\s]+)\s*<\/EMailAddress>/i.exec(body)
  return m?.[1] ?? null
}

/** Outlook POX autodiscover response for an IMAP/SMTP account (MS-OXDSCLI). */
export function outlookAutodiscover(email: string, s: ClientServers): string {
  const login = xmlEscape(email)
  const host = xmlEscape(s.host)
  const protocol = (type: string, port: number, extra = '') =>
    `      <Protocol>\n` +
    `        <Type>${type}</Type>\n` +
    `        <Server>${host}</Server>\n` +
    `        <Port>${port}</Port>\n` +
    `        <LoginName>${login}</LoginName>\n` +
    `        <DomainRequired>off</DomainRequired>\n` +
    `        <SPA>off</SPA>\n` +
    `        <SSL>on</SSL>\n` +
    `        <AuthRequired>on</AuthRequired>\n` +
    extra +
    `      </Protocol>\n`
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">\n` +
    `  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">\n` +
    `    <Account>\n` +
    `      <AccountType>email</AccountType>\n` +
    `      <Action>settings</Action>\n` +
    protocol('IMAP', CLIENT_PORTS.imaps) +
    (s.pop3 ? protocol('POP3', CLIENT_PORTS.pop3s) : '') +
    protocol(
      'SMTP',
      CLIENT_PORTS.submissions,
      `        <UsePOPAuth>on</UsePOPAuth>\n        <SMTPLast>off</SMTPLast>\n`,
    ) +
    `    </Account>\n` +
    `  </Response>\n` +
    `</Autodiscover>\n`
  )
}

/** A stable UUID derived from text, so reinstalling a profile replaces the old one. */
function stableUuid(text: string): string {
  const h = createHash('sha256').update(text).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase()
}

/** Reverse-DNS identifier of a host name, e.g. mail.example.com -> com.example.mail */
const reverseDns = (host: string) => host.split('.').reverse().join('.')

/**
 * Apple configuration profile with one mail account (com.apple.mail.managed). Unsigned: iOS
 * and macOS show it as "unverified" but install it. The password is asked on install.
 */
export function appleMobileconfig(
  email: string,
  s: ClientServers & { displayName?: string | null },
): string {
  const e = xmlEscape(email)
  const host = xmlEscape(s.host)
  const provider = xmlEscape(s.providerName ?? brandName())
  const idBase = `${reverseDns(s.host)}.mobileconfig.${email.replace(/[^a-zA-Z0-9.-]/g, '-')}`
  const str = (k: string, v: string) => `      <key>${k}</key>\n      <string>${v}</string>\n`
  const int = (k: string, v: number) => `      <key>${k}</key>\n      <integer>${v}</integer>\n`
  const bool = (k: string, v: boolean) => `      <key>${k}</key>\n      <${v}/>\n`
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">\n` +
    `<dict>\n` +
    `  <key>PayloadContent</key>\n` +
    `  <array>\n` +
    `    <dict>\n` +
    str('EmailAccountDescription', e) +
    (s.displayName ? str('EmailAccountName', xmlEscape(s.displayName)) : '') +
    str('EmailAccountType', 'EmailTypeIMAP') +
    str('EmailAddress', e) +
    str('IncomingMailServerAuthentication', 'EmailAuthPassword') +
    str('IncomingMailServerHostName', host) +
    int('IncomingMailServerPortNumber', CLIENT_PORTS.imaps) +
    bool('IncomingMailServerUseSSL', true) +
    str('IncomingMailServerUsername', e) +
    str('OutgoingMailServerAuthentication', 'EmailAuthPassword') +
    str('OutgoingMailServerHostName', host) +
    int('OutgoingMailServerPortNumber', CLIENT_PORTS.submissions) +
    bool('OutgoingMailServerUseSSL', true) +
    str('OutgoingMailServerUsername', e) +
    bool('OutgoingPasswordSameAsIncomingPassword', true) +
    str('PayloadDescription', `${e} (${provider})`) +
    str('PayloadDisplayName', e) +
    str('PayloadIdentifier', `${idBase}.mail`) +
    str('PayloadType', 'com.apple.mail.managed') +
    str('PayloadUUID', stableUuid(`${idBase}.mail`)) +
    int('PayloadVersion', 1) +
    bool('SMIMEEnabled', false) +
    `    </dict>\n` +
    `  </array>\n` +
    `  <key>PayloadDescription</key>\n` +
    `  <string>${provider}: ${e}</string>\n` +
    `  <key>PayloadDisplayName</key>\n` +
    `  <string>${provider} (${e})</string>\n` +
    `  <key>PayloadIdentifier</key>\n` +
    `  <string>${idBase}</string>\n` +
    `  <key>PayloadRemovalDisallowed</key>\n` +
    `  <false/>\n` +
    `  <key>PayloadType</key>\n` +
    `  <string>Configuration</string>\n` +
    `  <key>PayloadUUID</key>\n` +
    `  <string>${stableUuid(idBase)}</string>\n` +
    `  <key>PayloadVersion</key>\n` +
    `  <integer>1</integer>\n` +
    `</dict>\n` +
    `</plist>\n`
  )
}
