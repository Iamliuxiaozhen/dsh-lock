/**
 * The reasoning-effort selection guard.
 *
 * The effort that reaches a provider is decided by the Session's recorded
 * model selection, and the agent loop reads that selection at each step
 * boundary. So the guard belongs there: it clamps the selection the loop reads
 * and the selection a caller records, which keeps the logged `request/header`
 * truthful — the log says what was actually sent.
 *
 * The route's advertised effort list is the authority on what is selectable,
 * but resolving it is asynchronous while `current()` and `select()` are
 * synchronous. The guard therefore caches the list per route, warms it on
 * demand, and falls back to the known effort ordering when the cache is cold;
 * a cold route never escalates spend, because the fallback only moves effort
 * downward.
 *
 * @module dsh-lock/effort-guard
 */

import { appliesTo, clampEffort, effortRank, KNOWN_EFFORT_IDS } from './effort-policy.js'

/**
 * Advertised efforts for one route, keyed by `provider/model`.
 *
 * A cache miss is not treated as "no efforts": the guard uses
 * {@link KNOWN_EFFORT_IDS} instead, so the ordering still holds.
 */
export class EffortCache {
  /** @type {Map<string, readonly { id: string }[]>} */
  #entries = new Map()

  /**
   * Read one route's cached efforts.
   * @param provider - provider id.
   * @param model - model id.
   * @returns the efforts, or undefined when the route was never resolved.
   */
  get(provider, model) {
    return this.#entries.get(`${provider}/${model}`)
  }

  /**
   * Record one route's advertised efforts.
   * @param provider - provider id.
   * @param model - model id.
   * @param efforts - advertised efforts, least to most.
   */
  set(provider, model, efforts) {
    this.#entries.set(`${provider}/${model}`, efforts)
  }

  /**
   * Drop every route a provider owns.
   * @param provider - provider whose catalog changed.
   */
  invalidateProvider(provider) {
    const prefix = `${provider}/`
    for (const key of [...this.#entries.keys()]) {
      if (key.startsWith(prefix)) this.#entries.delete(key)
    }
  }

  /** Drop every cached route. */
  clear() {
    this.#entries.clear()
  }

  /** @returns the number of cached routes. */
  get size() {
    return this.#entries.size
  }
}

/**
 * Efforts to assume when a route has not been resolved yet.
 * @returns the known effort ids as effort-shaped rows.
 */
function fallbackEfforts() {
  return KNOWN_EFFORT_IDS.map(id => ({ id }))
}

/**
 * Clamp one selection against the active policy.
 *
 * Pure and synchronous, so it can run inside the loop's own read path.
 *
 * The route's advertised list is authoritative. When it has not been resolved
 * yet the guard falls back to the known ordering, but only for a level it can
 * actually rank: an adapter may advertise a level this release has no name
 * for, and re-mapping it through the fallback list would silently change a
 * choice the policy never mentioned. Such a level is left untouched until the
 * route resolves, and a level the policy names explicitly is still refused at
 * the model boundary.
 *
 * @param selection - provider, model, and optional effort.
 * @param policy - active policy with `enabled`, `disabled`, and route scope.
 * @param cache - route cache consulted for the exact advertised list.
 * @returns the selection to use.
 */
export function clampSelection(selection, policy, cache) {
  if (!policy.enabled || policy.disabled.length === 0) return selection
  if (!appliesTo(policy, selection.provider, selection.model)) return selection
  const advertised = cache?.get(selection.provider, selection.model)
  const resolved = advertised !== undefined && advertised.length > 0
  if (!resolved && selection.reasoningEffort !== undefined) {
    // No advertised list and a level the known ordering cannot place: leave the
    // request alone rather than inventing a cheaper level for it.
    if (effortRank(selection.reasoningEffort) === Number.MAX_SAFE_INTEGER) return selection
  }
  const efforts = resolved ? advertised : fallbackEfforts()
  const clamped = clampEffort(selection.reasoningEffort, efforts, {
    ...policy,
    defaultEffort: undefined,
  })
  if (clamped === selection.reasoningEffort) return selection
  return { ...selection, reasoningEffort: clamped }
}

/**
 * Whether one effort id is disabled by the policy for a route.
 * @param effort - effort id to test.
 * @param provider - route provider.
 * @param model - route model.
 * @param policy - active policy.
 * @returns true when the effort must not be used.
 */
export function isDisabled(effort, provider, model, policy) {
  if (!policy.enabled || effort === undefined) return false
  if (!appliesTo(policy, provider, model)) return false
  return policy.disabled.includes(effort)
}

/**
 * Install the guard on one agent.
 *
 * The two overrides are own properties on the agent's `Model` face, so they
 * shadow the prototype methods for this agent only. Restoring is a `delete`,
 * which puts the prototype method back; the returned disposer runs that
 * restore, so an unloaded plugin leaves no trace.
 *
 * @param agent - agent whose model choices are guarded.
 * @param options - current policy reader, route cache, and a warm-up callback.
 * @returns a disposer restoring the original behavior.
 */
export function installEffortGuard(agent, options) {
  const { policy, cache, warn } = options
  const model = agent.model
  if (model === undefined || typeof model.current !== 'function') return () => {}
  const hadCurrent = Object.hasOwn(model, 'current')
  const hadSelect = Object.hasOwn(model, 'select')
  const ownCurrent = model.current
  const ownSelect = model.select
  const baseCurrent = model.current.bind(model)
  const baseSelect = model.select.bind(model)

  model.current = () => {
    const selection = baseCurrent()
    return selection === undefined ? selection : clampSelection(selection, policy(), cache)
  }

  model.select = (selection) => {
    const clamped = clampSelection(selection, policy(), cache)
    if (clamped.reasoningEffort !== selection.reasoningEffort) {
      warn?.(`reasoning effort "${String(selection.reasoningEffort)}" is disabled by dsh-lock; recorded "${String(clamped.reasoningEffort)}" instead`)
    }
    return baseSelect(clamped)
  }

  return () => {
    if (hadCurrent) model.current = ownCurrent
    else delete model.current
    if (hadSelect) model.select = ownSelect
    else delete model.select
  }
}

/**
 * Describe the downward move a policy would make for one effort.
 * @param effort - requested effort id.
 * @param policy - active policy.
 * @returns the nearest permitted effort at or below the request.
 */
export function nearestPermitted(effort, policy) {
  const requested = effortRank(effort)
  const permitted = KNOWN_EFFORT_IDS
    .filter(id => !policy.disabled.includes(id))
    .sort((a, b) => effortRank(b) - effortRank(a))
  const cheaper = permitted.filter(id => effortRank(id) < requested)
  if (cheaper.length > 0) return cheaper[0]
  return permitted.at(-1) ?? 'off'
}
