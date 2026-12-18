import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loginHtml, PANEL_JS, panelHtml } from '../src/admin/assets.js'
import { setLanguage, t } from '../src/i18n/index.js'
import { TR } from '../src/i18n/tr.js'

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })

describe('i18n', () => {
  afterEach(() => setLanguage('en'))

  it('has a Turkish text for every t() call', () => {
    const missing: string[] = []
    for (const file of files('src')) {
      const src = readFileSync(file, 'utf8')
      for (const m of src.matchAll(/\btf?\(\s*'((?:[^'\\\n]|\\.)*)'\s*[,)]/g)) {
        const key = m[1] as string
        if (!(key in TR)) missing.push(`${file}: ${key}`)
      }
    }
    expect(missing).toEqual([])
  })

  it('serves English by default and Turkish when DEFAULT_LANGUAGE=tr', () => {
    expect(loginHtml()).toContain('Sign in with email')
    expect(panelHtml()).toContain('data-lang="en"')
    setLanguage('tr')
    expect(t('Sign in with email')).toBe('E-posta ile giriş')
    expect(loginHtml()).toContain('E-posta ile giriş')
    expect(loginHtml()).toContain('<html lang="tr">')
    expect(panelHtml()).toContain('Geliştirici davetleri')
    // The panel script carries the table and picks the language from the page.
    expect(PANEL_JS).toContain('"Overview":"Genel bakış"')
    expect(t('No such text')).toBe('No such text')
  })
})
