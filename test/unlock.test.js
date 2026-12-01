import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  AttemptTracker,
  FAILURE_COOLDOWN_MS,
  MAX_FAILED_ATTEMPTS,
  readCookie,
  unlockCookie,
  UnlockRegistry,
} from '../src/unlock.js'

test('an issued token authenticates and an unknown one does not', () => {
  const registry = new UnlockRegistry(30)
  const token = registry.issue()
  assert.equal(registry.authenticate(token), true)
  assert.equal(registry.authenticate('not-a-token'), false)
  assert.equal(registry.authenticate(undefined), false)
})

test('a tampered token does not authenticate', () => {
  const registry = new UnlockRegistry(30)
  const token = registry.issue()
  const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`
  assert.equal(registry.authenticate(tampered), false)
})

test('a grant expires on its idle deadline', () => {
  const registry = new UnlockRegistry(30)
  const now = 1_000_000
  const token = registry.issue(now)
  // `has` reads without refreshing, so this measures the deadline itself
  // rather than the sliding window `authenticate` extends.
  assert.equal(registry.has(token, now + 29 * 60_000), true)
  assert.equal(registry.has(token, now + 31 * 60_000), false)
  assert.equal(registry.authenticate(token, now + 31 * 60_000), false)
})

test('an idle deadline of zero never expires by time', () => {
  const registry = new UnlockRegistry(0)
  const token = registry.issue()
  assert.equal(registry.authenticate(token, Date.now() + 1e9), true)
})

test('using a grant refreshes its deadline', () => {
  const registry = new UnlockRegistry(30)
  const now = 1_000_000
  const token = registry.issue(now)
  assert.equal(registry.authenticate(token, now + 25 * 60_000), true)
  // A sliding deadline keeps the token alive past the original expiry.
  assert.equal(registry.authenticate(token, now + 50 * 60_000), true)
})

test('changing the password revokes every grant', () => {
  const registry = new UnlockRegistry(30)
  const first = registry.issue()
  const second = registry.issue()
  registry.clear()
  assert.equal(registry.authenticate(first), false)
  assert.equal(registry.authenticate(second), false)
})

test('revoking one grant leaves the others alone', () => {
  const registry = new UnlockRegistry(30)
  const first = registry.issue()
  const second = registry.issue()
  registry.revoke(first)
  assert.equal(registry.authenticate(first), false)
  assert.equal(registry.authenticate(second), true)
})

test('the failure budget arms a cooldown and a success clears it', () => {
  const tracker = new AttemptTracker()
  const now = 1_000_000
  for (let attempt = 1; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) {
    tracker.fail('client', now)
    assert.equal(tracker.cooldown('client', now), 0, `attempt ${attempt}`)
  }
  tracker.fail('client', now)
  assert.equal(tracker.cooldown('client', now), FAILURE_COOLDOWN_MS)
  assert.equal(tracker.cooldown('client', now + FAILURE_COOLDOWN_MS + 1), 0)
})

test('failures are tracked per client, so one attacker cannot lock the owner out', () => {
  const tracker = new AttemptTracker()
  const now = 1_000_000
  for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) tracker.fail('attacker', now)
  assert.ok(tracker.cooldown('attacker', now) > 0)
  assert.equal(tracker.cooldown('owner', now), 0)
})

test('a success resets the failure history', () => {
  const tracker = new AttemptTracker()
  const now = 1_000_000
  for (let attempt = 0; attempt < MAX_FAILED_ATTEMPTS; attempt += 1) tracker.fail('client', now)
  tracker.succeed('client')
  assert.equal(tracker.cooldown('client', now), 0)
})

test('the unlock cookie is session-scoped, HttpOnly, and same-site', () => {
  const value = unlockCookie('token')
  assert.match(value, /^dsh_lock=token/)
  assert.match(value, /HttpOnly/)
  assert.match(value, /SameSite=Strict/)
  assert.match(value, /Path=\//)
  // No Max-Age on a live cookie: closing the browser must end the grant.
  assert.doesNotMatch(value, /Max-Age/)
  assert.doesNotMatch(value, /Secure/)
})

test('a TLS listener marks the cookie Secure', () => {
  assert.match(unlockCookie('token', { secure: true }), /Secure/)
})

test('clearing the cookie expires it immediately', () => {
  assert.match(unlockCookie(undefined), /Max-Age=0/)
})

test('one cookie is read out of a longer header', () => {
  assert.equal(readCookie('a=1; dsh_lock=abc; b=2', 'dsh_lock'), 'abc')
  assert.equal(readCookie('dsh_lock=abc', 'dsh_lock'), 'abc')
  assert.equal(readCookie('a=1', 'dsh_lock'), undefined)
  assert.equal(readCookie(undefined, 'dsh_lock'), undefined)
})

test('a percent-encoded cookie value is decoded', () => {
  assert.equal(readCookie('dsh_lock=a%20b', 'dsh_lock'), 'a b')
})

test('a malformed escape is treated as absent rather than throwing', () => {
  assert.equal(readCookie('dsh_lock=%E0%A4%A', 'dsh_lock'), undefined)
})
