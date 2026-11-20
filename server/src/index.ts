import { Pool } from 'pg'
import { createApp, postgresStore } from './app.js'
import { readKey } from './crypto.js'
import { migrate } from './migrate.js'
import { createMailWorker, createResendSender, readMailConfig } from './mail.js'
import { createLegalRequestMaintenance, postgresLegalRequestStore } from './legalRequests.js'
import { createMemberMaintenance, postgresMemberStore } from './members.js'

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const origins = (process.env.CORS_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  for (const origin of origins) {
    const parsed = new URL(origin)
    if (parsed.origin !== origin || !['https:', 'http:'].includes(parsed.protocol)) throw new Error('CORS_ORIGINS must contain exact HTTP origins')
  }
  const encryptionKey = readKey(process.env.WAITLIST_ENCRYPTION_KEY, 'WAITLIST_ENCRYPTION_KEY')
  const lookupKey = readKey(process.env.WAITLIST_LOOKUP_KEY, 'WAITLIST_LOOKUP_KEY')
  if (origins.length === 0 || encryptionKey.equals(lookupKey)) throw new Error('Private runtime configuration is incomplete')
  const trustedHops = process.env.TRUST_PROXY_HOPS === undefined ? 0 : Number(process.env.TRUST_PROXY_HOPS)
  if (!Number.isInteger(trustedHops) || trustedHops < 0 || trustedHops > 2) throw new Error('TRUST_PROXY_HOPS must be 0, 1 or 2')
  const mailConfig = readMailConfig(process.env)
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30_000 })
  pool.on('error', () => process.stderr.write('Waiting-list database connection unavailable.\n'))
  await migrate(pool)
  // Member login is off unless switched on, so deploying this code does not
  // open the sign-in routes before they are released.
  const memberStore = process.env.MEMBER_LOGIN_ENABLED === 'true' ? postgresMemberStore(pool) : undefined
  const app = createApp({
    store: postgresStore(pool),
    encryptionKey,
    lookupKey,
    allowedOrigins: origins,
    // Set the exact ingress chain length only when API ports are not public.
    trustProxy: trustedHops || false,
    queueWelcome: !!mailConfig,
    legalRequestStore: postgresLegalRequestStore(pool),
    memberStore,
    memberMail: memberStore && mailConfig ? { config: mailConfig, sender: createResendSender(mailConfig) } : undefined,
  })
  const worker = mailConfig ? createMailWorker({ pool, encryptionKey, lookupKey, config: mailConfig }) : undefined
  const legalMaintenance = createLegalRequestMaintenance(pool)
  const memberMaintenance = memberStore ? createMemberMaintenance(memberStore) : undefined
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    await app.close()
    await worker?.stop()
    await legalMaintenance.stop()
    await memberMaintenance?.stop()
    await pool.end()
  }
  process.on('SIGTERM', () => { void stop().catch(() => { process.exitCode = 1 }) })
  process.on('SIGINT', () => { void stop().catch(() => { process.exitCode = 1 }) })
  const port = Number(process.env.PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is invalid')
  await legalMaintenance.start()
  await memberMaintenance?.start()
  await app.listen({ port, host: '0.0.0.0' })
  worker?.start()
  process.stdout.write('TransProxy waiting-list API is listening.\n')
}

main().catch(() => {
  process.stderr.write('TransProxy waiting-list API could not start. Check its private runtime configuration.\n')
  process.exit(1)
})
