import { afterEach, describe, expect, it } from 'vitest'
import { setBaseDomain } from '../src/lib/base-domain.js'
import { brandName, setBrandName } from '../src/lib/brand.js'
import { developerGuide, setupPrompt } from '../src/mcp/guide.js'
import { thunderbirdConfig } from '../src/protocols/client-config.js'

describe('brand and base domain', () => {
  afterEach(() => {
    setBrandName(undefined)
    setBaseDomain('mail.example.test')
  })

  it('defaults to biramail and accepts BRAND_NAME', () => {
    expect(brandName()).toBe('biramail')
    setBrandName('  Acme Mail ')
    expect(brandName()).toBe('Acme Mail')
    setBrandName('')
    expect(brandName()).toBe('biramail')
  })

  it('writes the developer guide for this install, not a fixed domain', () => {
    setBaseDomain('example.org')
    setBrandName('Acme Mail')
    const guide = developerGuide('https://api.example.org')
    expect(guide).toContain('Acme Mail is the mail service of example.org')
    expect(guide).toContain('`<slug>.example.org`')
    expect(guide).not.toMatch(/bira\.pizza/)
    expect(setupPrompt()).toContain('Add Acme Mail email sending')
  })

  it('names the provider in client autoconfig', () => {
    setBrandName('Acme Mail')
    expect(thunderbirdConfig('example.org', { host: 'mail.example.org' })).toContain('Acme Mail')
  })
})
