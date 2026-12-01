import assert from 'node:assert/strict'
import { test } from 'node:test'

import { clampSelection, EffortCache, forbiddenDefault, installEffortGuard, isDisabled, nearestPermitted } from '../src/effort-guard.js'

/** A policy that disables the two expensive levels everywhere. */
const policy = (disabled = ['high', 'max']) => ({
  enabled: true,
  applyToAllModels: true,
  provider: '',
  model: '',
  disabled,
})

/**
 * A fake `Model` face shaped like the real one.
 *
 * The real `AgentModel` keeps `current` and `select` on its prototype, so the
 * guard's overrides are own properties it can delete again. The fixture must
 * share that shape, or the disposal test would exercise the wrong case.
 */
class FakeModel {
  currentSelection = undefined

  current() {
    return this.currentSelection
  }

  select(next) {
    this.currentSelection = next
  }
}

/** Build an agent whose model face behaves like the real one. */
function fakeAgent(selection) {
  const model = new FakeModel()
  model.currentSelection = selection
  return {
    model,
    get selection() {
      return model.currentSelection
    },
  }
}

const advertised = ['off', 'low', 'high', 'max'].map(id => ({ id }))

test('a cold route clamps downward using the known ordering', () => {
  // The advertised list has not been resolved yet, so the cache miss must not
  // let an expensive level through.
  const cache = new EffortCache()
  const clamped = clampSelection({ provider: 'p', model: 'm', reasoningEffort: 'max' }, policy(), cache)
  assert.notEqual(clamped.reasoningEffort, 'max')
})

test('a warm route clamps to the nearest permitted advertised level', () => {
  // `max` and `high` are off, so the next cheaper advertised level is `low`.
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const clamped = clampSelection({ provider: 'p', model: 'm', reasoningEffort: 'max' }, policy(), cache)
  assert.equal(clamped.reasoningEffort, 'low')
})

test('a permitted selection is returned as the same object', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'low' }
  assert.equal(clampSelection(selection, policy(), cache), selection)
})

test('an inactive policy leaves the selection untouched', () => {
  const cache = new EffortCache()
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  assert.equal(clampSelection(selection, { ...policy(), enabled: false }, cache), selection)
})

test('an empty disabled list leaves the selection untouched', () => {
  const cache = new EffortCache()
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'max' }
  assert.equal(clampSelection(selection, policy([]), cache), selection)
})

test('a scoped policy ignores another route', () => {
  const cache = new EffortCache()
  cache.set('other', 'model', { efforts: advertised })
  const scoped = { ...policy(), applyToAllModels: false, provider: 'deepseek', model: 'v4' }
  const selection = { provider: 'other', model: 'model', reasoningEffort: 'max' }
  assert.equal(clampSelection(selection, scoped, cache), selection)
})

test('isDisabled answers only for a route the policy covers', () => {
  assert.equal(isDisabled('max', 'p', 'm', policy()), true)
  assert.equal(isDisabled('low', 'p', 'm', policy()), false)
  assert.equal(isDisabled(undefined, 'p', 'm', policy()), false)
  assert.equal(isDisabled('max', 'p', 'm', { ...policy(), enabled: false }), false)
  assert.equal(isDisabled('max', 'other', 'route', { ...policy(), applyToAllModels: false, provider: 'p', model: 'm' }), false)
})

test('the guard clamps what the loop reads', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const agent = fakeAgent({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  const dispose = installEffortGuard(agent, { policy: () => policy(), cache })
  assert.equal(agent.model.current().reasoningEffort, 'low')
  dispose()
})

test('the guard clamps what a caller records', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const agent = fakeAgent({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  installEffortGuard(agent, { policy: () => policy(), cache })
  // A caller that asks for a disabled level has it lowered before it is logged.
  agent.model.select({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  assert.equal(agent.selection.reasoningEffort, 'low')
})

test('the guard leaves a permitted recorded selection alone', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const agent = fakeAgent({ provider: 'p', model: 'm', reasoningEffort: 'low' })
  installEffortGuard(agent, { policy: () => policy(), cache })
  agent.model.select({ provider: 'p', model: 'm', reasoningEffort: 'off' })
  assert.equal(agent.selection.reasoningEffort, 'off')
})

test('disposing the guard restores the original model face', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const agent = fakeAgent({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  const dispose = installEffortGuard(agent, { policy: () => policy(), cache })
  assert.equal(Object.hasOwn(agent.model, 'current'), true)
  assert.equal(agent.model.current().reasoningEffort, 'low')
  dispose()
  // Both overrides are own properties, so removing them restores the
  // prototype methods; the selection is no longer clamped.
  assert.equal(Object.hasOwn(agent.model, 'current'), false)
  assert.equal(Object.hasOwn(agent.model, 'select'), false)
  assert.equal(agent.model.current().reasoningEffort, 'max')
})

test('the guard follows a policy that changes while it is installed', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised })
  const agent = fakeAgent({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  let active = policy([])
  installEffortGuard(agent, { policy: () => active, cache })
  assert.equal(agent.model.current().reasoningEffort, 'max')
  // Turning the restriction on takes effect without reinstalling anything.
  active = policy(['max'])
  assert.equal(agent.model.current().reasoningEffort, 'high')
})

test('the cache tracks catalog changes per provider', () => {
  const cache = new EffortCache()
  cache.set('a', 'm', { efforts: advertised })
  cache.set('b', 'm', { efforts: advertised })
  cache.invalidateProvider('a')
  assert.equal(cache.get('a', 'm'), undefined)
  assert.notEqual(cache.get('b', 'm'), undefined)
})

test('nearestPermitted walks down to the closest allowed level', () => {
  assert.equal(nearestPermitted('max', policy(['max'])), 'high')
  assert.equal(nearestPermitted('max', policy(['max', 'high'])), 'medium')
})

test('an unrankable level survives a cold cache', () => {
  // The policy never mentions `turbo`, and the route has not resolved, so the
  // guard must not invent a replacement for a level it cannot place.
  const cache = new EffortCache()
  const selection = { provider: 'p', model: 'm', reasoningEffort: 'turbo' }
  assert.equal(clampSelection(selection, policy(['max']), cache), selection)
})

test('a rankable level is still clamped before the route resolves', () => {
  const cache = new EffortCache()
  const clamped = clampSelection({ provider: 'p', model: 'm', reasoningEffort: 'max' }, policy(['max']), cache)
  assert.notEqual(clamped.reasoningEffort, 'max')
  assert.equal(clamped.reasoningEffort, 'high')
})

test('an unspecified effort keeps the adapter default', () => {
  // A request that names no effort takes the route default. Clamping it to the
  // highest permitted level would raise spending the user never asked for.
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised, defaultEffort: 'high' })
  const selection = { provider: 'p', model: 'm' }
  assert.equal(clampSelection(selection, policy([]), cache), selection)
})

test('a disabled adapter default steps down even though no request named it', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised, defaultEffort: 'high' })
  const clamped = clampSelection({ provider: 'p', model: 'm' }, policy(['high', 'max']), cache)
  assert.equal(clamped.reasoningEffort, 'low')
})

test('a forbidden default is reported for callers that name no effort', () => {
  const cache = new EffortCache()
  cache.set('p', 'm', { efforts: advertised, defaultEffort: 'high' })
  assert.equal(forbiddenDefault('p', 'm', policy(['high']), cache), 'high')
  assert.equal(forbiddenDefault('p', 'm', policy(['max']), cache), undefined)
  assert.equal(forbiddenDefault('p', 'm', { ...policy(['high']), enabled: false }, cache), undefined)
})

test('an unresolved route with no default leaves an unspecified effort alone', () => {
  const cache = new EffortCache()
  const selection = { provider: 'p', model: 'm' }
  assert.equal(clampSelection(selection, policy(['max']), cache), selection)
})
