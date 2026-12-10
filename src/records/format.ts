/*
 * TransProxy portable records, browser edition. INTERNAL, NOT RELEASED.
 *
 * Same `.tpvault` format as the Codex prototype in
 * server/experimental/local-records/core.mjs, so encrypted backups move
 * between the two: a JSON envelope around an AES-256-GCM encrypted ZIP of
 * Markdown/YAML records and attachments, keyed by scrypt (N=32768, r=8, p=1)
 * with additional data "transproxy-vault-v1".
 *
 * Works anywhere WebCrypto exists (browsers and Node 22). No network access.
 */
import { scryptAsync } from '@noble/hashes/scrypt.js'
import { unzipSync, zipSync } from 'fflate'
import { parse, stringify } from 'yaml'

/** Vault contents: archive path -> exact bytes. */
export type VaultFiles = Record<string, Uint8Array>

export const LIMIT = 50 * 1024 * 1024
export const MAX_FILES = 1000
export const RECORD_LIMIT = 512 * 1024
export const ATTACHMENT_LIMIT = 15 * 1024 * 1024
export const RECORD_KINDS = ['expectation', 'agreement', 'outcome', 'appointment', 'journal', 'correspondence'] as const
export const AGREEMENT_STATUSES = ['my-account', 'documented-response', 'acknowledged'] as const

const AAD = new TextEncoder().encode('transproxy-vault-v1')
const KDF = 'scrypt-N32768-r8-p1'
const RECORD_PATH = /^records\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.md$/
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export class VaultError extends Error {}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

export function fromBase64(text: string): Uint8Array {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) throw new VaultError('Invalid base64 data.')
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function safePath(name: unknown): name is string {
  return typeof name === 'string'
    && /^(records|attachments|history|proofs)\/[a-zA-Z0-9_./-]+$/.test(name)
    && !name.split('/').some(part => !part || part === '.' || part === '..')
    && name.length < 240
}

export type RecordMeta = {
  title: string
  kind: (typeof RECORD_KINDS)[number]
  attachments?: string[]
  agreement_status?: (typeof AGREEMENT_STATUSES)[number]
  [field: string]: unknown
}

export function readRecord(text: string): { meta: RecordMeta; body: string } {
  if (typeof text !== 'string' || textEncoder.encode(text).length > RECORD_LIMIT) throw new VaultError('Record must be under 512 KB.')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!match) throw new VaultError('Use YAML front matter between --- lines, followed by Markdown.')
  let meta: unknown
  try {
    meta = parse(match[1], { maxAliasCount: 0, uniqueKeys: true, schema: 'core' })
  } catch {
    throw new VaultError('Invalid YAML metadata. Aliases and duplicate keys are not supported.')
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new VaultError('YAML needs a title of 1–200 characters.')
  const fields = meta as Record<string, unknown>
  if (typeof fields.title !== 'string' || !fields.title.trim() || fields.title.length > 200) throw new VaultError('YAML needs a title of 1–200 characters.')
  if (!RECORD_KINDS.includes(fields.kind as RecordMeta['kind'])) throw new VaultError('Choose a supported record kind.')
  if (fields.attachments !== undefined && (!Array.isArray(fields.attachments)
    || fields.attachments.some(item => typeof item !== 'string' || !safePath(item) || !item.startsWith('attachments/')))) {
    throw new VaultError('Attachments must be local attachments/ paths.')
  }
  if (fields.agreement_status && !AGREEMENT_STATUSES.includes(fields.agreement_status as RecordMeta['agreement_status'] & string)) {
    throw new VaultError('Invalid agreement status.')
  }
  return { meta: fields as RecordMeta, body: match[2] }
}

export function writeRecord(meta: Record<string, unknown>, body: string): string {
  return `---\n${stringify(meta).trimEnd()}\n---\n${body}`
}

export function validateFiles(files: VaultFiles): VaultFiles {
  if (!files || typeof files !== 'object' || Array.isArray(files) || Object.keys(files).length > MAX_FILES) {
    throw new VaultError('Invalid file collection or too many files.')
  }
  let total = 0
  for (const [name, value] of Object.entries(files)) {
    if (!safePath(name) || !(value instanceof Uint8Array)) throw new VaultError('Unsafe file path or encoding.')
    total += value.length
    if (name.startsWith('records/')) {
      if (!RECORD_PATH.test(name)) throw new VaultError('Use flat Markdown filenames inside records/.')
      let text: string
      try { text = textDecoder.decode(value) } catch { throw new VaultError('Records must be UTF-8 text.') }
      readRecord(text)
    }
  }
  if (total > LIMIT) throw new VaultError('This lightweight workspace supports up to 50 MB. Split larger archives into separate vaults.')
  return files
}

const README = 'TransProxy portable records\nRecords are Markdown with YAML front matter. Attachment paths are relative to this folder. Event dates are self-reported; saved dates are local clock readings. An agreement entry is not proof of clinician consent. History is included only in full backups. This readable archive is NOT encrypted. Attachments contain the bytes stored in the vault. Photo metadata depends on the keep/remove choice when added; imported files and PDFs may retain identifying metadata. Export does not remove metadata. Keep it private.\n'

/** Readable ZIP, identical layout to the Codex prototype's pack(). */
export function pack(files: VaultFiles): Uint8Array {
  validateFiles(files)
  const entries: Record<string, Uint8Array> = { ...files }
  entries['transproxy.yaml'] = textEncoder.encode(stringify({ format: 'transproxy-records', version: 1, files: Object.keys(files).sort() }))
  entries['README.txt'] = textEncoder.encode(README)
  return zipSync(entries, { level: 6 })
}

export function unpack(bytes: Uint8Array): VaultFiles {
  if (bytes.length > LIMIT + 1024 * 1024) throw new VaultError('Archive is too large.')
  let total = 0
  let count = 0
  const entries = unzipSync(bytes, {
    filter: info => {
      total += info.originalSize
      count++
      if (total > LIMIT || count > MAX_FILES + 2) throw new VaultError('Expanded archive exceeds the safety limit.')
      if (!['transproxy.yaml', 'README.txt'].includes(info.name) && !safePath(info.name)) throw new VaultError('Archive contains an unsafe path.')
      return true
    },
  })
  const files: VaultFiles = {}
  for (const [name, value] of Object.entries(entries)) if (safePath(name)) files[name] = value
  return validateFiles(files)
}

export function checkPassphrase(passphrase: unknown): asserts passphrase is string {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) {
    throw new VaultError('Use a passphrase of at least 12 characters. It cannot be recovered by TransProxy.')
  }
}

/** scrypt to a non-extractable AES-GCM key; the raw key bytes are wiped. */
export async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  checkPassphrase(passphrase)
  const raw = await scryptAsync(textEncoder.encode(passphrase), salt, { N: 32768, r: 8, p: 1, dkLen: 32, maxmem: 64 * 1024 * 1024 + 1024 })
  try {
    return await crypto.subtle.importKey('raw', raw as BufferSource, 'AES-GCM', false, ['encrypt', 'decrypt'])
  } finally {
    raw.fill(0)
  }
}

export function newSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(16))
}

/** Encrypt the whole collection into `.tpvault` bytes with a fresh nonce. */
export async function encryptVault(files: VaultFiles, key: CryptoKey, salt: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: AAD, tagLength: 128 }, key, pack(files) as BufferSource))
  const ciphertext = sealed.subarray(0, sealed.length - 16)
  const tag = sealed.subarray(sealed.length - 16)
  return textEncoder.encode(JSON.stringify({
    format: 'transproxy-vault', version: 1, kdf: KDF,
    salt: toBase64(salt), iv: toBase64(iv), tag: toBase64(tag), ciphertext: toBase64(ciphertext),
  }))
}

export type OpenedVault = { files: VaultFiles; key: CryptoKey; salt: Uint8Array }

export function readEnvelope(bytes: Uint8Array): { salt: Uint8Array; iv: Uint8Array; tag: Uint8Array; ciphertext: Uint8Array } {
  if (bytes.length > LIMIT * 1.5) throw new VaultError('Vault is too large.')
  const envelope = JSON.parse(textDecoder.decode(bytes))
  if (envelope?.format !== 'transproxy-vault' || envelope.version !== 1 || envelope.kdf !== KDF) throw new VaultError('Unsupported vault format.')
  const parts = { salt: fromBase64(envelope.salt), iv: fromBase64(envelope.iv), tag: fromBase64(envelope.tag), ciphertext: fromBase64(envelope.ciphertext) }
  if (parts.salt.length !== 16 || parts.iv.length !== 12 || parts.tag.length !== 16) throw new VaultError('Unsupported vault format.')
  return parts
}

export async function decryptVault(bytes: Uint8Array, passphrase: string): Promise<OpenedVault> {
  try {
    const { salt, iv, tag, ciphertext } = readEnvelope(bytes)
    const key = await deriveKey(passphrase, salt)
    const sealed = new Uint8Array(ciphertext.length + 16)
    sealed.set(ciphertext)
    sealed.set(tag, ciphertext.length)
    const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: AAD, tagLength: 128 }, key, sealed as BufferSource))
    return { files: unpack(plaintext), key, salt }
  } catch (error) {
    if (error instanceof VaultError && error.message.startsWith('Use a passphrase')) throw error
    throw new VaultError('Cannot unlock: wrong passphrase, damaged archive or unsupported format.')
  }
}
