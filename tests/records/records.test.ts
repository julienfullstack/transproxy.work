// Run: server/node_modules/.bin/tsx --test tests/records/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as prototype from '../fixtures/local-records-core.mjs'
import { VaultError, deriveKey, encryptVault, newSalt, readRecord, sha256, writeRecord, type VaultFiles } from '../../src/records/format.ts'
import { deleteRecord, exportReadable, importEncrypted, importFiles, importReadable, listRecords, openRecord, saveRecord, selection } from '../../src/records/records.ts'

const decoder = new TextDecoder()
const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])
const draft = (title: string, extra: Record<string, unknown> = {}) =>
  writeRecord({ title, kind: 'expectation', event_date: '2026-01-01', ...extra }, '# Synthetic\n\nText.\n')
const toPrototype = (input: VaultFiles) => Object.fromEntries(Object.entries(input).map(([k, v]) => [k, Buffer.from(v).toString('base64')]))
const fromPrototype = (input: Record<string, string>) => Object.fromEntries(Object.entries(input).map(([k, v]) => [k, new Uint8Array(Buffer.from(v, 'base64'))]))

test('create, edit with history, and list', async () => {
  const files: VaultFiles = {}
  const path = await saveRecord(files, draft('First'))
  const id = path.slice(8, -3)
  const first = await openRecord(files, id)
  assert.equal(first.meta.title, 'First')
  assert.equal(first.meta.id, id)
  assert.equal(first.history.length, 0)
  await new Promise(resolve => setTimeout(resolve, 5))
  await saveRecord(files, draft('Second', { agreement_status: 'my-account', kind: 'agreement' }), id, first.revision)
  const second = await openRecord(files, id)
  assert.equal(second.meta.title, 'Second')
  assert.equal(second.meta.created, first.meta.created)
  assert.notEqual(second.meta.saved, first.meta.saved)
  assert.equal(second.history.length, 1)
  assert.equal(second.history[0].path, `history/${id}/${first.revision}.md`)
  assert.equal(second.history[0].text, first.text)
  assert.deepEqual(listRecords(files).map(record => record.title), ['Second'])
})

test('stale edits and deletes are refused', async () => {
  const files: VaultFiles = {}
  const id = (await saveRecord(files, draft('A'))).slice(8, -3)
  const stale = (await openRecord(files, id)).revision
  await saveRecord(files, draft('B'), id, stale)
  await assert.rejects(saveRecord(files, draft('C'), id, stale), /changed since it was opened/)
  await assert.rejects(deleteRecord(files, id, stale), /changed since it was opened/)
  await assert.rejects(saveRecord(files, draft('D'), 'missing', stale), /no longer exists/)
  await assert.rejects(saveRecord(files, draft('E', { attachments: ['attachments/none.png'] })), /attachment is missing/)
  await assert.rejects(saveRecord(files, '---\ntitle: x\nkind: diary\n---\n'), VaultError)
})

test('delete removes history and attachments no other record links', async () => {
  const files: VaultFiles = { 'attachments/a.png': png, 'attachments/b.png': png }
  const one = (await saveRecord(files, draft('One', { attachments: ['attachments/a.png', 'attachments/b.png'] }))).slice(8, -3)
  await saveRecord(files, draft('Two', { attachments: ['attachments/b.png'] }))
  await saveRecord(files, draft('One again', { attachments: ['attachments/a.png', 'attachments/b.png'] }), one, (await openRecord(files, one)).revision)
  await deleteRecord(files, one, (await openRecord(files, one)).revision)
  assert.deepEqual(Object.keys(files).filter(name => !name.startsWith('records/')), ['attachments/b.png'])
  assert.deepEqual(listRecords(files).map(record => record.title), ['Two'])
})

test('records saved here read and save in the Codex prototype, and back', async () => {
  const files: VaultFiles = { 'attachments/a.png': png }
  const id = (await saveRecord(files, draft('Browser', { attachments: ['attachments/a.png'] }))).slice(8, -3)
  const theirs = toPrototype(files)
  prototype.validateFiles(theirs)
  prototype.saveRecord(theirs, draft('Codex edit', { attachments: ['attachments/a.png'] }), id)
  const back = fromPrototype(theirs)
  const opened = await openRecord(back, id)
  assert.equal(opened.meta.title, 'Codex edit')
  assert.equal(opened.history[0].path, `history/${id}/${await sha256(files[`records/${id}.md`])}.md`)
  await saveRecord(back, draft('Browser again', { attachments: ['attachments/a.png'] }), id, opened.revision)
  assert.equal((await openRecord(back, id)).history.length, 2)
})

test('readable export opens in the prototype; prototype exports import here', async () => {
  const files: VaultFiles = { 'attachments/a.png': png }
  const keep = await saveRecord(files, draft('Keep', { attachments: ['attachments/a.png'] }))
  await saveRecord(files, draft('Other'))
  const chosen = prototype.unpack(Buffer.from(exportReadable(files, [keep])))
  assert.deepEqual(Object.keys(chosen).sort(), ['attachments/a.png', keep])
  assert.deepEqual(Object.keys(selection(files, [keep], false)), [keep])
  assert.deepEqual(fromPrototype(prototype.unpack(Buffer.from(exportReadable(files)))), files)

  const target: VaultFiles = {}
  assert.equal(importReadable(target, new Uint8Array(prototype.pack(toPrototype(files)))), 3)
  assert.deepEqual(target, files)
  assert.equal(importReadable(target, exportReadable(files)), 0)
})

test('conflicting imports change nothing', async () => {
  const files: VaultFiles = {}
  const path = await saveRecord(files, draft('Mine'))
  const other: VaultFiles = { [path]: new TextEncoder().encode(draft('Different bytes, same path')) }
  const before = { ...files }
  assert.throws(() => importReadable(files, exportReadable(other)), /conflicts with this vault/)
  assert.deepEqual(files, before)
  const salt = newSalt()
  const sealed = await encryptVault(other, await deriveKey('another synthetic passphrase', salt), salt)
  await assert.rejects(importEncrypted(files, sealed, 'another synthetic passphrase'), /conflicts with this vault/)
  await assert.rejects(importEncrypted(files, sealed, 'wrong synthetic passphrase'), /Cannot unlock/)
  assert.deepEqual(files, before)
  assert.equal(readRecord(decoder.decode(files[path])).meta.title, 'Mine')
})

test('imports exceeding combined file or byte limits leave the vault unchanged', () => {
  const many = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`attachments/${i}.png`, png]))
  const before = { ...many }
  assert.throws(() => importFiles(many, { 'attachments/extra.png': png }), /too many files/)
  assert.deepEqual(many, before)

  const full = { 'attachments/full.png': new Uint8Array(50 * 1024 * 1024) }
  const original = full['attachments/full.png']
  assert.throws(() => importFiles(full, { 'attachments/extra.png': png }), /50 MB/)
  assert.deepEqual(Object.keys(full), ['attachments/full.png'])
  assert.equal(full['attachments/full.png'], original)
})
