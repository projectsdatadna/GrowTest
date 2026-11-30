/**
 * File library API: upload, list, rename / re-date, download, delete.
 *
 *   POST   /files          the raw file as the request body (up to SINGLE_REQUEST_MAX_BYTES); headers X-File-Name (URI-encoded),
 *                          optional X-Report-Date (YYYY-MM-DD), X-Title and X-Report-Name
 *                          (the NSE report the file is for, URI-encoded). A file with the same
 *                          contents as an existing one is not stored twice.
 *   Any size - sent in chunks, each stored as it arrives (no size limit; a chunk is CHUNK_BYTES):
 *   POST   /files/uploads                       { fileName, sizeBytes, reportDate?, title?, reportName? } -> { uploadId, chunkBytes, chunkCount, received }
 *   GET    /files/uploads/:id                   -> { chunkBytes, chunkCount, received: [chunk numbers] }  (to resume)
 *   PUT    /files/uploads/:id/chunks/:n         the chunk as the raw body; sending it again is harmless
 *   POST   /files/uploads/:id/complete          -> the same answer as POST /files
 *   GET    /files          newest first
 *   PATCH  /files/:id      { title?, reportDate?, reportName? }
 *   GET    /files/:id/download
 *   DELETE /files/:id      soft delete
 */

import crypto from 'node:crypto'
import express from 'express'
import * as defaultStore from './filesFirestoreClient.js'
import { validateUpload, sniffContent, extensionOf, cleanReportName, SINGLE_REQUEST_MAX_BYTES, CHUNK_BYTES, FULL_PARSE_MAX_BYTES } from './ingest/uploadRequest.js'
import { extractForModel } from './ingest/extract.js'
import { isoDate } from './ingest/reportDate.js'
import { parseWorkbook, parseJsonBuffer } from './ingest/parseSheet.js'
import { decodeText } from './ingest/text.js'
import { versionInfo } from './assistant/fileFamily.js'

const ID = /^[A-Za-z0-9]{10,40}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** What the browser sees of a file. */
export const publicFile = ({ id, title, fileName, mimeType, kind, reportDate, reportDateSource, reportName, sizeBytes, uploadedAt }) => ({ id, title, fileName, mimeType, kind, reportDate: reportDate ?? null, reportDateSource: reportDateSource ?? null, reportName: reportName ?? null, sizeBytes, uploadedAt })

const decodeHeader = (value) => {
  try {
    return decodeURIComponent(String(value ?? ''))
  } catch {
    return String(value ?? '')
  }
}

/**
 * Is a file of this type readable? -> null, or { status, error }. Done on the whole file only up to FULL_PARSE_MAX_BYTES:
 * a bigger workbook is not parsed here (that could exhaust the function's memory) - it is stored, and the AI reads a bounded preview.
 */
async function readabilityProblem(buffer, value, extension) {
  if (extension === 'csv') {
    // A CSV goes to the model as plain text (ingest/extract.js sheetToText), so it is not parsed here:
    // a strict parser would reject files the model reads fine. Only blank files are refused.
    if (!decodeText(buffer.subarray(0, 1024 * 1024)).trim()) return { status: 422, error: 'The spreadsheet has no data' }
  } else if (buffer.length > FULL_PARSE_MAX_BYTES) {
    return null
  } else if (extension === 'json') {
    // JSON is shown to the model as a table or pretty-printed, so it has to parse.
    try {
      parseJsonBuffer(buffer)
    } catch (err) {
      return { status: 422, error: `This is not valid JSON: ${err.message}`.slice(0, 300) }
    }
  } else if (value.kind === 'sheet') {
    // Any Excel-family workbook is converted to tables for the model, so it has to be readable.
    try {
      const parsed = await parseWorkbook(buffer, value.fileName)
      if (!parsed.pages.length) return { status: 422, error: 'The spreadsheet has no data' }
    } catch (err) {
      return { status: 422, error: `Could not read the spreadsheet: ${err.message}`.slice(0, 300) }
    }
  }
  return null
}

export function registerFileRoutes(app, { store = defaultStore } = {}) {
  const rawBody = (limit) => express.raw({ type: () => true, limit })
  const readRaw = (limit, tooLarge) => (req, res, next) =>
    rawBody(limit)(req, res, (err) => {
      if (!err) return next()
      res.status(err.status === 413 ? 413 : 400).json({ error: err.status === 413 ? tooLarge : 'Could not read the upload' })
    })
  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      console.error(`Error in ${req.method} ${req.path}:`, error.message)
      if (!res.headersSent) res.status(500).json({ error: error.message })
    }
  }
  const withFile = (handler) => guard(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(400).json({ error: 'Invalid file id' })
    const file = await store.getFile(req.params.id)
    if (!file || file.deleted) return res.status(404).json({ error: 'File not found' })
    await handler(req, res, file)
  })

  // The text the model will read of a sheet, stored with the file so a question never has to parse it again. Best effort: it is rebuilt on first use if this fails.
  const saveExtract = async (file, getBytes, readPrefix) => {
    if (!store.saveExtract || file.kind === 'pdf') return
    try {
      const extract = await extractForModel(file, { getBytes, readPrefix })
      if (extract) await store.saveExtract(file.id, extract)
    } catch (error) {
      console.error(`Could not extract the text of ${file.id}:`, error.message)
    }
  }

  // The answer of a stored (or already stored) file: the file, its version among the library's, and the other versions.
  const storedResponse = async (res, stored, existing) => {
    const library = await store.listFiles()
    const versions = versionInfo(library)
    const version = versions.get(stored.id) ?? { n: 1, of: 1, familyKey: null }
    const siblings = library.filter((f) => f.id !== stored.id && versions.get(f.id)?.familyKey === version.familyKey).map(({ id, reportDate, uploadedAt }) => ({ id, reportDate: reportDate ?? null, uploadedAt }))
    res.status(existing ? 200 : 201).json({ status: existing ? 'DUPLICATE' : 'SUCCESS', duplicate: Boolean(existing), file: publicFile(stored), version: { n: version.n, of: version.of }, siblings })
  }
  // The same file uploaded again (with a report name it did not have yet) keeps its copy and just learns the name.
  const named = async (existing, reportName) => (existing && reportName && !existing.reportName ? store.updateFile(existing.id, { reportName }) : existing)

  app.post(
    '/files',
    readRaw(SINGLE_REQUEST_MAX_BYTES + 1024 * 1024, `This file is too large for one request (over ${SINGLE_REQUEST_MAX_BYTES / 1024 / 1024} MB) - upload it in pieces with POST /files/uploads`),
    guard(async (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: 'Send the file as the raw request body' })
      const buffer = req.body
      const { error, value } = validateUpload({ fileName: decodeHeader(req.headers['x-file-name']), sizeBytes: buffer.length, reportDate: req.headers['x-report-date'], title: decodeHeader(req.headers['x-title']) || undefined, reportName: decodeHeader(req.headers['x-report-name']) })
      if (error) return res.status(400).json({ error })
      const extension = extensionOf(value.fileName)
      const sniffed = sniffContent(buffer, extension)
      if (sniffed) return res.status(422).json({ error: sniffed })
      const problem = await readabilityProblem(buffer, value, extension)
      if (problem) return res.status(problem.status).json({ error: problem.error })
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
      const existing = await store.findFileBySha256(sha256, value.reportDate)
      const kept = await named(existing, value.reportName)
      const stored = kept ?? (await store.createFile({ ...value, sha256, ownerId: null }, buffer))
      if (!kept) await saveExtract(stored, async () => buffer, async (n) => buffer.subarray(0, n))
      await storedResponse(res, stored, existing)
    })
  )

  // ---- chunked upload: any size ----
  const uploadFor = async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(400).json({ error: 'Invalid upload id' }) && null
    const upload = await store.getUpload(req.params.id)
    if (!upload) return res.status(404).json({ error: 'Upload not found - it may have expired; start again' }) && null
    if (upload.expiresAt && Date.parse(upload.expiresAt) < Date.now()) {
      await store.discardUpload(upload.id)
      return res.status(410).json({ error: 'This upload expired - start again' }) && null
    }
    return upload
  }
  const received = (upload) => Object.keys(upload.chunks ?? {}).map(Number).sort((a, b) => a - b)
  const chunkSize = (upload, n) => (n < upload.chunkCount - 1 ? upload.chunkBytes : upload.sizeBytes - (upload.chunkCount - 1) * upload.chunkBytes)

  app.post('/files/uploads', guard(async (req, res) => {
    const { fileName, sizeBytes, reportDate, title, reportName } = req.body || {}
    const { error, value } = validateUpload({ fileName, sizeBytes: Number.isInteger(sizeBytes) ? sizeBytes : NaN, reportDate, title, reportName })
    if (error) return res.status(400).json({ error })
    store.cleanupExpiredUploads?.().catch((err) => console.error('Upload cleanup failed:', err.message)) // abandoned uploads of earlier days, a few per call
    const upload = await store.createUpload({ meta: value, sizeBytes, chunkBytes: CHUNK_BYTES, chunkCount: Math.ceil(sizeBytes / CHUNK_BYTES) })
    res.status(201).json({ status: 'SUCCESS', uploadId: upload.id, chunkBytes: upload.chunkBytes, chunkCount: upload.chunkCount, received: [] })
  }))

  app.get('/files/uploads/:id', guard(async (req, res) => {
    const upload = await uploadFor(req, res)
    if (upload) res.json({ status: 'SUCCESS', uploadId: upload.id, chunkBytes: upload.chunkBytes, chunkCount: upload.chunkCount, received: received(upload) })
  }))

  app.put('/files/uploads/:id/chunks/:n', readRaw(CHUNK_BYTES + 1024 * 1024, 'The chunk is larger than expected'), guard(async (req, res) => {
    const upload = await uploadFor(req, res)
    if (!upload) return
    const n = Number(req.params.n)
    if (!Number.isInteger(n) || n < 0 || n >= upload.chunkCount) return res.status(400).json({ error: `Chunk number must be 0 to ${upload.chunkCount - 1}` })
    if (!Buffer.isBuffer(req.body) || req.body.length !== chunkSize(upload, n)) return res.status(400).json({ error: `Chunk ${n} must be exactly ${chunkSize(upload, n)} bytes` })
    if (n === 0) {
      const sniffed = sniffContent(req.body, extensionOf(upload.meta.fileName))
      if (sniffed) {
        await store.discardUpload(upload.id)
        return res.status(422).json({ error: sniffed })
      }
    }
    await store.putChunk(upload, n, req.body)
    res.json({ status: 'SUCCESS', chunk: n, received: new Set([...received(upload), n]).size, chunkCount: upload.chunkCount })
  }))

  app.post('/files/uploads/:id/complete', guard(async (req, res) => {
    const upload = await uploadFor(req, res)
    if (!upload) return
    const missing = Array.from({ length: upload.chunkCount }, (_, i) => i).filter((i) => upload.chunks?.[i]?.bytes !== chunkSize(upload, i))
    if (missing.length) return res.status(409).json({ error: `${missing.length} chunk(s) are missing - send them, then complete again`, missing })
    // Same bytes -> same hash as POST /files for a one-chunk file, so those are still found as duplicates; bigger files hash their chunk hashes.
    const hashes = Array.from({ length: upload.chunkCount }, (_, i) => upload.chunks[i].sha256)
    const sha256 = hashes.length === 1 ? hashes[0] : crypto.createHash('sha256').update(`chunked:${hashes.join(',')}`).digest('hex')
    const { meta } = upload
    const existing = await store.findFileBySha256(sha256, meta.reportDate)
    if (existing) {
      await store.discardUpload(upload.id)
      return storedResponse(res, await named(existing, meta.reportName), existing)
    }
    const probe = { id: upload.id, title: meta.title, fileName: meta.fileName, sizeBytes: upload.sizeBytes }
    let whole = null // the file's bytes, only loaded when the file is small enough to check and extract in memory
    const getBytes = async () => (whole ??= await store.getFileBytes(probe))
    if (upload.sizeBytes <= FULL_PARSE_MAX_BYTES) {
      const problem = await readabilityProblem(await getBytes(), meta, extensionOf(meta.fileName))
      if (problem) {
        await store.discardUpload(upload.id)
        return res.status(problem.status).json({ error: problem.error })
      }
    }
    const stored = await store.finishUpload(upload, { ...meta, sha256, ownerId: null })
    // Small files and CSVs get their text extracted now; a huge workbook is read the first time a question needs it.
    if (extensionOf(meta.fileName) === 'csv' || upload.sizeBytes <= FULL_PARSE_MAX_BYTES) await saveExtract(stored, getBytes, (n) => store.readPrefix(stored, n))
    await storedResponse(res, stored, null)
  }))

  app.get('/files', guard(async (_req, res) => {
    const files = await store.listFiles()
    const versions = versionInfo(files)
    res.json({ status: 'SUCCESS', total: files.length, files: files.map((f) => ({ ...publicFile(f), version: { n: versions.get(f.id).n, of: versions.get(f.id).of }, documentKey: versions.get(f.id).familyKey })) })
  }))

  app.patch('/files/:id', withFile(async (req, res, file) => {
    const { title, reportDate, reportName } = req.body || {}
    const fields = {}
    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim()) return res.status(400).json({ error: 'The title must not be empty' })
      fields.title = title.trim().slice(0, 200)
    }
    if (reportName !== undefined) {
      if (reportName !== null && typeof reportName !== 'string') return res.status(400).json({ error: 'The report name must be text' })
      fields.reportName = cleanReportName(reportName) || null
    }
    if (reportDate !== undefined) {
      if (reportDate === null || reportDate === '') Object.assign(fields, { reportDate: null, reportDateSource: null })
      else {
        const m = DATE.test(String(reportDate)) ? String(reportDate).split('-').map(Number) : null
        const date = m ? isoDate(...m) : null
        if (!date) return res.status(400).json({ error: 'The report date must be a valid date, YYYY-MM-DD' })
        Object.assign(fields, { reportDate: date, reportDateSource: 'user' })
      }
    }
    if (!Object.keys(fields).length) return res.json({ status: 'SUCCESS', file: publicFile(file) })
    res.json({ status: 'SUCCESS', file: publicFile(await store.updateFile(file.id, fields)) })
  }))

  app.get('/files/:id/download', withFile(async (_req, res, file) => {
    const bytes = await store.getFileBytes(file)
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`)
    res.send(bytes)
  }))

  app.delete('/files/:id', withFile(async (_req, res, file) => {
    await store.softDeleteFile(file.id)
    res.json({ status: 'SUCCESS' })
  }))
}
