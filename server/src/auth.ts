import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

// Member login primitives: scrypt password hashes, random session tokens kept
// only as SHA-256 hashes, and an HttpOnly SameSite=Lax cookie with a fixed
// lifetime.

const SESSION_COOKIE_BASE = 'transproxy_session'
export const SESSION_TTL_MS = 30 * 86_400_000
export const INVITATION_TTL_MS = 7 * 86_400_000
export const DEFAULT_PASSWORD_COST = 131_072
export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_MAX_LENGTH = 200

const KEY_LENGTH = 64
const SALT_LENGTH = 16
const BLOCK_SIZE = 8
const PARALLELIZATION = 1
const MAX_MEMORY = 160 * 1024 * 1024
const storedHash = /^scrypt\$N=(\d{1,7}),r=(\d{1,2}),p=(\d)\$([0-9a-f]{32})\$([0-9a-f]{128})$/
const tokenShape = /^[A-Za-z0-9_-]{43}$/

function derive(password: string, salt: Buffer, cost: number, blockSize: number, parallelization: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // NFKC so the same typed password matches across keyboards and devices.
    scrypt(password.normalize('NFKC'), salt, KEY_LENGTH, { N: cost, r: blockSize, p: parallelization, maxmem: MAX_MEMORY },
      (error, key) => { if (error) reject(error); else resolve(key) })
  })
}

function validCost(cost: number): boolean {
  return Number.isInteger(cost) && cost >= 1024 && cost <= DEFAULT_PASSWORD_COST && (cost & (cost - 1)) === 0
}

export function isAcceptablePassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= PASSWORD_MIN_LENGTH && value.length <= PASSWORD_MAX_LENGTH
}

export async function hashPassword(password: string, cost = DEFAULT_PASSWORD_COST): Promise<string> {
  if (!validCost(cost)) throw new Error('Invalid password cost')
  const salt = randomBytes(SALT_LENGTH)
  const key = await derive(password, salt, cost, BLOCK_SIZE, PARALLELIZATION)
  return `scrypt$N=${cost},r=${BLOCK_SIZE},p=${PARALLELIZATION}$${salt.toString('hex')}$${key.toString('hex')}`
}

/** False for a wrong password and for any stored value this code did not write. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = storedHash.exec(stored)
  if (!match) return false
  const cost = Number(match[1])
  const blockSize = Number(match[2])
  const parallelization = Number(match[3])
  if (!validCost(cost) || blockSize !== BLOCK_SIZE || parallelization !== PARALLELIZATION) return false
  const expected = Buffer.from(match[5]!, 'hex')
  const actual = await derive(password, Buffer.from(match[4]!, 'hex'), cost, blockSize, parallelization)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** The cost a stored hash was made with, so weaker hashes can be upgraded on sign-in. */
export function passwordCost(stored: string): number | null {
  const match = storedHash.exec(stored)
  return match ? Number(match[1]) : null
}

export function newToken(): string {
  return randomBytes(32).toString('base64url')
}

export function isTokenShaped(value: unknown): value is string {
  return typeof value === 'string' && tokenShape.test(value)
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/**
 * Browsers accept a `__Host-` cookie only when it is Secure, has no Domain and
 * is set over HTTPS by this exact host, so another host under the same domain
 * cannot plant a session. Plain HTTP on a developer's own machine cannot use
 * the prefix.
 */
export function sessionCookieName(secure: boolean): string {
  return secure ? `__Host-${SESSION_COOKIE_BASE}` : SESSION_COOKIE_BASE
}

/** True only for plain-HTTP origins on this machine, the one place cookies go without Secure. */
export function isLoopbackHttpOrigin(origin: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(origin)
}

export function sessionCookie(token: string, expiresAt: number, now: number, secure: boolean): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - now) / 1000))
  return `${sessionCookieName(secure)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Expires=${new Date(expiresAt).toUTCString()}${secure ? '; Secure' : ''}`
}

export function clearedSessionCookie(secure: boolean): string {
  return `${sessionCookieName(secure)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure ? '; Secure' : ''}`
}

/** The session token from a Cookie header, or null when absent or malformed. */
export function readSessionToken(header: string | undefined, secure: boolean): string | null {
  if (!header || header.length > 4096) return null
  const name = sessionCookieName(secure)
  let found: string | null = null
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue
    // Two cookies with this name mean something other than this API set one.
    if (found !== null) return null
    found = part.slice(separator + 1).trim()
  }
  return isTokenShaped(found) ? found : null
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  if (email.length < 3 || email.length > 254) return null
  return /^[^\s@\x00-\x1f\x7f]+@[^\s@\x00-\x1f\x7f]+\.[^\s@\x00-\x1f\x7f]+$/.test(email) ? email : null
}

const emailAad = (id: string) => Buffer.from(`transproxy:member:email:v1:${id}`, 'utf8')

/** Separate context from the waiting list, so a digest cannot be matched across tables. */
export function memberEmailDigest(email: string, lookupKey: Buffer): string {
  return createHmac('sha256', lookupKey).update(`transproxy:member:email-lookup:v1:${email}`, 'utf8').digest('hex')
}

export function encryptMemberEmail(email: string, id: string, key: Buffer): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(emailAad(id))
  const ciphertext = Buffer.concat([cipher.update(email, 'utf8'), cipher.final()])
  return ['v1', nonce.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
}

export function decryptMemberEmail(envelope: string, id: string, key: Buffer): string {
  const [version, nonce, ciphertext, tag, extra] = envelope.split('.')
  if (version !== 'v1' || !nonce || !ciphertext || !tag || extra !== undefined) throw new Error('Invalid encrypted email envelope')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'))
  decipher.setAAD(emailAad(id))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
}

/** Attempt counters are keyed by a digest, so no network address or email is stored in the clear. */
export function rateBucketKey(kind: string, value: string, lookupKey: Buffer): string {
  return createHmac('sha256', lookupKey).update(`transproxy:member:rate:v1:${kind}:${value}`, 'utf8').digest('hex')
}
