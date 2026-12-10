import { lazy, Suspense, useState } from 'react'
import type { FormEvent } from 'react'
import { BioFrame } from '../components/BioFrame'
import { Captcha } from '../components/Captcha'
import { request } from './session'
import { LOCAL_RECORDS_ENABLED, useMember } from './context'
const RecordsPage = lazy(() => import('../records/RecordsPage'))
import './member.css'

export function memberRoute(path: string) {
  const [name, token, ...extra] = path.split('/')
  if (LOCAL_RECORDS_ENABLED && name === 'local-records' && !token && !extra.length) return { name, token: '', title: 'Local records' }
  if (extra.length || !['sign-in', 'accept-invitation', 'forgot-password', 'reset-password', 'account'].includes(name)) return null
  if (token && !['accept-invitation', 'reset-password'].includes(name)) return null
  return { name, token: token ?? '', title: ({ 'sign-in': 'Sign in', 'accept-invitation': 'Accept invitation', 'forgot-password': 'Forgot password', 'reset-password': 'Reset password', account: 'Account' } as Record<string, string>)[name] }
}

function Password({ name = 'password', label = 'Password', current = false }: { name?: string; label?: string; current?: boolean }) {
  return <div className="field"><label htmlFor={`member-${name}`}>{label}</label><input id={`member-${name}`} name={name} type="password" autoComplete={current ? 'current-password' : 'new-password'} minLength={current ? 1 : 8} maxLength={200} required /></div>
}
function Submit({ busy, children }: { busy: boolean; children: string }) {
  return <button type="submit" className="submit-button" disabled={busy}><BioFrame compact /><span>{busy ? 'Please wait…' : children}</span></button>
}
export function MemberPage({ route }: { route: NonNullable<ReturnType<typeof memberRoute>> }) {
  return route.name === 'local-records' && LOCAL_RECORDS_ENABLED ? <Suspense fallback={<p role="status">Loading local records…</p>}><RecordsPage /></Suspense> : <AuthPage route={route} />
}

function AuthPage({ route }: { route: NonNullable<ReturnType<typeof memberRoute>> }) {
  const { session, member, checking, unavailable } = useMember()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const [finished, setFinished] = useState(false)
  const { name, token } = route
  const invitation = name === 'accept-invitation'
  const reset = name === 'reset-password'
  const forgot = name === 'forgot-password'
  const account = name === 'account'
  const validToken = /^[A-Za-z0-9_-]{43}$/.test(token)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    if (!form.reportValidity()) return
    const data = new FormData(form)
    if (name !== 'sign-in' && !forgot && data.get('password') !== data.get('confirmPassword')) {
      setError(true); setMessage('Passwords do not match.'); return
    }
    setBusy(true); setError(false); setMessage('')
    try {
      if (forgot) {
        await request('password/forgot', { email: data.get('email'), altcha: data.get('altcha') ?? '' })
        setMessage('If this address has an account, a reset link will be emailed.'); setFinished(true)
      } else if (reset) {
        await session.change('password/reset', { token, newPassword: data.get('password') })
        history.replaceState(null, '', '#/reset-password')
        setMessage('Password reset. Sign in with your new password.'); setFinished(true)
      } else if (account) {
        await session.change('password/change', { currentPassword: data.get('currentPassword'), newPassword: data.get('password') })
        setMessage('Password changed. Other sessions have ended.')
      } else {
        await session.change(invitation ? 'invitations/accept' : 'login', {
          email: data.get('email'), password: data.get('password'), altcha: data.get('altcha') ?? '',
          ...(invitation ? { token, dateOfBirth: data.get('dateOfBirth'), adult: data.get('adult') === 'on', termsAccepted: data.get('termsAccepted') === 'on' } : {}),
        })
        history.replaceState(null, '', '#/account')
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      }
      form.reset()
    } catch (failure) {
      setError(true); setMessage(failure instanceof Error ? failure.message : 'Could not complete the request. Please try again.')
    } finally { setBusy(false); form.querySelector('altcha-widget')?.reset() }
  }
  async function signOut(all: boolean) {
    if (busy) return
    setBusy(true); setError(false); setMessage('')
    try { await session.change(all ? 'sessions/revoke-all' : 'logout'); setMessage('Signed out.') }
    catch (failure) { setError(true); setMessage(failure instanceof Error ? failure.message : 'Could not sign out. Please try again.') }
    finally { setBusy(false) }
  }
  const result = <p className={`form-result ${error ? 'error' : ''}`} role={error ? 'alert' : 'status'}>{message}</p>
  const invalid = (invitation || reset) && !validToken && !finished
  return <section className="member-panel glass-panel bio-pane"><BioFrame compact />
    {account && <>
      {checking && <p role="status">Checking session…</p>}
      {!checking && !member && <p role="status">{unavailable ? 'Could not confirm your session. Please try again.' : 'You are signed out.'}</p>}
      {unavailable && <button type="button" className="glass-link" onClick={() => void session.refresh()}>Retry</button>}
      {member && <><p className="member-email">{member.email}</p><div className="member-actions"><button className="glass-link" disabled={busy} onClick={() => void signOut(false)}>Sign out</button><button className="glass-link" disabled={busy} onClick={() => void signOut(true)}>Sign out everywhere</button></div></>}
    </>}
    {invalid && <p role="alert">This link is invalid or incomplete.</p>}
    {!invalid && !finished && (!account || member || busy) && <form className="waitlist-form member-form" onSubmit={submit} aria-label={account ? 'Change password' : route.title}>
      <fieldset disabled={busy}>
        {(invitation || forgot || name === 'sign-in') && <div className="field"><label htmlFor="member-email">Email address</label><input id="member-email" name="email" type="email" autoComplete="username" maxLength={254} required /></div>}
        {account && <Password name="currentPassword" label="Current password" current />}
        {!forgot && <Password current={name === 'sign-in'} label={account || reset ? 'New password' : 'Password'} />}
        {!forgot && name !== 'sign-in' && <Password name="confirmPassword" label="Confirm password" />}
        {invitation && <><div className="field"><label htmlFor="member-dob">Date of birth</label><input id="member-dob" name="dateOfBirth" type="date" autoComplete="bday" required /></div><label className="check"><input name="adult" type="checkbox" required /><span>I am 18 or older.</span></label><label className="check"><input name="termsAccepted" type="checkbox" required /><span>I agree to the <a href="#/terms" target="_blank" rel="noopener noreferrer">Terms</a>.</span></label></>}
        {(invitation || forgot || name === 'sign-in') && <Captcha />}
        <Submit busy={busy}>{account ? 'Change password' : forgot ? 'Send reset link' : reset ? 'Reset password' : invitation ? 'Create account' : 'Sign in'}</Submit>
      </fieldset>
    </form>}
    {result}
    <div className="member-actions">{account && member && LOCAL_RECORDS_ENABLED && <a href="#/local-records">Local records</a>}{name !== 'sign-in' && <a href="#/sign-in">Sign in</a>}{name === 'sign-in' && <a href="#/forgot-password">Forgot password?</a>}{!account && member && <a href="#/account">Account</a>}</div>
  </section>
}
