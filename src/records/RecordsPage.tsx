import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { BioFrame } from '../components/BioFrame'
import { useMember } from '../member/context'
import { BrowserVault, requestPersistentStorage } from './browserVault'
import { LIMIT, VaultError } from './format'
import { listRecords, openRecord } from './records'
import type { OpenRecord } from './records'
import { RecordEditor } from './RecordEditor'
import { RecordTransfers } from './RecordTransfers'
import './records.css'

export type Work = (action: (check: () => void) => Promise<void>) => Promise<void>
export function memberVaultName(memberId: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(memberId)) throw new VaultError('Could not identify the member vault.')
  return memberId
}

export default function RecordsPage() {
  const { member, checking, unavailable, session } = useMember()
  if (checking) return <section className="member-panel glass-panel bio-pane"><BioFrame compact /><p role="status">Checking session…</p></section>
  if (!member) return <section className="member-panel glass-panel bio-pane"><BioFrame compact /><p role="status">{unavailable ? 'Could not confirm your session. Please try again.' : 'Sign in to open local records.'}</p>{unavailable && <button className="glass-link" onClick={() => void session.refresh()}>Retry</button>}<div className="member-actions"><a href="#/sign-in">Sign in</a></div></section>
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(member.id)) return <p role="alert">Could not identify the member vault.</p>
  return <Workspace key={member.id} memberId={member.id} />
}

function Workspace({ memberId }: { memberId: string }) {
  const { session } = useMember()
  const [vault] = useState(() => new BrowserVault(memberVaultName(memberId)))
  const [exists, setExists] = useState<boolean | null>(null)
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)
  const [editor, setEditor] = useState<OpenRecord | 'new' | null>(null)
  const [transfers, setTransfers] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)
  const generation = useRef(0)
  const mounted = useRef(true)
  const running = useRef(false)

  useEffect(() => {
    mounted.current = true
    const clear = () => {
      ++generation.current
      if (!mounted.current) return
      setOpened(false); setEditor(null); setTransfers(false); setMessage(''); setError(false)
      setVersion(v => v + 1)
    }
    vault.onLock = clear
    const unregister = session.registerVaultLock(() => vault.lock())
    void vault.summary().then(summary => { if (mounted.current) setExists(summary.exists) }).catch(() => {
      if (mounted.current) { setError(true); setMessage('Browser storage is unavailable. Nothing was changed.') }
    })
    return () => { mounted.current = false; ++generation.current; vault.onLock = undefined; unregister() }
  }, [session, vault])

  const run: Work = async action => {
    if (running.current) return
    const current = generation.current
    const check = () => {
      if (!mounted.current || generation.current !== current || session.snapshot().member?.id !== memberId) throw new VaultError('The vault was locked. Reopen it to continue.')
    }
    running.current = true; setBusy(true); setError(false); setMessage('')
    try {
      check(); await action(check); check()
      setOpened(vault.unlocked); setVersion(v => v + 1)
      const summary = await vault.summary(); check(); setExists(summary.exists)
    } catch (failure) {
      if (mounted.current && current === generation.current) {
        setError(true)
        setMessage(failure instanceof VaultError ? failure.message : 'Could not complete the local operation. Nothing was uploaded.')
      }
    } finally { running.current = false; if (mounted.current) setBusy(false) }
  }

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    if (!form.reportValidity()) return
    const fields = new FormData(form)
    const passphrase = String(fields.get('vaultPassphrase') ?? '')
    const restore = fields.get('backup')
    const mode = exists ? 'existing' : 'create'
    if (!exists && !(restore instanceof File && restore.size) && passphrase !== fields.get('confirmPassphrase')) {
      setError(true); setMessage('Passphrases do not match.'); return
    }
    form.reset()
    void run(async check => {
      await session.refresh(); check()
      if (restore instanceof File && restore.size) {
        if (restore.size > LIMIT * 1.5) throw new VaultError('Vault is too large.')
        const bytes = new Uint8Array(await restore.arrayBuffer()); check()
        await vault.restoreBackup(bytes, passphrase, true)
      } else { await vault.unlock(passphrase, true, mode) }
      check()
    })
  }

  const records = opened ? listRecords(vault.read(false)) : []
  return <section className="records-panel glass-panel bio-pane" onInput={() => { if (vault.unlocked) vault.activity() }} onPointerDown={() => { if (vault.unlocked) vault.activity() }} onKeyDown={() => { if (vault.unlocked) vault.activity() }}><BioFrame compact />
    <div className="member-actions"><a href="#/account">Account</a>{opened && <button type="button" className="glass-link" onClick={() => vault.lock()}>Lock vault</button>}</div>
    {!opened ? <>
      <p>Records stay encrypted in this browser. Clearing site data can remove the only copy. Keep an encrypted backup and your separate vault passphrase.</p>
      <p>Account password reset cannot recover the vault passphrase.</p>
      {exists === null ? <p role="status">{error ? 'Could not read browser storage.' : 'Checking browser storage…'}</p> : <form key={version} className="waitlist-form member-form records-form" onSubmit={unlock} aria-label={exists ? 'Unlock local vault' : 'Create or restore local vault'}>
        <fieldset disabled={busy}>
          <h2>{exists ? 'Unlock local vault' : 'Create or restore local vault'}</h2>
          <div className="field"><label htmlFor="vault-passphrase">Vault passphrase</label><input id="vault-passphrase" name="vaultPassphrase" type="password" autoComplete="off" minLength={12} maxLength={1024} required /></div>
          {!exists && <><div className="field"><label htmlFor="vault-confirm">Confirm passphrase (new vault)</label><input id="vault-confirm" name="confirmPassphrase" type="password" autoComplete="off" maxLength={1024} /></div><div className="field"><label htmlFor="vault-backup">Encrypted backup to restore (optional)</label><input id="vault-backup" name="backup" type="file" accept=".tpvault,application/json" /></div><label className="check"><input type="checkbox" required /><span>I understand that I need my vault passphrase and an independent encrypted backup to recover these records.</span></label></>}
          <button className="submit-button" disabled={busy}><span>{busy ? 'Please wait…' : exists ? 'Unlock vault' : 'Create or restore vault'}</span></button>
        </fieldset>
      </form>}
    </> : <>
      <p className="records-local-status">Local vault · Locks after 15 minutes without vault activity. Locking clears unsaved edits.</p>
      {editor !== null ? <RecordEditor key={editor === 'new' ? 'new' : editor.revision} record={editor === 'new' ? null : editor} vault={vault} run={run} busy={busy} close={() => setEditor(null)} />
        : transfers ? <RecordTransfers vault={vault} run={run} busy={busy} close={() => setTransfers(false)} />
        : <>
          <div className="member-actions"><button className="glass-link" disabled={busy} onClick={() => setEditor('new')}>New record</button><button className="glass-link" disabled={busy} onClick={() => setTransfers(true)}>Backup &amp; import/export</button><button className="glass-link" disabled={busy} onClick={() => void run(async check => { const persisted = await requestPersistentStorage(); check(); setMessage(persisted ? 'Browser persistence granted. Keep an independent backup.' : 'Browser persistence was not granted. Keep an independent backup.') })}>Request persistent storage</button></div>
          <h2>Records</h2>
          {records.length ? <ul className="records-list">{records.map(record => <li key={record.id}><button className="record-open" disabled={busy} onClick={() => void run(async check => { const recordToOpen = await openRecord(vault.read(), record.id); check(); setEditor(recordToOpen) })}>{record.title}</button><span>{record.kind}{record.event_date ? ` · ${String(record.event_date)}` : ''}</span></li>)}</ul> : <p>No records saved.</p>}
        </>}
    </>}
    <p className={`form-result ${error ? 'error' : ''}`} role={error ? 'alert' : 'status'}>{message}</p>
  </section>
}
