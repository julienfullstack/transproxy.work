import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { solveChallenge } from 'altcha-lib'
import { deriveKey } from 'altcha-lib/algorithms/pbkdf2'
import { Pool } from 'pg'
import { createApp } from './app.js'
import {
  DEFAULT_PASSWORD_COST, SESSION_TTL_MS, hashPassword, isLoopbackHttpOrigin, memberEmailDigest, passwordCost,
  readSessionToken, sessionCookieName, tokenHash, verifyPassword,
} from './auth.js'
import { cookieOf, cost, day, email, encryptionKey, fixture, lookupKey, memoryStore, minute, origin, password, waitlist } from './memberFixture.test.js'
import { createInvitation, createMemberMaintenance, postgresMemberStore } from './members.js'

const SESSION_COOKIE = sessionCookieName(true)
import { migrate } from './migrate.js'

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
  assert.equal(SESSION_COOKIE, '__Host-transproxy_session')
  assert.equal(readSessionToken(`other=1; ${SESSION_COOKIE}=${token}`, true), token)
  assert.equal(readSessionToken(`${SESSION_COOKIE}=short`, true), null)
  assert.equal(readSessionToken(`${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${token}`, true), null)
  assert.equal(readSessionToken(undefined, true), null)
  // A cookie without the prefix could have been planted by another host under the same domain.
  assert.equal(readSessionToken(`transproxy_session=${token}`, true), null)
  assert.equal(readSessionToken(`transproxy_session=${token}`, false), token)
  for (const local of ['http://localhost:5328', 'http://127.0.0.1:3000', 'http://[::1]:8080', 'http://localhost']) assert.equal(isLoopbackHttpOrigin(local), true)
  for (const other of ['https://localhost:5328', 'http://localhost.example.invalid', 'http://example.invalid', 'http://localhost:5328/x']) assert.equal(isLoopbackHttpOrigin(other), false)
})

test('cookies drop Secure and the prefix only when every allowed origin is plain HTTP on this machine', async () => {
  const local = 'http://localhost:5328'
  for (const [allowedOrigins, expected] of [[[local], /^transproxy_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Expires=[^;]+$/], [[local, origin], /^__Host-transproxy_session=.*; Secure$/]] as const) {
    const { app, invite } = fixture(memoryStore(), { allowedOrigins: [...allowedOrigins] })
    const response = await app.inject({
      method: 'POST', url: '/api/auth/invitations/accept', headers: { origin: local, 'content-type': 'application/json' },
      payload: JSON.stringify({ token: await invite(), email, password, dateOfBirth: '1990-03-14', adult: true, termsAccepted: true }),
    })
    assert.equal(response.statusCode, 201)
    assert.match(String(response.headers['set-cookie']), expected)
    assert.equal((await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: String(response.headers['set-cookie']).split(';')[0]! } })).statusCode, 200)
  }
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

test('guesses sent at the same moment cannot slip under the lockout', async () => {
  const { accept, invite, login } = fixture()
  await accept(await invite())
  const results = await Promise.all(Array.from({ length: 40 }, () => login({ password: 'wrong password' })))
  const codes = results.map(response => response.statusCode)
  assert.equal(codes.filter(code => code === 401).length, 5)
  assert.equal(codes.filter(code => code === 429).length, 35)
  assert.equal((await login()).statusCode, 429)
})

test('a sign-in that was checked against the old password cannot start a session after a change', async () => {
  const store = memoryStore()
  const { accept, invite, login, post, me, sessions } = fixture(store)
  const here = cookieOf(await accept(await invite()))
  const createSession = store.store.createSession
  let change: Promise<unknown> | undefined
  // Hold the sign-in between its password check and its session, and change the password in that gap.
  store.store.createSession = async (session, passwordHash) => {
    change ??= post('/api/auth/password/change', { currentPassword: password, newPassword: 'a different passphrase' }, here)
    assert.equal((await change as { statusCode: number }).statusCode, 200)
    return createSession(session, passwordHash)
  }
  const raced = await login()
  assert.deepEqual([raced.statusCode, raced.json()], [401, { ok: false, message: 'Invalid email or password.' }])
  assert.equal(raced.headers['set-cookie'], undefined)
  assert.equal(sessions.size, 1)
  assert.equal((await me(here)).statusCode, 200)
})

test('suspending ends sessions and reset links for good; a password change cancels a reset link', async () => {
  const { accept, invite, login, post, me, mailedToken, members, sessions, resets, store } = fixture()
  const cookie = cookieOf(await accept(await invite()))
  await post('/api/auth/password/forgot', { email })
  assert.equal(resets.size, 1)
  const next = 'a different passphrase'
  assert.equal((await post('/api/auth/password/change', { currentPassword: password, newPassword: next }, cookie)).statusCode, 200)
  assert.equal(resets.size, 0)
  assert.equal((await post('/api/auth/password/reset', { token: mailedToken(), newPassword: password })).statusCode, 400)

  await post('/api/auth/password/forgot', { email })
  const member = [...members.values()][0]!
  await store.suspendMember(member.id)
  assert.equal(sessions.size + resets.size, 0)
  member.status = 'active'
  assert.equal((await me(cookie)).statusCode, 401)
  assert.equal((await post('/api/auth/password/reset', { token: mailedToken(), newPassword: password })).statusCode, 400)
  assert.equal((await login({ password: next })).statusCode, 200)
})

test('invitation attempts are limited per network address', async () => {
  const { accept, clock } = fixture()
  for (let attempt = 0; attempt < 10; attempt += 1) assert.equal((await accept('B'.repeat(43))).statusCode, 400)
  assert.equal((await accept('B'.repeat(43))).statusCode, 429)
  clock.time += 15 * minute
  assert.equal((await accept('B'.repeat(43))).statusCode, 400)
})

test('a solved proof-of-work check passes with the longest allowed fields inside the body limit', async () => {
  const { app, invite, post } = fixture(memoryStore(), { memberCaptcha: undefined })
  const solve = async () => {
    const challenge = (await app.inject({ method: 'GET', url: '/api/captcha/challenge' })).json()
    return Buffer.from(JSON.stringify({ challenge, solution: await solveChallenge({ challenge, deriveKey }) })).toString('base64')
  }
  const longEmail = `${'a'.repeat(254 - '@example.invalid'.length)}@example.invalid`
  const longPassword = 'p'.repeat(200)
  const body = { token: await invite(longEmail), email: longEmail, password: longPassword, dateOfBirth: '1990-03-14', adult: true, termsAccepted: true, altcha: await solve() }
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 2048)
  const created = await post('/api/auth/invitations/accept', body)
  assert.equal(created.statusCode, 201)
  // A solution is single-use.
  assert.equal((await post('/api/auth/login', { email: longEmail, password: longPassword, altcha: body.altcha })).statusCode, 403)
  assert.equal((await post('/api/auth/login', { email: longEmail, password: longPassword, altcha: await solve() })).statusCode, 200)
  assert.equal((await post('/api/auth/password/forgot', { email: longEmail, altcha: await solve() })).statusCode, 202)
})

test('maintenance removes what has expired and stops cleanly', async () => {
  const { accept, invite, clock, sessions, store } = fixture()
  await accept(await invite())
  const maintenance = createMemberMaintenance(store, () => clock.time)
  await maintenance.start()
  assert.equal(sessions.size, 1)
  clock.time += SESSION_TTL_MS
  await maintenance.runOnce()
  assert.equal(sessions.size, 0)
  await maintenance.stop()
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
  const { accept, login, me, post, clock, invite } = fixture({ store, members: new Map(), invitations: [], sessions: new Map(), resets: new Map() })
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

  // Simultaneous guesses are counted one by one in the database too.
  clock.time += 15 * minute
  const burst = await Promise.all(Array.from({ length: 12 }, () => login({ password: 'wrong password' })))
  assert.equal(burst.filter(response => response.statusCode === 401).length, 5)
  assert.equal(burst.filter(response => response.statusCode === 429).length, 7)
  clock.time += 15 * minute
  // Suspending ends the sessions; a later reactivation does not bring them back.
  const before = cookieOf(await login({ password: 'a different passphrase' }))
  const memberId = (await pool.query('SELECT id FROM members')).rows[0].id
  await store.suspendMember(memberId)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_sessions')).rows[0].n, 0)
  assert.equal((await login({ password: 'a different passphrase' })).statusCode, 403)
  await pool.query("UPDATE members SET status = 'active'")
  assert.equal((await me(before)).statusCode, 401)
  // At most one unused invitation per email is possible.
  await assert.rejects(pool.query(
    `INSERT INTO member_invitations (id, token_hash, email_digest, expires_at) VALUES
     ($1, $2, $5, now() + interval '1 day'), ($3, $4, $5, now() + interval '1 day')`,
    [randomUUID(), 'a'.repeat(64), randomUUID(), 'b'.repeat(64), 'c'.repeat(64)],
  ))

  const kept = cookieOf(await login({ password: 'a different passphrase' }))
  await store.purgeExpired(new Date(clock.time))
  assert.equal((await me(kept)).statusCode, 200)
  await store.purgeExpired(new Date(clock.time + SESSION_TTL_MS + 38 * day))
  const left = await pool.query('SELECT (SELECT count(*) FROM member_sessions)::int AS sessions, (SELECT count(*) FROM auth_rate_buckets)::int AS buckets, (SELECT count(*) FROM member_invitations)::int AS invitations')
  assert.deepEqual(left.rows[0], { sessions: 0, buckets: 0, invitations: 1 })
  await pool.query('DELETE FROM members')
  assert.equal((await pool.query('SELECT accepted_member_id FROM member_invitations')).rows[0].accepted_member_id, null)
})
