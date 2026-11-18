import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Pool } from 'pg'
import { createApp, type WaitlistStore } from './app.js'
import {
  DEFAULT_PASSWORD_COST, SESSION_COOKIE, SESSION_TTL_MS, hashPassword, memberEmailDigest, passwordCost,
  readSessionToken, tokenHash, verifyPassword,
} from './auth.js'
import {
  createInvitation, postgresMemberStore, type MemberRow, type MemberStore, type NewInvitation, type NewSession,
} from './members.js'
import { migrate } from './migrate.js'

const origin = 'https://transproxy.org'
const encryptionKey = randomBytes(32)
const lookupKey = randomBytes(32)
const email = 'member@example.invalid'
const password = 'correct horse battery'
const cost = 1024
const start = Date.UTC(2026, 10, 18)
const minute = 60_000
const day = 86_400_000

const waitlist: WaitlistStore = { health: async () => {}, insert: async () => {}, removeById: async () => {} }

function memoryStore() {
  const members = new Map<string, MemberRow & { termsVersion: string }>()
  const invitations: (NewInvitation & { acceptedAt?: Date; revokedAt?: Date })[] = []
  const sessions = new Map<string, NewSession>()
  const buckets = new Map<string, { count: number; reset: number }>()
  const open = (hash: string, now: Date) => invitations.find(item => item.tokenHash === hash && !item.acceptedAt && !item.revokedAt && item.expiresAt > now)
  const byDigest = (digest: string) => [...members.values()].find(member => member.emailDigest === digest) ?? null
  const store: MemberStore = {
    async createInvitation(invitation, now) {
      if (byDigest(invitation.emailDigest)) return false
      for (const item of invitations) if (item.emailDigest === invitation.emailDigest && !item.acceptedAt && !item.revokedAt) item.revokedAt = now
      invitations.push({ ...invitation })
      return true
    },
    async findOpenInvitation(hash, now) { const found = open(hash, now); return found ? { emailDigest: found.emailDigest } : null },
    async acceptInvitation(hash, member, now) {
      const found = open(hash, now)
      if (!found || found.emailDigest !== member.emailDigest || byDigest(member.emailDigest)) return false
      found.acceptedAt = now
      members.set(member.id, { ...member, status: 'active' })
      return true
    },
    async findMemberByEmailDigest(digest) { return byDigest(digest) },
    async findMemberById(id) { return members.get(id) ?? null },
    async updatePassword(id, previous, next) {
      const member = members.get(id)
      if (!member || member.passwordHash !== previous) return false
      member.passwordHash = next
      return true
    },
    async createSession(session) { sessions.set(session.id, session) },
    async findSession(hash, now) {
      const session = [...sessions.values()].find(item => item.tokenHash === hash && item.expiresAt > now)
      const member = session && members.get(session.memberId)
      return session && member ? { id: session.id, memberId: member.id, status: member.status } : null
    },
    async deleteSession(id) { sessions.delete(id) },
    async deleteMemberSessions(memberId, except) { for (const [id, item] of sessions) if (item.memberId === memberId && id !== except) sessions.delete(id) },
    async rateCount(key, now) { const bucket = buckets.get(key); return bucket && bucket.reset > now.getTime() ? bucket.count : 0 },
    async rateHit(key, windowMs, now) {
      const bucket = buckets.get(key)
      const next = bucket && bucket.reset > now.getTime() ? { count: bucket.count + 1, reset: bucket.reset } : { count: 1, reset: now.getTime() + windowMs }
      buckets.set(key, next)
      return next.count
    },
    async purgeExpired(now) { for (const [id, item] of sessions) if (item.expiresAt <= now) sessions.delete(id) },
  }
  return { store, members, invitations, sessions }
}

function fixture(store = memoryStore(), overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  const clock = { time: start }
  const app = createApp({
    store: waitlist, encryptionKey, lookupKey, allowedOrigins: [origin], clock: () => clock.time,
    memberStore: store.store, memberPasswordCost: cost, memberCaptcha: false, ...overrides,
  })
  const post = (url: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) => app.inject({
    method: 'POST', url, payload: JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
  })
  const me = (cookie?: string) => app.inject({ method: 'GET', url: '/api/auth/me', headers: cookie ? { cookie } : {} })
  const invite = async (address = email) => (await createInvitation(store.store, address, lookupKey, new Date(clock.time)))!.token
  const accept = (token: string, changes: Record<string, unknown> = {}) => post('/api/auth/invitations/accept', {
    token, email, password, dateOfBirth: '1990-03-14', adult: true, termsAccepted: true, ...changes,
  })
  const login = (changes: Record<string, unknown> = {}) => post('/api/auth/login', { email, password, ...changes })
  return { app, clock, post, me, invite, accept, login, ...store }
}

const cookieOf = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie'] ?? '').split(';')[0]!

test('passwords are salted scrypt hashes that verify only the right password', async () => {
  const first = await hashPassword(password, cost)
  const second = await hashPassword(password, cost)
  assert.match(first, /^scrypt\$N=1024,r=8,p=1\$[0-9a-f]{32}\$[0-9a-f]{128}$/)
  assert.notEqual(first, second)
  assert.equal(await verifyPassword(password, first), true)
  assert.equal(await verifyPassword(`${password} `, first), false)
  assert.equal(await verifyPassword(password, first.replace(/.$/, first.endsWith('0') ? '1' : '0')), false)
  assert.equal(await verifyPassword(password, 'plain'), false)
  assert.equal(await verifyPassword(password, first.replace('N=1024', 'N=1000')), false)
  assert.equal(passwordCost(await hashPassword(password)), DEFAULT_PASSWORD_COST)
  await assert.rejects(hashPassword(password, 1000))
})

test('the session cookie is read strictly', () => {
  const token = 'A'.repeat(43)
  assert.equal(readSessionToken(`other=1; ${SESSION_COOKIE}=${token}`), token)
  assert.equal(readSessionToken(`${SESSION_COOKIE}=short`), null)
  assert.equal(readSessionToken(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`), null)
  assert.equal(readSessionToken(undefined), null)
})

test('accepting an invitation creates the member, signs in, and stores no plaintext', async () => {
  const { accept, invite, me, members, sessions, invitations } = fixture()
  const token = await invite()
  const response = await accept(token)
  assert.equal(response.statusCode, 201)
  const setCookie = String(response.headers['set-cookie'])
  assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}; Expires=[^;]+; Secure$`))
  const member = [...members.values()][0]!
  assert.deepEqual(response.json(), { ok: true, member: { id: member.id, email } })
  assert.deepEqual((await me(cookieOf(response))).json(), { ok: true, member: { id: member.id, email } })

  const stored = JSON.stringify([[...members.values()], [...sessions.values()], invitations])
  for (const secret of [email, password, '1990-03-14', token, cookieOf(response).split('=')[1]!]) assert.ok(!stored.includes(secret))
  assert.equal(member.emailDigest, memberEmailDigest(email, lookupKey))
  assert.equal([...sessions.values()][0]!.tokenHash, tokenHash(cookieOf(response).split('=')[1]!))
})

test('an invitation is single-use, bound to its email, expiring and replaced by a newer one', async () => {
  const { accept, invite, clock, members, store } = fixture()
  const token = await invite()
  const invalid = { ok: false, message: 'This invitation is invalid or expired.' }

  for (const changes of [{ email: 'other@example.invalid' }, { token: 'B'.repeat(43) }, { token: 'short' }, { adult: false }, { termsAccepted: false }, { email: 'nope' }]) {
    const response = await accept(token, changes)
    assert.equal(response.statusCode, 400)
    assert.deepEqual(response.json(), invalid)
  }
  assert.equal((await accept(token, { dateOfBirth: '2010-01-01' })).json().message, 'Enter a valid date of birth. You must be 18 or older to join.')
  assert.equal((await accept(token, { dateOfBirth: '1990-02-31' })).statusCode, 400)
  assert.equal((await accept(token, { password: 'short' })).json().message, 'Use a password of 8 to 200 characters.')
  assert.equal(members.size, 0)

  clock.time += 16 * minute
  const newer = await invite()
  assert.deepEqual((await accept(token)).json(), invalid)
  clock.time += 7 * day
  assert.deepEqual((await accept(newer)).json(), invalid)

  clock.time += 16 * minute
  const last = await invite()
  assert.equal((await accept(last)).statusCode, 201)
  assert.deepEqual((await accept(last)).json(), invalid)
  assert.equal(members.size, 1)
  assert.equal(await createInvitation(store, email, lookupKey, new Date(clock.time)), null)
  assert.equal(await createInvitation(store, 'not an email', lookupKey), null)
})

test('sign-in accepts the right password and answers every failure the same way', async () => {
  const { accept, invite, login, me } = fixture()
  await accept(await invite())
  const good = await login({ email: '  MEMBER@example.invalid ' })
  assert.equal(good.statusCode, 200)
  assert.equal((await me(cookieOf(good))).statusCode, 200)

  const wrong = await login({ password: 'wrong password' })
  const unknown = await login({ email: 'stranger@example.invalid' })
  const malformed = await login({ email: 42 })
  for (const response of [wrong, unknown, malformed]) {
    assert.equal(response.statusCode, 401)
    assert.deepEqual(response.json(), { ok: false, message: 'Invalid email or password.' })
    assert.equal(response.headers['set-cookie'], undefined)
  }
})

test('five wrong passwords lock that email for fifteen minutes, right password included', async () => {
  const { accept, invite, login, clock } = fixture()
  await accept(await invite())
  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await login({ password: 'wrong password' })).statusCode, 401)
  const locked = await login()
  assert.equal(locked.statusCode, 429)
  assert.equal(locked.headers['set-cookie'], undefined)
  // A stranger's address locks the same way, so the lock says nothing about membership.
  for (let attempt = 0; attempt < 5; attempt += 1) await login({ email: 'stranger@example.invalid' })
  assert.equal((await login({ email: 'stranger@example.invalid' })).statusCode, 429)
  clock.time += 15 * minute
  assert.equal((await login()).statusCode, 200)
})

test('state-changing requests need this site as Origin and a JSON body', async () => {
  const { app, post, me } = fixture()
  const body = JSON.stringify({ email, password })
  const foreign = await post('/api/auth/login', { email, password }, undefined, { origin: 'https://example.invalid' })
  const missing = await app.inject({ method: 'POST', url: '/api/auth/login', payload: body, headers: { 'content-type': 'application/json' } })
  const form = await post('/api/auth/login', { email, password }, undefined, { 'content-type': 'text/plain' })
  assert.equal(foreign.statusCode, 403)
  assert.equal(missing.statusCode, 403)
  assert.equal(form.statusCode, 415)
  assert.equal((await post('/api/auth/logout', {}, undefined, { origin: 'https://example.invalid' })).statusCode, 403)
  assert.equal((await post('/api/auth/login', 'not json')).statusCode, 401)
  const broken = await app.inject({ method: 'POST', url: '/api/auth/login', payload: '{', headers: { origin, 'content-type': 'application/json' } })
  assert.deepEqual([broken.statusCode, broken.json()], [400, { ok: false, message: 'Check the form and try again.' }])
  assert.deepEqual([(await me()).statusCode, (await me()).json()], [401, { ok: false, message: 'Sign in to continue.' }])
  assert.equal((await me(`${SESSION_COOKIE}=${'C'.repeat(43)}`)).statusCode, 401)
})

test('signing out ends that session only; revoking ends them all', async () => {
  const { accept, invite, login, post, me, sessions } = fixture()
  const first = cookieOf(await accept(await invite()))
  const second = cookieOf(await login())
  const third = cookieOf(await login())
  assert.equal(sessions.size, 3)

  const out = await post('/api/auth/logout', {}, first)
  assert.equal(out.statusCode, 200)
  assert.match(String(out.headers['set-cookie']), new RegExp(`^${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0;`))
  assert.equal((await me(first)).statusCode, 401)
  assert.equal((await me(second)).statusCode, 200)
  assert.equal((await post('/api/auth/logout', {})).statusCode, 200)

  assert.equal((await post('/api/auth/sessions/revoke-all', {})).statusCode, 401)
  assert.equal((await post('/api/auth/sessions/revoke-all', {}, second)).statusCode, 200)
  assert.equal((await me(second)).statusCode, 401)
  assert.equal((await me(third)).statusCode, 401)
  assert.equal(sessions.size, 0)
})

test('sessions end after thirty days and when the account is suspended', async () => {
  const { accept, invite, login, me, clock, members, sessions } = fixture()
  const cookie = cookieOf(await accept(await invite()))
  clock.time += SESSION_TTL_MS - 1000
  assert.equal((await me(cookie)).statusCode, 200)
  clock.time += 1000
  assert.equal((await me(cookie)).statusCode, 401)

  const fresh = cookieOf(await login())
  ;[...members.values()][0]!.status = 'suspended'
  assert.equal((await me(fresh)).statusCode, 401)
  assert.equal([...sessions.values()].filter(item => item.expiresAt.getTime() > clock.time).length, 0)
  const refused = await login()
  assert.deepEqual([refused.statusCode, refused.json()], [403, { ok: false, message: 'This account is unavailable.' }])
  assert.equal(refused.headers['set-cookie'], undefined)
})

test('changing the password needs the current one and signs out other devices', async () => {
  const { accept, invite, login, post, me } = fixture()
  const here = cookieOf(await accept(await invite()))
  const elsewhere = cookieOf(await login())
  const next = 'a different passphrase'
  assert.equal((await post('/api/auth/password/change', { currentPassword: password, newPassword: next })).statusCode, 401)
  assert.equal((await post('/api/auth/password/change', { currentPassword: 'wrong password', newPassword: next }, here)).statusCode, 400)
  assert.equal((await post('/api/auth/password/change', { currentPassword: password, newPassword: 'short' }, here)).statusCode, 400)
  assert.equal((await post('/api/auth/password/change', { currentPassword: password, newPassword: next }, here)).statusCode, 200)
  assert.equal((await me(here)).statusCode, 200)
  assert.equal((await me(elsewhere)).statusCode, 401)
  assert.equal((await login()).statusCode, 401)
  assert.equal((await login({ password: next })).statusCode, 200)
})

test('a weaker stored hash is upgraded on the next sign-in', async () => {
  const store = memoryStore()
  const weak = fixture(store)
  await weak.accept(await weak.invite())
  const member = [...store.members.values()][0]!
  assert.equal(passwordCost(member.passwordHash), cost)
  const stronger = fixture(store, { memberPasswordCost: cost * 2 })
  assert.equal((await stronger.login()).statusCode, 200)
  assert.equal(passwordCost(member.passwordHash), cost * 2)
  assert.equal((await stronger.login()).statusCode, 200)
})

test('the running configuration demands the proof-of-work check before sign-in', async () => {
  const { login, accept, invite, members } = fixture(memoryStore(), { memberCaptcha: undefined })
  const refused = await login()
  assert.deepEqual([refused.statusCode, refused.json()], [403, { ok: false, message: 'Complete verification and try again.' }])
  assert.equal((await accept(await invite())).statusCode, 403)
  assert.equal(members.size, 0)
})

test('member routes are absent without a member store', async () => {
  const app = createApp({ store: waitlist, encryptionKey, lookupKey, allowedOrigins: [origin] })
  assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me' })).statusCode, 404)
})

test('Postgres: schema, one winner per invitation, hashed secrets, limits and cleanup', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 })
  const schema = `members_${randomUUID().replace(/-/g, '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, options: `-c search_path=${schema}` })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })
  await migrate(pool)
  await migrate(pool)

  const store = postgresMemberStore(pool)
  const { accept, login, me, post, clock, invite } = fixture({ store, members: new Map(), invitations: [], sessions: new Map() })
  const older = await invite()
  const token = await invite()
  assert.equal((await accept(older)).statusCode, 400)

  const results = await Promise.all([accept(token), accept(token), accept(token)])
  assert.deepEqual(results.map(response => response.statusCode).sort(), [201, 400, 400])
  const winner = results.find(response => response.statusCode === 201)!
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM members')).rows[0].n, 1)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_invitations WHERE accepted_member_id IS NOT NULL')).rows[0].n, 1)
  assert.equal(await createInvitation(store, email, lookupKey, new Date(clock.time)), null)

  const cookie = cookieOf(winner)
  assert.deepEqual((await me(cookie)).json().member.email, email)
  const dump = JSON.stringify([
    (await pool.query('SELECT * FROM members')).rows, (await pool.query('SELECT * FROM member_sessions')).rows,
    (await pool.query('SELECT * FROM member_invitations')).rows, (await pool.query('SELECT * FROM auth_rate_buckets')).rows,
  ])
  for (const secret of [email, password, '1990-03-14', token, cookie.split('=')[1]!, '127.0.0.1']) assert.ok(!dump.includes(secret))

  for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await login({ password: 'wrong password' })).statusCode, 401)
  assert.equal((await login()).statusCode, 429)
  clock.time += 15 * minute
  const second = cookieOf(await login())
  assert.equal((await post('/api/auth/password/change', { currentPassword: password, newPassword: 'a different passphrase' }, second)).statusCode, 200)
  assert.equal((await me(cookie)).statusCode, 401)
  assert.equal((await me(second)).statusCode, 200)
  assert.equal((await post('/api/auth/sessions/revoke-all', {}, second)).statusCode, 200)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_sessions')).rows[0].n, 0)

  const kept = cookieOf(await login({ password: 'a different passphrase' }))
  await store.purgeExpired(new Date(clock.time))
  assert.equal((await me(kept)).statusCode, 200)
  await store.purgeExpired(new Date(clock.time + SESSION_TTL_MS + 38 * day))
  const left = await pool.query('SELECT (SELECT count(*) FROM member_sessions)::int AS sessions, (SELECT count(*) FROM auth_rate_buckets)::int AS buckets, (SELECT count(*) FROM member_invitations)::int AS invitations')
  assert.deepEqual(left.rows[0], { sessions: 0, buckets: 0, invitations: 1 })
  await pool.query('DELETE FROM members')
  assert.equal((await pool.query('SELECT accepted_member_id FROM member_invitations')).rows[0].accepted_member_id, null)
})
