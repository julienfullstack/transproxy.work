import { useState } from 'react'
import type { FormEvent } from 'react'
import type { BrowserVault } from './browserVault'
import type { Work } from './RecordsPage'
import { AGREEMENT_STATUSES, RECORD_KINDS, writeRecord } from './format'
import type { RecordMeta } from './format'
import { deleteRecord, saveRecord } from './records'
import type { OpenRecord } from './records'
import { addAttachment, detectType, inspectPhoto, readAttachment, readPickedFile } from './attachments'
import type { MetadataChoice, PhotoMetadata } from './attachments'
import { useDownloads } from './downloads'

type Picked = { id: string; name: string; bytes: Uint8Array; details: PhotoMetadata; pdf: boolean; choice: MetadataChoice | '' }
export function RecordEditor({ record, vault, run, busy, close }: { record: OpenRecord | null; vault: BrowserVault; run: Work; busy: boolean; close: () => void }) {
  const [picked, setPicked] = useState<Picked[]>([])
  const [links, setLinks] = useState<string[]>(record?.meta.attachments ?? [])
  const [deleting, setDeleting] = useState(false)
  const download = useDownloads()
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    if (!form.reportValidity()) return
    const data = new FormData(form)
    const metadata: RecordMeta = { ...(record?.meta ?? {}), title: String(data.get('title')), kind: String(data.get('kind')) as RecordMeta['kind'], event_date: String(data.get('eventDate') ?? ''), agreement_status: String(data.get('agreementStatus')) as RecordMeta['agreement_status'] }
    const body = String(data.get('body') ?? '')
    void run(async check => {
      await vault.update(async files => {
        const attachments = [...links]
        for (const file of picked) attachments.push(addAttachment(files, file.bytes, file.choice as MetadataChoice))
        await saveRecord(files, writeRecord({ ...metadata, attachments }, body), record?.id, record?.revision)
      })
      check(); close()
    })
  }
  return <div className="record-editor">
    <form className="waitlist-form member-form records-form" onSubmit={save} aria-label="Record editor">
      <fieldset disabled={busy}>
        <h2>{record ? 'Edit record' : 'New record'}</h2>
        <div className="field"><label htmlFor="record-title">Title</label><input id="record-title" name="title" type="text" required maxLength={200} defaultValue={record?.meta.title ?? ''} /></div>
        <div className="records-fields"><div className="field"><label htmlFor="record-kind">Kind</label><select id="record-kind" name="kind" defaultValue={record?.meta.kind ?? 'expectation'}>{RECORD_KINDS.map(kind => <option key={kind} value={kind}>{kind}</option>)}</select></div><div className="field"><label htmlFor="record-date">Event date (self-reported)</label><input id="record-date" name="eventDate" type="date" defaultValue={typeof record?.meta.event_date === 'string' ? record.meta.event_date : ''} /></div></div>
        <div className="field"><label htmlFor="record-status">Agreement status</label><select id="record-status" name="agreementStatus" defaultValue={record?.meta.agreement_status ?? 'my-account'}>{AGREEMENT_STATUSES.map(status => <option key={status} value={status}>{status}</option>)}</select></div>
        <div className="field"><label htmlFor="record-body">Record text (Markdown)</label><textarea id="record-body" name="body" rows={12} defaultValue={record?.body ?? ''} /></div>
        <h3>Attachments</h3>
        {links.length > 0 && <ul className="records-file-list">{links.map(path => <li key={path}><span>{path}</span><button type="button" disabled={busy} onClick={() => void run(async check => { const blob = readAttachment(vault.read(), path); check(); download(blob, path.split('/').pop()!) })}>Download attachment</button><button type="button" onClick={() => setLinks(links.filter(link => link !== path))}>Remove from record</button></li>)}</ul>}
        <div className="field"><label htmlFor="record-attachments">Add photos or PDFs</label><input id="record-attachments" type="file" multiple accept="image/jpeg,image/png,image/webp,application/pdf" onChange={event => {
          const chosen = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ''
          void run(async check => {
            const next: Picked[] = []
            for (const file of chosen) { const bytes = await readPickedFile(file); check(); next.push({ id: crypto.randomUUID(), name: file.name, bytes, details: inspectPhoto(bytes), pdf: detectType(bytes) === 'pdf', choice: '' }) }
            check(); setPicked(previous => [...previous, ...next])
          })
        }} /></div>
        {picked.map(file => <div className="record-picked" key={file.id}><strong>{file.name}</strong>{file.details.location && <p role="status">Location metadata detected.</p>}<label htmlFor={`metadata-${file.id}`}>{file.pdf ? 'PDF details' : 'Photo details'}</label><select id={`metadata-${file.id}`} required value={file.choice} onChange={event => setPicked(picked.map(item => item.id === file.id ? { ...item, choice: event.target.value as MetadataChoice } : item))}><option value="">Choose for this file</option>{!file.pdf && <option value="remove">Remove photo details</option>}<option value="keep">{file.pdf ? 'Keep PDF unchanged' : 'Keep original details'}</option></select><button type="button" onClick={() => setPicked(picked.filter(item => item.id !== file.id))}>Remove attachment</button></div>)}
        <p>Photo details may include location. PDFs and imported files can retain identifying metadata. Downloads contain the stored bytes.</p>
        <button type="submit" className="submit-button" disabled={busy}><span>{busy ? 'Please wait…' : 'Save record'}</span></button>
        <div className="member-actions"><button type="button" className="glass-link" onClick={close}>Discard changes</button>{record && <button type="button" className="glass-link" onClick={() => setDeleting(true)}>Delete record</button>}</div>
      </fieldset>
    </form>
    {deleting && record && <div className="record-confirm" role="group" aria-label="Confirm record deletion"><p>Delete this record, its history and attachments not used by other records? Downloaded copies remain.</p><button disabled={busy} onClick={() => void run(async check => { await vault.update(files => deleteRecord(files, record.id, record.revision)); check(); close() })}>Confirm delete record</button><button disabled={busy} onClick={() => setDeleting(false)}>Cancel deletion</button></div>}
    {!!record?.history.length && <details><summary>Saved versions ({record.history.length})</summary>{record.history.map(version => <details key={version.path}><summary>{version.saved ?? 'Previous version'}</summary><pre className="record-history">{version.text}</pre></details>)}</details>}
  </div>
}
