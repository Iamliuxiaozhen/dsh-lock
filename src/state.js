/**
 * Durable lock state: the password record and the reasoning-effort policy.
 *
 * The state lives in the credential store as one `grant` record, because the
 * password hash is a secret and a plugin credential record is the seam's
 * durable, secret-keeping slot. Nothing else may read it, and it is never part
 * of a configuration form.
 *
 * @module dsh-lock/state
 */

/** Owning plugin name, used as the credential record scope. */
export const OWNED_SCOPE = 'dsh-lock'

/** Record id for the single lock state document. */
export const STATE_RECORD_ID = 'state'

/**
 * The credential record address holding this plugin's state, in its joined
 * `<scope>/<id>` form. The Host entry brands it through the credential
 * service, so this pure module needs no DSH import and stays testable.
 */
export const STATE_RECORD_ADDRESS = `${OWNED_SCOPE}/${STATE_RECORD_ID}`

/** Current state document version. */
export const STATE_VERSION = 1

/** Default reasoning-effort guard. */
export const DEFAULT_EFFORT_POLICY = Object.freeze({
  enabled: false,
  applyToAllModels: true,
  provider: '',
  model: '',
  disabled: Object.freeze([]),
})

/**
 * An empty state document, used before the user configures anything.
 * @returns a fresh state with the lock disabled.
 */
export function emptyState() {
  return {
    version: STATE_VERSION,
    password: undefined,
    effortPolicy: { ...DEFAULT_EFFORT_POLICY, disabled: [] },
  }
}

/**
 * Whether a value is a plain object.
 * @param value - candidate.
 * @returns true for a non-null, non-array object.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize the reasoning-effort policy half of a state document.
 *
 * Unknown fields are dropped and malformed entries fall back to the default,
 * so a hand-edited or older record still opens. The policy is disabled unless
 * it says otherwise; a guard that silently engages would change spending
 * without the user asking.
 *
 * @param value - stored policy, possibly absent or malformed.
 * @returns a normalized policy.
 */
export function normalizeEffortPolicy(value) {
  if (!isRecord(value)) return { ...DEFAULT_EFFORT_POLICY, disabled: [] }
  const disabled = Array.isArray(value.disabled)
    ? value.disabled.filter(entry => typeof entry === 'string' && entry.trim().length > 0).map(entry => entry.trim())
    : []
  return {
    enabled: value.enabled === true,
    applyToAllModels: value.applyToAllModels !== false,
    provider: typeof value.provider === 'string' ? value.provider : '',
    model: typeof value.model === 'string' ? value.model : '',
    disabled: [...new Set(disabled)],
  }
}

/**
 * Normalize a stored state document.
 *
 * A record that cannot describe a password is treated as unlocked, not as
 * locked: a corrupt hash must not strand the user outside their own app with
 * no recovery path. The UI reports the damaged record so it can be reset.
 *
 * @param value - stored record payload.
 * @returns the normalized state and whether the stored payload was readable.
 */
export function normalizeState(value) {
  if (!isRecord(value)) return { state: emptyState(), readable: true }
  const password = isRecord(value.password) && typeof value.password.secret === 'string' && isRecord(value.password.lock)
    ? {
        secret: value.password.secret,
        lock: {
          enabled: value.password.lock.enabled === true,
          idleTimeoutMinutes: normalizeIdleTimeout(value.password.lock.idleTimeoutMinutes),
        },
      }
    : undefined
  const state = {
    version: STATE_VERSION,
    password,
    effortPolicy: normalizeEffortPolicy(value.effortPolicy),
  }
  const readable = typeof value.version === 'number' && value.version <= STATE_VERSION
  return { state, readable }
}

/** Idle-timeout bounds in minutes; 0 means never re-lock while the tab stays open. */
export const IDLE_TIMEOUT_MIN = 0
export const IDLE_TIMEOUT_MAX = 24 * 60

/**
 * Clamp one idle-timeout value into its supported range.
 * @param value - stored or requested minutes.
 * @returns a whole number of minutes within the supported range.
 */
export function normalizeIdleTimeout(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 30
  return Math.min(IDLE_TIMEOUT_MAX, Math.max(IDLE_TIMEOUT_MIN, Math.round(value)))
}

/**
 * Whether the lock is armed, meaning a password is stored and enabled.
 * @param state - normalized state.
 * @returns true when entering the app requires the password.
 */
export function lockArmed(state) {
  return state.password !== undefined && state.password.lock.enabled === true
}
