// Run: server/node_modules/.bin/tsx --test tests/records/*.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as prototype from '../fixtures/local-records-core.mjs'
import { writeRecord, type VaultFiles } from '../../src/records/format.ts'
import { addAttachment, detectType, inspectPhoto, linkedFrom, readAttachment, removeAttachment, removePhotoMetadata } from '../../src/records/attachments.ts'
import { deleteRecord, openRecord, saveRecord } from '../../src/records/records.ts'

const bytes = (...parts: (number[] | string | Uint8Array)[]) => {
  const arrays = parts.map(part => typeof part === 'string' ? new TextEncoder().encode(part) : Uint8Array.from(part))
  const out = new Uint8Array(arrays.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of arrays) { out.set(part, at); at += part.length }
  return out
}
const u16 = (n: number) => [n >> 8, n & 255]
const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]
const le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24]
const segment = (marker: number, data: Uint8Array) => bytes([0xff, marker, ...u16(data.length + 2)], data)
/** Big-endian TIFF IFD0: orientation 6 and a GPS pointer. */
const tiff = bytes('MM', [0, 42], u32(8), u16(2), u16(0x0112), u16(3), u32(1), [0, 6, 0, 0], u16(0x8825), u16(4), u32(1), u32(38), u32(0))

const jfif = segment(0xe0, bytes('JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0]))
const icc = segment(0xe2, bytes('ICC_PROFILE\0', [1, 1, 9, 9]))
const scan = bytes(segment(0xdb, bytes([0, ...new Array(64).fill(1)])), segment(0xda, bytes([1, 1, 0, 0, 63, 0])), [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56])
const jpeg = bytes([0xff, 0xd8], jfif, segment(0xe1, bytes('Exif\0\0', tiff)), segment(0xe1, bytes('http://ns.adobe.com/xap/1.0/\0<x exif:GPSLatitude="1"/>')),
  icc, segment(0xe2, bytes('MPF\0', [1, 2])), segment(0xfe, bytes('synthetic comment')), scan, [0xff, 0xd9], [0xff, 0xd8, 0xff, 0xe1, 0, 4, 1, 2, 0xff, 0xd9])

const chunk = (type: string, data: Uint8Array) => bytes(u32(data.length), type, data, [0, 0, 0, 0])
const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], chunk('IHDR', bytes(u32(1), u32(1), [8, 2, 0, 0, 0])),
  chunk('tEXt', bytes('Comment\0synthetic')), chunk('eXIf', tiff), chunk('IDAT', bytes([1, 2, 3])), chunk('IEND', bytes([])))

const riff = (type: string, data: Uint8Array) => bytes(type, le32(data.length), data, data.length & 1 ? [0] : [])
const webpBody = bytes('WEBP', riff('VP8X', bytes([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), riff('VP8L', bytes([0x2f, 1, 2, 3, 4])), riff('EXIF', tiff), riff('XMP ', bytes('<x/>')))
const webp = bytes('RIFF', le32(webpBody.length), webpBody)

test('types come from file signatures only', () => {
  assert.equal(detectType(jpeg), 'jpg')
  assert.equal(detectType(png), 'png')
  assert.equal(detectType(webp), 'webp')
  assert.equal(detectType(bytes('%PDF-1.7\n')), 'pdf')
  assert.equal(detectType(bytes('<svg xmlns="http://www.w3.org/2000/svg"/>')), null)
  assert.throws(() => addAttachment({}, bytes('<html></html>'), 'keep'), /Active formats/)
  assert.throws(() => addAttachment({}, new Uint8Array(15 * 1024 * 1024 + 1).fill(0xff), 'keep'), /under 15 MB/)
  assert.throws(() => addAttachment({}, jpeg, 'maybe' as never), /Choose whether/)
})

test('JPEG: metadata and location found, removed, rotation kept, image data untouched', () => {
  assert.deepEqual(inspectPhoto(jpeg), { metadata: true, location: true })
  const clean = removePhotoMetadata(jpeg)
  assert.deepEqual(inspectPhoto(clean), { metadata: false, location: false })
  const text = Buffer.from(clean).toString('latin1')
  assert.ok(!text.includes('GPSLatitude') && !text.includes('synthetic comment') && !text.includes('MPF'))
  assert.ok(text.includes('ICC_PROFILE') && text.includes('JFIF'))
  const rotation = clean.indexOf(0xe1, 2)
  assert.equal(clean[2 + jfif.length + 1], 0xe1, 'rotation segment follows JFIF')
  assert.ok(rotation > 0)
  assert.deepEqual([...clean.subarray(clean.length - scan.length - 2)], [...scan, 0xff, 0xd9])
  assert.equal(Buffer.from(removePhotoMetadata(clean)).compare(Buffer.from(clean)), 0)
})

test('PNG and WebP metadata removed, image chunks kept', () => {
  assert.deepEqual(inspectPhoto(png), { metadata: true, location: true })
  const cleanPng = removePhotoMetadata(png)
  assert.deepEqual(inspectPhoto(cleanPng), { metadata: false, location: false })
  assert.equal(cleanPng.length, png.length - chunk('tEXt', bytes('Comment\0synthetic')).length - chunk('eXIf', tiff).length)

  assert.deepEqual(inspectPhoto(webp), { metadata: true, location: true })
  const cleanWebp = removePhotoMetadata(webp)
  assert.deepEqual(inspectPhoto(cleanWebp), { metadata: false, location: false })
  const view = new DataView(cleanWebp.buffer)
  assert.equal(view.getUint32(4, true), cleanWebp.length - 8)
  assert.equal(cleanWebp[20] & 0x0c, 0, 'VP8X EXIF/XMP flags cleared')
  assert.ok(Buffer.from(cleanWebp).includes(Buffer.from('VP8L')))
})

test('keep stores the exact bytes; remove stores the cleaned copy', async () => {
  const files: VaultFiles = {}
  const kept = addAttachment(files, jpeg, 'keep')
  const cleaned = addAttachment(files, jpeg, 'remove')
  const pdf = addAttachment(files, bytes('%PDF-1.7\n%synthetic\n'), 'remove')
  assert.match(kept, /^attachments\/[0-9a-f-]{36}\.jpg$/)
  assert.deepEqual(files[kept], jpeg)
  assert.deepEqual(files[cleaned], removePhotoMetadata(jpeg))
  assert.deepEqual(files[pdf], bytes('%PDF-1.7\n%synthetic\n'))
  const blob = readAttachment(files, cleaned)
  assert.equal(blob.type, 'image/jpeg')
  assert.equal(blob.size, files[cleaned].length)
  assert.throws(() => readAttachment(files, 'attachments/../x.jpg'), /not found/)
})

test('linked attachments cannot be removed; Codex app reads them', async () => {
  const files: VaultFiles = {}
  const photo = addAttachment(files, png, 'remove')
  const record = await saveRecord(files, writeRecord({ title: 'Healing photo', kind: 'journal', attachments: [photo] }, 'Day 3.\n'))
  assert.deepEqual(linkedFrom(files, photo), [record])
  assert.throws(() => removeAttachment(files, photo), /still uses/)

  const theirs = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString('base64')]))
  assert.deepEqual({ ...prototype.selection(theirs, [record]) }, theirs)
  const codexPhoto = prototype.addAttachment(theirs, 'photo.png', Buffer.from(png))
  assert.match(codexPhoto, /^attachments\/[0-9a-f-]{36}\.png$/)
  const back = Object.fromEntries(Object.entries(theirs).map(([k, v]) => [k, new Uint8Array(Buffer.from(v as string, 'base64'))]))
  assert.equal(readAttachment(back, codexPhoto).type, 'image/png')
  removeAttachment(back, codexPhoto)

  const id = record.slice(8, -3)
  await deleteRecord(files, id, (await openRecord(files, id)).revision)
  assert.deepEqual(files, {})
})
