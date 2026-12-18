import { TR } from './tr.js'

/** Languages of the UI and the built-in email templates. */
export type Language = 'en' | 'tr'
export const LANGUAGES = ['en', 'tr'] as const

let current: Language = 'en'

/** Sets the install's language (DEFAULT_LANGUAGE). Called once at startup. */
export function setLanguage(lang: Language | undefined): void {
  current = lang ?? 'en'
}

export function language(): Language {
  return current
}

/** The text in the install's language; English text is the key. */
export function t(en: string, lang: Language = current): string {
  return (lang === 'tr' && TR[en]) || en
}

/** `t` with `{name}` placeholders filled in. */
export function tf(en: string, vars: Record<string, string | number>, lang?: Language): string {
  return t(en, lang).replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))
}
