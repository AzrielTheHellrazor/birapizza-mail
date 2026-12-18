import { existsSync, readFileSync, writeFileSync } from 'node:fs'

/** Values of a dotenv file, in file order. */
export type EnvMap = Map<string, string>

/** Reads `KEY=VALUE` lines; comments, blank lines and surrounding quotes are dropped. */
export function parseEnv(text: string): EnvMap {
  const out: EnvMap = new Map()
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    out.set(key, value)
  }
  return out
}

export function readEnvFile(path: string): EnvMap {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : new Map()
}

/** One section of a generated env file: a comment and its keys. */
export interface EnvSection {
  comment: string
  keys: [string, string | undefined][]
}

/** Renders sections; keys with an undefined value are left out. */
export function renderEnv(header: string, sections: EnvSection[]): string {
  const parts = [header.trim().replace(/^/gm, '# ')]
  for (const s of sections) {
    const lines = s.keys
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${quote(v as string)}`)
    if (lines.length) parts.push(`${s.comment.trim().replace(/^/gm, '# ')}\n${lines.join('\n')}`)
  }
  return `${parts.join('\n\n')}\n`
}

/** Values with spaces or `#` are double quoted (Docker Compose and the CLI both read that). */
function quote(v: string): string {
  return /[\s#"'$`\\]/.test(v) ? `"${v.replace(/(["\\$`])/g, '\\$1')}"` : v
}

/** Writes a file that holds secrets: readable by its owner only. */
export function writeSecretFile(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 })
}
