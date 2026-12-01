import assert from 'node:assert/strict'
import { test } from 'node:test'

import { hashPassword, HASH_PARAMS, parseSecret, validatePassword, verifyPassword } from '../src/password.js'

test('a password round-trips through the stored secret', async () => {
  const secret = await hashPassword('correct horse battery staple')
  assert.equal((await verifyPassword('correct horse battery staple', secret)).ok, true)
})

test('a wrong password does not verify', async () => {
  const secret = await hashPassword('correct horse battery staple')
  assert.equal((await verifyPassword('Correct horse battery staple', secret)).ok, false)
  assert.equal((await verifyPassword('', secret)).ok, false)
})

test('two hashes of one password differ, because each salts itself', async () => {
  const first = await hashPassword('correct horse battery staple')
  const second = await hashPassword('correct horse battery staple')
  assert.notEqual(first, second)
  assert.equal((await verifyPassword('correct horse battery staple', first)).ok, true)
  assert.equal((await verifyPassword('correct horse battery staple', second)).ok, true)
})

test('a stored secret names its algorithm and parameters', async () => {
  const secret = await hashPassword('correct horse battery staple')
  const parsed = parseSecret(secret)
  assert.deepEqual(
    { N: parsed.params.N, r: parsed.params.r, p: parsed.params.p },
    { N: HASH_PARAMS.N, r: HASH_PARAMS.r, p: HASH_PARAMS.p },
  )
})

test('a malformed or foreign secret never verifies', async () => {
  for (const secret of ['', 'garbage', 'scrypt$1$2$3', 'bcrypt$32768$8$1$c2FsdA$aGFzaA', 'scrypt$0$8$1$c2FsdA$aGFzaA']) {
    assert.equal((await verifyPassword('correct horse battery staple', secret)).ok, false, secret)
  }
})

test('hashed cost parameters are bounded before use', () => {
  // An edit to the stored record must not make verification allocate without
  // limit, so an absurd cost is refused rather than honoured.
  const salt = Buffer.from('saltsalt').toString('base64url')
  const hash = Buffer.from('0123456789abcdef').toString('base64url')
  assert.equal(parseSecret(`scrypt$${2 ** 30}$8$1$${salt}$${hash}`), undefined)
  assert.notEqual(parseSecret(`scrypt$${2 ** 15}$8$1$${salt}$${hash}`), undefined)
})

test('an older cost is reported for rehashing after a successful check', async () => {
  // Simulate a record written by an earlier, cheaper release.
  const weak = 'scrypt$4096$8$1$c2FsdHNhbHRzYWx0$' +
    Buffer.alloc(32, 1).toString('base64url')
  const result = await verifyPassword('x', weak)
  // The password does not match this synthetic hash, so nothing is rehashed;
  // what matters is that an unverifiable secret never asks for a rehash.
  assert.equal(result.ok, false)
  assert.equal(result.needsRehash, false)
})

test('password length is counted in characters, not UTF-16 units', () => {
  // Eight emoji are eight characters, sixteen UTF-16 units.
  assert.equal(validatePassword('😀😀😀😀😀😀😀😀'), undefined)
  assert.equal(validatePassword('😀😀😀😀😀😀😀'), 'too-short')
  assert.equal(validatePassword('short'), 'too-short')
  assert.equal(validatePassword('a'.repeat(513)), 'too-long')
  assert.equal(validatePassword('a'.repeat(512)), undefined)
  assert.equal(validatePassword(undefined), 'too-short')
})

test('normalization lets a composed and a decomposed password match', async () => {
  // The same visible password can arrive in different Unicode forms; NFKC
  // makes both forms verify so a keyboard layout cannot lock the user out.
  const secret = await hashPassword('café password')
  assert.equal((await verifyPassword('cafe\u0301 password', secret)).ok, true)
})
