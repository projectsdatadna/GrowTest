/**
 * Uploaded files (PDF / Excel / CSV), stored in Firestore.
 *
 *   files/{fileId}               metadata: title, fileName, mimeType, kind ('pdf'|'sheet'), reportDate,
 *                                sizeBytes, sha256, partCount, uploadedAt, deleted
 *   files/{fileId}/parts/{00000} { data: Bytes } - the file's bytes in ~800 KB parts, because a Firestore
 *                                document is limited to 1 MiB
 *   files/{fileId}/extract/text  { text, truncated, totalChars? } | { unavailable } - what the model reads of a sheet / CSV / JSON
 *   fileUploads/{uploadId}       a chunked upload in progress (the id is the future file id): meta, chunk count, which chunks
 *                                arrived (bytes + sha256), expiresAt. Deleted when the upload completes; an abandoned one
 *                                is swept (parts included) by cleanupExpiredUploads.
 *
 * Files are kept until someone deletes them; delete is a soft flag (the bytes stay). The metadata
 * document is written LAST, so a half-written upload never shows up in the library.
 */

import crypto from 'node:crypto'
import admin from 'firebase-admin'
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore'
import { PART_BYTES } from './ingest/uploadRequest.js'

if (admin.apps.length === 0) admin.initializeApp({ projectId: 'dev-cogniglob' })
const db = getFirestore(admin.app(), 'groww-dashboard')

export const FILES_COLLECTION = 'files'
export { PART_BYTES }
const PARTS_PER_BATCH = 5 // ~4 MB per commit, well under Firestore's 10 MiB request limit

const iso = (value) => value?.toDate?.().toISOString() ?? value ?? null
const serialize = (doc) => {
  const data = doc.data()
  return { id: doc.id, ...data, uploadedAt: iso(data.uploadedAt), deletedAt: iso(data.deletedAt) }
}

/** Buffer -> Buffer[] of at most `size` bytes (a zero-length buffer gives no parts). */
export function splitIntoParts(buffer, size = PART_BYTES) {
  const parts = []
  for (let i = 0; i < buffer.length; i += size) parts.push(buffer.subarray(i, i + size))
  return parts
}
export const joinParts = (parts) => Buffer.concat(parts)

/** Stores the bytes, then the metadata. Returns the new file's metadata (with id). */
export async function createFile(meta, buffer) {
  const ref = db.collection(FILES_COLLECTION).doc()
  const parts = splitIntoParts(buffer)
  for (let i = 0; i < parts.length; i += PARTS_PER_BATCH) {
    const batch = db.batch()
    parts.slice(i, i + PARTS_PER_BATCH).forEach((data, j) => batch.set(ref.collection('parts').doc(String(i + j).padStart(5, '0')), { data }))
    await batch.commit()
  }
  await ref.set({ ...meta, partCount: parts.length, deleted: false, uploadedAt: FieldValue.serverTimestamp() })
  return serialize(await ref.get())
}

export async function getFile(id) {
  const snapshot = await db.collection(FILES_COLLECTION).doc(id).get()
  return snapshot.exists ? serialize(snapshot) : null
}

export async function getFiles(ids) {
  if (!ids.length) return []
  const snapshots = await db.getAll(...ids.map((id) => db.collection(FILES_COLLECTION).doc(id)))
  return snapshots.filter((s) => s.exists).map(serialize)
}

/** The file's bytes, reassembled and checked against its recorded size. */
export async function getFileBytes(file) {
  const snapshot = await db.collection(FILES_COLLECTION).doc(file.id).collection('parts').orderBy('__name__').get()
  const buffer = joinParts(snapshot.docs.map((d) => Buffer.from(d.data().data)))
  if (buffer.length !== file.sizeBytes) throw new Error(`File "${file.title}" is incomplete in storage (${buffer.length} of ${file.sizeBytes} bytes)`)
  return buffer
}

// Newest upload first; deleted files hidden. Filtered in memory (the library is small) so no index is needed.
export async function listFiles({ includeDeleted = false, limit = 500 } = {}) {
  const snapshot = await db.collection(FILES_COLLECTION).orderBy('uploadedAt', 'desc').limit(2000).get()
  return snapshot.docs.map(serialize).filter((f) => includeDeleted || !f.deleted).slice(0, limit)
}

// The same bytes uploaded for another date are a new version, so a match needs the same date too.
export async function findFileBySha256(sha256, reportDate = null) {
  const snapshot = await db.collection(FILES_COLLECTION).where('sha256', '==', sha256).limit(50).get()
  return snapshot.docs.map(serialize).find((f) => !f.deleted && (f.reportDate ?? null) === (reportDate ?? null)) ?? null
}

export async function updateFile(id, fields) {
  await db.collection(FILES_COLLECTION).doc(id).update(fields)
  return getFile(id)
}

export async function softDeleteFile(id) {
  await db.collection(FILES_COLLECTION).doc(id).update({ deleted: true, deletedAt: FieldValue.serverTimestamp() })
}

// ---------- chunked uploads (any file size): a chunk is CHUNK_BYTES = a whole number of parts, so part ids follow from the chunk number ----------

export const UPLOADS_COLLECTION = 'fileUploads'
export const UPLOAD_TTL_MS = 24 * 3600 * 1000
const PARTS_PER_CHUNK_ID = (chunkBytes) => chunkBytes / PART_BYTES

const uploadOf = (doc) => {
  const data = doc.data()
  return { id: doc.id, ...data, createdAt: iso(data.createdAt), expiresAt: iso(data.expiresAt) }
}

/** Starts an upload: { meta, sizeBytes, chunkBytes, chunkCount } -> the stored upload (with its id = the future file id). */
export async function createUpload(data) {
  const ref = db.collection(UPLOADS_COLLECTION).doc()
  await ref.set({ ...data, chunks: {}, createdAt: FieldValue.serverTimestamp(), expiresAt: Timestamp.fromMillis(Date.now() + UPLOAD_TTL_MS) })
  return uploadOf(await ref.get())
}

export async function getUpload(id) {
  const snapshot = await db.collection(UPLOADS_COLLECTION).doc(id).get()
  return snapshot.exists ? uploadOf(snapshot) : null
}

/** Stores chunk `n` (its parts get ids n * partsPerChunk + j, so sending it again overwrites it) and records it. Returns its sha256. */
export async function putChunk(upload, n, buffer) {
  const parts = splitIntoParts(buffer)
  const first = n * PARTS_PER_CHUNK_ID(upload.chunkBytes)
  const files = db.collection(FILES_COLLECTION).doc(upload.id).collection('parts')
  for (let i = 0; i < parts.length; i += PARTS_PER_BATCH) {
    const batch = db.batch()
    parts.slice(i, i + PARTS_PER_BATCH).forEach((data, j) => batch.set(files.doc(String(first + i + j).padStart(5, '0')), { data }))
    await batch.commit()
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
  await db.collection(UPLOADS_COLLECTION).doc(upload.id).update({ [`chunks.${n}`]: { bytes: buffer.length, sha256 } })
  return sha256
}

/** Every chunk has arrived: writes the file's metadata document (LAST, so a half-written upload never shows up) and drops the upload record. */
export async function finishUpload(upload, meta) {
  const ref = db.collection(FILES_COLLECTION).doc(upload.id)
  await ref.set({ ...meta, partCount: Math.ceil(upload.sizeBytes / PART_BYTES), deleted: false, uploadedAt: FieldValue.serverTimestamp() })
  await db.collection(UPLOADS_COLLECTION).doc(upload.id).delete()
  return serialize(await ref.get())
}

async function deleteParts(fileId) {
  const parts = db.collection(FILES_COLLECTION).doc(fileId).collection('parts')
  for (;;) {
    const snapshot = await parts.limit(200).get()
    if (snapshot.empty) return
    const batch = db.batch()
    snapshot.docs.forEach((d) => batch.delete(d.ref))
    await batch.commit()
  }
}

/** Throws an upload away: its parts and its record (a duplicate of a stored file, or one that expired). */
export async function discardUpload(id) {
  await deleteParts(id)
  await db.collection(UPLOADS_COLLECTION).doc(id).delete()
}

/** Sweeps expired uploads (abandoned halfway). Best effort, a few per call. Returns how many were removed. */
export async function cleanupExpiredUploads(limit = 3) {
  const snapshot = await db.collection(UPLOADS_COLLECTION).where('expiresAt', '<', Timestamp.now()).limit(limit).get()
  for (const doc of snapshot.docs) await discardUpload(doc.id)
  return snapshot.size
}

/** The first `maxBytes` of a file, reading only the parts that hold them (a preview of a huge file never loads all of it). */
export async function readPrefix(file, maxBytes) {
  const count = Math.max(1, Math.ceil(maxBytes / PART_BYTES))
  const snapshot = await db.collection(FILES_COLLECTION).doc(file.id).collection('parts').orderBy('__name__').limit(count).get()
  return Buffer.concat(snapshot.docs.map((d) => Buffer.from(d.data().data))).subarray(0, maxBytes)
}

export async function getExtract(id) {
  const snapshot = await db.collection(FILES_COLLECTION).doc(id).collection('extract').doc('text').get()
  return snapshot.exists ? snapshot.data() : null
}

export async function saveExtract(id, extract) {
  // A Firestore document holds 1 MiB: an extract (300k characters) fits unless it is mostly multi-byte text - then it is trimmed.
  let text = extract.text
  while (typeof text === 'string' && Buffer.byteLength(text) > 900000) text = text.slice(0, Math.floor(text.length * 0.9))
  await db.collection(FILES_COLLECTION).doc(id).collection('extract').doc('text').set({ ...extract, ...(text !== undefined ? { text } : {}) })
}
