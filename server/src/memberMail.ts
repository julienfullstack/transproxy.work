import type { MailConfig, MailSender, WelcomeEmail } from './mail.js'

// Login mail: the invitation and the password-reset link. Both links carry
// their token after the "#", so it is never sent to the server in a page
// request, never logged by the web server and never passed on as a referrer.

export const INVITATION_SUBJECT = 'Your TransProxy invitation'
export const INVITATION_TEXT = [
  'You’re invited to join TransProxy.',
  'This invitation is for this email address only. It can be used once, within seven days.',
  'You must be 18 or older to join.',
] as const
export const INVITATION_ACTION = 'Accept your invitation'
export const INVITATION_IGNORE = 'If you did not ask to join TransProxy, ignore this email.'

export const RESET_SUBJECT = 'Reset your TransProxy password'
export const RESET_TEXT = [
  'Use this link to set a new TransProxy password. It works once and expires in one hour.',
  'Setting a new password signs you out everywhere.',
] as const
export const RESET_ACTION = 'Set a new password'
export const RESET_IGNORE = 'If you did not ask for this, ignore this email. Your password stays the same.'

const COMPANY = ['cruush technologies LLC (Technosovereign)', '41 State Street, Suite 112, Albany, NY 12207'] as const
export type MemberMail = { config: MailConfig; sender: MailSender }

export const invitationLink = (siteUrl: string, token: string) => `${siteUrl}/#/accept-invitation/${token}`
export const passwordResetLink = (siteUrl: string, token: string) => `${siteUrl}/#/reset-password/${token}`

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

type Message = { subject: string; paragraphs: readonly string[]; action: string; link: string; ignore: string; unsubscribeUrl?: string }

// Same table layout, colors and footer as the waiting-list welcome email.
function compose(config: MailConfig, email: string, message: Message): WelcomeEmail {
  const body = message.paragraphs.map((paragraph) => `<p style="margin:0 0 20px;color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;">${escapeHtml(paragraph)}</p>`).join('')
  const leave = message.unsubscribeUrl
    ? `<p style="margin:0 0 16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;"><a href="${escapeHtml(message.unsubscribeUrl)}" style="color:#00e5ff;text-decoration:underline;">Leave the TransProxy waiting list</a></p>` : ''
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body bgcolor="#080d19" style="margin:0;padding:0;background-color:#080d19;color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#080d19" style="width:100%;background-color:#080d19;margin:0;padding:0;"><tr><td align="center" style="padding:40px 16px;">
<!--[if mso]><table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#161e2d" style="width:100%;max-width:560px;background-color:#161e2d;background-image:linear-gradient(135deg,#1a2433 0%,#161e2d 52%,#2e2335 100%);border:1px solid #00e5ff;border-right-color:#ff3fc8;border-bottom-color:#ff3fc8;border-radius:8px;box-shadow:0 0 24px #00e5ff20,0 0 36px #ff3fc81a;border-spacing:0;">
<tr><td style="padding:16px 24px;border-bottom:1px solid #00e5ff55;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:18px;font-weight:700;letter-spacing:2px;">TransProxy</td><td align="right" width="48" style="color:#00e5ff;font-size:15px;line-height:18px;letter-spacing:4px;"><span aria-hidden="true">&#9632;<span style="color:#ff3fc8;">&#9632;</span></span></td></tr></table>
</td></tr>
<tr><td style="padding:28px 24px 8px;">
<h1 style="margin:0 0 26px;color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;font-size:30px;line-height:1.15;font-weight:700;letter-spacing:-0.6px;">${escapeHtml(message.subject)}</h1>
${body}
<p style="margin:0 0 28px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;"><a href="${escapeHtml(message.link)}" style="display:inline-block;background-color:#00e5ff;color:#080d19;font-weight:700;text-decoration:none;padding:14px 20px;">${escapeHtml(message.action)}</a></p>
<p style="margin:0 0 20px;color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;">${escapeHtml(message.ignore)}</p>
</td></tr>
<tr><td bgcolor="#0f1724" style="padding:20px 24px;background-color:#0f1724;border-top:1px solid #ff3fc844;">
${leave}<p style="margin:0;color:#f7f7fc;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;">${COMPANY.map(escapeHtml).join('<br>')}</p>
</td></tr></table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`
  const text = [
    ...message.paragraphs, `${message.action}: ${message.link}`, message.ignore,
    ...(message.unsubscribeUrl ? [`Leave the TransProxy waiting list: ${message.unsubscribeUrl}`] : []),
    COMPANY.join('\n'),
  ].join('\n\n')
  const headers: Record<string, string> = message.unsubscribeUrl
    ? { 'List-Unsubscribe': `<${message.unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}
  return { from: config.from, to: [email], subject: message.subject, text, html, headers }
}

export function invitationEmail(config: MailConfig, email: string, token: string, unsubscribeUrl?: string): WelcomeEmail {
  return compose(config, email, {
    subject: INVITATION_SUBJECT, paragraphs: INVITATION_TEXT, action: INVITATION_ACTION,
    link: invitationLink(config.siteUrl, token), ignore: INVITATION_IGNORE, unsubscribeUrl,
  })
}

export function passwordResetEmail(config: MailConfig, email: string, token: string): WelcomeEmail {
  return compose(config, email, {
    subject: RESET_SUBJECT, paragraphs: RESET_TEXT, action: RESET_ACTION,
    link: passwordResetLink(config.siteUrl, token), ignore: RESET_IGNORE,
  })
}
