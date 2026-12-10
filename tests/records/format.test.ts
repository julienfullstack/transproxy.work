// Run: server/node_modules/.bin/tsx --test tests/records/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as prototype from '../fixtures/local-records-core.mjs'
import { VaultError, decryptVault, deriveKey, encryptVault, newSalt, pack, unpack, validateFiles, writeRecord } from '../../src/records/format.ts'

const PASS = 'synthetic test passphrase'
const encoder = new TextEncoder()
const record = writeRecord({ title: 'Questions before my appointment', kind: 'expectation', event_date: '2026-01-01', attachments: ['attachments/a1.png'] }, '# Expectations\n\nSynthetic text.\n')
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const files = { 'records/r1.md': encoder.encode(record), 'attachments/a1.png': png }

const toPrototype = (input: Record<string, Uint8Array>) => Object.fromEntries(Object.entries(input).map(([k, v]) => [k, Buffer.from(v).toString('base64')]))
const fromPrototype = (input: Record<string, string>) => Object.fromEntries(Object.entries(input).map(([k, v]) => [k, new Uint8Array(Buffer.from(v, 'base64'))]))

test('browser vault opens in the Codex prototype', async () => {
  const salt = newSalt()
  const bytes = await encryptVault(files, await deriveKey(PASS, salt), salt)
  const opened = await prototype.decrypt(Buffer.from(bytes), PASS)
  assert.deepEqual(fromPrototype(opened.files), files)
})

test('Codex prototype vault opens in the browser vault', async () => {
  const salt = Buffer.from(newSalt())
  const key = await prototype.derive(PASS, salt)
  const bytes = prototype.encrypt(toPrototype(files), key, salt)
  const opened = await decryptVault(new Uint8Array(bytes), PASS)
  assert.deepEqual(opened.files, files)
  assert.equal(opened.key.extractable, false)
})

test('readable ZIP matches the prototype layout both ways', () => {
  assert.deepEqual(fromPrototype(prototype.unpack(Buffer.from(pack(files)))), files)
  assert.deepEqual(unpack(new Uint8Array(prototype.pack(toPrototype(files)))), files)
})

test('wrong passphrase and tampering are rejected', async () => {
  const salt = newSalt()
  const bytes = await encryptVault(files, await deriveKey(PASS, salt), salt)
  await assert.rejects(decryptVault(bytes, 'another synthetic passphrase'), /Cannot unlock/)
  const envelope = JSON.parse(new TextDecoder().decode(bytes))
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
  ciphertext[10] ^= 1
  envelope.ciphertext = ciphertext.toString('base64')
  await assert.rejects(decryptVault(encoder.encode(JSON.stringify(envelope)), PASS), /Cannot unlock/)
  await assert.rejects(decryptVault(bytes, 'short'), /at least 12 characters/)
})

test('unsafe paths and invalid records are rejected', () => {
  assert.throws(() => validateFiles({ '../escape.md': encoder.encode(record) }), VaultError)
  assert.throws(() => validateFiles({ 'records/nested/r.md': encoder.encode(record) }), VaultError)
  assert.throws(() => validateFiles({ 'records/r.md': encoder.encode('no front matter') }), VaultError)
  assert.throws(() => validateFiles({ 'records/r.md': encoder.encode('---\ntitle: x\nkind: diary\n---\n') }), VaultError)
  assert.throws(() => validateFiles({ 'records/r.md': encoder.encode('---\ntitle: &a x\nkind: journal\nalias: *a\n---\n') }), VaultError)
})
