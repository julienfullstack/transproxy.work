import { useState } from 'react'
import type { FormEvent } from 'react'
import type { BrowserVault } from './browserVault'
import type { Work } from './RecordsPage'
import { LIMIT, VaultError, decryptVault, pack, unpack } from './format'
import type { VaultFiles } from './format'
import { importFiles, listRecords, selection } from './records'
import { useDownloads } from './downloads'

export function RecordTransfers({ vault, run, busy, close }: { vault: BrowserVault; run: Work; busy: boolean; close: () => void }) {
  const [chosen, setChosen] = useState<string[]>([])
  const [preview, setPreview] = useState<{ kind: 'import' | 'export'; files: VaultFiles } | null>(null)
  const [message, setMessage] = useState('')
  const download = useDownloads()
  const records = listRecords(vault.read(false))
  function inspectImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    if (!form.reportValidity()) return
    const data = new FormData(form), file = data.get('archive'), passphrase = String(data.get('importPassphrase') ?? '')
    const encrypted = data.get('format') === 'encrypted'
    form.reset(); setPreview(null); setMessage('')
    void run(async check => {
      if (!(file instanceof File) || !file.size) throw new VaultError('Choose an archive first.')
      if (file.size > LIMIT * 1.5) throw new VaultError('Archive is too large.')
      const bytes = new Uint8Array(await file.arrayBuffer()); check()
      const files = encrypted ? (await decryptVault(bytes, passphrase)).files : unpack(bytes)
      check()
      // Validate conflicts/combined limits against a copy before any commit.
      importFiles(vault.read(), files)
      setPreview({ kind: 'import', files })
    })
  }
  return <div className="record-transfers">
    <h2>Backup &amp; import/export</h2>
    <div className="member-actions"><button className="glass-link" disabled={busy} onClick={close}>Back to records</button><button className="glass-link" disabled={busy} onClick={() => void run(async check => { const bytes = await vault.exportBackup(); check(); download(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }), 'transproxy-backup.tpvault') })}>Download encrypted backup</button></div>
    <p>Encrypted backups need the vault passphrase. Restore into an empty member vault; importing into an existing vault never overwrites conflicting files.</p>
    <form className="waitlist-form member-form records-form" onSubmit={inspectImport} aria-label="Import records">
      <fieldset disabled={busy}>
        <h3>Import records</h3>
        <div className="field"><label htmlFor="archive-format">Archive format</label><select id="archive-format" name="format"><option value="encrypted">Encrypted .tpvault backup</option><option value="readable">Readable ZIP</option></select></div>
        <div className="field"><label htmlFor="archive-file">Archive file</label><input id="archive-file" name="archive" type="file" accept=".tpvault,.zip,application/zip,application/json" required /></div>
        <div className="field"><label htmlFor="archive-passphrase">Backup passphrase (encrypted archives only)</label><input id="archive-passphrase" name="importPassphrase" type="password" autoComplete="off" maxLength={1024} /></div>
        <button type="submit" className="submit-button"><span>Preview import</span></button>
      </fieldset>
    </form>
    <h3>Readable export</h3>
    <p>Readable ZIPs are not encrypted. They include the selected records and their stored attachments, without saved history. Downloaded copies cannot be revoked.</p>
    <fieldset className="record-selection" disabled={busy}>{records.map(record => <label key={record.path}><input type="checkbox" checked={chosen.includes(record.path)} onChange={event => setChosen(event.target.checked ? [...chosen, record.path] : chosen.filter(path => path !== record.path))} />{record.title}</label>)}</fieldset>
    <button className="glass-link" disabled={busy || !chosen.length} onClick={() => void run(async check => { const files = selection(vault.read(), chosen); check(); setPreview({ kind: 'export', files }); setMessage('') })}>Preview readable export</button>
    {preview && <section className="record-preview" aria-label={preview.kind === 'export' ? 'Readable export preview' : 'Import preview'}>
      <h3>{preview.kind === 'export' ? 'Readable export preview' : 'Import preview'}</h3>
      <ul>{listRecords(preview.files).map(record => <li key={record.path}>{record.title}</li>)}</ul>
      <details open><summary>Exact files ({Object.keys(preview.files).length})</summary><ul className="records-file-list">{Object.entries(preview.files).map(([path, bytes]) => <li key={path}>{path} · {bytes.length} bytes</li>)}</ul></details>
      {preview.kind === 'export' ? <button className="glass-link" disabled={busy} onClick={() => void run(async check => { const bytes = pack(preview.files); check(); download(new Blob([bytes as BlobPart], { type: 'application/zip' }), 'transproxy-selected-records.zip'); setPreview(null) })}>Download unencrypted ZIP</button>
        : <button className="glass-link" disabled={busy} onClick={() => void run(async check => { const count = await vault.update(files => importFiles(files, preview.files)); check(); setPreview(null); setMessage(`Imported ${count} files.`) })}>Confirm import</button>}
      <button disabled={busy} onClick={() => setPreview(null)}>Cancel preview</button>
    </section>}
    <p role="status">{message}</p>
  </div>
}
