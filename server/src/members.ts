import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import { isAdultDateOfBirth } from './age.js'
import { passwordResetEmail, type MemberMail } from './memberMail.js'
import {
  DEFAULT_PASSWORD_COST, INVITATION_TTL_MS, SESSION_TTL_MS, clearedSessionCookie, decryptMemberEmail,
  encryptMemberEmail, isLoopbackHttpOrigin, hashPassword, isAcceptablePassword, isTokenShaped, memberEmailDigest, newToken,
  normalizeEmail, passwordCost, rateBucketKey, readSessionToken, sessionCookie, tokenHash, verifyPassword,
} from './auth.js'

// Member login: invited adults only. Unreleased; no public page calls these
// routes. Signing in identifies an account and nothing else: it never reads,
// uploads, unlocks or erases the browser's local records vault.

export const MEMBER_TERMS_VERSION = 'member-terms-unreleased-v0'
const RATE_WINDOW_MS = 15 * 60_000
const LOGIN_ADDRESS_LIMIT = 200
const LOGIN_EMAIL_LIMIT = 5
const ACCEPT_ADDRESS_LIMIT = 10
const PASSWORD_CHANGE_LIMIT = 5
const FORGOT_ADDRESS_LIMIT = 5
const FORGOT_EMAIL_LIMIT = 3
const FORGOT_EMAIL_WINDOW_MS = 60 * 60_000
const RESET_FAILURE_LIMIT = 10
export const PASSWORD_RESET_TTL_MS = 60 * 60_000

export type MemberStatus = 'active' | 'suspended'
export type MemberRow = { id: string; emailDigest: string; encryptedEmail: string; passwordHash: string; status: MemberStatus }
export type NewMember = { id: string; emailDigest: string; encryptedEmail: string; passwordHash: string; termsVersion: string }
export type NewInvitation = { id: string; tokenHash: string; emailDigest: string; expiresAt: Date }
export type NewSession = { id: string; memberId: string; tokenHash: string; expiresAt: Date }
export type SessionRow = { id: string; memberId: string; status: MemberStatus }
export type NewPasswordReset = { id: string; memberId: string; tokenHash: string; expiresAt: Date }

export interface MemberStore {
  /** Replaces any earlier unused invitation for the same email. False when that email is already a member. */
  createInvitation(invitation: NewInvitation, now: Date): Promise<boolean>
  findOpenInvitation(tokenHash: string, now: Date): Promise<{ emailDigest: string } | null>
  /** Uses the invitation and creates the member together, or does neither. */
  acceptInvitation(tokenHash: string, member: NewMember, now: Date): Promise<boolean>
  findMemberByEmailDigest(emailDigest: string): Promise<MemberRow | null>
  findMemberById(id: string): Promise<MemberRow | null>
  /** Only replaces the hash that was checked, so two changes cannot cross. */
  updatePassword(memberId: string, previousHash: string, nextHash: string): Promise<boolean>
  /** Sets the password, ends the other sessions and cancels any reset link together, or does nothing. */
  changePassword(memberId: string, previousHash: string, nextHash: string, keepSessionId: string): Promise<boolean>
  /** Suspends the member and ends every session and reset link, so nothing issued earlier works after a later reactivation. */
  suspendMember(memberId: string): Promise<void>
  /** False when the member is not active or the password is no longer the one that was checked. */
  createSession(session: NewSession, passwordHash: string): Promise<boolean>
  findSession(tokenHash: string, now: Date): Promise<SessionRow | null>
  deleteSession(id: string): Promise<void>
  deleteMemberSessions(memberId: string, exceptSessionId?: string): Promise<void>
  /** Replaces any earlier reset link for the same member. */
  createPasswordReset(reset: NewPasswordReset, now: Date): Promise<void>
  hasPasswordReset(tokenHash: string, now: Date): Promise<boolean>
  /** Uses the link, sets the password and ends every session together, or does nothing. */
  resetPassword(tokenHash: string, nextHash: string, now: Date): Promise<{ memberId: string; emailDigest: string } | null>
  rateCount(key: string, now: Date): Promise<number>
  rateHit(key: string, windowMs: number, now: Date): Promise<number>
  rateClear(key: string): Promise<void>
  purgeExpired(now: Date): Promise<void>
}

type MemberRecord = { id: string; email_digest: string; encrypted_email: string; password_hash: string; status: MemberStatus }
const memberColumns = 'id, email_digest, encrypted_email, password_hash, status'
const toMember = (row: MemberRecord): MemberRow => ({
  id: row.id, emailDigest: row.email_digest, encryptedEmail: row.encrypted_email, passwordHash: row.password_hash, status: row.status,
})

export function postgresMemberStore(pool: Pool): MemberStore {
  const transaction = async <T>(work: (query: Pool['query']) => Promise<T>): Promise<T> => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client.query.bind(client) as Pool['query'])
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally { client.release() }
  }
  return {
    createInvitation: (invitation, now) => transaction(async (query) => {
      const member = await query('SELECT 1 FROM members WHERE email_digest = $1', [invitation.emailDigest])
      if (member.rowCount) return false
      await query(
        'UPDATE member_invitations SET revoked_at = $2 WHERE email_digest = $1 AND accepted_at IS NULL AND revoked_at IS NULL',
        [invitation.emailDigest, now],
      )
      await query(
        'INSERT INTO member_invitations (id, token_hash, email_digest, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
        [invitation.id, invitation.tokenHash, invitation.emailDigest, invitation.expiresAt, now],
      )
      return true
    }),
    async findOpenInvitation(hash, now) {
      const result = await pool.query<{ email_digest: string }>(
        'SELECT email_digest FROM member_invitations WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $2',
        [hash, now],
      )
      const row = result.rows[0]
      return row ? { emailDigest: row.email_digest } : null
    },
    acceptInvitation: (hash, member, now) => transaction(async (query) => {
      const used = await query<{ id: string }>(
        `UPDATE member_invitations SET accepted_at = $3
         WHERE token_hash = $1 AND email_digest = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > $3
         RETURNING id`,
        [hash, member.emailDigest, now],
      )
      const invitation = used.rows[0]
      if (!invitation) return false
      const created = await query(
        `INSERT INTO members (id, email_digest, encrypted_email, password_hash, terms_version, age_confirmed_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT (email_digest) DO NOTHING`,
        [member.id, member.emailDigest, member.encryptedEmail, member.passwordHash, member.termsVersion, now],
      )
      // Throwing rolls the invitation back to unused.
      if (!created.rowCount) throw new MemberExists()
      await query('UPDATE member_invitations SET accepted_member_id = $2 WHERE id = $1', [invitation.id, member.id])
      return true
    }).catch((error: unknown) => { if (error instanceof MemberExists) return false; throw error }),
    async findMemberByEmailDigest(digest) {
      const result = await pool.query<MemberRecord>(`SELECT ${memberColumns} FROM members WHERE email_digest = $1`, [digest])
      return result.rows[0] ? toMember(result.rows[0]) : null
    },
    async findMemberById(id) {
      const result = await pool.query<MemberRecord>(`SELECT ${memberColumns} FROM members WHERE id = $1`, [id])
      return result.rows[0] ? toMember(result.rows[0]) : null
    },
    async updatePassword(memberId, previousHash, nextHash) {
      const result = await pool.query('UPDATE members SET password_hash = $3 WHERE id = $1 AND password_hash = $2', [memberId, previousHash, nextHash])
      return (result.rowCount ?? 0) > 0
    },
    changePassword: (memberId, previousHash, nextHash, keepSessionId) => transaction(async (query) => {
      const updated = await query("UPDATE members SET password_hash = $3 WHERE id = $1 AND password_hash = $2 AND status = 'active'", [memberId, previousHash, nextHash])
      if (!updated.rowCount) return false
      await query('DELETE FROM member_sessions WHERE member_id = $1 AND id <> $2', [memberId, keepSessionId])
      await query('DELETE FROM member_password_resets WHERE member_id = $1', [memberId])
      return true
    }),
    suspendMember: (memberId) => transaction(async (query) => {
      await query("UPDATE members SET status = 'suspended' WHERE id = $1", [memberId])
      await query('DELETE FROM member_sessions WHERE member_id = $1', [memberId])
      await query('DELETE FROM member_password_resets WHERE member_id = $1', [memberId])
    }),
    // One statement: a sign-in that verified the old password cannot start a
    // session after that password was changed or the account suspended.
    async createSession(session, passwordHash) {
      const result = await pool.query(
        `INSERT INTO member_sessions (id, member_id, token_hash, expires_at)
         SELECT $1, id, $3, $4 FROM members WHERE id = $2 AND password_hash = $5 AND status = 'active'`,
        [session.id, session.memberId, session.tokenHash, session.expiresAt, passwordHash],
      )
      return (result.rowCount ?? 0) > 0
    },
    async findSession(hash, now) {
      const result = await pool.query<{ id: string; member_id: string; status: MemberStatus }>(
        `SELECT s.id, s.member_id, m.status FROM member_sessions s JOIN members m ON m.id = s.member_id
         WHERE s.token_hash = $1 AND s.expires_at > $2`,
        [hash, now],
      )
      const row = result.rows[0]
      return row ? { id: row.id, memberId: row.member_id, status: row.status } : null
    },
    async deleteSession(id) { await pool.query('DELETE FROM member_sessions WHERE id = $1', [id]) },
    async deleteMemberSessions(memberId, exceptSessionId) {
      if (exceptSessionId) await pool.query('DELETE FROM member_sessions WHERE member_id = $1 AND id <> $2', [memberId, exceptSessionId])
      else await pool.query('DELETE FROM member_sessions WHERE member_id = $1', [memberId])
    },
    createPasswordReset: (reset, now) => transaction(async (query) => {
      // The unique member_id makes two simultaneous requests leave one link.
      await query(
        `INSERT INTO member_password_resets (id, member_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (member_id) DO UPDATE SET id = EXCLUDED.id, token_hash = EXCLUDED.token_hash,
           expires_at = EXCLUDED.expires_at, created_at = EXCLUDED.created_at`,
        [reset.id, reset.memberId, reset.tokenHash, reset.expiresAt, now],
      )
    }),
    async hasPasswordReset(hash, now) {
      const result = await pool.query(
        `SELECT 1 FROM member_password_resets r JOIN members m ON m.id = r.member_id
         WHERE r.token_hash = $1 AND r.expires_at > $2 AND m.status = 'active'`,
        [hash, now],
      )
      return (result.rowCount ?? 0) > 0
    },
    resetPassword: (hash, nextHash, now) => transaction(async (query) => {
      const used = await query<{ member_id: string }>(
        'DELETE FROM member_password_resets WHERE token_hash = $1 AND expires_at > $2 RETURNING member_id', [hash, now],
      )
      const reset = used.rows[0]
      if (!reset) return null
      const updated = await query<{ email_digest: string }>(
        "UPDATE members SET password_hash = $2 WHERE id = $1 AND status = 'active' RETURNING email_digest", [reset.member_id, nextHash],
      )
      const member = updated.rows[0]
      if (!member) return null
      await query('DELETE FROM member_sessions WHERE member_id = $1', [reset.member_id])
      await query('DELETE FROM member_password_resets WHERE member_id = $1', [reset.member_id])
      return { memberId: reset.member_id, emailDigest: member.email_digest }
    }),
    async rateClear(key) { await pool.query('DELETE FROM auth_rate_buckets WHERE bucket_key = $1', [key]) },
    async rateCount(key, now) {
      const result = await pool.query<{ attempt_count: number }>(
        'SELECT attempt_count FROM auth_rate_buckets WHERE bucket_key = $1 AND reset_at > $2', [key, now],
      )
      return result.rows[0]?.attempt_count ?? 0
    },
    async rateHit(key, windowMs, now) {
      const result = await pool.query<{ attempt_count: number }>(
        `INSERT INTO auth_rate_buckets (bucket_key, attempt_count, reset_at) VALUES ($1, 1, $2)
         ON CONFLICT (bucket_key) DO UPDATE SET
           attempt_count = CASE WHEN auth_rate_buckets.reset_at <= $3 THEN 1 ELSE auth_rate_buckets.attempt_count + 1 END,
           reset_at = CASE WHEN auth_rate_buckets.reset_at <= $3 THEN $2 ELSE auth_rate_buckets.reset_at END
         RETURNING attempt_count`,
        [key, new Date(now.getTime() + windowMs), now],
      )
      return result.rows[0]?.attempt_count ?? 1
    },
    async purgeExpired(now) {
      await pool.query('DELETE FROM member_sessions WHERE expires_at <= $1', [now])
      await pool.query('DELETE FROM auth_rate_buckets WHERE reset_at <= $1', [now])
      await pool.query('DELETE FROM member_password_resets WHERE expires_at <= $1', [now])
      await pool.query("DELETE FROM member_invitations WHERE accepted_at IS NULL AND expires_at <= $1::timestamptz - interval '30 days'", [now])
    },
  }
}

class MemberExists extends Error {}

/**
 * Operator/mailer use only; no HTTP route creates invitations. The returned
 * token goes into the invitation link and is not recoverable afterwards.
 * Null when the address is invalid or already belongs to a member.
 */
export async function createInvitation(store: MemberStore, emailInput: string, lookupKey: Buffer, now = new Date()): Promise<{ id: string; token: string; expiresAt: Date } | null> {
  const email = normalizeEmail(emailInput)
  if (!email) return null
  const id = randomUUID()
  const token = newToken()
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS)
  const created = await store.createInvitation({ id, tokenHash: tokenHash(token), emailDigest: memberEmailDigest(email, lookupKey), expiresAt }, now)
  return created ? { id, token, expiresAt } : null
}

export function createMemberMaintenance(store: MemberStore, clock: () => number = Date.now) {
  let interval: ReturnType<typeof setInterval> | undefined
  let active: Promise<void> | undefined
  let stopping = false
  const runOnce = () => {
    active ??= store.purgeExpired(new Date(clock())).finally(() => { active = undefined })
    return active
  }
  return {
    runOnce,
    async start() {
      if (interval || stopping) return
      await runOnce()
      if (!stopping) interval = setInterval(() => {
        void runOnce().catch(() => { process.stderr.write('Member session maintenance unavailable.\n') })
      }, 60 * 60_000)
      interval?.unref()
    },
    async stop() { stopping = true; if (interval) clearInterval(interval); await active?.catch(() => {}) },
  }
}

type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<void>
export type MemberRouteOptions = {
  store?: MemberStore
  encryptionKey: Buffer
  lookupKey: Buffer
  allowedOrigins: string[]
  clock?: () => number
  /** Tests lower this; production uses the default. */
  passwordCost?: number
  /** Proof-of-work check run before sign-in, invitation acceptance and reset requests. */
  verifyHuman?: Guard
  /** Without this no reset email is sent; the reset request still answers the same way. */
  mail?: MemberMail
  /** Floor for the reset-request response time, so it does not show whether mail was queued. */
  minimumResetRequestMs?: number
}

const text = {
  notAllowed: 'This request is not allowed.',
  json: 'Send this request as JSON.',
  tooLarge: 'This request is too large.',
  verify: 'Complete verification and try again.',
  form: 'Check the form and try again.',
  wait: 'Too many attempts. Try again later.',
  credentials: 'Invalid email or password.',
  invitation: 'This invitation is invalid or expired.',
  resetLink: 'This link is invalid or expired.',
  age: 'Enter a valid date of birth. You must be 18 or older to join.',
  password: 'Use a password of 8 to 200 characters.',
  currentPassword: 'Current password is incorrect.',
  signIn: 'Sign in to continue.',
  unavailableAccount: 'This account is unavailable.',
  unavailable: 'Sign-in is temporarily unavailable. Please try again.',
} as const

function sameDigest(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function registerMemberRoutes(app: FastifyInstance, options: MemberRouteOptions) {
  const store = options.store
  if (!store) return
  const origins = new Set(options.allowedOrigins)
  const now = options.clock ?? Date.now
  const cost = options.passwordCost ?? DEFAULT_PASSWORD_COST
  const fail = (reply: FastifyReply, code: number, message: string) => reply.code(code).send({ ok: false, message })
  let dummyHash: Promise<string> | undefined

  // State-changing requests must come from this site as JSON. With
  // SameSite=Lax cookies this is the cross-site request protection.
  const guard: Guard = async (request, reply) => {
    const origin = request.headers.origin
    if (!origin || !origins.has(origin)) return fail(reply, 403, text.notAllowed)
    if (!/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type'] ?? '')) return fail(reply, 415, text.json)
  }
  const human: Guard = options.verifyHuman ?? (async () => {})
  const errorHandler = (error: unknown, _request: FastifyRequest, reply: FastifyReply) => {
    // Fixed text only: no request values, database details or stack traces.
    const status = (error as { statusCode?: number }).statusCode
    if (status === 403) return fail(reply, 403, text.verify)
    if (status === 413) return fail(reply, 413, text.tooLarge)
    if (status === 415) return fail(reply, 415, text.json)
    if (status !== undefined && status >= 400 && status < 500) return fail(reply, 400, text.form)
    return fail(reply, 503, text.unavailable)
  }
  const fields = (request: FastifyRequest): Record<string, unknown> => {
    const body: unknown = request.body
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  }
  // Decided by configuration, not per request: only a set-up whose every
  // allowed origin is plain HTTP on this machine gets cookies without Secure.
  const secure = !options.allowedOrigins.every(isLoopbackHttpOrigin)
  const addressLimited = async (request: FastifyRequest, kind: string, limit: number) =>
    await store.rateHit(rateBucketKey(`address:${kind}`, request.ip, options.lookupKey), RATE_WINDOW_MS, new Date(now())) > limit

  const startSession = async (reply: FastifyReply, memberId: string, passwordHash: string): Promise<boolean> => {
    const token = newToken()
    const time = now()
    const expiresAt = time + SESSION_TTL_MS
    if (!await store.createSession({ id: randomUUID(), memberId, tokenHash: tokenHash(token), expiresAt: new Date(expiresAt) }, passwordHash)) return false
    reply.header('Set-Cookie', sessionCookie(token, expiresAt, time, secure))
    return true
  }
  const currentSession = async (request: FastifyRequest): Promise<SessionRow | null> => {
    const token = readSessionToken(request.headers.cookie, secure)
    if (!token) return null
    const session = await store.findSession(tokenHash(token), new Date(now()))
    if (!session) return null
    if (session.status !== 'active') { await store.deleteMemberSessions(session.memberId); return null }
    return session
  }
  // Mail is sent after the response is decided and never awaited by it.
  const sending = new Set<Promise<void>>()
  const send = (work: Promise<unknown>) => {
    const tracked: Promise<void> = work.then(() => {}, () => {}).finally(() => { sending.delete(tracked) })
    sending.add(tracked)
  }
  app.addHook('onClose', async () => { await Promise.allSettled([...sending]) })
  const minimumResetRequestMs = options.minimumResetRequestMs ?? 250
  const describe = (member: MemberRow) => ({ id: member.id, email: decryptMemberEmail(member.encryptedEmail, member.id, options.encryptionKey) })
  const route = { onRequest: guard, errorHandler }

  app.post('/api/auth/invitations/accept', { ...route, preHandler: human }, async (request, reply) => {
    if (await addressLimited(request, 'accept', ACCEPT_ADDRESS_LIMIT)) return fail(reply, 429, text.wait)
    const body = fields(request)
    const email = normalizeEmail(body.email)
    if (!isTokenShaped(body.token) || !email || body.adult !== true || body.termsAccepted !== true) return fail(reply, 400, text.invitation)
    if (typeof body.dateOfBirth !== 'string' || !isAdultDateOfBirth(body.dateOfBirth, new Date(now()))) return fail(reply, 400, text.age)
    if (!isAcceptablePassword(body.password)) return fail(reply, 400, text.password)
    // The date of birth is checked above and goes no further.
    const hash = tokenHash(body.token)
    const emailDigest = memberEmailDigest(email, options.lookupKey)
    const invitation = await store.findOpenInvitation(hash, new Date(now()))
    if (!invitation || !sameDigest(invitation.emailDigest, emailDigest)) return fail(reply, 400, text.invitation)
    const id = randomUUID()
    const member: NewMember = {
      id, emailDigest, encryptedEmail: encryptMemberEmail(email, id, options.encryptionKey),
      passwordHash: await hashPassword(body.password, cost), termsVersion: MEMBER_TERMS_VERSION,
    }
    if (!await store.acceptInvitation(hash, member, new Date(now()))) return fail(reply, 400, text.invitation)
    if (!await startSession(reply, id, member.passwordHash)) return fail(reply, 401, text.signIn)
    return reply.code(201).send({ ok: true, member: { id, email } })
  })

  app.post('/api/auth/login', { ...route, preHandler: human }, async (request, reply) => {
    if (await addressLimited(request, 'login', LOGIN_ADDRESS_LIMIT)) return fail(reply, 429, text.wait)
    const body = fields(request)
    const email = normalizeEmail(body.email)
    const password = typeof body.password === 'string' && body.password.length >= 1 && body.password.length <= 200 ? body.password : null
    if (!email || password === null) return fail(reply, 401, text.credentials)
    const emailDigest = memberEmailDigest(email, options.lookupKey)
    const emailKey = rateBucketKey('login-email', emailDigest, options.lookupKey)
    // Every attempt is counted before the password is checked, in one
    // statement, so guesses sent at the same moment cannot all slip under the
    // limit. A full bucket refuses even the right password, for members and
    // strangers alike, so it reveals nothing about who has an account.
    if (await store.rateHit(emailKey, RATE_WINDOW_MS, new Date(now())) > LOGIN_EMAIL_LIMIT) return fail(reply, 429, text.wait)
    const member = await store.findMemberByEmailDigest(emailDigest)
    // An unknown email costs the same work as a known one.
    if (!dummyHash) {
      const pending = hashPassword(newToken(), cost)
      dummyHash = pending
      pending.catch(() => { if (dummyHash === pending) dummyHash = undefined })
    }
    const matches = await verifyPassword(password, member?.passwordHash ?? await dummyHash)
    if (!member || !matches) return fail(reply, 401, text.credentials)
    if (member.status !== 'active') return fail(reply, 403, text.unavailableAccount)
    let passwordHash = member.passwordHash
    if ((passwordCost(passwordHash) ?? cost) < cost) {
      const upgraded = await hashPassword(password, cost)
      if (await store.updatePassword(member.id, passwordHash, upgraded)) passwordHash = upgraded
    }
    // Refused if the password changed while this request was being checked.
    if (!await startSession(reply, member.id, passwordHash)) return fail(reply, 401, text.credentials)
    await store.rateClear(emailKey)
    return reply.code(200).send({ ok: true, member: describe(member) })
  })

  app.get('/api/auth/me', { errorHandler }, async (request, reply) => {
    const session = await currentSession(request)
    const member = session ? await store.findMemberById(session.memberId) : null
    if (!member) return fail(reply, 401, text.signIn)
    return reply.code(200).send({ ok: true, member: describe(member) })
  })

  app.post('/api/auth/logout', route, async (request, reply) => {
    const session = await currentSession(request)
    if (session) await store.deleteSession(session.id)
    reply.header('Set-Cookie', clearedSessionCookie(secure))
    return reply.code(200).send({ ok: true })
  })

  // Ends every session for this member on every device, this one included.
  app.post('/api/auth/sessions/revoke-all', route, async (request, reply) => {
    const session = await currentSession(request)
    if (!session) return fail(reply, 401, text.signIn)
    await store.deleteMemberSessions(session.memberId)
    reply.header('Set-Cookie', clearedSessionCookie(secure))
    return reply.code(200).send({ ok: true })
  })

  // Changes the sign-in password only. The local records vault has its own
  // passphrase, which this API never sees and cannot reset.
  app.post('/api/auth/password/change', route, async (request, reply) => {
    const session = await currentSession(request)
    const member = session ? await store.findMemberById(session.memberId) : null
    if (!session || !member) return fail(reply, 401, text.signIn)
    const body = fields(request)
    const key = rateBucketKey('password-change', member.id, options.lookupKey)
    // Counted before the check, as on sign-in.
    if (await store.rateHit(key, RATE_WINDOW_MS, new Date(now())) > PASSWORD_CHANGE_LIMIT) return fail(reply, 429, text.wait)
    const current = typeof body.currentPassword === 'string' && body.currentPassword.length >= 1 && body.currentPassword.length <= 200 ? body.currentPassword : null
    if (current === null || !await verifyPassword(current, member.passwordHash)) return fail(reply, 400, text.currentPassword)
    if (!isAcceptablePassword(body.newPassword)) return fail(reply, 400, text.password)
    if (!await store.changePassword(member.id, member.passwordHash, await hashPassword(body.newPassword, cost), session.id)) return fail(reply, 400, text.form)
    await store.rateClear(key)
    return reply.code(200).send({ ok: true })
  })

  // Always the same answer after the same minimum time, whether or not the
  // address belongs to a member, so the form cannot be used to find members.
  app.post('/api/auth/password/forgot', { ...route, preHandler: human }, async (request, reply) => {
    const started = performance.now()
    const accepted = async () => {
      const wait = minimumResetRequestMs - (performance.now() - started)
      if (wait > 0) await new Promise((resolve) => { setTimeout(resolve, wait) })
      return reply.code(202).send({ ok: true })
    }
    if (await addressLimited(request, 'forgot', FORGOT_ADDRESS_LIMIT)) return fail(reply, 429, text.wait)
    const email = normalizeEmail(fields(request).email)
    if (!email) return accepted()
    const emailDigest = memberEmailDigest(email, options.lookupKey)
    const requests = await store.rateHit(rateBucketKey('forgot-email', emailDigest, options.lookupKey), FORGOT_EMAIL_WINDOW_MS, new Date(now()))
    if (requests > FORGOT_EMAIL_LIMIT) return accepted()
    const member = await store.findMemberByEmailDigest(emailDigest)
    if (member && member.status === 'active' && options.mail) {
      const id = randomUUID()
      const token = newToken()
      await store.createPasswordReset({ id, memberId: member.id, tokenHash: tokenHash(token), expiresAt: new Date(now() + PASSWORD_RESET_TTL_MS) }, new Date(now()))
      send(options.mail.sender(passwordResetEmail(options.mail.config, email, token), `transproxy-password-reset-v1/${id}`))
    }
    return accepted()
  })

  // Resets the sign-in password only. It cannot recover anything protected by
  // a separate passphrase that this API never sees.
  app.post('/api/auth/password/reset', route, async (request, reply) => {
    const failures = rateBucketKey('address:reset', request.ip, options.lookupKey)
    if (await store.rateCount(failures, new Date(now())) >= RESET_FAILURE_LIMIT) return fail(reply, 429, text.wait)
    const body = fields(request)
    if (!isAcceptablePassword(body.newPassword)) return fail(reply, 400, text.password)
    const refuse = async () => {
      await store.rateHit(failures, RATE_WINDOW_MS, new Date(now()))
      return fail(reply, 400, text.resetLink)
    }
    if (!isTokenShaped(body.token)) return refuse()
    const hash = tokenHash(body.token)
    if (!await store.hasPasswordReset(hash, new Date(now()))) return refuse()
    const reset = await store.resetPassword(hash, await hashPassword(body.newPassword, cost), new Date(now()))
    if (!reset) return refuse()
    await store.rateClear(rateBucketKey('login-email', reset.emailDigest, options.lookupKey))
    await store.rateClear(rateBucketKey('password-change', reset.memberId, options.lookupKey))
    reply.header('Set-Cookie', clearedSessionCookie(secure))
    return reply.code(200).send({ ok: true })
  })
}
