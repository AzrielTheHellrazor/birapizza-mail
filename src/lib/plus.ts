/** Sub-addressing (`ali+tag@example.com`, RFC 5233). */

/** Splits a local part at the first `+`: `ali+news` -> { base: 'ali', tag: 'news' }. */
export function splitPlus(localPart: string): { base: string; tag: string | null } {
  const i = localPart.indexOf('+')
  if (i < 0) return { base: localPart, tag: null }
  return { base: localPart.slice(0, i), tag: localPart.slice(i + 1) }
}

/** A tag usable as a folder name and keyword: lowercase a-z, 0-9, `.`, `_`, `-`, at most 64. */
export function cleanTag(tag: string): string | null {
  const t = tag
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 64)
  return t || null
}

/** Keyword set on mail that arrived through a tag, e.g. `$plus:news`. */
export const plusKeyword = (tag: string) => `$plus:${tag}`

/** Keyword set on mail that reached its account through a catch-all. */
export const CATCH_ALL_KEYWORD = '$catchall'

/**
 * May an account use this address as its sender? Its own address, or with plus addressing on,
 * any `<local>+<tag>@<domain>` of it.
 */
export function isOwnSender(
  account: { address: string; plusAddressing: boolean },
  rawAddress: string,
): boolean {
  const address = rawAddress.trim().toLowerCase()
  if (address === account.address) return true
  if (!account.plusAddressing) return false
  const at = address.lastIndexOf('@')
  if (at < 1) return false
  const { base, tag } = splitPlus(address.slice(0, at))
  return tag !== null && tag !== '' && `${base}${address.slice(at)}` === account.address
}
