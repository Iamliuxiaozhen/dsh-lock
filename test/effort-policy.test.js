import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  appliesTo,
  clampEffort,
  effortRank,
  GUARDABLE_EFFORT_IDS,
  KNOWN_EFFORT_IDS,
  normalizeDisabledEfforts,
  selectableEfforts,
} from '../src/effort-policy.js'

const efforts = (...ids) => ids.map(id => ({ id, name: id }))

/** The policy shape every enforcement point passes around. */
const policy = (disabled, extra = {}) => ({
  enabled: true,
  applyToAllModels: true,
  provider: '',
  model: '',
  disabled: normalizeDisabledEfforts(disabled),
  ...extra,
})

test('normalizing drops blanks, duplicates, and non-strings', () => {
  assert.deepEqual([...normalizeDisabledEfforts(['max', ' max ', '', 7, null, 'high', 'high'])], ['max', 'high'])
  assert.deepEqual([...normalizeDisabledEfforts(undefined)], [])
  assert.deepEqual([...normalizeDisabledEfforts('max')], [])
})

test('unknown effort ids survive normalization', () => {
  // A route may advertise a level this release has no label for; disabling it
  // now must keep working after the adapter introduces it.
  assert.deepEqual([...normalizeDisabledEfforts(['turbo'])], ['turbo'])
})

test('ranks order known efforts and put unknown ids last', () => {
  assert.ok(effortRank('off') < effortRank('low'))
  assert.ok(effortRank('high') < effortRank('max'))
  assert.equal(effortRank('turbo'), Number.MAX_SAFE_INTEGER)
})

test('a permitted effort is left alone', () => {
  const routes = efforts(...KNOWN_EFFORT_IDS)
  assert.equal(clampEffort('low', routes, policy(['high', 'max'])), 'low')
})

test('a disabled effort falls to the next cheaper permitted level', () => {
  const routes = efforts('off', 'low', 'high', 'max')
  assert.equal(clampEffort('max', routes, policy(['max'])), 'high')
  assert.equal(clampEffort('high', routes, policy(['high', 'max'])), 'low')
})

test('clamping never raises the requested effort', () => {
  // Falling up would silently spend more than the request asked for.
  const routes = efforts('low', 'high', 'max')
  for (const disabled of [['high'], ['max'], ['high', 'max']]) {
    for (const requested of ['low', 'high', 'max']) {
      const clamped = clampEffort(requested, routes, policy(disabled))
      if (disabled.includes(requested)) {
        assert.ok(effortRank(clamped) <= effortRank(requested), `${requested} -> ${clamped}`)
      }
    }
  }
})

test('when every cheaper level is disabled the cheapest permitted level wins', () => {
  // Nothing cheaper than `low` is permitted, so the only remaining level is used.
  const routes = efforts('low', 'high', 'max')
  assert.equal(clampEffort('low', routes, policy(['low', 'high'])), 'max')
})

test('disabling every advertised level leaves the request unchanged', () => {
  // The guard cannot honour the policy without inventing a level the route does
  // not offer, so it declines to invent one.
  const routes = efforts('low', 'high')
  assert.equal(clampEffort('low', routes, policy(['low', 'high'])), 'low')
})

test('a route-scoped policy leaves other routes untouched', () => {
  const routes = efforts('low', 'high', 'max')
  const scoped = policy(['max'], { applyToAllModels: false, provider: 'deepseek', model: 'v4' })
  assert.equal(appliesTo(scoped, 'other', 'route'), false)
  assert.equal(appliesTo(scoped, 'deepseek', 'v4'), true)
  assert.equal(selectableEfforts(routes, scoped, 'other', 'route').length, 3)
})

test('a matching route scope drops only the disabled levels', () => {
  const routes = efforts('off', 'low', 'high', 'max')
  const scoped = policy(['high', 'max'], { applyToAllModels: false, provider: 'deepseek', model: 'v4' })
  assert.deepEqual(selectableEfforts(routes, scoped, 'deepseek', 'v4'), [
    { id: 'off', name: 'off' },
    { id: 'low', name: 'low' },
  ])
})

test('a route without advertised efforts accepts the request unchanged', () => {
  assert.equal(clampEffort('max', [], policy(['max'])), 'max')
  assert.equal(clampEffort('max', undefined, policy(['max'])), 'max')
})

test('the guardable list excludes the cheapest levels', () => {
  // Offering `low` as a switch would let a user disable every level.
  assert.ok(!GUARDABLE_EFFORT_IDS.includes('off'))
  assert.ok(!GUARDABLE_EFFORT_IDS.includes('low'))
  assert.ok(GUARDABLE_EFFORT_IDS.includes('high'))
  assert.ok(GUARDABLE_EFFORT_IDS.includes('max'))
})
