/**
 * Request-gate decisions for the app lock.
 *
 * The Host owns this decision, not the browser: the Client overlay is a
 * usability layer, while every refusal here is enforced before the request
 * reaches a Remote handler. Keeping the predicate pure makes the boundary
 * testable without a live server.
 *
 * @module dsh-lock/gate
 */

/**
 * Paths the lock screen itself needs. They stay reachable while the app is
 * locked, because a locked user has to be able to type the password.
 */
export const PUBLIC_PREFIXES = Object.freeze(['/dsh-lock/'])

/**
 * Paths that serve page structure rather than user data. The shell bundle and
 * its plugin modules must load for the lock screen to render at all.
 */
export const PUBLIC_EXACT = Object.freeze(['/', '/index.html', '/favicon.ico', '/manifest.webmanifest'])

/**
 * Path prefixes that stay reachable while locked.
 *
 * Plugin bundles under `/plugins` are code, not data: without them the lock
 * screen has no component to render. They are public in the shipped
 * composition already, so allowing them adds no exposure.
 */
export const PUBLIC_BUNDLE_PREFIX = '/plugins/'

/**
 * Whether a request path may reach its handler while the app is locked.
 *
 * @param pathname - request pathname without the query string.
 * @returns true when the request is advisory, a page asset, or lock-owned.
 */
export function isPublicWhenLocked(pathname) {
  if (typeof pathname !== 'string') return false
  if (PUBLIC_EXACT.includes(pathname)) return true
  if (pathname.startsWith(PUBLIC_BUNDLE_PREFIX)) return true
  return PUBLIC_PREFIXES.some(prefix => pathname.startsWith(prefix))
}

/**
 * Decide one `/api` request while the app is locked.
 *
 * Every API call is refused except the exact lock endpoints, which do not live
 * under `/api`. The refusal is a 401 so the browser-side connection controller
 * treats it as an authentication problem rather than a transient server fault
 * and stops retrying in a loop.
 *
 * @param options - locked flag and the request pathname.
 * @returns `undefined` to continue, or a refusal status.
 */
export function apiGate({ locked, pathname }) {
  if (!locked) return undefined
  return isPublicWhenLocked(pathname) ? undefined : 401
}

/**
 * Parse a positive integer query or body value.
 * @param value - candidate value.
 * @returns the integer, or undefined when absent or invalid.
 */
export function readCount(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}
