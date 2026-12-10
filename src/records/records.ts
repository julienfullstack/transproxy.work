/*
 * Record editing model and readable ZIP import/export. INTERNAL, NOT RELEASED.
 *
 * Pure functions over decrypted vault files, ported from the Codex prototype
 * (server/experimental/local-records/core.mjs and app.mjs) so both produce the
 * same paths: records/<id>.md, previous versions at history/<id>/<sha256>.md.
 * Use them inside BrowserVault.update(), which encrypts and saves the result.
 */
import { VaultError, decryptVault, pack, readRecord, sha256, unpack, validateFiles, writeRecord, type RecordMeta, type VaultFiles } from './format'

const RECORD_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/
const RECORD_PATH = /^records\/([a-zA-Z0-9][a-zA-Z0-9_.-]{0,119})\.md$/
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export type RecordSummary = RecordMeta & { id: string; path: string; created?: string; saved?: string; event_date?: string }
export type SavedVersion = { path: string; text: string; saved?: string }
export type OpenRecord = { id: string; path: string; text: string; meta: RecordMeta; body: string; revision: string; history: SavedVersion[] }

const text = (bytes: Uint8Array) => textDecoder.decode(bytes)
const pathFor = (id: string) => `records/${id}.md`

function checkId(id: string): void {
  if (typeof id !== 'string' || !RECORD_ID.test(id)) throw new VaultError('Invalid record identifier.')
}

function savedAt(record: string): string | undefined {
  try {
    const saved = readRecord(record).meta.saved
    return typeof saved === 'string' ? saved : undefined
  } catch { return undefined }
}

/** Every record's metadata, most recently saved first. */
export function listRecords(files: VaultFiles): RecordSummary[] {
  const records: RecordSummary[] = []
  for (const [path, bytes] of Object.entries(files)) {
    const match = RECORD_PATH.exec(path)
    if (match) records.push({ ...readRecord(text(bytes)).meta, id: match[1], path } as RecordSummary)
  }
  return records.sort((a, b) => String(b.saved ?? '').localeCompare(String(a.saved ?? '')) || a.path.localeCompare(b.path))
}

/** The current text, its revision fingerprint and every earlier saved version. */
export async function openRecord(files: VaultFiles, id: string): Promise<OpenRecord> {
  checkId(id)
  const path = pathFor(id)
  const bytes = files[path]
  if (!bytes) throw new VaultError('Record not found.')
  const current = text(bytes)
  const { meta, body } = readRecord(current)
  const history = Object.keys(files)
    .filter(name => name.startsWith(`history/${id}/`))
    .map(name => {
      const version = text(files[name])
      return { path: name, text: version, saved: savedAt(version) }
    })
    .sort((a, b) => String(b.saved ?? '').localeCompare(String(a.saved ?? '')))
  return { id, path, text: current, meta, body, revision: await sha256(bytes), history }
}

/**
 * Create (no id) or replace (id + expected revision) a record from its full
 * Markdown text. The replaced version is kept in history/. `id`, `created`
 * and `saved` are set here; anything the text says for them is ignored.
 */
export async function saveRecord(files: VaultFiles, input: string, id?: string, expected?: string): Promise<string> {
  const { meta, body } = readRecord(input)
  const recordId = id ?? crypto.randomUUID()
  checkId(recordId)
  const path = pathFor(recordId)
  const previous = files[path]
  if (id !== undefined) {
    if (!previous) throw new VaultError('Record no longer exists.')
    if (expected !== await sha256(previous)) {
      throw new VaultError('This record changed since it was opened. Copy your unsaved text, then reopen the current version before saving.')
    }
  } else if (previous) {
    throw new VaultError('Record identifier already in use.')
  }
  for (const attachment of meta.attachments ?? []) if (!files[attachment]) throw new VaultError('A referenced attachment is missing.')
  const now = new Date().toISOString()
  const created = previous ? readRecord(text(previous)).meta.created ?? now : now
  if (previous) files[`history/${recordId}/${await sha256(previous)}.md`] = previous
  files[path] = textEncoder.encode(writeRecord({ ...meta, id: recordId, created, saved: now }, body))
  validateFiles(files)
  return path
}

/**
 * Remove a record and its saved history. Attachments it linked are removed
 * too unless another record still links them.
 */
export async function deleteRecord(files: VaultFiles, id: string, expected: string): Promise<void> {
  checkId(id)
  const path = pathFor(id)
  const current = files[path]
  if (!current) throw new VaultError('Record not found.')
  if (expected !== await sha256(current)) throw new VaultError('This record changed since it was opened. Reopen it before deleting.')
  const linked = readRecord(text(current)).meta.attachments ?? []
  delete files[path]
  for (const name of Object.keys(files)) if (name.startsWith(`history/${id}/`)) delete files[name]
  const stillUsed = new Set(listRecords(files).flatMap(record => record.attachments ?? []))
  for (const attachment of linked) if (!stillUsed.has(attachment)) delete files[attachment]
}

/** Chosen records plus, optionally, the attachments they link. No history. */
export function selection(files: VaultFiles, paths: string[], includeAttachments = true): VaultFiles {
  if (!Array.isArray(paths) || !paths.length || paths.some(path => !RECORD_PATH.test(path) || !files[path])) throw new VaultError('Select existing records first.')
  const selected: VaultFiles = {}
  for (const path of new Set(paths)) {
    selected[path] = files[path]
    if (!includeAttachments) continue
    for (const link of readRecord(text(files[path])).meta.attachments ?? []) {
      if (!files[link]) throw new VaultError('Selected record has a missing attachment.')
      selected[link] = files[link]
    }
  }
  return selected
}

/** Readable, NOT encrypted ZIP: everything, or only the chosen records. */
export function exportReadable(files: VaultFiles, paths?: string[], includeAttachments = true): Uint8Array {
  return pack(paths ? selection(files, paths, includeAttachments) : files)
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false
  return true
}

/**
 * Merge files into the vault. Any path that already holds different bytes
 * stops the whole import; identical files are skipped. Returns how many
 * files were new.
 */
export function importFiles(current: VaultFiles, incoming: VaultFiles): number {
  validateFiles(incoming)
  const conflicts = Object.keys(incoming).filter(name => current[name] && !sameBytes(current[name], incoming[name]))
  if (conflicts.length) {
    throw new VaultError('An imported path conflicts with this vault. Open a separate vault to keep both versions; nothing was overwritten.')
  }
  const added = Object.keys(incoming).filter(name => !current[name])
  // Validate the complete result before mutating the caller's working files.
  validateFiles({ ...current, ...incoming })
  for (const name of added) current[name] = incoming[name]
  return added.length
}

/** Import a readable ZIP made by exportReadable() or the Codex app. */
export function importReadable(current: VaultFiles, zip: Uint8Array): number {
  return importFiles(current, unpack(zip))
}

/** Import another `.tpvault` (its own passphrase) into this vault. */
export async function importEncrypted(current: VaultFiles, bytes: Uint8Array, passphrase: string): Promise<number> {
  const { files } = await decryptVault(bytes, passphrase)
  return importFiles(current, files)
}
