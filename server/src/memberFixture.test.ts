import { randomBytes } from 'node:crypto'
import { createApp, type WaitlistStore } from './app.js'
import type { MailConfig, WelcomeEmail } from './mail.js'
import {
  createInvitation, type MemberRow, type MemberStore, type NewInvitation, type NewPasswordReset, type NewSession,
} from './members.js'

export const origin = 'https://transproxy.org'
export const encryptionKey = randomBytes(32)
export const lookupKey = randomBytes(32)
export const email = 'member@example.invalid'
export const password = 'correct horse battery'
export const cost = 1024
export const start = Date.UTC(2026, 10, 18)
export const minute = 60_000
export const day = 86_400_000

export const waitlist: WaitlistStore = { health: async () => {}, insert: async () => {}, removeById: async () => {} }

export const mailConfig: MailConfig = { apiKey: 'test-key-not-real', from: 'TransProxy <updates@example.invalid>', siteUrl: 'https://transproxy.org' }

export function memoryStore() {
  const members = new Map<string, MemberRow & { termsVersion: string }>()
  const invitations: (NewInvitation & { acceptedAt?: Date; revokedAt?: Date })[] = []
  const sessions = new Map<string, NewSession>()
  const buckets = new Map<string, { count: number; reset: number }>()
  const resets = new Map<string, NewPasswordReset>()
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
    async changePassword(id, previous, next, keep) {
      const member = members.get(id)
      if (!member || member.passwordHash !== previous || member.status !== 'active') return false
      member.passwordHash = next
      for (const [key, item] of sessions) if (item.memberId === id && key !== keep) sessions.delete(key)
      for (const [key, item] of resets) if (item.memberId === id) resets.delete(key)
      return true
    },
    async suspendMember(id) {
      const member = members.get(id)
      if (member) member.status = 'suspended'
      for (const [key, item] of sessions) if (item.memberId === id) sessions.delete(key)
      for (const [key, item] of resets) if (item.memberId === id) resets.delete(key)
    },
    async createSession(session, passwordHash) {
      const member = members.get(session.memberId)
      if (!member || member.status !== 'active' || member.passwordHash !== passwordHash) return false
      sessions.set(session.id, session)
      return true
    },
    async findSession(hash, now) {
      const session = [...sessions.values()].find(item => item.tokenHash === hash && item.expiresAt > now)
      const member = session && members.get(session.memberId)
      return session && member ? { id: session.id, memberId: member.id, status: member.status } : null
    },
    async deleteSession(id) { sessions.delete(id) },
    async deleteMemberSessions(memberId, except) { for (const [id, item] of sessions) if (item.memberId === memberId && id !== except) sessions.delete(id) },
    async createPasswordReset(reset) {
      for (const [hash, item] of resets) if (item.memberId === reset.memberId) resets.delete(hash)
      resets.set(reset.tokenHash, reset)
    },
    async hasPasswordReset(hash, now) {
      const reset = resets.get(hash)
      return !!reset && reset.expiresAt > now && members.get(reset.memberId)?.status === 'active'
    },
    async resetPassword(hash, nextHash, now) {
      const reset = resets.get(hash)
      const member = reset && members.get(reset.memberId)
      if (!reset || reset.expiresAt <= now || !member || member.status !== 'active') return null
      member.passwordHash = nextHash
      for (const [id, item] of sessions) if (item.memberId === member.id) sessions.delete(id)
      for (const [key, item] of resets) if (item.memberId === member.id) resets.delete(key)
      return { memberId: member.id, emailDigest: member.emailDigest }
    },
    async rateClear(key) { buckets.delete(key) },
    async rateCount(key, now) { const bucket = buckets.get(key); return bucket && bucket.reset > now.getTime() ? bucket.count : 0 },
    async rateHit(key, windowMs, now) {
      const bucket = buckets.get(key)
      const next = bucket && bucket.reset > now.getTime() ? { count: bucket.count + 1, reset: bucket.reset } : { count: 1, reset: now.getTime() + windowMs }
      buckets.set(key, next)
      return next.count
    },
    async purgeExpired(now) { for (const [id, item] of sessions) if (item.expiresAt <= now) sessions.delete(id) },
  }
  return { store, members, invitations, sessions, resets }
}

export function fixture(store = memoryStore(), overrides: Partial<Parameters<typeof createApp>[0]> = {}) {
  const clock = { time: start }
  const sent: { message: WelcomeEmail; key: string }[] = []
  const mail = { config: mailConfig, sender: async (message: WelcomeEmail, key: string) => { sent.push({ message, key }); return { ok: true as const } } }
  const app = createApp({
    store: waitlist, encryptionKey, lookupKey, allowedOrigins: [origin], clock: () => clock.time,
    memberStore: store.store, memberPasswordCost: cost, memberCaptcha: false, memberMail: mail, memberMinimumResetRequestMs: 0, ...overrides,
  })
  const post = (url: string, body: unknown, cookie?: string, headers: Record<string, string> = {}, remoteAddress?: string) => app.inject({
    method: 'POST', url, payload: JSON.stringify(body), remoteAddress,
    headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
  })
  const me = (cookie?: string) => app.inject({ method: 'GET', url: '/api/auth/me', headers: cookie ? { cookie } : {} })
  const invite = async (address = email) => (await createInvitation(store.store, address, lookupKey, new Date(clock.time)))!.token
  const accept = (token: string, changes: Record<string, unknown> = {}) => post('/api/auth/invitations/accept', {
    token, email, password, dateOfBirth: '1990-03-14', adult: true, termsAccepted: true, ...changes,
  })
  const login = (changes: Record<string, unknown> = {}) => post('/api/auth/login', { email, password, ...changes })
  /** The token after the last "/" of the link in the most recent email. */
  const mailedToken = () => /#\/[a-z-]+\/([A-Za-z0-9_-]{43})\b/.exec(sent.at(-1)?.message.text ?? '')?.[1] ?? ''
  return { app, clock, post, me, invite, accept, login, sent, mailedToken, ...store }
}

export const cookieOf = (response: { headers: Record<string, unknown> }) => String(response.headers['set-cookie'] ?? '').split(';')[0]!

