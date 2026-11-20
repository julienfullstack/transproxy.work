import { randomUUID } from 'node:crypto'
import { createCaptcha } from './captcha.js'
import Fastify from 'fastify'
import type { Pool } from 'pg'
import { emailDigest, encryptEmail } from './crypto.js'
import { isAdultDateOfBirth } from './age.js'
import { unsubscribePage, verifyUnsubscribeToken } from './mail.js'
import { registerLegalRequestRoutes, type LegalRequestStore } from './legalRequests.js'
import { registerMemberRoutes, type MemberStore } from './members.js'
import type { MemberMail } from './memberMail.js'

export const CONSENT_VERSION = 'waitlist-terms-2026-11-11-v1'
const accepted = { ok: true, message: 'Your waiting-list request has been received.' } as const

export type EncryptedEntry = {
  id: string
  emailDigest: string
  encryptedEmail: string
  consentVersion: string
}

export interface WaitlistStore {
  health(): Promise<void>
  insert(entry: EncryptedEntry, queueWelcome?: boolean): Promise<void>
  removeById(id: string): Promise<void>
}

export function postgresStore(pool: Pool): WaitlistStore {
  return {
    async health() { await pool.query('SELECT 1') },
    async insert(entry, queueWelcome = false) {
      await pool.query(
        `INSERT INTO waitlist_entries (id, email_digest, encrypted_email, consent_version, welcome_status, welcome_next_attempt_at, welcome_token_expires_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN 'pending' ELSE 'none' END,
           CASE WHEN $5 THEN now() ELSE NULL END, CASE WHEN $5 THEN now() + interval '365 days' ELSE NULL END)
         ON CONFLICT (email_digest) DO NOTHING`,
        [entry.id, entry.emailDigest, entry.encryptedEmail, entry.consentVersion, queueWelcome],
      )
    },
    async removeById(id) { await pool.query('DELETE FROM waitlist_entries WHERE id = $1', [id]) },
  }
}

type AppOptions = {
  store: WaitlistStore
  encryptionKey: Buffer
  lookupKey: Buffer
  allowedOrigins: string[]
  trustProxy?: number | boolean
  rateLimit?: number
  rateWindowMs?: number
  clock?: () => number
  queueWelcome?: boolean
  legalRequestStore?: LegalRequestStore
  legalRequestRateLimit?: number
  legalRequestRateWindowMs?: number
  /** Member login routes exist only when a store is supplied. */
  memberStore?: MemberStore
  memberPasswordCost?: number
  /** Tests may turn the proof-of-work check off; the running API never does. */
  memberCaptcha?: boolean
  /** Sends password-reset links. Without it no reset mail is sent. */
  memberMail?: MemberMail
  memberMinimumResetRequestMs?: number
}

type SignupBody = { email: string; dateOfBirth: string; adult: boolean; consent: boolean; termsAccepted: boolean; website?: string; altcha?: string }

export function createApp(options: AppOptions) {
  if (options.encryptionKey.length !== 32 || options.lookupKey.length !== 32) throw new Error('Waitlist keys must be 32 bytes')
  if (options.encryptionKey.equals(options.lookupKey)) throw new Error('Waitlist encryption and lookup keys must be different')
  if (options.allowedOrigins.length === 0) throw new Error('At least one allowed origin is required')
  const trustedHops = typeof options.trustProxy === 'number' ? options.trustProxy : undefined

  const app = Fastify({
    logger: false,
    bodyLimit: 2048,
    trustProxy: trustedHops !== undefined ? (_address, hop) => hop < trustedHops : (options.trustProxy === true),
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  })
  const origins = new Set(options.allowedOrigins)
  const captcha = createCaptcha()
  const windows = new Map<string, { count: number; reset: number }>()
  const now = options.clock ?? Date.now
  const limit = options.rateLimit ?? 10
  const duration = options.rateWindowMs ?? 60_000
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 2048 }, (_request, body, done) => {
    const params = new URLSearchParams(body as string)
    const parsed: Record<string, string> = {}
    for (const [key, value] of params) {
      if (Object.hasOwn(parsed, key)) { done(new Error('Invalid form')); return }
      Object.defineProperty(parsed, key, { value, enumerable: true })
    }
    done(null, parsed)
  })

  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    const route = request.url.split('?')[0]
    if (route !== '/api/waitlist' && route !== '/api/waitlist/unsubscribe' && route !== '/api/captcha/challenge') return

    const origin = request.headers.origin
    if (route === '/api/waitlist' && origin && !origins.has(origin)) {
      return reply.code(403).send({ ok: false, message: 'This request is not allowed.' })
    }
    if (origin && origins.has(origin)) {
      reply.header('Access-Control-Allow-Origin', origin)
      reply.header('Vary', 'Origin')
      reply.header('Access-Control-Allow-Methods', 'POST, OPTIONS')
      reply.header('Access-Control-Allow-Headers', 'Content-Type')
    }
    if (request.method === 'OPTIONS') return
    if (request.method !== 'POST' && route !== '/api/captcha/challenge') return
    // Browser signups must carry an approved Origin. JSON-only requests prevent
    // simple cross-origin forms; an Origin is not an anti-bot credential.
    if (route === '/api/waitlist' && !origin) return reply.code(403).send({ ok: false, message: 'This request is not allowed.' })
    if (route === '/api/waitlist' && !/^application\/json(?:\s*;.*)?$/i.test(request.headers['content-type'] ?? '')) {
      return reply.code(415).send({ ok: false, message: 'Send this request as JSON.' })
    }

    const time = now()
    for (const [ip, window] of windows) if (window.reset <= time) windows.delete(ip)
    // Bound memory even under distributed traffic. Existing windows are never
    // evicted to make room for a new address, so churn cannot bypass limits.
    if (!windows.has(request.ip) && windows.size >= 20_000) {
      return reply.code(503).send({ ok: false, message: 'Please try again shortly.' })
    }
    const window = windows.get(request.ip) ?? { count: 0, reset: time + duration }
    window.count += 1
    windows.set(request.ip, window)
    if (window.count > limit) {
      reply.header('Retry-After', Math.max(1, Math.ceil((window.reset - time) / 1000)))
      return reply.code(429).send({ ok: false, message: 'Please wait a minute before trying again.' })
    }
  })

  app.setErrorHandler((error, request, reply) => {
    // Do not return validation values, database details, request bodies or errors
    // to logs. Only fixed text leaves this boundary.
    const failure = error as { statusCode?: number; validation?: { keyword?: string; params?: { missingProperty?: string } }[] }
    if (failure.statusCode === 403) return reply.code(403).send({ ok: false, message: 'Complete verification and try again.' })
    if (failure.statusCode === 413) return reply.code(413).send({ ok: false, message: 'This request is too large.' })
    if (failure.statusCode === 415) return reply.code(415).send({ ok: false, message: 'Send this request as JSON.' })
    if (request.routeOptions.url === '/api/waitlist' && failure.validation?.some((issue) => issue.keyword === 'required' && issue.params?.missingProperty === 'termsAccepted')) {
      return reply.code(400).send({ ok: false, message: 'This page has been updated. Reload it and review the current terms before joining.' })
    }
    if (failure.validation || failure.statusCode === 400) return reply.code(400).send({ ok: false, message: 'Enter a valid email and date of birth, confirm your age and email consent, and accept the terms.' })
    return reply.code(503).send({ ok: false, message: 'The waiting list is temporarily unavailable. Please try again.' })
  })

  app.get('/api/health', async (_request, reply) => {
    try { await options.store.health(); return { ok: true } }
    catch { return reply.code(503).send({ ok: false }) }
  })

  app.get('/api/captcha/challenge', captcha.challengeHandler)
  app.options('/api/waitlist', async (_request, reply) => reply.code(204).send())

  app.post<{ Body: SignupBody }>('/api/waitlist', {
    preHandler: captcha.middleware(),
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        required: ['email', 'dateOfBirth', 'adult', 'consent', 'termsAccepted'],
        properties: {
          email: { type: 'string', minLength: 3, maxLength: 254 },
          dateOfBirth: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', minLength: 10, maxLength: 10 },
          adult: { type: 'boolean', const: true },
          consent: { type: 'boolean', const: true },
          termsAccepted: { type: 'boolean', const: true },
          website: { type: 'string', maxLength: 512 },
          altcha: { type: 'string', maxLength: 8192 },
        },
      },
    },
  }, async (request, reply) => {
    if (request.body.website) return reply.code(200).send(accepted)
    if (!isAdultDateOfBirth(request.body.dateOfBirth, new Date(now()))) {
      return reply.code(400).send({ ok: false, message: 'Enter a valid date of birth. You must be 18 or older to join.' })
    }
    const email = request.body.email.trim().toLowerCase()
    if (!/^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/.test(email)) {
      return reply.code(400).send({ ok: false, message: 'Enter a valid email address.' })
    }
    const id = randomUUID()
    await options.store.insert({
      id,
      emailDigest: emailDigest(email, options.lookupKey),
      encryptedEmail: encryptEmail(email, id, options.encryptionKey),
      consentVersion: CONSENT_VERSION,
    }, options.queueWelcome === true)
    return reply.code(200).send(accepted)
  })

  const unsubscribeHeaders = { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", 'X-Robots-Tag': 'noindex, nofollow' }
  app.get<{ Querystring: { token?: string } }>('/api/waitlist/unsubscribe', async (request, reply) => {
    const token = typeof request.query.token === 'string' ? request.query.token : ''
    const valid = verifyUnsubscribeToken(token, options.lookupKey, now())
    return reply.headers(unsubscribeHeaders).type('text/html; charset=utf-8').code(valid ? 200 : 400)
      .send(unsubscribePage(valid ? token : undefined, valid ? 'confirm' : 'invalid'))
  })
  app.post<{ Querystring: { token?: string }; Body: { confirm?: string; 'List-Unsubscribe'?: string } }>('/api/waitlist/unsubscribe', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { confirm: { type: 'string' }, 'List-Unsubscribe': { type: 'string' } } } },
  }, async (request, reply) => {
    const token = typeof request.query.token === 'string' ? request.query.token : ''
    const id = verifyUnsubscribeToken(token, options.lookupKey, now())
    const oneClick = request.body['List-Unsubscribe'] === 'One-Click'
    // A no-referrer form navigation can omit Origin or serialize it as "null".
    // The signed, expiring capability and explicit button value authorize this
    // one removal; a supplied foreign site Origin does not authorize a form.
    const confirmed = request.body.confirm === 'remove' && (!request.headers.origin || request.headers.origin === 'null' || origins.has(request.headers.origin))
    if (!id || (!oneClick && !confirmed)) {
      return reply.code(400).send({ ok: false, message: 'This link is invalid or expired.' })
    }
    await options.store.removeById(id)
    if (oneClick) return reply.code(200).send({ ok: true })
    return reply.headers(unsubscribeHeaders).type('text/html; charset=utf-8').send(unsubscribePage(undefined, 'removed'))
  })

  registerLegalRequestRoutes(app, {
    store: options.legalRequestStore, encryptionKey: options.encryptionKey, lookupKey: options.lookupKey,
    allowedOrigins: options.allowedOrigins, clock: options.clock,
    rateLimit: options.legalRequestRateLimit, rateWindowMs: options.legalRequestRateWindowMs,
  })
  registerMemberRoutes(app, {
    store: options.memberStore, encryptionKey: options.encryptionKey, lookupKey: options.lookupKey,
    allowedOrigins: options.allowedOrigins, clock: options.clock, passwordCost: options.memberPasswordCost,
    verifyHuman: options.memberCaptcha === false ? undefined : captcha.middleware(),
    mail: options.memberMail, minimumResetRequestMs: options.memberMinimumResetRequestMs,
  })
  return app
}
