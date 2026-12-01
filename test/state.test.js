import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  emptyState,
  IDLE_TIMEOUT_MAX,
  lockArmed,
  normalizeEffortPolicy,
  normalizeIdleTimeout,
  normalizeState,
  STATE_VERSION,
} from '../src/state.js'

/** A stored record that describes an armed lock. */
const armed = (extra = {}) => ({
  version: STATE_VERSION,
  password: { secret: 'stored-secret', lock: { enabled: true, idleTimeoutMinutes: 30 } },
  effortPolicy: { enabled: false, applyToAllModels: true, provider: '', model: '', disabled: [] },
  ...extra,
})

test('an absent record describes an unlocked, unconfigured app', () => {
  const { state, readable } = normalizeState(undefined)
  assert.equal(readable, true)
  assert.equal(state.password, undefined)
  assert.equal(lockArmed(state), false)
  assert.deepEqual(state.effortPolicy, emptyState().effortPolicy)
})

test('an armed record arms the lock', () => {
  const { state } = normalizeState(armed())
  assert.equal(lockArmed(state), true)
  assert.equal(state.password.secret, 'stored-secret')
})

test('a lock that is stored but switched off does not lock the app', () => {
  const record = armed()
  record.password.lock.enabled = false
  const { state } = normalizeState(record)
  assert.equal(state.password === undefined, false)
  assert.equal(lockArmed(state), false)
})

test('a damaged password record falls back to unlocked', () => {
  // A corrupt hash must not strand the user outside their own app; the record
  // is dropped so Settings can offer a fresh password.
  for (const password of [undefined, null, 'text', { secret: 42, lock: { enabled: true } }, { secret: 'x' }]) {
    const { state } = normalizeState({ version: STATE_VERSION, password })
    assert.equal(state.password, undefined, JSON.stringify(password))
  }
})

test('an effort policy is off unless it says it is on', () => {
  // A guard that engaged by itself would change spending without being asked.
  assert.equal(normalizeEffortPolicy({ disabled: ['max'] }).enabled, false)
  assert.equal(normalizeEffortPolicy({ enabled: true }).enabled, true)
  assert.equal(normalizeEffortPolicy(undefined).enabled, false)
})

test('an effort policy applies to every model unless scoped', () => {
  assert.equal(normalizeEffortPolicy({}).applyToAllModels, true)
  assert.equal(normalizeEffortPolicy({ applyToAllModels: false }).applyToAllModels, false)
  assert.equal(normalizeEffortPolicy({ applyToAllModels: 'no' }).applyToAllModels, true)
})

test('disabled levels are trimmed, deduplicated, and kept in order', () => {
  const policy = normalizeEffortPolicy({ disabled: [' max ', 'high', 'max', '', 3, null] })
  assert.deepEqual(policy.disabled, ['max', 'high'])
})

test('an unknown field in a stored policy is dropped', () => {
  const policy = normalizeEffortPolicy({ enabled: true, surprise: 'value' })
  assert.equal('surprise' in policy, false)
})

test('the idle timeout is clamped into its supported range', () => {
  assert.equal(normalizeIdleTimeout(45), 45)
  assert.equal(normalizeIdleTimeout(-5), 0)
  assert.equal(normalizeIdleTimeout(99999), IDLE_TIMEOUT_MAX)
  assert.equal(normalizeIdleTimeout(30.6), 31)
  // A non-number is not parsed: it falls back to the default rather than
  // guessing what a string was meant to mean.
  assert.equal(normalizeIdleTimeout('45'), 30)
  assert.equal(normalizeIdleTimeout(undefined), 30)
  assert.equal(normalizeIdleTimeout(Number.NaN), 30)
})

test('a newer stored version is reported as unreadable but still opens', () => {
  // A record written by a later release still has the fields this release
  // needs; refusing to open would be worse than reading what is present.
  const { state, readable } = normalizeState(armed({ version: STATE_VERSION + 1 }))
  assert.equal(readable, false)
  assert.equal(state.password.secret, 'stored-secret')
})

test('the stored version is restated at the current version', () => {
  const { state } = normalizeState(armed({ version: 0 }))
  assert.equal(state.version, STATE_VERSION)
})
