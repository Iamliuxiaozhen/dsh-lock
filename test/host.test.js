import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { apply, inject, name } from '../src/host.js'
import { UNLOCK_COOKIE } from '../src/unlock.js'

/**
 * A credential store that keeps one record in memory.
 *
 * It mirrors the real provider's `modifyRecord` contract: the mutation is
 * handed the current record and returning undefined leaves it untouched.
 */
function fakeCredentials() {
  let record
  return {
    async readRecord() {
      return record
    },
    async modifyRecord(_key, mutate) {
      const next = await mutate(record)
      if (next !== undefined) record = next
      return record
    },
    /** Read the stored payload, for assertions. */
    get payload() {
      return record?.payload
    },
  }
}

/** A minimal Cordis context carrying the services the plugin injects. */
function fakeContext(options = {}) {
  const routes = new Map()
  const listeners = new Map()
  const credentials = options.credentials ?? fakeCredentials()
  const ctx = {
    credentials,
    logger: { warn() {} },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(service) {
      return options.services?.[service]
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {}
    },
    inject(_names, callback) {
      const children = []
      callback({
        connection: options.connection ?? admitAll,
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') children.push(dispose)
          return () => {}
        },
        on: ctx.on,
      })
    },
    webServer: {
      protocol: options.protocol ?? 'http:',
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    /** Test helper: dispatch one listener set. */
    emit(event, ...args) {
      return (listeners.get(event) ?? []).map(listener => listener(...args))
    },
    listeners,
  }
  return { ctx, routes, credentials, listeners }
}

/**
 * Call one registered route with a synthetic request.
 * @param route - registered route.
 * @param options - method, body, cookie, and remote address.
 * @returns the status, headers, and parsed body.
 */
async function call(route, options = {}) {
  // A plain readable stands in for the node request: the plugin reads only the
  // body, the method, the URL, the headers, and the socket's remote address.
  const payload = options.body === undefined
    ? undefined
    : (typeof options.body === 'string' ? options.body : JSON.stringify(options.body))
  const request = Readable.from(payload === undefined ? [] : [Buffer.from(payload)])
  request.method = options.method ?? 'GET'
  request.url = route.path
  request.headers = {
    ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
  }
  request.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }

  const response = new EventEmitter()
  response.status = undefined
  response.headers = {}
  response.body = ''
  response.headersSent = false
  response.writeHead = (status, headers) => {
    response.status = status
    response.headers = headers ?? {}
    response.headersSent = true
  }
  response.end = chunk => {
    if (chunk !== undefined) response.body += String(chunk)
  }
  await route.handler(request, response)
  let parsed
  try {
    parsed = JSON.parse(response.body)
  } catch {
    parsed = undefined
  }
  return { status: response.status, headers: response.headers, body: parsed, raw: response.body }
}

/**
 * A connection service that admits every request, like an authenticated
 * browser. `admit` is present because the real service always provides it and
 * the gate wraps it to cover the stream upgrade path.
 */
const admitAll = {
  requestRejection: () => undefined,
  admit: () => ({ peer: { id: 'browser' } }),
}

test('the plugin exports the Host entry contract', () => {
  assert.equal(name, 'dsh-lock')
  assert.deepEqual(inject, ['credentials', 'webServer'])
  assert.equal(typeof apply, 'function')
})

test('an unconfigured app reports itself unlocked', async () => {
  const { ctx, routes } = fakeContext({ services: { llm: undefined } })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/state'), { method: 'GET' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  assert.equal(result.body.hasPassword, false)
  assert.equal(result.body.locked, false)
})

test('setting a password stores a hash and returns an unlock cookie', async () => {
  const { ctx, routes, credentials } = fakeContext({ connection: admitAll })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  assert.equal(result.status, 200)
  assert.equal(result.body.hasPassword, true)
  assert.equal(result.body.locked, false)
  assert.match(result.headers['set-cookie'], new RegExp(`^${UNLOCK_COOKIE}=`))

  // The stored record holds a hash, never the password itself.
  const stored = JSON.stringify(credentials.payload)
  assert.ok(!stored.includes('a-long-enough-password'))
  assert.match(credentials.payload.password.secret, /^scrypt\$/)
})

test('a short password is refused with a reason', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'short' },
  })
  assert.equal(result.status, 400)
  assert.equal(result.body.error, 'invalid-password')
  assert.equal(result.body.reason, 'too-short')
})

test('a locked app refuses the state route without a grant and allows it with one', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)

  const set = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  const cookie = set.headers['set-cookie'].split(';', 1)[0]

  const locked = await call(routes.get('/dsh-lock/state'), { method: 'GET' })
  assert.equal(locked.body.locked, true)

  const unlocked = await call(routes.get('/dsh-lock/state'), { method: 'GET', cookie })
  assert.equal(unlocked.body.locked, false)
})

test('a wrong password is refused, and a right one issues a grant', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })

  const wrong = await call(routes.get('/dsh-lock/unlock'), {
    method: 'POST',
    body: { password: 'not-the-password' },
  })
  assert.equal(wrong.status, 401)
  assert.equal(wrong.body.error, 'bad-password')

  const right = await call(routes.get('/dsh-lock/unlock'), {
    method: 'POST',
    body: { password: 'a-long-enough-password' },
  })
  assert.equal(right.status, 200)
  assert.match(right.headers['set-cookie'], new RegExp(`^${UNLOCK_COOKIE}=`))
})

test('repeated wrong passwords start a cooldown', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  let last
  for (let attempt = 0; attempt < 6; attempt += 1) {
    last = await call(routes.get('/dsh-lock/unlock'), {
      method: 'POST',
      body: { password: 'wrong' },
    })
  }
  assert.equal(last.status, 429)
  assert.equal(last.body.error, 'cooldown')
})

test('changing the password requires the current one', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })

  const refused = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { currentPassword: 'wrong', newPassword: 'another-long-password' },
  })
  assert.equal(refused.status, 401)

  const accepted = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { currentPassword: 'a-long-enough-password', newPassword: 'another-long-password' },
  })
  assert.equal(accepted.status, 200)
})

test('the effort policy round-trips through the settings route', async () => {
  const { ctx, routes, credentials } = fakeContext({ connection: admitAll })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/settings'), {
    method: 'POST',
    body: { effortPolicy: { enabled: true, applyToAllModels: true, disabled: ['max', 'high'] } },
  })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.effortPolicy.disabled, ['max', 'high'])
  assert.equal(credentials.payload.effortPolicy.enabled, true)
})

test('settings are refused while the app is locked', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  const result = await call(routes.get('/dsh-lock/settings'), {
    method: 'POST',
    body: { effortPolicy: { enabled: true, disabled: ['max'] } },
  })
  assert.equal(result.status, 401)
})

test('removing the password requires the current one', async () => {
  const { ctx, routes, credentials } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })

  const refused = await call(routes.get('/dsh-lock/reset'), {
    method: 'POST',
    body: { currentPassword: 'wrong' },
  })
  assert.equal(refused.status, 401)

  const accepted = await call(routes.get('/dsh-lock/reset'), {
    method: 'POST',
    body: { currentPassword: 'a-long-enough-password' },
  })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body.hasPassword, false)
  assert.equal(credentials.payload.password, undefined)
})

test('a non-JSON body is refused rather than parsed', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/unlock'), {
    method: 'POST',
    body: 'password=a-long-enough-password',
  })
  assert.equal(result.status, 400)
  assert.equal(result.body.error, 'invalid-request')
})

test('the wrong method is rejected before the handler runs', async () => {
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/state'), { method: 'POST', body: {} })
  assert.equal(result.status, 405)
  assert.equal(result.headers.allow, 'GET')
})

test('the gate refuses the shared API while locked and admits it once unlocked', async () => {
  const { ctx, routes, listeners } = fakeContext({ connection: admitAll })
  apply(ctx)
  const set = await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  const cookie = set.headers['set-cookie'].split(';', 1)[0]

  /** Drive one `connection/request` listener with a fake HTTP exchange. */
  const gate = async (headers, url) => {
    const gw = listeners.get('connection/request')
    assert.ok(gw?.length, 'the gate listener must be installed')
    let nexted = false
    const response = new EventEmitter()
    response.status = undefined
    response.headers = {}
    response.headersSent = false
    response.writeHead = status => { response.status = status }
    response.end = () => {}
    await gw[0]({ url, headers, socket: { remoteAddress: '127.0.0.1' } }, response, async () => { nexted = true })
    return { status: response.status, nexted }
  }

  const locked = await gate({}, '/api/remote.mux')
  assert.equal(locked.status, 401)
  assert.equal(locked.nexted, false)

  const unlocked = await gate({ cookie }, '/api/remote.mux')
  assert.equal(unlocked.status, undefined)
  assert.equal(unlocked.nexted, true)
})

test('the unlock route stays reachable through the connection gate while locked', async () => {
  const { ctx, routes, listeners } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  const gw = listeners.get('connection/request')
  let nexted = false
  const response = new EventEmitter()
  response.headersSent = false
  response.writeHead = () => {}
  response.end = () => {}
  await gw[0]({ url: '/dsh-lock/unlock', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, response, async () => { nexted = true })
  assert.equal(nexted, true)
})

test('the settings route reports the model catalog the guard can offer', async () => {
  const llm = {
    listProviders: () => [{ id: 'p', name: 'Provider' }],
    listModels: async () => [{ id: 'm', name: 'Model' }],
    resolveModelInfo: async () => ({
      reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    }),
  }
  const { ctx, routes } = fakeContext({ connection: admitAll, services: { llm } })
  apply(ctx)
  const result = await call(routes.get('/dsh-lock/models'), { method: 'GET' })
  assert.equal(result.status, 200)
  // Display names travel with the ids so the picker can show "High", not "high".
  assert.deepEqual(result.body.groups, [{
    id: 'p',
    name: 'Provider',
    models: [{
      id: 'm',
      name: 'Model',
      efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    }],
  }])
})

test('a disabled effort never reaches the model boundary', async () => {
  const { ctx, routes, listeners } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/settings'), {
    method: 'POST',
    body: { effortPolicy: { enabled: true, applyToAllModels: true, disabled: ['max'] } },
  })

  const stream = listeners.get('llm/stream')
  assert.ok(stream?.length, 'the model boundary listener must be installed')

  const refused = stream[0]({ provider: 'p', model: 'm', reasoningEffort: 'max' }, () => {
    throw new Error('the downstream stream must not be reached')
  })
  const chunks = []
  for await (const chunk of refused) chunks.push(chunk)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].type, 'finish')
  assert.equal(chunks[0].reason.kind, 'error')

  let reached = false
  const permitted = stream[0]({ provider: 'p', model: 'm', reasoningEffort: 'low' }, async function* () {
    reached = true
    yield { type: 'text-delta', text: 'ok' }
  })
  for await (const _chunk of permitted) { /* drain */ }
  assert.equal(reached, true)
})

test('a request that names a disabled effort is refused', async () => {
  const { ctx, routes, listeners } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/settings'), {
    method: 'POST',
    body: { effortPolicy: { enabled: true, applyToAllModels: true, disabled: ['max'] } },
  })
  const stream = listeners.get('llm/stream')[0]
  const chunks = []
  for await (const chunk of stream({ provider: 'p', model: 'm', reasoningEffort: 'max' }, () => {
    throw new Error('must not delegate')
  })) chunks.push(chunk)
  assert.equal(chunks[0].reason.kind, 'error')
})

test('an auxiliary request is not refused for a disabled default', async () => {
  // A title or compaction summary picks its own effort deliberately; refusing
  // it would break that feature rather than protect the balance.
  const llm = {
    listProviders: () => [{ id: 'p', name: 'Provider' }],
    listModels: async () => [{ id: 'm', name: 'Model' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } }),
  }
  const { ctx, routes, listeners } = fakeContext({ connection: admitAll, services: { llm } })
  apply(ctx)
  // Warm the cache through the models route, then enable a policy that
  // disables the adapter default.
  await call(routes.get('/dsh-lock/models'), { method: 'GET' })
  await call(routes.get('/dsh-lock/settings'), {
    method: 'POST',
    body: { effortPolicy: { enabled: true, applyToAllModels: true, disabled: ['high'] } },
  })
  const stream = listeners.get('llm/stream')[0]
  let reached = false
  for await (const _chunk of stream({ provider: 'p', model: 'm', purpose: 'session-title' }, async function* () {
    reached = true
    yield { type: 'text-delta', text: 't' }
  })) { /* drain */ }
  assert.equal(reached, true)
})

test('the change route shares the unlock failure throttle', async () => {
  // Otherwise the change route is a side door that guesses passwords without
  // the cooldown the unlock route enforces.
  const { ctx, routes } = fakeContext({ connection: admitAll })
  apply(ctx)
  await call(routes.get('/dsh-lock/password'), {
    method: 'POST',
    body: { newPassword: 'a-long-enough-password', lockEnabled: true },
  })
  let last
  for (let attempt = 0; attempt < 6; attempt += 1) {
    last = await call(routes.get('/dsh-lock/password'), {
      method: 'POST',
      body: { currentPassword: 'wrong', newPassword: 'another-long-password' },
    })
  }
  assert.equal(last.status, 429)
  assert.equal(last.body.error, 'cooldown')
})
