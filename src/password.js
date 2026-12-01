/**
 * Password hashing for the app lock.
 *
 * A stored secret is a self-describing record: the algorithm, its cost
 * parameters, the salt, and the derived key. Parameters travel with the hash,
 * so raising the cost later validates existing passwords and rehashes them on
 * the next successful unlock instead of locking the user out.
 *
 * @module dsh-lock/password
 */

import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCallback)

/** Hash algorithm tag written into every stored secret. */
export const HASH_ALGORITHM = 'scrypt'

/** Cost parameters for newly hashed passwords. */
export const HASH_PARAMS = Object.freeze({
  N: 2 ** 15,
  r: 8,
  p: 1,
  keylen: 32,
})

/** Accepted password length range, in Unicode code points. */
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 512

/** Refusal messages a caller turns into localized copy. */
export const PASSWORD_ERROR = Object.freeze({
  TOO_SHORT: 'too-short',
  TOO_LONG: 'too-long',
})

/**
 * Count Unicode code points, so a limit means characters rather than UTF-16 units.
 * @param value - candidate password.
 * @returns the number of code points.
 */
function codePoints(value) {
  return [...value].length
}

/**
 * Validate a candidate password against the lock's length rules.
 * @param password - candidate plaintext.
 * @returns undefined when acceptable, else a {@link PASSWORD_ERROR} value.
 */
export function validatePassword(password) {
  if (typeof password !== 'string') return PASSWORD_ERROR.TOO_SHORT
  const length = codePoints(password)
  if (length < PASSWORD_MIN_LENGTH) return PASSWORD_ERROR.TOO_SHORT
  if (length > PASSWORD_MAX_LENGTH) return PASSWORD_ERROR.TOO_LONG
  return undefined
}

/**
 * Render a stored secret as one portable string.
 * @param params - algorithm parameters used for this hash.
 * @param salt - random salt bytes.
 * @param hash - derived key bytes.
 * @returns `scrypt$N$r$p$salt$hash` with base64url segments.
 */
function formatSecret(params, salt, hash) {
  return [
    HASH_ALGORITHM,
    String(params.N),
    String(params.r),
    String(params.p),
    salt.toString('base64url'),
    hash.toString('base64url'),
  ].join('$')
}

/**
 * Parse a stored secret and reject anything this module did not write.
 *
 * The parser bounds the cost parameters before use: an attacker who can edit
 * the record must not be able to make verification allocate unbounded memory.
 *
 * @param secret - stored value.
 * @returns parsed pieces, or undefined when the value is unacceptable.
 */
export function parseSecret(secret) {
  if (typeof secret !== 'string') return undefined
  const parts = secret.split('$')
  if (parts.length !== 6) return undefined
  const [algorithm, rawN, rawR, rawP, rawSalt, rawHash] = parts
  if (algorithm !== HASH_ALGORITHM) return undefined
  const N = Number(rawN)
  const r = Number(rawR)
  const p = Number(rawP)
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) return undefined
  if (N < 2 ** 12 || N > 2 ** 22 || (N & (N - 1)) !== 0) return undefined
  if (r < 1 || r > 32 || p < 1 || p > 16) return undefined
  if (rawSalt.length === 0 || rawHash.length === 0) return undefined
  let salt
  let hash
  try {
    salt = Buffer.from(rawSalt, 'base64url')
    hash = Buffer.from(rawHash, 'base64url')
  } catch {
    return undefined
  }
  if (salt.length < 8 || hash.length < 16) return undefined
  return { params: { N, r, p, keylen: hash.length }, salt, hash }
}

/**
 * Derive and format a new stored secret for one password.
 * @param password - validated plaintext.
 * @returns the stored secret string.
 */
export async function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = await scrypt(password.normalize('NFKC'), salt, HASH_PARAMS.keylen, {
    N: HASH_PARAMS.N,
    r: HASH_PARAMS.r,
    p: HASH_PARAMS.p,
    maxmem: 256 * 1024 * 1024,
  })
  return formatSecret(HASH_PARAMS, salt, hash)
}

/**
 * Check a password against a stored secret.
 *
 * Comparison is constant-time over the derived keys. A malformed secret
 * verifies false rather than throwing, so a damaged record fails closed.
 *
 * @param password - candidate plaintext.
 * @param secret - stored secret.
 * @returns whether the password matches, and whether the record used weaker
 * parameters than {@link HASH_PARAMS} and should be rehashed.
 */
export async function verifyPassword(password, secret) {
  const parsed = parseSecret(secret)
  if (parsed === undefined || typeof password !== 'string') return { ok: false, needsRehash: false }
  const derived = await scrypt(password.normalize('NFKC'), parsed.salt, parsed.params.keylen, {
    N: parsed.params.N,
    r: parsed.params.r,
    p: parsed.params.p,
    maxmem: 256 * 1024 * 1024,
  })
  if (derived.length !== parsed.hash.length) return { ok: false, needsRehash: false }
  const ok = timingSafeEqual(derived, parsed.hash)
  const needsRehash = ok && (
    parsed.params.N < HASH_PARAMS.N
    || parsed.params.r < HASH_PARAMS.r
    || parsed.params.p < HASH_PARAMS.p
  )
  return { ok, needsRehash }
}
