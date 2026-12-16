/**
 * The service's base mail domain (MAIL_BASE_DOMAIN, e.g. `bira.pizza`). Apps get
 * `<slug>.<base>`; the app named by BASE_DOMAIN_APP uses `<base>` itself, and apps with
 * `base_domain_access` may also open `<local>@<base>` addresses. Set once at startup.
 */
let current: string | undefined

export function setBaseDomain(domain: string): void {
  current = domain.toLowerCase()
}

export function baseDomain(): string | undefined {
  return current
}

/** True for the base domain itself and for every `<slug>.<base>` app domain. */
export function isUnderBase(domain: string): boolean {
  return current !== undefined && (domain === current || domain.endsWith(`.${current}`))
}
