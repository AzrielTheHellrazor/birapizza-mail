/**
 * Product identity. `PRODUCT` is the fixed technical name (cookie and header names, the DNS
 * verification prefix, the MCP resource scheme) and never changes per install, so existing
 * domains, sessions and clients keep working. The display name (BRAND_NAME) is what people see
 * in protocol greetings, page titles and generated snippets; an install may rename it.
 */
export const PRODUCT = 'biramail'

/** Source code and documentation of the project. */
export const PROJECT_URL = 'https://github.com/batuyilmazer/birapizza-mail'
export const DOCS_URL = `${PROJECT_URL}/tree/main/docs`

/** TypeScript SDK package and its client class, as shown in generated snippets. */
export const SDK_PACKAGE = '@birapizza/mail'
export const SDK_CLASS = 'BiraMail'

let name = PRODUCT

export function setBrandName(value: string | undefined): void {
  name = value?.trim() || PRODUCT
}

/** Display name of this install (BRAND_NAME, default `biramail`). */
export function brandName(): string {
  return name
}
