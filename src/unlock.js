/**
 * Unlock state for the app lock.
 *
 * The lock is enforced on the Host: a browser that has not unlocked this
 * process cannot reach the API at all. Closing the tab therefore locks the app
 * again, which is the behavior a screen lock promises. The unlock grant is
 * kept in memory only; a Host restart demands the password again.
 *
 * Each unlocked browser receives an opaque bearer token in an `HttpOnly`
 * cookie. The token names one grant, and a grant expires on its own idle
 * deadline even while the page stays open.
 *
 * @module dsh-lock/unlock
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'

/** Name of the cookie carrying an unlock grant. */
export const UNLOCK_COOKIE = 'dsh_lock'

/** Cookie lifetime ceiling; the cookie itself is session-scoped. */
export const UNLOCK_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24

/** Failed unlock attempts allowed per client before a cooldown starts. */
export const MAX_FAILED_ATTEMPTS = 5

/** Cooldown applied once {@link MAX_FAILED_ATTEMPTS} failures accumulate. */
export const FAILURE_COOLDOWN_MS = 30_000

/**
 * Brute-force bookkeeping for one client identity.
 *
 * The counter is per client, not global, so one attacker cannot lock the
 * legitimate user out of their own machine beyond the cooldown window.
 */
export class AttemptTracker {
  /** @type {Map<string, { failures: number, blockedUntil: number }>} */
  #entries = new Map()

  /**
   * Whether a client may attempt an unlock right now.
   * @param client - client identity, such as a remote address.
   * @param now - current epoch milliseconds.
   * @returns remaining cooldown in milliseconds, or 0 when allowed.
   */
  cooldown(client, now = Date.now()) {
    const entry = this.#entries.get(client)
    if (entry === undefined) return 0
    return entry.blockedUntil > now ? entry.blockedUntil - now : 0
  }

  /**
   * Record one failed attempt and arm a cooldown when the budget is spent.
   * @param client - client identity.
   * @param now - current epoch milliseconds.
   * @returns whether a cooldown is now in force.
   */
  fail(client, now = Date.now()) {
    const entry = this.#entries.get(client) ?? { failures: 0, blockedUntil: 0 }
    entry.failures += 1
    if (entry.failures >= MAX_FAILED_ATTEMPTS) {
      entry.failures = 0
      entry.blockedUntil = now + FAILURE_COOLDOWN_MS
    }
    this.#entries.set(client, entry)
    return entry.blockedUntil > now
  }

  /**
   * Clear a client's failure history after a successful unlock.
   * @param client - client identity.
   */
  succeed(client) {
    this.#entries.delete(client)
  }

  /** Drop every tracked client, used when the password changes. */
  reset() {
    this.#entries.clear()
  }
}

/**
 * In-memory grants for browsers that entered the password.
 *
 * Grants are pruned lazily on access. A grant with an idle deadline of zero
 * never expires by time and only ends when the process does.
 */
export class UnlockRegistry {
  /** @type {Map<string, { token: Buffer, expiresAt: number }>} */
  #grants = new Map()
  #idleTimeoutMs = 0

  constructor(idleTimeoutMinutes = 0) {
    this.setIdleTimeout(idleTimeoutMinutes)
  }

  /**
   * Replace the idle deadline applied to new and existing grants.
   * @param idleTimeoutMinutes - minutes of inactivity before a grant expires; 0 disables the deadline.
   */
  setIdleTimeout(idleTimeoutMinutes) {
    this.#idleTimeoutMs = Math.max(0, Math.round(idleTimeoutMinutes)) * 60_000
  }

  /** @returns the configured idle deadline in milliseconds. */
  get idleTimeoutMs() {
    return this.#idleTimeoutMs
  }

  /**
   * Mint one grant and return its bearer token.
   * @param now - current epoch milliseconds.
   * @returns the random token as a base64url string.
   */
  issue(now = Date.now()) {
    const token = randomBytes(32)
    this.#grants.set(token.toString('base64url'), {
      token,
      expiresAt: this.#idleTimeoutMs === 0 ? Number.POSITIVE_INFINITY : now + this.#idleTimeoutMs,
    })
    return token.toString('base64url')
  }

  /**
   * Validate a token and refresh its idle deadline.
   * @param token - candidate bearer token.
   * @param now - current epoch milliseconds.
   * @returns whether the token names a live grant.
   */
  touch(token, now = Date.now()) {
    if (typeof token !== 'string' || token.length === 0) return false
    const grant = this.#grants.get(token)
    if (grant === undefined) return false
    if (grant.expiresAt <= now) {
      this.#grants.delete(token)
      return false
    }
    if (this.#idleTimeoutMs !== 0) grant.expiresAt = now + this.#idleTimeoutMs
    return true
  }

  /**
   * Whether a token names a live grant, without refreshing it.
   * @param token - candidate bearer token.
   * @param now - current epoch milliseconds.
   * @returns whether the grant is usable.
   */
  has(token, now = Date.now()) {
    const grant = typeof token === 'string' ? this.#grants.get(token) : undefined
    return grant !== undefined && grant.expiresAt > now
  }

  /**
   * Validate a grant token supplied as a cookie, comparing bytes in constant time.
   *
   * The lookup already proves possession; the constant-time comparison keeps
   * the check independent of where the string differs, so a timing signal
   * cannot help an attacker guess the rest of a token.
   *
   * @param token - candidate token from a cookie.
   * @param now - current epoch milliseconds.
   * @returns whether the cookie authenticates.
   */
  authenticate(token, now = Date.now()) {
    if (typeof token !== 'string') return false
    const grant = this.#grants.get(token)
    if (grant === undefined) return false
    const candidate = Buffer.from(token, 'utf8')
    if (candidate.length !== grant.token.toString('base64url').length) return false
    if (!timingSafeEqual(candidate, Buffer.from(grant.token.toString('base64url'), 'utf8'))) return false
    return this.touch(token, now)
  }

  /**
   * Revoke one grant.
   * @param token - token to revoke.
   */
  revoke(token) {
    this.#grants.delete(token)
  }

  /** Revoke every grant, used when the password changes or the lock is armed. */
  clear() {
    this.#grants.clear()
  }

  /** @returns the number of live grants, for diagnostics. */
  get size() {
    return this.#grants.size
  }
}

/**
 * Extract one cookie value from a request header.
 * @param header - raw `cookie` header value.
 * @param name - cookie name to read.
 * @returns the decoded value, or undefined when absent.
 */
export function readCookie(header, name) {
  if (typeof header !== 'string' || header.length === 0) return undefined
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() !== name) continue
    const raw = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Build a `Set-Cookie` value for one unlock grant.
 *
 * The cookie is session-scoped (no `Max-Age`, no `Expires`) so quitting the
 * browser drops the grant even when the idle deadline has not passed. A page
 * reload keeps it, because reloading is not closing the app.
 *
 * @param token - grant token, or undefined to clear the cookie.
 * @param options - attributes for a newly issued cookie.
 * @returns the header value.
 */
export function unlockCookie(token, options = {}) {
  const attributes = [
    `${UNLOCK_COOKIE}=${token === undefined ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ]
  if (options.secure === true) attributes.push('Secure')
  if (token === undefined) attributes.push('Max-Age=0')
  return attributes.join('; ')
}
