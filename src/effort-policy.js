/**
 * Reasoning-effort policy shared by every enforcement point.
 *
 * A policy names the effort levels the user has disabled. An effort is
 * identified by its adapter-owned id, which is an opaque lowercase token such
 * as `high` or `max`; the display name is localized and never used here.
 *
 * @module dsh-lock/effort-policy
 */

/**
 * Effort ids this plugin knows about, ordered from least to most reasoning.
 * These are the ids the shipped DeepSeek adapters advertise. A route may
 * advertise other ids, which the policy still matches by id.
 */
export const KNOWN_EFFORT_IDS = ['off', 'low', 'medium', 'high', 'max', 'xhigh']

/**
 * Effort ids shown as individual switches in Settings. `off` and `low` are
 * never offered, because they are the cheapest levels a user would keep.
 */
export const GUARDABLE_EFFORT_IDS = ['medium', 'high', 'max', 'xhigh']

/** Display names for the known effort ids. */
const EFFORT_LABELS = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  max: 'Max',
  xhigh: 'Extra high',
}

/**
 * Whether a value is a usable effort id.
 * @param value - candidate id.
 * @returns true for a non-empty, trimmed string.
 */
export function isEffortId(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Normalize a configured list of disabled effort ids.
 *
 * Unknown ids are kept: a route may advertise an effort this release has no
 * label for, and disabling it before the adapter changes keeps the promise the
 * user made. Duplicates, blanks, and non-strings are dropped.
 *
 * @param value - configured value, possibly absent or malformed.
 * @returns a frozen list of unique ids in the order given.
 */
export function normalizeDisabledEfforts(value) {
  if (!Array.isArray(value)) return Object.freeze([])
  const seen = new Set()
  const result = []
  for (const entry of value) {
    if (!isEffortId(entry)) continue
    const id = entry.trim()
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return Object.freeze(result)
}

/**
 * Rank an effort id by its position in {@link KNOWN_EFFORT_IDS}.
 *
 * An id outside that list ranks last, so an unknown effort never looks
 * cheaper than a known one and a policy comparison stays conservative.
 *
 * @param id - effort id to rank.
 * @returns the zero-based rank, or `Number.MAX_SAFE_INTEGER` when unknown.
 */
export function effortRank(id) {
  const index = KNOWN_EFFORT_IDS.indexOf(id)
  return index === -1 ? Number.MAX_SAFE_INTEGER : index
}

/**
 * The effort levels a user may select on one route.
 *
 * A route advertises its own `efforts` list. The allowed set is that list
 * minus the disabled ids, for a route the policy applies to.
 *
 * @param efforts - efforts advertised by the exact route.
 * @param policy - normalized policy.
 * @param provider - route provider id.
 * @param model - route model id.
 * @returns the selectable subset, or every effort when the policy skips this route.
 */
export function selectableEfforts(efforts, policy, provider, model) {
  if (!Array.isArray(efforts)) return []
  if (!appliesTo(policy, provider, model)) return efforts
  return efforts.filter(effort => !policy.disabled.includes(effort.id))
}

/**
 * Whether a policy targets the given route.
 *
 * A policy that applies to all models always matches; a scoped policy matches
 * only its exact provider and model, so restricting one route never silently
 * restricts another.
 *
 * @param policy - policy with `applyToAllModels`, `provider`, and `model`.
 * @param provider - route provider id.
 * @param model - route model id.
 * @returns true when the policy constrains this route.
 */
export function appliesTo(policy, provider, model) {
  if (policy.applyToAllModels !== false) return true
  return policy.provider === provider && policy.model === model
}

/**
 * Choose a permitted effort that preserves as much of the user's intent as
 * the policy allows.
 *
 * The requested effort is returned unchanged when it is permitted. A disabled
 * effort falls to the next cheaper permitted level, and when none is cheaper
 * the cheapest permitted level is used — never a pricier one, because clamping
 * upward would spend more than the request asked for. An omitted request falls
 * to the route default when permitted, else to the cheapest permitted level.
 *
 * Route scoping is the caller's decision: this function only decides among the
 * levels it is given, so it cannot disagree with the gate the caller applied.
 *
 * @param requested - effort the request asked for, if any.
 * @param efforts - efforts advertised by the exact route, least to most.
 * @param policy - normalized policy, filtered to levels only.
 * @returns the effort to use, or the request when the route advertises nothing.
 */
export function clampEffort(requested, efforts, policy) {
  if (!Array.isArray(efforts) || efforts.length === 0) return requested

  const permitted = efforts.filter(effort => !policy.disabled.includes(effort.id))
  if (permitted.length === 0) return requested
  if (requested !== undefined && permitted.some(effort => effort.id === requested)) return requested

  const requestedRank = requested === undefined ? effortRank(policy.defaultEffort) : effortRank(requested)
  const cheaper = permitted
    .filter(effort => effortRank(effort.id) < requestedRank)
    .sort((a, b) => effortRank(b.id) - effortRank(a.id))
  if (cheaper.length > 0) return cheaper[0].id

  const cheapest = permitted
    .slice()
    .sort((a, b) => effortRank(a.id) - effortRank(b.id))
  return cheapest[0].id
}

/**
 * Human-readable label for one effort id, falling back to the id itself.
 * @param id - effort id.
 * @returns a display name suitable for a settings row.
 */
export function effortLabel(id) {
  return EFFORT_LABELS[id] ?? id
}
