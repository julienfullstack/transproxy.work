import { Pool } from 'pg'
import { readKey } from './crypto.js'
import { createResendSender, readMailConfig } from './mail.js'
import { inviteMember, type InviteOutcome } from './memberInvites.js'
import { postgresMemberStore } from './members.js'
import { migrate } from './migrate.js'

// Invites one address to create a member account.
//
//   npm run members:invite [-- --outside-waitlist] [-- --show-link]
//
// The address is read through stdin, never a command argument or environment
// variable, so it does not appear in the process list. Type it at the prompt
// rather than piping it from a command that would record it in shell history.
// Nothing this command prints contains the address. The invitation link is a sign-in
// credential: it is printed only on request, and only when mail is not
// configured so there is no other way to deliver it.

// An invitation link opens the accept-invitation screen. Until that screen is
// released the link would open the home page, so no invitation is mailed.
// Set this to true in the change that releases the screen.
const ACCEPT_SCREEN_RELEASED = false
const NO_DELIVERY = 'Mail is not configured. Add --show-link to print the link instead. Nothing was created.'
const MAIL_HELD = 'Invitations are not being mailed yet: the page the link opens is not released. Nothing was created or sent.'

const messages: Record<InviteOutcome, string> = {
  sent: 'Invitation sent.',
  created: 'Invitation created. Mail is not configured, so nothing was sent.',
  'not-on-waitlist': 'That address is not on the waiting list. Nothing was created.',
  unavailable: 'No invitation was created. The address is invalid or already belongs to a member.',
  'send-failed': 'The invitation was created but the email could not be sent. Run the command again to replace it.',
}

async function main() {
  const flags = process.argv.slice(2)
  if (flags.some((flag) => flag !== '--outside-waitlist' && flag !== '--show-link')) throw new Error('Invalid option')
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const lookupKey = readKey(process.env.WAITLIST_LOOKUP_KEY, 'WAITLIST_LOOKUP_KEY')
  const config = readMailConfig(process.env)
  const showLink = flags.includes('--show-link')
  if (showLink && config) throw new Error('Invalid option')
  if (config && !ACCEPT_SCREEN_RELEASED) {
    process.stdout.write(`${MAIL_HELD}\n`)
    process.exitCode = 1
    return
  }
  // Creating an invitation replaces the previous one for that address, so
  // never create one whose link would be thrown away.
  if (!config && !showLink) {
    process.stdout.write(`${NO_DELIVERY}\n`)
    process.exitCode = 1
    return
  }
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk.toString()
    if (Buffer.byteLength(input) > 1024) throw new Error('Invalid input')
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 5000 })
  try {
    await migrate(pool)
    const { outcome, link } = await inviteMember({
      pool, store: postgresMemberStore(pool), lookupKey, email: input,
      mail: config ? { config, sender: createResendSender(config) } : undefined,
      siteUrl: process.env.SITE_URL, outsideWaitlist: flags.includes('--outside-waitlist'),
    })
    process.stdout.write(`${messages[outcome]}\n`)
    if (showLink && link) process.stdout.write(`${link}\n`)
    if (outcome !== 'sent' && outcome !== 'created') process.exitCode = 1
  } finally { await pool.end() }
}

main().catch(() => {
  process.stderr.write('Invitation failed. Check the input, options and private runtime configuration.\n')
  process.exitCode = 1
})
