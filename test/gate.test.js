import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apiGate, isPublicWhenLocked, readCount } from '../src/gate.js'

test('an unlocked app lets every API request through', () => {
  assert.equal(apiGate({ locked: false, pathname: '/api/session.list' }), undefined)
  assert.equal(apiGate({ locked: false, pathname: '/api/whatever' }), undefined)
})

test('a locked app refuses an API request', () => {
  assert.equal(apiGate({ locked: true, pathname: '/api/session.list' }), 401)
})

test('a locked app still serves its own routes, so the lock screen can work', () => {
  // Without these the locked user could not reach the password form at all.
  for (const pathname of ['/dsh-lock/state', '/dsh-lock/unlock', '/dsh-lock/models']) {
    assert.equal(isPublicWhenLocked(pathname), true, pathname)
    assert.equal(apiGate({ locked: true, pathname }), undefined, pathname)
  }
})

test('a locked app leaves page structure reachable', () => {
  for (const pathname of ['/', '/index.html', '/favicon.ico', '/manifest.webmanifest']) {
    assert.equal(isPublicWhenLocked(pathname), true, pathname)
  }
})

test('plugin bundles stay reachable, because the lock screen is a plugin', () => {
  assert.equal(isPublicWhenLocked('/plugins/dsh-lock/client.js'), true)
})

test('a lookalike prefix is not mistaken for a public route', () => {
  // `/dsh-locality/...` must not inherit the lock's own allowance.
  assert.equal(isPublicWhenLocked('/dsh-lock'), false)
  assert.equal(isPublicWhenLocked('/dsh-lockery/state'), false)
  assert.equal(isPublicWhenLocked('/pluginsX/client.js'), false)
})

test('an unknown path is refused while locked', () => {
  assert.equal(isPublicWhenLocked('/static/app.js'), false)
  assert.equal(apiGate({ locked: true, pathname: '/static/app.js' }), 401)
})

test('a non-string path is refused rather than trusted', () => {
  assert.equal(isPublicWhenLocked(undefined), false)
  assert.equal(isPublicWhenLocked(null), false)
})

test('counts are read only from valid integers', () => {
  assert.equal(readCount(3), 3)
  assert.equal(readCount('3'), 3)
  assert.equal(readCount('0'), 0)
  assert.equal(readCount('-1'), undefined)
  assert.equal(readCount('1.5'), undefined)
  assert.equal(readCount('abc'), undefined)
  assert.equal(readCount(''), undefined)
  assert.equal(readCount(undefined), undefined)
})
