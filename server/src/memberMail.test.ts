import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Pool } from 'pg'
import { sessionCookieName, tokenHash } from './auth.js'
import { emailDigest, encryptEmail } from './crypto.js'
import type { WelcomeEmail } from './mail.js'
import { verifyUnsubscribeToken } from './mail.js'
import { cookieOf, email, encryptionKey, fixture, lookupKey, mailConfig, memoryStore, minute, password, start } from './memberFixture.test.js'
import { inviteMember } from './memberInvites.js'
import {
  INVITATION_ACTION, INVITATION_SUBJECT, RESET_ACTION, RESET_SUBJECT, invitationEmail, passwordResetEmail,
} from './memberMail.js'
import { postgresMemberStore } from './members.js'
import { migrate } from './migrate.js'

const SESSION_COOKIE = sessionCookieName(true)
const token = 'T'.repeat(43)
const next = 'a different passphrase'
const accepted = { ok: true }

test('login mail keeps the token after the # and escapes what it prints', () => {
  const unsubscribe = 'https://transproxy.org/api/waitlist/unsubscribe?token=a&b'
  const invitation = invitationEmail(mailConfig, email, token, unsubscribe)
  assert.equal(invitation.subject, INVITATION_SUBJECT)
  assert.deepEqual(invitation.to, [email])
  assert.equal(invitation.from, mailConfig.from)
  const link = `https://transproxy.org/#/accept-invitation/${token}`
  assert.ok(invitation.text.includes(`${INVITATION_ACTION}: ${link}`))
  assert.ok(invitation.html.includes(`href="${link}"`))
  assert.ok(invitation.html.includes('token=a&amp;b'))
  assert.deepEqual(invitation.headers, { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
  assert.ok(invitation.text.includes('41 State Street'))
  assert.ok(!invitation.text.includes(email) && !invitation.html.includes(email))
  assert.deepEqual(invitationEmail(mailConfig, email, token).headers, {})
  assert.ok(!invitationEmail(mailConfig, email, token).text.includes('waiting list'))

  const reset = passwordResetEmail(mailConfig, email, token)
  assert.equal(reset.subject, RESET_SUBJECT)
  assert.ok(reset.text.includes(`${RESET_ACTION}: https://transproxy.org/#/reset-password/${token}`))
  assert.deepEqual(reset.headers, {})
  // Nothing in either link is sent to the server when the page is opened.
  for (const message of [invitation, reset]) assert.ok(!new URL(/https:\/\/transproxy\.org\/#\S+/.exec(message.text)![0]).search)
})

test('a reset request answers the same for members and strangers and mails only members', async () => {
  const { accept, invite, post, sent, resets, members } = fixture()
  await accept(await invite())
  const known = await post('/api/auth/password/forgot', { email: ' MEMBER@example.invalid ' })
  const unknown = await post('/api/auth/password/forgot', { email: 'stranger@example.invalid' }, undefined, {}, '10.0.0.2')
  const malformed = await post('/api/auth/password/forgot', { email: 'nope' }, undefined, {}, '10.0.0.3')
  for (const response of [known, unknown, malformed]) assert.deepEqual([response.statusCode, response.json()], [202, accepted])
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0]!.message.to, [email])
  assert.equal(sent[0]!.message.subject, RESET_SUBJECT)
  assert.match(sent[0]!.key, /^transproxy-password-reset-v1\/[0-9a-f-]{36}$/)
  assert.equal(resets.size, 1)
  const mailed = /#\/reset-password\/([A-Za-z0-9_-]{43})/.exec(sent[0]!.message.text)![1]!
  assert.ok(resets.has(tokenHash(mailed)) && !JSON.stringify([...resets.values()]).includes(mailed))

  ;[...members.values()][0]!.status = 'suspended'
  assert.equal((await post('/api/auth/password/forgot', { email }, undefined, {}, '10.0.0.4')).statusCode, 202)
  assert.equal(sent.length, 1)
})

test('reset requests are limited per address and per email without changing the answer', async () => {
  const { accept, invite, post, sent } = fixture()
  await accept(await invite())
  for (let request = 0; request < 5; request += 1) assert.equal((await post('/api/auth/password/forgot', { email }, undefined, {}, '10.0.1.1')).statusCode, 202)
  // Three emails an hour for one address; further requests get the same answer and no mail.
  assert.equal(sent.length, 3)
  assert.equal((await post('/api/auth/password/forgot', { email }, undefined, {}, '10.0.1.1')).statusCode, 429)
  const elsewhere = await post('/api/auth/password/forgot', { email }, undefined, {}, '10.0.1.2')
  assert.deepEqual([elsewhere.statusCode, elsewhere.json()], [202, accepted])
  assert.equal(sent.length, 3)
})

test('a reset request takes the same minimum time whether or not mail is queued', async () => {
  const { accept, invite, post } = fixture(memoryStore(), { memberMinimumResetRequestMs: 120 })
  await accept(await invite())
  for (const address of [email, 'stranger@example.invalid']) {
    const before = performance.now()
    assert.equal((await post('/api/auth/password/forgot', { email: address })).statusCode, 202)
    assert.ok(performance.now() - before >= 115)
  }
})

test('without mail configured nothing is created or sent', async () => {
  const { accept, invite, post, sent, resets } = fixture(memoryStore(), { memberMail: undefined })
  await accept(await invite())
  assert.deepEqual((await post('/api/auth/password/forgot', { email })).json(), accepted)
  assert.equal(sent.length + resets.size, 0)
})

test('the mailed link sets a new password once, ends every session and lifts the lockout', async () => {
  const { accept, invite, login, post, me, mailedToken, sessions } = fixture()
  const here = cookieOf(await accept(await invite()))
  const elsewhere = cookieOf(await login())
  for (let attempt = 0; attempt < 5; attempt += 1) await login({ password: 'wrong password' })
  assert.equal((await login()).statusCode, 429)

  await post('/api/auth/password/forgot', { email })
  const mailed = mailedToken()
  assert.equal((await post('/api/auth/password/reset', { token: mailed, newPassword: 'short' })).json().message, 'Use a password of 8 to 200 characters.')
  const done = await post('/api/auth/password/reset', { token: mailed, newPassword: next }, here)
  assert.deepEqual([done.statusCode, done.json()], [200, accepted])
  assert.match(String(done.headers['set-cookie']), new RegExp(`^${SESSION_COOKIE}=; .*Max-Age=0`))
  assert.equal(sessions.size, 0)
  assert.equal((await me(here)).statusCode, 401)
  assert.equal((await me(elsewhere)).statusCode, 401)
  assert.equal((await login()).statusCode, 401)
  assert.equal((await login({ password: next })).statusCode, 200)
  const again = await post('/api/auth/password/reset', { token: mailed, newPassword: password })
  assert.deepEqual([again.statusCode, again.json()], [400, { ok: false, message: 'This link is invalid or expired.' }])
})

test('a reset link expires after an hour, is replaced by a newer one, and guessing locks the address', async () => {
  const { accept, invite, post, mailedToken, clock, login } = fixture()
  await accept(await invite())
  await post('/api/auth/password/forgot', { email })
  const first = mailedToken()
  await post('/api/auth/password/forgot', { email })
  const second = mailedToken()
  assert.notEqual(first, second)
  assert.equal((await post('/api/auth/password/reset', { token: first, newPassword: next })).statusCode, 400)
  clock.time += 60 * minute
  assert.equal((await post('/api/auth/password/reset', { token: second, newPassword: next })).statusCode, 400)
  assert.equal((await login()).statusCode, 200)

  await post('/api/auth/password/forgot', { email })
  const live = mailedToken()
  for (const guess of ['short', 42, 'G'.repeat(43), 'H'.repeat(43), 'I'.repeat(43), 'J'.repeat(43), 'K'.repeat(43), 'L'.repeat(43), 'M'.repeat(43)]) {
    assert.equal((await post('/api/auth/password/reset', { token: guess, newPassword: next })).statusCode, 400)
  }
  assert.equal((await post('/api/auth/password/reset', { token: live, newPassword: next })).statusCode, 429)
  clock.time += 15 * minute
  assert.equal((await post('/api/auth/password/reset', { token: live, newPassword: next })).statusCode, 200)
  assert.equal((await post('/api/auth/password/reset', { token: live, newPassword: next }, undefined, { origin: 'https://example.invalid' })).statusCode, 403)
})

test('the reset request demands the proof-of-work check in the running configuration', async () => {
  const { post, sent } = fixture(memoryStore(), { memberCaptcha: undefined })
  assert.equal((await post('/api/auth/password/forgot', { email })).statusCode, 403)
  assert.equal(sent.length, 0)
})

test('Postgres: invitations by mail, waiting-list rule, reset links and the operator command', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 })
  const schema = `member_mail_${randomUUID().replace(/-/g, '')}`
  await admin.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6, options: `-c search_path=${schema}` })
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end() })
  await migrate(pool)
  await migrate(pool)
  const store = postgresMemberStore(pool)
  const { accept, login, post, me, sent, mailedToken, clock } = fixture({ store, members: new Map(), invitations: [], sessions: new Map(), resets: new Map() })
  const mail = { config: mailConfig, sender: async (message: WelcomeEmail, key: string) => { sent.push({ message, key }); return { ok: true as const } } }
  const now = new Date(start)
  const invite = (address: string, extra: Partial<Parameters<typeof inviteMember>[0]> = {}) => inviteMember({ pool, store, lookupKey, email: address, mail, now, ...extra })

  assert.deepEqual(await invite(email), { outcome: 'not-on-waitlist' })
  assert.deepEqual(await invite('nope'), { outcome: 'unavailable' })
  assert.equal(sent.length, 0)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_invitations')).rows[0].n, 0)

  const waitingId = randomUUID()
  await pool.query('INSERT INTO waitlist_entries (id, email_digest, encrypted_email, consent_version) VALUES ($1, $2, $3, $4)',
    [waitingId, emailDigest(email, lookupKey), encryptEmail(email, waitingId, encryptionKey), 'test'])
  assert.deepEqual(await invite(` ${email.toUpperCase()} `, { mail: { ...mail, sender: async () => ({ ok: false, retryable: true }) } }), { outcome: 'send-failed' })
  assert.deepEqual(await invite(email), { outcome: 'sent' })
  assert.equal(sent.length, 1)
  const invitation = sent[0]!
  assert.deepEqual(invitation.message.to, [email])
  assert.match(invitation.key, /^transproxy-invitation-v1\/[0-9a-f-]{36}$/)
  const leave = /^<https:\/\/transproxy\.org\/api\/waitlist\/unsubscribe\?token=([^>]+)>$/.exec(invitation.message.headers['List-Unsubscribe']!)![1]!
  assert.equal(verifyUnsubscribeToken(decodeURIComponent(leave), lookupKey, start), waitingId)

  // Only the newest invitation works, and it works once.
  const response = await accept(mailedToken())
  assert.equal(response.statusCode, 201)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_invitations WHERE revoked_at IS NOT NULL')).rows[0].n, 1)
  assert.deepEqual(await invite(email), { outcome: 'unavailable' })

  const outside = await invite('friend@example.invalid', { outsideWaitlist: true })
  assert.deepEqual(outside, { outcome: 'sent' })
  assert.deepEqual(sent.at(-1)!.message.headers, {})
  const unmailed = await invite('other@example.invalid', { outsideWaitlist: true, mail: undefined, siteUrl: 'http://localhost:5328' })
  assert.equal(unmailed.outcome, 'created')
  assert.match(unmailed.link!, /^http:\/\/localhost:5328\/#\/accept-invitation\/[A-Za-z0-9_-]{43}$/)

  const here = cookieOf(response)
  assert.deepEqual((await post('/api/auth/password/forgot', { email })).json(), accepted)
  const first = mailedToken()
  await post('/api/auth/password/forgot', { email })
  const live = mailedToken()
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_password_resets')).rows[0].n, 1)
  assert.equal((await post('/api/auth/password/reset', { token: first, newPassword: next })).statusCode, 400)
  // Simultaneous requests still leave exactly one link.
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_password_resets')).rows[0].n, 1)
  const racers = await Promise.all([1, 2, 3].map(() => post('/api/auth/password/reset', { token: live, newPassword: next })))
  assert.deepEqual(racers.map(result => result.statusCode).sort(), [200, 400, 400])
  assert.equal((await me(here)).statusCode, 401)
  assert.equal((await login({ password: next })).statusCode, 200)
  const dump = JSON.stringify([
    (await pool.query('SELECT * FROM member_password_resets')).rows, (await pool.query('SELECT * FROM member_invitations')).rows,
    (await pool.query('SELECT * FROM auth_rate_buckets')).rows, (await pool.query('SELECT * FROM members')).rows,
  ])
  for (const secret of [email, 'friend@example.invalid', next, first, live, '127.0.0.1']) assert.ok(!dump.includes(secret))

  await post('/api/auth/password/forgot', { email }, undefined, {}, '10.0.2.1')
  await store.purgeExpired(new Date(clock.time + 61 * minute))
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_password_resets')).rows[0].n, 0)

  // The operator command reads the address from stdin and never prints it.
  const operate = (address: string, flags: string[], extraEnv: Record<string, string> = {}) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url)), [fileURLToPath(new URL('./membersOperator.ts', import.meta.url)), ...flags], {
      env: {
        // The developer's own mail settings must never reach this child.
        ...process.env, RESEND_API_KEY: '', WAITLIST_FROM_EMAIL: '', DATABASE_URL: process.env.TEST_DATABASE_URL!, PGOPTIONS: `-c search_path=${schema}`,
        WAITLIST_LOOKUP_KEY: lookupKey.toString('hex'), SITE_URL: 'http://localhost:5328', ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk.toString() })
    child.stderr.on('data', (chunk) => { output += chunk.toString() })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
    child.stdin.end(address)
  })
  const stranger = 'operator-check@example.invalid'
  const refused = await operate(stranger, ['--show-link'])
  assert.deepEqual([refused.code, refused.output], [1, 'That address is not on the waiting list. Nothing was created.\n'])
  // With no way to deliver the link, nothing is created and an earlier invitation survives.
  const count = async () => (await pool.query('SELECT count(*)::int AS n FROM member_invitations')).rows[0].n
  const existing = await count()
  const quiet = await operate(stranger, ['--outside-waitlist'])
  assert.deepEqual([quiet.code, quiet.output], [1, 'Mail is not configured. Add --show-link to print the link instead. Nothing was created.\n'])
  assert.equal(await count(), existing)
  const shown = await operate(stranger, ['--outside-waitlist', '--show-link'])
  assert.equal(shown.code, 0)
  assert.ok(shown.output.startsWith('Invitation created. Mail is not configured, so nothing was sent.\n'))
  assert.ok(!shown.output.includes(stranger))
  const printed = /^http:\/\/localhost:5328\/#\/accept-invitation\/([A-Za-z0-9_-]{43})$/m.exec(shown.output)![1]!
  assert.equal((await accept(printed, { email: stranger })).statusCode, 201)
  // With mail configured the link is never printed, and unknown options are refused.
  const guarded = await operate(stranger, ['--show-link'], { RESEND_API_KEY: 'test-key-not-real', WAITLIST_FROM_EMAIL: 'updates@example.invalid', SITE_URL: 'https://transproxy.org' })
  assert.deepEqual([guarded.code, guarded.output], [1, 'Invitation failed. Check the input, options and private runtime configuration.\n'])
  assert.equal((await operate(stranger, ['--print-everything'])).code, 1)
  // Until the accept-invitation screen is released, nothing is mailed or created.
  const before = (await pool.query('SELECT count(*)::int AS n FROM member_invitations')).rows[0].n
  const held = await operate('held@example.invalid', ['--outside-waitlist'], { RESEND_API_KEY: 'test-key-not-real', WAITLIST_FROM_EMAIL: 'updates@example.invalid', SITE_URL: 'https://transproxy.org' })
  assert.deepEqual([held.code, held.output], [1, 'Invitations are not being mailed yet: the page the link opens is not released. Nothing was created or sent.\n'])
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM member_invitations')).rows[0].n, before)
})
