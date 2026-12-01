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
 * synchronous. The guard therefore caches the list per route and warms it on
 * demand. A cold route never escalates spend: the fallback only moves effort
 * downward, and a level it cannot rank is left alone.
 *
 * @module dsh-lock/effort-guard
 */

import { appliesTo, clampEffort, effortRank, KNOWN_EFFORT_IDS } from './effort-policy.js'

/**
 * The effort facts one route publishes, cached by `provider/model`.
 *
 * `defaultEffort` is what the adapter applies to a request that names no
 * effort. The guard needs it because a disabled default would otherwise be
 * used without any request ever asking for it.
 */
export class EffortCache {
  /** @type {Map<string, { efforts: readonly { id: string }[], defaultEffort?: string }>} */
  #entries = new Map()

  /**
   * Read one route's cached facts.
   * @param provider - provider id.
   * @param model - model id.
   * @returns the facts, or undefined when the route was never resolved.
   */
  get(provider, model) {
    return this.#entries.get(`${provider}/${model}`)
  }

  /**
   * Record one route's advertised efforts and default.
   * @param provider - provider id.
   * @param model - model id.
   * @param facts - advertised efforts and the adapter default, if any.
   */
  set(provider, model, facts) {
    this.#entries.set(`${provider}/${model}`, {
      efforts: facts.efforts ?? [],
      ...facts.defaultEffort === undefined ? {} : { defaultEffort: facts.defaultEffort },
    })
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
 * Three cases matter:
 *
 * - **A named effort.** The route's advertised list decides whether it is
 *   selectable; a disabled level moves to the nearest cheaper permitted level.
 * - **No named effort.** The adapter default applies, so the guard changes
 *   nothing when that default is permitted and only steps down when it is
 *   disabled. Clamping an unspecified request to the highest permitted level
 *   would raise spending the user never asked for.
 * - **An unrankable level on an unresolved route.** The guard cannot place it,
 *   so it leaves the request alone rather than inventing a replacement.
 *
 * @param selection - provider, model, and optional effort.
 * @param policy - active policy with `enabled`, `disabled`, and route scope.
 * @param cache - route cache consulted for the exact advertised facts.
 * @returns the selection to use.
 */
export function clampSelection(selection, policy, cache) {
  if (!policy.enabled || policy.disabled.length === 0) return selection
  if (!appliesTo(policy, selection.provider, selection.model)) return selection

  const cached = cache?.get(selection.provider, selection.model)
  const resolved = cached !== undefined && cached.efforts.length > 0
  const requested = selection.reasoningEffort

  // An unresolved route cannot place a level it has never seen advertised.
  if (!resolved && requested !== undefined && effortRank(requested) === Number.MAX_SAFE_INTEGER) {
    return selection
  }

  const efforts = resolved ? cached.efforts : fallbackEfforts()
  const defaultEffort = resolved ? cached.defaultEffort : undefined

  // With no explicit effort the adapter default applies. Leaving the selection
  // untouched keeps that default in force; it only moves when the default
  // itself is disabled.
  if (requested === undefined && !policy.disabled.includes(defaultEffort ?? '\u0000')) {
    return selection
  }

  const clamped = clampEffort(requested, efforts, {
    ...policy,
    defaultEffort: requested === undefined ? defaultEffort : undefined,
  })
  if (clamped === requested) return selection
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
 * Whether a route's adapter default is one the policy forbids.
 *
 * Auxiliary model calls, such as session-title generation, name no effort and
 * therefore take this default. The caller reports it rather than silently
 * spending at a level the user disabled.
 *
 * @param provider - route provider.
 * @param model - route model.
 * @param policy - active policy.
 * @param cache - route cache.
 * @returns the forbidden default effort id, or undefined.
 */
export function forbiddenDefault(provider, model, policy, cache) {
  if (!policy.enabled || policy.disabled.length === 0) return undefined
  if (!appliesTo(policy, provider, model)) return undefined
  const cached = cache?.get(provider, model)
  const defaultEffort = cached?.defaultEffort
  if (defaultEffort === undefined || !policy.disabled.includes(defaultEffort)) return undefined
  return defaultEffort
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
 * @param options - current policy reader, route cache, and a warning sink.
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
