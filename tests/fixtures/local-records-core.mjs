import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, createCipheriv, createDecipheriv } from 'node:crypto'
import { promisify } from 'node:util'
import { zipSync, unzipSync } from 'fflate'
import { parse, stringify } from 'yaml'

const scrypt = promisify(scryptCallback)
export const LIMIT = 50 * 1024 * 1024
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export const encode = bytes => Buffer.from(bytes).toString('base64')
export const decode = text => Buffer.from(text, 'base64')
export const safePath = name => typeof name === 'string' && /^(records|attachments|history|proofs)\/[a-zA-Z0-9_.\/-]+$/.test(name) && !name.split('/').some(p => !p || p === '.' || p === '..') && name.length < 240
export function validateFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files) || Object.keys(files).length > 1000) throw Error('Invalid file collection or too many files.')
  let total = 0
  for (const [name, value] of Object.entries(files)) {
    if (!safePath(name) || typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw Error('Unsafe file path or encoding.')
    total += decode(value).length
    if (name.startsWith('records/')) {
      if (!/^records\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.md$/.test(name)) throw Error('Use flat Markdown filenames inside records/.')
      readRecord(decode(value).toString('utf8'))
    }
  }
  if (total > LIMIT) throw Error('This lightweight workspace supports up to 50 MB. Split larger archives into separate vaults.')
  return files
}
export function readRecord(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 512 * 1024) throw Error('Record must be under 512 KB.')
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text)
  if (!match) throw Error('Use YAML front matter between --- lines, followed by Markdown.')
  let meta
  try { meta = parse(match[1], { maxAliasCount: 0, uniqueKeys: true, schema: 'core' }) } catch { throw Error('Invalid YAML metadata. Aliases and duplicate keys are not supported.') }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || typeof meta.title !== 'string' || !meta.title.trim() || meta.title.length > 200) throw Error('YAML needs a title of 1–200 characters.')
  if (!['expectation','agreement','outcome','appointment','journal','correspondence'].includes(meta.kind)) throw Error('Choose a supported record kind.')
  if (meta.attachments !== undefined && (!Array.isArray(meta.attachments) || meta.attachments.some(a => typeof a !== 'string' || !safePath(a) || !a.startsWith('attachments/')))) throw Error('Attachments must be local attachments/ paths.')
  if (meta.agreement_status && !['my-account','documented-response','acknowledged'].includes(meta.agreement_status)) throw Error('Invalid agreement status.')
  return { meta, body: match[2] }
}
export function writeRecord(meta, body) { return `---\n${stringify(meta).trimEnd()}\n---\n${body}` }
export function saveRecord(files, input, id) {
  const { meta, body } = readRecord(input)
  const recordId = id || randomUUID()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(recordId)) throw Error('Invalid record identifier.')
  const name = `records/${recordId}.md`, previous = files[name]
  if (id && !previous) throw Error('Record no longer exists.')
  for (const attachment of meta.attachments || []) if (!files[attachment]) throw Error('A referenced attachment is missing.')
  const now = new Date().toISOString()
  if (previous) files[`history/${recordId}/${hash(decode(previous))}.md`] = previous
  files[name] = encode(writeRecord({ ...meta, id: recordId, created: previous ? readRecord(decode(previous).toString()).meta.created : now, saved: now }, body))
  validateFiles(files)
  return name
}
export function addAttachment(files, filename, bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes)
  if (bytes.length > 15 * 1024 * 1024) throw Error('Each attachment must be under 15 MB.')
  const ext = filename.toLowerCase().split('.').pop()
  const signatures = { pdf: bytes.subarray(0,5).toString() === '%PDF-', png: bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a', jpg: bytes[0] === 255 && bytes[1] === 216, jpeg: bytes[0] === 255 && bytes[1] === 216, webp: bytes.subarray(0,4).toString() === 'RIFF' && bytes.subarray(8,12).toString() === 'WEBP' }
  if (!signatures[ext]) throw Error('Use a valid PDF, PNG, JPEG or WebP. Active formats such as SVG/HTML are not accepted.')
  const name = `attachments/${randomUUID()}.${ext}`
  files[name] = encode(bytes); validateFiles(files); return name
}
export function selection(files, paths, includeAttachments = true) {
  if (!Array.isArray(paths) || !paths.length || paths.some(p => !/^records\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.md$/.test(p) || !files[p])) throw Error('Select existing records first.')
  const selected = Object.create(null)
  for (const path of new Set(paths)) {
    const record = readRecord(decode(files[path]).toString())
    selected[path] = files[path]
    if (includeAttachments) for (const link of record.meta.attachments || []) {
      if (!files[link]) throw Error('Selected record has a missing attachment.')
      selected[link] = files[link]
    }
  }
  return selected
}
export function pack(files) {
  validateFiles(files)
  const entries = Object.fromEntries(Object.entries(files).map(([k,v]) => [k, decode(v)]))
  entries['transproxy.yaml'] = Buffer.from(stringify({ format: 'transproxy-records', version: 1, files: Object.keys(files).sort() }))
  entries['README.txt'] = Buffer.from('TransProxy portable records\nRecords are Markdown with YAML front matter. Attachment paths are relative to this folder. Event dates are self-reported; saved dates are local clock readings. An agreement entry is not proof of clinician consent. History is included only in full backups. This readable archive is NOT encrypted. Photos/PDFs retain their original metadata. Keep it private.\n')
  return Buffer.from(zipSync(entries, { level: 6 }))
}
export function unpack(bytes) {
  if (bytes.length > LIMIT + 1024 * 1024) throw Error('Archive is too large.')
  let total = 0, count = 0
  const entries = unzipSync(bytes, { filter: info => {
    total += info.originalSize; count++
    if (total > LIMIT || count > 1002) throw Error('Expanded archive exceeds the safety limit.')
    if (!['transproxy.yaml','README.txt'].includes(info.name) && !safePath(info.name)) throw Error('Archive contains an unsafe path.')
    return true
  } })
  return validateFiles(Object.fromEntries(Object.entries(entries).filter(([k]) => safePath(k)).map(([k,v]) => [k, encode(v)])))
}
export async function derive(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.length < 12 || passphrase.length > 1024) throw Error('Use a passphrase of at least 12 characters. It cannot be recovered by TransProxy.')
  return scrypt(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
}
export function encrypt(files, key, salt) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from('transproxy-vault-v1'))
  const ciphertext = Buffer.concat([cipher.update(pack(files)), cipher.final()])
  return Buffer.from(JSON.stringify({ format: 'transproxy-vault', version: 1, kdf: 'scrypt-N32768-r8-p1', salt: encode(salt), iv: encode(iv), tag: encode(cipher.getAuthTag()), ciphertext: encode(ciphertext) }))
}
export async function decrypt(bytes, passphrase) {
  try {
    if (bytes.length > LIMIT * 1.5) throw Error()
    const envelope = JSON.parse(bytes)
    if (envelope.format !== 'transproxy-vault' || envelope.version !== 1 || envelope.kdf !== 'scrypt-N32768-r8-p1') throw Error()
    const salt = decode(envelope.salt), iv = decode(envelope.iv), tag = decode(envelope.tag)
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw Error()
    const key = await derive(passphrase, salt), cipher = createDecipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from('transproxy-vault-v1')); cipher.setAuthTag(tag)
    const plaintext = Buffer.concat([cipher.update(decode(envelope.ciphertext)), cipher.final()])
    return { files: unpack(plaintext), key, salt }
  } catch { throw Error('Cannot unlock: wrong passphrase, damaged archive or unsupported format.') }
}
export function snapshot(files) {
  return Buffer.from(JSON.stringify({ format: 'transproxy-snapshot-v1', nonce: randomBytes(32).toString('hex'), files: Object.keys(files).sort().map(path => ({ path, sha256: hash(decode(files[path])) })) }, null, 2))
}
export function verifySnapshot(manifest, files) {
  const doc = JSON.parse(manifest)
  if (doc.format !== 'transproxy-snapshot-v1' || !Array.isArray(doc.files) || !doc.files.length) throw Error('Invalid snapshot.')
  if (doc.files.some(f => !safePath(f.path) || !files[f.path] || hash(decode(files[f.path])) !== f.sha256)) throw Error('Snapshot does not match these exact record and attachment bytes.')
  return true
}
