import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuthError, MemberSession } from '../src/member/session.ts'

const first = { id: 'first', email: 'first@example.invalid' }
const second = { id: 'second', email: 'second@example.invalid' }

test('switching accounts locks plaintext before the request, without changing encrypted records', async () => {
  let identity = first
  let plaintext: string | null = 'private'
  const encryptedRecords = new Map([['first', 'encrypted-first'], ['second', 'encrypted-second']])
  let sawLocked = false
  const session = new MemberSession(async path => {
    if (path === 'login') { sawLocked = plaintext === null; identity = second }
    return { member: identity }
  })
  session.registerVaultLock(() => { plaintext = null })
  await session.refresh()
  plaintext = 'private'
  await session.change('login', { password: 'synthetic-only' })
  assert.equal(sawLocked, true)
  assert.equal(plaintext, null)
  assert.deepEqual(session.snapshot().member, second)
  assert.deepEqual([...encryptedRecords.values()], ['encrypted-first', 'encrypted-second'])
})

test('expired or unreachable sessions lock; a failed sign-out still clears open records', async () => {
  let fail = false
  let locked = false
  const session = new MemberSession(async path => {
    if (fail || path === 'logout') throw new AuthError(path === 'me' ? 401 : 0, 'unavailable')
    return { member: first }
  })
  session.registerVaultLock(() => { locked = true })
  await session.refresh(); locked = false
  await assert.rejects(session.change('logout'))
  assert.equal(locked, true)
  fail = true; locked = false
  await session.refresh()
  assert.equal(locked, true)
  assert.equal(session.snapshot().member, null)
})

test('a stale identity response cannot reopen a session after cross-tab invalidation', async () => {
  let finish!: (value: { member: typeof first }) => void
  const session = new MemberSession(() => new Promise(resolve => { finish = resolve }))
  const refresh = session.refresh()
  session.invalidate()
  finish({ member: first })
  await refresh
  assert.equal(session.snapshot().member, null)
})

test('changed cookie identity locks, unchanged identity does not unlock or relock an open vault', async () => {
  let identity = first
  let locks = 0
  const session = new MemberSession(async () => ({ member: identity }))
  session.registerVaultLock(() => { locks++ })
  await session.refresh()
  const before = locks
  await session.refresh()
  assert.equal(locks, before)
  identity = second
  await session.refresh()
  assert.equal(locks, before + 1)
})

test('mutations announce invalidation and do not accept a second request while in flight', async () => {
  let finish!: () => void
  let announcements = 0
  const session = new MemberSession(async path => {
    if (path !== 'me') await new Promise<void>(resolve => { finish = resolve })
    return { member: first }
  }, () => { announcements++ })
  const change = session.change('password/change')
  await assert.rejects(session.change('login'))
  finish(); await change
  assert.equal(announcements, 2)
})

test('a broken vault lock runs the other locks, still logs out, and fails closed without getting stuck', async () => {
  let broken = false
  let secondLock = 0
  let requests = 0
  const session = new MemberSession(async path => {
    if (path !== 'me') requests++
    return { member: first }
  }, () => { throw new Error('channel unavailable') })
  session.registerVaultLock(() => { if (broken) throw new Error('vault failed') })
  session.registerVaultLock(() => { secondLock++ })
  await session.refresh()
  broken = true
  const before = secondLock
  await session.change('logout')
  await session.change('logout')
  assert.equal(requests, 2)
  assert.ok(secondLock > before)
  assert.deepEqual(session.snapshot(), { member: null, checking: false, unavailable: true })
})

test('locking vault state separately preserves same-account identity', async () => {
  let locked = false
  const session = new MemberSession(async () => ({ member: first }))
  session.registerVaultLock(() => { locked = true })
  await session.refresh(); locked = false
  const before = session.snapshot()
  session.lockVaults()
  assert.equal(locked, true)
  assert.equal(session.snapshot(), before)
  await session.refresh()
  assert.equal(session.snapshot().member?.id, first.id)
})

test('a failing vault cleanup also makes the account boundary unavailable', async () => {
  let broken = false
  const session = new MemberSession(async () => ({ member: first }))
  const unregister = session.registerVaultLock(() => { if (broken) throw new Error('cleanup failed') })
  await session.refresh()
  broken = true
  unregister()
  assert.deepEqual(session.snapshot(), { member: null, checking: false, unavailable: true })
  await session.refresh()
  assert.equal(session.snapshot().member, null)
})
