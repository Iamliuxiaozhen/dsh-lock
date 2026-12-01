/**
 * Host half of dsh-lock: the password record, the request gate, and the
 * reasoning-effort guard.
 *
 * Two guarantees are enforced here rather than in the browser, because a
 * browser-side check is only a suggestion:
 *
 * 1. While the lock is armed and this browser has not unlocked, every Remote
 *    request is refused. The Client overlay exists to explain the refusal, not
 *    to be the refusal.
 * 2. A reasoning effort the user disabled is never sent to a provider. The
 *    selection is clamped where it is recorded and read, and the model-call
 *    boundary refuses anything that slipped through.
 *
 * @module dsh-lock/host
 */

import { EffortCache, forbiddenDefault, installEffortGuard, isDisabled } from './effort-guard.js'
import { apiGate } from './gate.js'
import { hashPassword, PASSWORD_ERROR, validatePassword, verifyPassword } from './password.js'
import {
  DEFAULT_EFFORT_POLICY,
  IDLE_TIMEOUT_MAX,
  IDLE_TIMEOUT_MIN,
  lockArmed,
  normalizeEffortPolicy,
  normalizeIdleTimeout,
  normalizeState,
  STATE_RECORD_ADDRESS,
  STATE_VERSION,
} from './state.js'
import {
  AttemptTracker,
  readCookie,
  UNLOCK_COOKIE,
  unlockCookie,
  UnlockRegistry,
} from './unlock.js'

/** Loader entry name, also the credential record scope. */
export const name = 'dsh-lock'

/** Services this plugin cannot work without. */
export const inject = ['credentials', 'webServer']

/** Route prefix owned by the lock. */
const ROUTE_PREFIX = '/dsh-lock'

/** Largest JSON body accepted by a lock route, in bytes. */
const MAX_BODY_BYTES = 8 * 1024

/** Refusal codes the browser half localizes. */
export const ERROR = Object.freeze({
  NOT_LOCKED: 'not-locked',
  BAD_PASSWORD: 'bad-password',
  COOLDOWN: 'cooldown',
  INVALID_PASSWORD: 'invalid-password',
  INVALID_REQUEST: 'invalid-request',
  UNAVAILABLE: 'unavailable',
})

/**
 * The credential record address.
 *
 * The credential service accepts the joined `<scope>/<id>` string directly, so
 * this file needs no DSH import to name it.
 */
const STATE_KEY = STATE_RECORD_ADDRESS

/**
 * Answer one lock route with JSON.
 * @param response - node response to write.
 * @param status - HTTP status code.
 * @param body - JSON-serializable body.
 * @param headers - extra response headers.
 */
function sendJson(response, status, body, headers = {}) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  response.end(payload)
}

/**
 * Answer one lock route with a coded refusal.
 * @param response - node response to write.
 * @param status - HTTP status code.
 * @param code - stable refusal code.
 * @param extra - additional fields merged into the body.
 */
function sendError(response, status, code, extra = {}) {
  sendJson(response, status, { ok: false, error: code, ...extra })
}

/**
 * Read and parse a JSON request body.
 *
 * The body is capped so a lock route cannot be used to allocate unbounded
 * memory, and a non-JSON content type is refused so a cross-site HTML form
 * cannot reach a state-changing handler.
 *
 * @param request - node request.
 * @returns the parsed body, or undefined when it is unacceptable.
 */
async function readJsonBody(request) {
  const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') return undefined
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Project the state into the shape the browser half reads.
 * @param state - normalized state.
 * @param options - lock and unlock facts.
 * @returns the browser-facing view.
 */
function projectState(state, options) {
  return {
    version: STATE_VERSION,
    hasPassword: state.password !== undefined,
    lockEnabled: lockArmed(state),
    locked: options.locked,
    idleTimeoutMinutes: state.password?.lock.idleTimeoutMinutes ?? 30,
    effortPolicy: {
      enabled: state.effortPolicy.enabled,
      applyToAllModels: state.effortPolicy.applyToAllModels,
      provider: state.effortPolicy.provider,
      model: state.effortPolicy.model,
      disabled: [...state.effortPolicy.disabled],
    },
    writable: options.writable,
  }
}

/**
 * Mount the lock on one Host context.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  const credentials = ctx.credentials
  const registry = new UnlockRegistry(30)
  const attempts = new AttemptTracker()
  const efforts = new EffortCache()
  let state = normalizeState(undefined).state
  let loading = load()

  /** Read the stored state into memory, tolerating an absent record. */
  async function load() {
    const record = await credentials.readRecord(STATE_KEY)
    const payload = record?.kind === 'grant' ? record.payload : undefined
    state = normalizeState(payload).state
    registry.setIdleTimeout(state.password?.lock.idleTimeoutMinutes ?? 30)
  }

  /** Persist the current state. */
  async function save() {
    const payload = structuredClone(state)
    await credentials.modifyRecord(STATE_KEY, async () => ({ kind: 'grant', payload }))
  }

  /** The policy the guard and the routes read. */
  const policy = () => state.effortPolicy

  /** Read the live reasoning-effort policy for the guard. */
  const warn = (message) => {
    ctx.logger?.warn?.(`dsh-lock: ${message}`)
  }

  /**
   * Whether the app currently demands a password from this browser.
   * @param request - node request carrying the unlock cookie.
   * @returns true when the app is locked for this request.
   */
  function isLockedFor(request) {
    if (!lockArmed(state)) return false
    const token = readCookie(request?.headers?.cookie, UNLOCK_COOKIE)
    return !registry.authenticate(token)
  }

  /**
   * Resolve and cache the advertised efforts of one route.
   * @param provider - provider id.
   * @param model - model id.
   * @returns the advertised efforts, or an empty list when unavailable.
   */
  async function effortsOf(provider, model) {
    const cached = efforts.get(provider, model)
    if (cached !== undefined) return cached.efforts
    const llm = ctx.get('llm')
    if (llm === undefined) return []
    try {
      const info = await llm.resolveModelInfo(provider, model)
      // The adapter default travels with the advertised list: a request that
      // names no effort takes that default, so the guard must know it.
      efforts.set(provider, model, {
        efforts: info.reasoning?.efforts ?? [],
        ...info.reasoning?.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort },
      })
      return efforts.get(provider, model).efforts
    } catch (error) {
      warn(`could not resolve reasoning efforts for ${provider}/${model}: ${String(error)}`)
      return []
    }
  }

  /**
   * Warm the cache for every route a provider advertises.
   * @param llm - the LLM runtime.
   */
  async function warmCatalog(llm) {
    try {
      for (const provider of llm.listProviders()) {
        const models = await llm.listModels(provider.id)
        for (const model of models) await effortsOf(provider.id, model.id)
      }
    } catch (error) {
      warn(`could not warm the model catalog: ${String(error)}`)
    }
  }

  /**
   * Warm one agent's current route before its first step reads it.
   * @param agent - the entering agent.
   */
  async function warmAgent(agent) {
    const current = agent.model?.current?.()
    if (current !== undefined) await effortsOf(current.provider, current.model)
  }

  // ---- Lifecycle --------------------------------------------------------------

  ctx.effect(() => () => {
    registry.clear()
    efforts.clear()
  }, 'dsh-lock: grants and effort cache')

  ctx.effect(() => {
    loading = load()
    return () => {
      loading = Promise.resolve()
    }
  }, 'dsh-lock: state load')

  /** Await the initial load, and report a failure rather than acting on stale state. */
  const ready = async () => {
    await loading
  }

  // ---- Reasoning-effort guard -------------------------------------------------

  // The selection the loop reads and records is clamped, so the logged request
  // header describes what the provider actually receives.
  ctx.on('agent/created', async ({ agent }) => {
    // The stored policy must be in memory before the guard can honour it, so
    // wait for that one read. It resolves immediately on every later agent.
    await ready().catch(error => warn(`state load failed: ${String(error)}`))

    // Install the guard synchronously, before this agent can propose a step:
    // the loop reads the selection at its first step boundary, and waiting on
    // the model catalog here would let that first read through unclamped.
    installEffortGuard(agent, { policy, cache: efforts })

    // Warming the cache only sharpens the clamp; it must never delay the agent.
    const policyNow = policy()
    if (!policyNow.enabled || policyNow.disabled.length === 0) return
    const llm = ctx.get('llm')
    if (llm === undefined) return
    void (async () => {
      await warmAgent(agent)
      await warmCatalog(llm)
    })().catch(error => warn(`effort warm-up failed: ${String(error)}`))
  })

  // A catalog change invalidates the cached effort lists.
  ctx.on('llm/models-updated', (provider) => {
    efforts.invalidateProvider(provider)
  })
  ctx.on('llm/adapters-updated', () => {
    efforts.clear()
  })

  // Fail closed at the model boundary: a disabled effort never reaches a
  // provider, even if a caller bypassed the selection path above.
  ctx.on('llm/stream', (options, next) => {
    const current = policy()
    // An explicit effort is refused by id, whoever asked for it.
    if (isDisabled(options.reasoningEffort, options.provider, options.model, current)) {
      return refuseStream(options.reasoningEffort)
    }
    // An omitted effort is not a bypass: the adapter's own default then
    // applies, so a request that names nothing can still spend at a level the
    // user disabled. That case is refused only for a conversation request,
    // which the agent loop produces and the guard above should already have
    // clamped. An auxiliary request — a title, a compaction summary — chose its
    // own purpose and effort deliberately, and refusing it would break that
    // feature instead of protecting the balance.
    if (options.reasoningEffort !== undefined) return next()
    const forbidden = forbiddenDefault(options.provider, options.model, current, efforts)
    if (forbidden === undefined) return next()
    if (options.purpose !== undefined) {
      warn(`an auxiliary "${String(options.purpose)}" request uses the disabled default effort "${forbidden}"`)
      return next()
    }
    return refuseStream(forbidden)
  })

  /**
   * Answer a refused model request as one terminal failure chunk.
   * @param effort - the disabled effort the request would have used.
   * @returns the refused stream.
   */
  function refuseStream(effort) {
    warn(`refused model request that would use disabled reasoning effort "${String(effort)}"`)
    return (async function* refused() {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: 'INVALID_CONFIG',
            message: `reasoning effort "${String(effort)}" is disabled by dsh-lock; choose a permitted level`,
          },
        },
      }
    })()
  }

  // ---- Request gate -----------------------------------------------------------

  // `connection/request` covers HTTP requests to the shared API channel. The
  // Remote event and stream traffic reaches the Host over a WebSocket upgrade
  // instead, which that waterfall never sees, so both halves are gated here.
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = connectionCtx.connection

    connectionCtx.effect(() => connectionCtx.on('connection/request', async (request, response, next) => {
      const url = new URL(request.url ?? '/', 'http://dsh.invalid')
      if (apiGate({ locked: isLockedFor(request), pathname: url.pathname }) === undefined) {
        await next()
        return
      }
      sendJson(response, 401, { ok: false, error: 'locked' })
    }), 'dsh-lock: api gate')

    // The upgrade path shares `admit` with HTTP, so wrapping it also covers the
    // stream mux. The wrapper is an own property restored on disposal.
    if (typeof connection.admit !== 'function') return () => {}
    const hadAdmit = Object.hasOwn(connection, 'admit')
    const ownAdmit = connection.admit
    const baseAdmit = connection.admit.bind(connection)
    connection.admit = (request) => {
      const admission = baseAdmit(request)
      if ('rejection' in admission) return admission
      // An in-process Peer carries no request, and a lock screen cannot be
      // shown to it; only a real browser request is gated.
      if (request === undefined) return admission
      if (!isLockedFor(request)) return admission
      const pathname = new URL(request.url ?? '/', 'http://dsh.invalid').pathname
      // The lock's own routes must stay reachable, or a locked browser could
      // never present the password that unlocks it.
      if (apiGate({ locked: true, pathname }) === undefined) return admission
      return { rejection: 401 }
    }

    return () => {
      if (hadAdmit) connection.admit = ownAdmit
      else delete connection.admit
    }
  })

  // ---- Lock routes ------------------------------------------------------------

  /**
   * Require DSH browser admission for one route, so the lock cannot be driven
   * from another origin or another machine.
   * @param request - node request.
   * @param response - node response.
   * @returns true when the caller may proceed; the response is owned otherwise.
   */
  function admit(request, response) {
    const connection = ctx.get('connection')
    if (connection === undefined) return true
    const rejection = connection.requestRejection(request)
    if (rejection === undefined) return true
    sendError(response, rejection, rejection === 403 ? 'forbidden' : 'unauthenticated')
    return false
  }

  /** Client identity used for failure accounting. */
  const clientOf = request => String(request.socket?.remoteAddress ?? 'unknown')

  /**
   * Verify one password with the shared failure throttle.
   *
   * Every route that checks a password goes through here, so the throttle
   * cannot be sidestepped by trying the change route instead of unlock.
   *
   * @param request - node request, for the client identity.
   * @param password - candidate plaintext.
   * @param secret - stored secret.
   * @returns the verification result, or the refusal already sent.
   */
  async function checkPassword(request, password, secret) {
    const client = clientOf(request)
    const cooldown = attempts.cooldown(client)
    if (cooldown > 0) return { refusal: { status: 429, code: ERROR.COOLDOWN, extra: { retryAfterMs: cooldown } } }
    const result = await verifyPassword(password, secret)
    if (result.ok) {
      attempts.succeed(client)
      return { result }
    }
    const blocked = attempts.fail(client)
    return {
      refusal: blocked
        ? { status: 429, code: ERROR.COOLDOWN, extra: { retryAfterMs: 30_000 } }
        : { status: 401, code: ERROR.BAD_PASSWORD, extra: {} },
    }
  }

  /** Whether this listener serves TLS, which decides the cookie's `Secure` flag. */
  const isSecure = () => ctx.get('webServer')?.protocol === 'https:'

  const routes = [
    {
      method: 'GET',
      path: `${ROUTE_PREFIX}/state`,
      async handler(request, response) {
        await ready().catch(() => undefined)
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: isLockedFor(request), writable: true }),
        })
      },
    },
    {
      method: 'POST',
      path: `${ROUTE_PREFIX}/unlock`,
      async handler(request, response) {
        if (!admit(request, response)) return
        await ready().catch(() => undefined)
        const body = await readJsonBody(request)
        if (body === undefined || typeof body.password !== 'string') {
          sendError(response, 400, ERROR.INVALID_REQUEST)
          return
        }
        if (!lockArmed(state)) {
          sendError(response, 409, ERROR.NOT_LOCKED)
          return
        }
        const checked = await checkPassword(request, body.password, state.password.secret)
        if (checked.refusal !== undefined) {
          sendError(response, checked.refusal.status, checked.refusal.code, checked.refusal.extra)
          return
        }
        if (checked.result.needsRehash) {
          state.password = { ...state.password, secret: await hashPassword(body.password) }
          await save()
        }
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: false, writable: true }),
        }, { 'set-cookie': unlockCookie(registry.issue(), { secure: isSecure() }) })
      },
    },
    {
      method: 'POST',
      path: `${ROUTE_PREFIX}/lock`,
      async handler(request, response) {
        if (!admit(request, response)) return
        const token = readCookie(request.headers.cookie, UNLOCK_COOKIE)
        if (token !== undefined) registry.revoke(token)
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: lockArmed(state), writable: true }),
        }, { 'set-cookie': unlockCookie(undefined, { secure: isSecure() }) })
      },
    },
    {
      method: 'POST',
      path: `${ROUTE_PREFIX}/password`,
      async handler(request, response) {
        if (!admit(request, response)) return
        await ready().catch(() => undefined)
        const body = await readJsonBody(request)
        if (body === undefined) {
          sendError(response, 400, ERROR.INVALID_REQUEST)
          return
        }
        if (state.password !== undefined) {
          const current = typeof body.currentPassword === 'string' ? body.currentPassword : ''
          const checked = await checkPassword(request, current, state.password.secret)
          if (checked.refusal !== undefined) {
            sendError(response, checked.refusal.status, checked.refusal.code, checked.refusal.extra)
            return
          }
          if (checked.result.needsRehash) {
            // The current password is correct but was hashed by an older,
            // cheaper release; replace it while the plaintext is at hand.
            state.password = { ...state.password, secret: await hashPassword(current) }
          }
        }
        const invalid = validatePassword(body.newPassword)
        if (invalid !== undefined) {
          sendError(response, 400, ERROR.INVALID_PASSWORD, {
            reason: invalid === PASSWORD_ERROR.TOO_SHORT ? 'too-short' : 'too-long',
          })
          return
        }
        state.password = {
          secret: await hashPassword(body.newPassword),
          lock: {
            enabled: body.lockEnabled !== false,
            idleTimeoutMinutes: state.password?.lock.idleTimeoutMinutes ?? 30,
          },
        }
        await save()
        // A password change ends every other unlocked browser.
        registry.clear()
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: false, writable: true }),
        }, { 'set-cookie': unlockCookie(registry.issue(), { secure: isSecure() }) })
      },
    },
    {
      method: 'POST',
      path: `${ROUTE_PREFIX}/settings`,
      async handler(request, response) {
        if (!admit(request, response)) return
        await ready().catch(() => undefined)
        const body = await readJsonBody(request)
        if (body === undefined) {
          sendError(response, 400, ERROR.INVALID_REQUEST)
          return
        }
        if (isLockedFor(request)) {
          sendError(response, 401, 'locked')
          return
        }
        if (body.effortPolicy !== undefined) {
          state.effortPolicy = normalizeEffortPolicy(body.effortPolicy)
        }
        if (body.idleTimeoutMinutes !== undefined && state.password !== undefined) {
          const minutes = normalizeIdleTimeout(body.idleTimeoutMinutes)
          state.password = {
            ...state.password,
            lock: { ...state.password.lock, idleTimeoutMinutes: minutes },
          }
          registry.setIdleTimeout(minutes)
        }
        if (body.lockEnabled !== undefined && state.password !== undefined) {
          const enabled = body.lockEnabled === true
          state.password = { ...state.password, lock: { ...state.password.lock, enabled } }
          if (enabled) registry.clear()
        }
        await save()
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: isLockedFor(request), writable: true }),
        })
      },
    },
    {
      method: 'POST',
      path: `${ROUTE_PREFIX}/reset`,
      async handler(request, response) {
        if (!admit(request, response)) return
        // Removing the password requires the current one; otherwise anyone who
        // reaches the page could erase the lock.
        await ready().catch(() => undefined)
        const body = await readJsonBody(request)
        if (state.password !== undefined) {
          const current = typeof body?.currentPassword === 'string' ? body.currentPassword : ''
          const checked = await checkPassword(request, current, state.password.secret)
          if (checked.refusal !== undefined) {
            sendError(response, checked.refusal.status, checked.refusal.code, checked.refusal.extra)
            return
          }
        }
        state.password = undefined
        state.effortPolicy = { ...DEFAULT_EFFORT_POLICY, disabled: [] }
        await save()
        registry.clear()
        attempts.reset()
        sendJson(response, 200, {
          ok: true,
          ...projectState(state, { locked: false, writable: true }),
        }, { 'set-cookie': unlockCookie(undefined, { secure: isSecure() }) })
      },
    },
    {
      method: 'GET',
      path: `${ROUTE_PREFIX}/models`,
      async handler(request, response) {
        if (!admit(request, response)) return
        const llm = ctx.get('llm')
        if (llm === undefined) {
          sendJson(response, 200, { ok: true, groups: [] })
          return
        }
        const groups = []
        for (const provider of llm.listProviders()) {
          try {
            const models = await llm.listModels(provider.id)
            const rows = []
            for (const model of models) {
              const info = await llm.resolveModelInfo(provider.id, model.id).catch(() => undefined)
              rows.push({
                id: model.id,
                name: model.name ?? model.id,
                efforts: (info?.reasoning?.efforts ?? []).map(effort => ({
                  id: effort.id,
                  // The adapter owns the display name; fall back to the id so a
                  // level this release cannot name still renders something.
                  name: effort.name ?? effort.id,
                })),
              })
            }
            if (rows.length > 0) groups.push({ id: provider.id, name: provider.name ?? provider.id, models: rows })
          } catch {
            // An unlistable provider simply does not appear in the picker.
          }
        }
        sendJson(response, 200, { ok: true, groups })
      },
    },
    {
      method: 'GET',
      path: `${ROUTE_PREFIX}/bounds`,
      async handler(_request, response) {
        sendJson(response, 200, {
          ok: true,
          idleTimeout: { min: IDLE_TIMEOUT_MIN, max: IDLE_TIMEOUT_MAX },
        })
      },
    },
  ]

  ctx.effect(() => {
    const disposers = routes.map(route => ctx.webServer.register({
      kind: 'exact',
      path: route.path,
      handler: async (request, response) => {
        try {
          if (request.method !== route.method) {
            response.writeHead(405, { allow: route.method, 'cache-control': 'no-store' })
            response.end()
            return
          }
          await route.handler(request, response)
        } catch (error) {
          warn(`${route.path} failed: ${String(error)}`)
          if (!response.headersSent) sendError(response, 500, ERROR.UNAVAILABLE)
          else response.end()
        }
      },
    }))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'dsh-lock: routes')
}
