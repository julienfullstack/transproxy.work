import type { Pool } from 'pg'
import { normalizeEmail } from './auth.js'
import { emailDigest } from './crypto.js'
import { createUnsubscribeToken } from './mail.js'
import { invitationEmail, invitationLink, type MemberMail } from './memberMail.js'
import { createInvitation, type MemberStore } from './members.js'

export type InviteOutcome = 'sent' | 'created' | 'not-on-waitlist' | 'unavailable' | 'send-failed'
type InviteOptions = {
  pool: Pool
  store: MemberStore
  lookupKey: Buffer
  email: string
  /** Without mail the invitation is created and its link returned to the caller instead. */
  mail?: MemberMail
  siteUrl?: string
  /** Invite an address that never joined the waiting list. */
  outsideWaitlist?: boolean
  now?: Date
}

/**
 * Operator use only; no HTTP route reaches this. By default it invites only
 * addresses that asked to hear about invitations by joining the waiting list.
 * The link is returned only when no mail was sent.
 */
export async function inviteMember(options: InviteOptions): Promise<{ outcome: InviteOutcome; link?: string }> {
  const now = options.now ?? new Date()
  const email = normalizeEmail(options.email)
  if (!email) return { outcome: 'unavailable' }
  const waiting = await options.pool.query<{ id: string }>('SELECT id FROM waitlist_entries WHERE email_digest = $1', [emailDigest(email, options.lookupKey)])
  const entry = waiting.rows[0]
  if (!entry && !options.outsideWaitlist) return { outcome: 'not-on-waitlist' }
  const invitation = await createInvitation(options.store, email, options.lookupKey, now)
  if (!invitation) return { outcome: 'unavailable' }
  if (!options.mail) return { outcome: 'created', link: invitationLink(options.siteUrl ?? 'https://transproxy.org', invitation.token) }
  const { config, sender } = options.mail
  const unsubscribeUrl = entry
    ? `${config.siteUrl}/api/waitlist/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(entry.id, new Date(now.getTime() + 365 * 86_400_000), options.lookupKey))}`
    : undefined
  const result = await sender(invitationEmail(config, email, invitation.token, unsubscribeUrl), `transproxy-invitation-v1/${invitation.id}`)
  return { outcome: result.ok ? 'sent' : 'send-failed' }
}
