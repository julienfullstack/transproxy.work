/*
 * Photo and PDF attachments for local records. INTERNAL, NOT RELEASED.
 *
 * Types are decided by file signature, never by filename or the browser's
 * MIME guess, and only PDF, PNG, JPEG and WebP are accepted (no SVG/HTML or
 * other active formats). Paths match the Codex prototype:
 * attachments/<uuid>.<pdf|png|jpg|webp>.
 *
 * Photo metadata is a choice made per file ('keep' or 'remove'). Removing it
 * drops EXIF (camera, date taken, GPS location), XMP, IPTC and comments
 * without re-encoding the image. A JPEG's rotation is kept so the photo does
 * not turn sideways. PDFs are stored unchanged.
 */
import { ATTACHMENT_LIMIT, VaultError, readRecord, validateFiles, type VaultFiles } from './format'

export type AttachmentType = 'pdf' | 'png' | 'jpg' | 'webp'
export type MetadataChoice = 'keep' | 'remove'
export type PhotoMetadata = { metadata: boolean; location: boolean }

/** For `<input type="file" accept=…>`; the camera uses accept="image/*" capture="environment". */
export const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp'
export const MIME: Record<AttachmentType, string> = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

const ATTACHMENT_PATH = /^attachments\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}\.(pdf|png|jpe?g|webp)$/
const ascii = (bytes: Uint8Array, start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length))
const latin1 = new TextDecoder('latin1')

export function detectType(bytes: Uint8Array): AttachmentType | null {
  if (ascii(bytes, 0, 5) === '%PDF-') return 'pdf'
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => bytes[index] === value)) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp'
  return null
}

function requireType(bytes: Uint8Array): AttachmentType {
  const type = detectType(bytes)
  if (!type) throw new VaultError('Use a valid PDF, PNG, JPEG or WebP. Active formats such as SVG/HTML are not accepted.')
  return type
}

// ---------- EXIF (TIFF) reading ----------

type Tiff = { orientation?: number; location: boolean }

function readTiff(tiff: Uint8Array): Tiff {
  const result: Tiff = { location: false }
  if (tiff.length < 8) return result
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return result
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  const u16 = (at: number) => view.getUint16(at, little)
  const u32 = (at: number) => view.getUint32(at, little)
  const ifd = u32(4)
  if (ifd + 2 > tiff.length) return result
  const count = u16(ifd)
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12
    if (entry + 12 > tiff.length) break
    const tag = u16(entry)
    if (tag === 0x0112) result.orientation = u16(entry + 8)
    if (tag === 0x8825 && u32(entry + 8) > 0) result.location = true
  }
  return result
}

const xmpHasLocation = (bytes: Uint8Array) => /GPS(Latitude|Longitude)|LocationShown|LocationCreated/.test(latin1.decode(bytes))

/** APP1 "Exif\0\0" holding only the rotation tag. */
function orientationSegment(orientation: number): Uint8Array {
  const segment = new Uint8Array(36)
  const view = new DataView(segment.buffer)
  segment.set([0xff, 0xe1, 0x00, 0x22])
  segment.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4)                // Exif\0\0
  segment.set([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8], 10)          // big-endian TIFF, IFD0 at 8
  view.setUint16(18, 1)                                          // one entry
  view.setUint16(20, 0x0112); view.setUint16(22, 3); view.setUint32(24, 1); view.setUint16(28, orientation)
  view.setUint32(32, 0)                                          // no next IFD
  return segment
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

// ---------- JPEG ----------

type JpegSegment = { marker: number; start: number; end: number; data: Uint8Array }

/** Segments of the primary image up to and including EOI; anything appended after it is ignored. */
function jpegSegments(bytes: Uint8Array): { segments: JpegSegment[]; end: number } {
  const segments: JpegSegment[] = []
  let at = 2
  while (at < bytes.length) {
    if (bytes[at] !== 0xff) throw new VaultError('This JPEG is damaged.')
    let marker = bytes[at + 1]
    while (marker === 0xff) { at++; marker = bytes[at + 1] }
    if (marker === 0xd9) return { segments, end: at + 2 }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue }
    if (at + 4 > bytes.length) break
    const length = (bytes[at + 2] << 8) | bytes[at + 3]
    if (length < 2 || at + 2 + length > bytes.length) break
    let end = at + 2 + length
    if (marker === 0xda) {
      // Entropy-coded data runs until the next marker that is not a stuffed byte or restart.
      while (end < bytes.length - 1 && !(bytes[end] === 0xff && bytes[end + 1] !== 0x00 && !(bytes[end + 1] >= 0xd0 && bytes[end + 1] <= 0xd7))) end++
      if (end >= bytes.length - 1) end = bytes.length
    }
    segments.push({ marker, start: at, end, data: bytes.subarray(at + 4, at + 2 + length) })
    at = end
  }
  throw new VaultError('This JPEG is damaged or incomplete.')
}

/** Segments kept when metadata is removed: image data, JFIF, colour profile, Adobe colour transform. */
function keepJpegSegment({ marker, data }: JpegSegment): boolean {
  if (marker === 0xe0) return true
  if (marker === 0xe2) return ascii(data, 0, 12).startsWith('ICC_PROFILE')
  if (marker === 0xee) return ascii(data, 0, 5) === 'Adobe'
  if (marker >= 0xe0 && marker <= 0xef) return false
  return marker !== 0xfe
}

function inspectJpeg(bytes: Uint8Array): PhotoMetadata & { orientation?: number } {
  const { segments, end } = jpegSegments(bytes)
  let location = false, orientation: number | undefined
  for (const { marker, data } of segments) {
    if (marker !== 0xe1) continue
    if (ascii(data, 0, 6) === 'Exif\0\0') {
      const tiff = readTiff(data.subarray(6))
      orientation ??= tiff.orientation
      location ||= tiff.location
    } else location ||= xmpHasLocation(data)
  }
  // Data appended after the image (extra pictures, gain maps) counts as metadata too.
  // The rotation-only Exif block written by stripJpeg() is not metadata.
  const rotationOnly = (segment: JpegSegment) => segment.marker === 0xe1 && segment.end - segment.start === 36
    && orientation !== undefined && orientation <= 8 && bytes.subarray(segment.start, segment.end).every((value, index) => value === orientationSegment(orientation).at(index))
  const metadata = segments.some(segment => !keepJpegSegment(segment) && !rotationOnly(segment)) || end < bytes.length
  return { metadata, location, orientation }
}

function stripJpeg(bytes: Uint8Array): Uint8Array {
  const { segments, end } = jpegSegments(bytes)
  const { orientation } = inspectJpeg(bytes)
  const kept = segments.filter(keepJpegSegment)
  const rotation = orientation && orientation !== 1 && orientation <= 8 ? [orientationSegment(orientation)] : []
  const leadingApp0 = kept.findIndex(segment => segment.marker !== 0xe0)
  const slices = kept.map(segment => bytes.subarray(segment.start, segment.end))
  slices.splice(leadingApp0 < 0 ? slices.length : leadingApp0, 0, ...rotation)
  return concat([bytes.subarray(0, 2), ...slices, bytes.subarray(end - 2, end)])
}

// ---------- PNG ----------

const PNG_METADATA = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME'])

function pngChunks(bytes: Uint8Array): { type: string; start: number; end: number; data: Uint8Array }[] {
  const chunks = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let at = 8
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at)
    const type = ascii(bytes, at + 4, 4)
    const end = at + 12 + length
    if (end > bytes.length) throw new VaultError('This PNG is damaged.')
    chunks.push({ type, start: at, end, data: bytes.subarray(at + 8, at + 8 + length) })
    at = end
    if (type === 'IEND') return chunks
  }
  throw new VaultError('This PNG is damaged or incomplete.')
}

function inspectPng(bytes: Uint8Array): PhotoMetadata {
  let metadata = false, location = false
  for (const { type, data } of pngChunks(bytes)) {
    if (!PNG_METADATA.has(type)) continue
    metadata = true
    if (type === 'eXIf') location ||= readTiff(data).location
    else location ||= xmpHasLocation(data)
  }
  return { metadata, location }
}

function stripPng(bytes: Uint8Array): Uint8Array {
  return concat([bytes.subarray(0, 8), ...pngChunks(bytes).filter(chunk => !PNG_METADATA.has(chunk.type)).map(chunk => bytes.subarray(chunk.start, chunk.end))])
}

// ---------- WebP ----------

function webpChunks(bytes: Uint8Array): { type: string; start: number; end: number; data: Uint8Array }[] {
  const chunks = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const riffEnd = Math.min(bytes.length, 8 + view.getUint32(4, true))
  let at = 12
  while (at + 8 <= riffEnd) {
    const length = view.getUint32(at + 4, true)
    const end = at + 8 + length + (length & 1)
    if (at + 8 + length > riffEnd) throw new VaultError('This WebP is damaged.')
    chunks.push({ type: ascii(bytes, at, 4), start: at, end: Math.min(end, riffEnd), data: bytes.subarray(at + 8, at + 8 + length) })
    at = end
  }
  return chunks
}

function inspectWebp(bytes: Uint8Array): PhotoMetadata {
  let metadata = false, location = false
  for (const { type, data } of webpChunks(bytes)) {
    if (type === 'EXIF') { metadata = true; location ||= readTiff(ascii(data, 0, 6) === 'Exif\0\0' ? data.subarray(6) : data).location }
    if (type === 'XMP ') { metadata = true; location ||= xmpHasLocation(data) }
  }
  return { metadata, location }
}

function stripWebp(bytes: Uint8Array): Uint8Array {
  const kept = webpChunks(bytes).filter(chunk => chunk.type !== 'EXIF' && chunk.type !== 'XMP ').map(chunk => bytes.slice(chunk.start, chunk.end))
  for (const chunk of kept) if (ascii(chunk, 0, 4) === 'VP8X') chunk[8] &= ~0x0c   // clear EXIF and XMP flags
  const body = concat(kept)
  const header = new Uint8Array(12)
  header.set(bytes.subarray(0, 12))
  new DataView(header.buffer).setUint32(4, 4 + body.length, true)
  return concat([header, body])
}

// ---------- public API ----------

/** Whether a photo carries metadata, and whether that includes a location. PDFs report false. */
export function inspectPhoto(bytes: Uint8Array): PhotoMetadata {
  const type = requireType(bytes)
  if (type === 'jpg') { const { metadata, location } = inspectJpeg(bytes); return { metadata, location } }
  if (type === 'png') return inspectPng(bytes)
  if (type === 'webp') return inspectWebp(bytes)
  return { metadata: false, location: false }
}

/** The same image without EXIF/XMP/IPTC/comments, pixels untouched. PDFs are returned as they are. */
export function removePhotoMetadata(bytes: Uint8Array): Uint8Array {
  const type = requireType(bytes)
  if (type === 'jpg') return stripJpeg(bytes)
  if (type === 'png') return stripPng(bytes)
  if (type === 'webp') return stripWebp(bytes)
  return bytes
}

/** Read a picked or camera file, refusing oversize files before loading them. */
export async function readPickedFile(file: Blob): Promise<Uint8Array> {
  if (file.size > ATTACHMENT_LIMIT) throw new VaultError('Each attachment must be under 15 MB.')
  return new Uint8Array(await file.arrayBuffer())
}

/** Store a photo or PDF and return its attachments/ path. Link it from a record with saveRecord(). */
export function addAttachment(files: VaultFiles, bytes: Uint8Array, metadata: MetadataChoice): string {
  if (bytes.length > ATTACHMENT_LIMIT) throw new VaultError('Each attachment must be under 15 MB.')
  if (metadata !== 'keep' && metadata !== 'remove') throw new VaultError('Choose whether to keep photo details.')
  const type = requireType(bytes)
  const stored = metadata === 'remove' ? removePhotoMetadata(bytes) : bytes
  const path = `attachments/${crypto.randomUUID()}.${type}`
  files[path] = stored
  validateFiles(files)
  return path
}

/** A stored attachment as a Blob typed from its signature, for an object URL or download. */
export function readAttachment(files: VaultFiles, path: string): Blob {
  if (!ATTACHMENT_PATH.test(path) || !files[path]) throw new VaultError('Attachment not found.')
  const bytes = files[path]
  return new Blob([bytes as BlobPart], { type: MIME[requireType(bytes)] })
}

/** Records that link this attachment. */
export function linkedFrom(files: VaultFiles, path: string): string[] {
  return Object.entries(files)
    .filter(([name]) => name.startsWith('records/'))
    .filter(([, bytes]) => (readRecord(new TextDecoder().decode(bytes)).meta.attachments ?? []).includes(path))
    .map(([name]) => name)
}

/** Delete an attachment that no record links. */
export function removeAttachment(files: VaultFiles, path: string): void {
  if (!ATTACHMENT_PATH.test(path) || !files[path]) throw new VaultError('Attachment not found.')
  if (linkedFrom(files, path).length) throw new VaultError('A record still uses this attachment. Remove it from the record first.')
  delete files[path]
}
