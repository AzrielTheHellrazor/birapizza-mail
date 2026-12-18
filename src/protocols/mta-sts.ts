import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import type { Logger } from '../lib/logger.js'

/** MTA-STS (RFC 8461) and SMTP TLS reporting (RFC 8460). */

export type StsMode = 'none' | 'testing' | 'enforce'

export interface StsPolicy {
  mode: StsMode
  /** MX patterns: exact host names or `*.example.com` (one leftmost label). */
  mx: string[]
  maxAge: number
}

/** The policy file served at https://mta-sts.<domain>/.well-known/mta-sts.txt */
export function policyText(p: StsPolicy): string {
  return `version: STSv1\r\nmode: ${p.mode}\r\n${p.mx.map((m) => `mx: ${m}\r\n`).join('')}max_age: ${p.maxAge}\r\n`
}

/** The `id` of the `_mta-sts` TXT record: changes whenever the policy text changes. */
export function policyId(p: StsPolicy): string {
  return createHash('sha256').update(policyText(p)).digest('hex').slice(0, 20)
}

/** Parses a policy file. Returns null when it is not a valid STSv1 policy. */
export function parsePolicy(text: string): StsPolicy | null {
  const fields = new Map<string, string[]>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-z_]+):\s*(.*?)\s*$/i.exec(line)
    if (!m?.[1]) continue
    const key = m[1].toLowerCase()
    fields.set(key, [...(fields.get(key) ?? []), m[2] ?? ''])
  }
  if (fields.get('version')?.[0] !== 'STSv1') return null
  const mode = fields.get('mode')?.[0] as StsMode | undefined
  if (mode !== 'none' && mode !== 'testing' && mode !== 'enforce') return null
  const maxAge = Number(fields.get('max_age')?.[0])
  if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 31_557_600) return null
  const mx = (fields.get('mx') ?? []).map((m) => m.toLowerCase().replace(/\.$/, ''))
  if (mode !== 'none' && mx.length === 0) return null
  return { mode, mx, maxAge }
}

/** RFC 8461 4.1: does an MX host match one of the policy's patterns? */
export function mxMatches(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return patterns.some((p) => {
    if (p.startsWith('*.')) {
      const rest = h.slice(h.indexOf('.') + 1)
      return h.includes('.') && rest === p.slice(2)
    }
    return h === p
  })
}

/** Parses the `_mta-sts` TXT record value; returns its id or null when it is not STSv1. */
export function parseStsRecord(txt: string): string | null {
  const parts = new Map(
    txt
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf('=')
        return [p.slice(0, i).trim().toLowerCase(), p.slice(i + 1).trim()] as const
      }),
  )
  if (parts.get('v') !== 'STSv1') return null
  const id = parts.get('id')
  return id && /^[a-zA-Z0-9]{1,32}$/.test(id) ? id : null
}

export interface TlsReportSummary {
  organization: string
  reportId: string
  start: string
  end: string
  policies: {
    domain: string
    type: string
    success: number
    failure: number
    failures: { type: string; mx?: string; count: number }[]
  }[]
}

interface RawTlsReport {
  'organization-name'?: string
  'report-id'?: string
  'date-range'?: { 'start-datetime'?: string; 'end-datetime'?: string }
  policies?: {
    policy?: { 'policy-type'?: string; 'policy-domain'?: string }
    summary?: { 'total-successful-session-count'?: number; 'total-failure-session-count'?: number }
    'failure-details'?: {
      'result-type'?: string
      'receiving-mx-hostname'?: string
      'failed-session-count'?: number
    }[]
  }[]
}

/**
 * Reads one TLS report (RFC 8460 section 4): JSON, gzip-compressed or not. Throws on garbage.
 */
export function parseTlsReport(body: Buffer): TlsReportSummary {
  const json = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body
  const r = JSON.parse(json.toString('utf8')) as RawTlsReport
  if (!r || typeof r !== 'object' || !Array.isArray(r.policies)) {
    throw new Error('not a TLS report')
  }
  return {
    organization: String(r['organization-name'] ?? ''),
    reportId: String(r['report-id'] ?? ''),
    start: String(r['date-range']?.['start-datetime'] ?? ''),
    end: String(r['date-range']?.['end-datetime'] ?? ''),
    policies: r.policies.map((p) => ({
      domain: String(p.policy?.['policy-domain'] ?? ''),
      type: String(p.policy?.['policy-type'] ?? ''),
      success: Number(p.summary?.['total-successful-session-count'] ?? 0),
      failure: Number(p.summary?.['total-failure-session-count'] ?? 0),
      failures: (p['failure-details'] ?? []).slice(0, 20).map((f) => ({
        type: String(f['result-type'] ?? ''),
        mx: f['receiving-mx-hostname'],
        count: Number(f['failed-session-count'] ?? 0),
      })),
    })),
  }
}

/** Logs a TLS report; failures are warnings so they stand out in the log screen. */
export function logTlsReport(logger: Logger, report: TlsReportSummary, via: string): void {
  const failures = report.policies.reduce((n, p) => n + p.failure, 0)
  const fields = {
    via,
    organization: report.organization,
    report_id: report.reportId,
    start: report.start,
    end: report.end,
    success: report.policies.reduce((n, p) => n + p.success, 0),
    failure: failures,
    policies: report.policies,
  }
  if (failures > 0) logger.warn('tls report with failures', fields)
  else logger.info('tls report', fields)
}
