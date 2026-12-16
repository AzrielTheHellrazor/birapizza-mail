import { Hono } from 'hono'

/** The old panel address: the panel moved to `/console` (one panel for admin and guests). */
export function adminUiRoutes() {
  return new Hono()
    .get('/', (c) => c.redirect('/console', 301))
    .get('/login', (c) => c.redirect('/console/login', 301))
    .get('/*', (c) => c.redirect('/console', 301))
}
