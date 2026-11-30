import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import ExcelJS from 'exceljs'
import { splitIntoParts, joinParts, PART_BYTES } from '../filesFirestoreClient.js'
import crypto from 'node:crypto'
import { validateUpload, sniffContent, safeFileName, SINGLE_REQUEST_MAX_BYTES, CHUNK_BYTES } from '../ingest/uploadRequest.js'
import { detectReportDate, findDateIn, isoDate } from '../ingest/reportDate.js'
import { parseXlsx, parseCsvBuffer } from '../ingest/parseSheet.js'
import { registerFileRoutes } from '../fileRoutes.js'

const NOW = new Date('2026-11-23T00:00:00Z')

test('parts: split to <= 800 KB, join restores the exact bytes, empty gives no parts', () => {
  const big = Buffer.from(Array.from({ length: PART_BYTES * 2 + 123 }, (_, i) => i % 251))
  const parts = splitIntoParts(big)
  assert.deepEqual(parts.map((p) => p.length), [PART_BYTES, PART_BYTES, 123])
  assert.ok(joinParts(parts).equals(big))
  assert.equal(splitIntoParts(Buffer.alloc(0)).length, 0)
  assert.equal(splitIntoParts(Buffer.alloc(PART_BYTES)).length, 1)
})

test('report date: Indian day-first formats, names, compact, validity, filename before text', () => {
  const f = (s) => findDateIn(s, { now: NOW })
  assert.equal(f('FII_Report_2025-11-14'), '2025-11-14')
  assert.equal(f('FII DII 14-11-2025'), '2025-11-14')
  assert.equal(f('as on 14th Nov 2025'), '2025-11-14')
  assert.equal(f('Nov 14, 2025'), '2025-11-14')
  assert.equal(f('14-Nov-25'), '2025-11-14')
  assert.equal(f('fii_14112025'), '2025-11-14')
  assert.equal(f('31/02/2025'), null)
  assert.equal(isoDate(1999, 1, 1, { now: NOW }), null)
  assert.deepEqual(detectReportDate({ fileName: 'fii_14-11-2025.pdf', text: 'as on 10 Nov 2025' }, { now: NOW }), { date: '2025-11-14', source: 'filename' })
  assert.equal(detectReportDate({ fileName: 'report.pdf' }, { now: NOW }), null)
})

test('upload validation: type, size, date from header or file name, safe names', () => {
  const ok = { fileName: 'FII 14-11-2025.pdf', sizeBytes: 1000 }
  const good = validateUpload(ok, { now: NOW })
  assert.deepEqual([good.value.kind, good.value.mimeType, good.value.reportDate, good.value.reportDateSource, good.value.title], ['pdf', 'application/pdf', '2025-11-14', 'filename', 'FII 14-11-2025'])
  assert.equal(validateUpload({ ...ok, reportDate: '2025-11-10' }, { now: NOW }).value.reportDateSource, 'user')
  const undated = validateUpload({ fileName: 'notes.csv', sizeBytes: 5 }, { now: new Date('2025-11-20T20:00:00Z') }).value
  assert.deepEqual([undated.reportDate, undated.reportDateSource], ['2025-11-21', 'upload'], 'no date anywhere: the upload day in IST')
  assert.equal(validateUpload({ fileName: 'a.xlsx', sizeBytes: 5 }).value.kind, 'sheet')
  assert.match(validateUpload({ fileName: 'x.exe', sizeBytes: 5 }).error, /Unsupported/)
  assert.equal(validateUpload({ ...ok, sizeBytes: 5e9 }).value.sizeBytes, 5e9, 'there is no size limit')
  assert.equal(CHUNK_BYTES % PART_BYTES, 0, 'a chunk is a whole number of storage parts')
  assert.match(validateUpload({ ...ok, sizeBytes: 0 }).error, /empty/)
  assert.match(validateUpload({ ...ok, reportDate: '2025-13-45' }, { now: NOW }).error, /valid date/)
  assert.equal(safeFileName('../../etc/passwd'), 'passwd')
  assert.equal(safeFileName('a<b>c?.pdf'), 'a_b_c_.pdf')
})

test('content sniffing: pdf / xlsx / csv must look like what the extension says', () => {
  assert.equal(sniffContent(Buffer.from('%PDF-1.4 ...'), 'pdf'), null)
  assert.match(sniffContent(Buffer.from('<html>'), 'pdf'), /not a valid PDF/)
  assert.equal(sniffContent(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]), 'xlsx'), null)
  assert.match(sniffContent(Buffer.from('hello'), 'xlsx'), /not a valid .xlsx/)
  assert.equal(sniffContent(Buffer.from('a,b\n1,2'), 'csv'), null)
  assert.match(sniffContent(Buffer.from([97, 0, 98]), 'csv'), /CSV/)
})

test('sheet parsing: markdown tables, header repeated every 40 rows, formulas resolved, csv with BOM', async () => {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('FII Data')
  sheet.addRow(['Date', 'Segment', 'Net'])
  for (let i = 1; i <= 90; i += 1) sheet.addRow([new Date(Date.UTC(2025, 10, 1)), `seg|${i}`, { formula: 'A1', result: i * 10 }])
  workbook.addWorksheet('Empty')
  const parsed = await parseXlsx(Buffer.from(await workbook.xlsx.writeBuffer()))
  assert.equal(parsed.pageCount, 3)
  assert.equal(parsed.pages[0].label, 'FII Data rows 2-41')
  assert.ok(parsed.pages[1].text.startsWith('| Date | Segment | Net |'))
  assert.match(parsed.pages[0].text, /\| 2025-11-01 \| seg\\\|1 \| 10 \|/)
  const csv = parseCsvBuffer(Buffer.from('﻿Symbol,Lot\nVEDL,1150\nITC,1725\n'))
  assert.match(csv.pages[0].text, /\| VEDL \| 1150 \|/)
})

// NSE's participant-wise OI file: the title row is wrapped in doubled quotes and padded with commas, and the rows below have a different width.
const NSE_PARTICIPANT_OI = [
  '""Participant wise Open Interest (no. of contracts) in Equity Derivatives as on Nov 17, 2026"",,,,,,,,,,,,,,',
  'Client Type,Future Index Long,Future Index Short,Future Stock Long,Future Stock Short       ,Total Long Contracts      ,Total Short Contracts',
  'Client,170907,115613,3180794,391846,11749181,8263239',
  'FII,65568,130691,3629602,2645357,6157158,5025104',
  'TOTAL,318229,318229,7990802,7990802,24000000,24000000',
  '',
].join('\r\n')

test('csv parsing: the NSE participant OI file (doubled quotes in the title row) is readable, and its numbers are kept as written', () => {
  const parsed = parseCsvBuffer(Buffer.from(NSE_PARTICIPANT_OI))
  assert.equal(parsed.pageCount, 1)
  assert.match(parsed.pages[0].text, /Participant wise Open Interest/)
  assert.match(parsed.pages[0].text, /\| FII \| 65568 \| 130691 \| 3629602 \| 2645357 \| 6157158 \| 5025104 \|/)
  // ordinary quoted fields still work
  assert.match(parseCsvBuffer(Buffer.from('Name,Note\n"Tata, Sons","say ""hi"""\n')).pages[0].text, /\| Tata, Sons \| say "hi" \|/)
})

// ---- routes, with an in-memory store ----
function memoryStore() {
  const files = new Map()
  const uploads = new Map()
  const chunkData = new Map()
  const extracts = new Map()
  let n = 0
  return {
    files,
    uploads,
    extracts,
    createUpload: async (data) => { const id = `upload${String(++n).padStart(8, '0')}`; const u = { id, ...data, chunks: {}, expiresAt: new Date(Date.now() + 3600000).toISOString() }; uploads.set(id, u); chunkData.set(id, new Map()); return u },
    getUpload: async (id) => uploads.get(id) ?? null,
    putChunk: async (upload, i, buffer) => { chunkData.get(upload.id).set(i, buffer); upload.chunks[i] = { bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') } },
    finishUpload: async (upload, meta) => { const bytes = Buffer.concat([...chunkData.get(upload.id).keys()].sort((a, b) => a - b).map((k) => chunkData.get(upload.id).get(k))); const f = { id: upload.id, ...meta, partCount: 1, deleted: false, uploadedAt: new Date(2026, 10, ++n).toISOString(), bytes }; files.set(f.id, f); uploads.delete(upload.id); return f },
    discardUpload: async (id) => { uploads.delete(id); chunkData.delete(id) },
    readPrefix: async (file, max) => files.get(file.id).bytes.subarray(0, max),
    getExtract: async (id) => extracts.get(id) ?? null,
    saveExtract: async (id, e) => { extracts.set(id, e) },
    createFile: async (meta, buffer) => { const id = `file${String(++n).padStart(8, '0')}`; const f = { id, ...meta, partCount: 1, deleted: false, uploadedAt: new Date(2026, 10, n).toISOString(), bytes: buffer }; files.set(id, f); return f },
    getFile: async (id) => files.get(id) ?? null,
    getFileBytes: async (f) => (files.get(f.id) ?? { bytes: Buffer.concat([...chunkData.get(f.id).keys()].sort((a, b) => a - b).map((k) => chunkData.get(f.id).get(k))) }).bytes,
    listFiles: async () => [...files.values()].filter((f) => !f.deleted).reverse(),
    findFileBySha256: async (sha, date = null) => [...files.values()].find((f) => f.sha256 === sha && !f.deleted && (f.reportDate ?? null) === date) ?? null,
    updateFile: async (id, fields) => Object.assign(files.get(id), fields),
    softDeleteFile: async (id) => { files.get(id).deleted = true },
  }
}
async function start() {
  const store = memoryStore()
  const app = express()
  app.use(express.json())
  registerFileRoutes(app, { store })
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)) })
  return { store, base: `http://localhost:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
}
const upload = (base, name, body, headers = {}) => fetch(`${base}/files`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), ...headers }, body })

test('POST /files: stores, detects the date, dedupes by content, rejects bad type / fake PDF / empty / over the single-request size (that goes in chunks)', async () => {
  const { base, store, close } = await start()
  const pdf = Buffer.from('%PDF-1.4 hello world')
  const created = await upload(base, 'FII 14-11-2025.pdf', pdf)
  assert.equal(created.status, 201)
  const body = await created.json()
  assert.deepEqual([body.file.title, body.file.reportDate, body.file.kind, body.file.sizeBytes], ['FII 14-11-2025', '2025-11-14', 'pdf', pdf.length])
  assert.ok(!('sha256' in body.file) && !('bytes' in body.file))
  assert.ok(store.files.get(body.file.id).bytes.equals(pdf))
  const again = await (await upload(base, 'FII 14-11-2025 (1).pdf', pdf)).json()
  assert.equal(again.duplicate, true)
  assert.equal(again.file.id, body.file.id)
  assert.equal(store.files.size, 1)
  assert.deepEqual([again.version, again.siblings], [{ n: 1, of: 1 }, []])
  // The same bytes for another date are the next version of the same document, not a duplicate.
  const v2 = await upload(base, 'FII 20-11-2025.pdf', pdf)
  assert.equal(v2.status, 201)
  const v2body = await v2.json()
  assert.deepEqual([v2body.duplicate, v2body.file.reportDate, v2body.version, v2body.siblings.map((s) => s.reportDate)], [false, '2025-11-20', { n: 2, of: 2 }, ['2025-11-14']])
  assert.equal((await (await upload(base, 'FII 20-11-2025.pdf', pdf)).json()).duplicate, true, 'same bytes and same date: reused')
  assert.equal(store.files.size, 2)
  store.files.delete(v2body.file.id)
  const dated = await upload(base, 'other.pdf', Buffer.from('%PDF-1.4 different'), { 'x-report-date': '2025-11-10', 'x-title': encodeURIComponent('My report') })
  assert.deepEqual([(await dated.json()).file.reportDate], ['2025-11-10'])
  assert.equal((await upload(base, 'x.exe', Buffer.from('MZ'))).status, 400)
  assert.equal((await upload(base, 'fake.pdf', Buffer.from('<html>nope</html>'))).status, 422)
  assert.equal((await upload(base, 'e.pdf', Buffer.alloc(0))).status, 400)
  assert.equal((await upload(base, 'bad.pdf', Buffer.from('%PDF-1.4 x'), { 'x-report-date': '2025-99-99' })).status, 400)
  const huge = await upload(base, 'big.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(SINGLE_REQUEST_MAX_BYTES + 2 * 1024 * 1024)]))
  assert.equal(huge.status, 413)
  assert.match((await huge.json()).error, /too large for one request.*9 MB.*in pieces/)
  assert.equal((await fetch(`${base}/files`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' })).status, 400)
  close()
})

test('POST /files: spreadsheets are checked for readability; csv and xlsx accepted', async () => {
  const { base, close } = await start()
  assert.equal((await upload(base, 'rates.csv', Buffer.from('Symbol,Lot\nVEDL,1150\n'))).status, 201)
  assert.equal((await upload(base, 'empty.csv', Buffer.from('\n\n'))).status, 422)
  const nse = await upload(base, 'fao_participant_oi_17112026.csv', Buffer.from(NSE_PARTICIPANT_OI))
  assert.equal(nse.status, 201)
  assert.equal((await nse.json()).file.reportDate, '2026-11-17')
  const workbook = new ExcelJS.Workbook()
  workbook.addWorksheet('S').addRows([['a', 'b'], [1, 2]])
  assert.equal((await upload(base, 'ok 2025-11-14.xlsx', Buffer.from(await workbook.xlsx.writeBuffer()))).status, 201)
  const corrupt = await upload(base, 'corrupt.xlsx', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('garbage')]))
  assert.equal(corrupt.status, 422)
  assert.match((await corrupt.json()).error, /^Could not read the spreadsheet: .+/)
  // A CSV is sent to the model as text, so one that a strict CSV parser rejects (unterminated quote) is still accepted.
  const messy = 'Symbol,Note\nNIFTY,"unterminated\nBANKNIFTY,ok\n'
  assert.throws(() => parseCsvBuffer(Buffer.from(messy)))
  assert.equal((await upload(base, 'messy_17112026.csv', Buffer.from(messy))).status, 201)
  assert.equal((await upload(base, 'blank.csv', Buffer.from('﻿  \r\n'))).status, 422)
  close()
})

test('files API: list, rename / re-date, clear the date, download, soft delete, id and date validation', async () => {
  const { base, close } = await start()
  const { file } = await (await upload(base, 'r.pdf', Buffer.from('%PDF-1.4 abc'))).json()
  assert.equal((await (await fetch(`${base}/files`)).json()).files.length, 1)
  const patch = (body) => fetch(`${base}/files/${file.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const renamed = await (await patch({ title: ' New title ', reportDate: '2025-11-14' })).json()
  assert.deepEqual([renamed.file.title, renamed.file.reportDate, renamed.file.reportDateSource], ['New title', '2025-11-14', 'user'])
  assert.equal((await (await patch({ reportDate: null })).json()).file.reportDate, null)
  assert.equal((await patch({ title: '  ' })).status, 400)
  assert.equal((await patch({ reportDate: '14/11/2025' })).status, 400)
  const download = await fetch(`${base}/files/${file.id}/download`)
  assert.equal(download.headers.get('content-type'), 'application/pdf')
  assert.match(download.headers.get('content-disposition'), /r\.pdf/)
  assert.equal(Buffer.from(await download.arrayBuffer()).toString(), '%PDF-1.4 abc')
  assert.equal((await fetch(`${base}/files/bad!`)).status, 404)
  assert.equal((await fetch(`${base}/files/bad!`, { method: 'DELETE' })).status, 400)
  assert.equal((await fetch(`${base}/files/${file.id}`, { method: 'DELETE' })).status, 200)
  assert.equal((await fetch(`${base}/files/${file.id}/download`)).status, 404)
  assert.equal((await (await fetch(`${base}/files`)).json()).files.length, 0)
  close()
})

test('files: the NSE report name is stored from X-Report-Name, learned by a duplicate upload, editable and public', async () => {
  const { base, store, close } = await start()
  const pdf = Buffer.from('%PDF-1.4 report name')
  const plain = await (await upload(base, 'a.pdf', pdf)).json()
  assert.equal(plain.file.reportName, null)
  const named = await (await upload(base, 'a.pdf', pdf, { 'x-report-name': encodeURIComponent('F&O – FII Derivatives Statistics') })).json()
  assert.equal(named.duplicate, true)
  assert.equal(named.file.reportName, 'F&O – FII Derivatives Statistics')
  assert.equal(store.files.size, 1)
  const first = await (await upload(base, 'b.pdf', Buffer.from('%PDF-1.4 other'), { 'x-report-name': encodeURIComponent('  Bhavcopy  ') })).json()
  assert.equal(first.file.reportName, 'Bhavcopy')
  const patched = await (await fetch(`${base}/files/${first.file.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reportName: 'Participant OI' }) })).json()
  assert.equal(patched.file.reportName, 'Participant OI')
  const cleared = await (await fetch(`${base}/files/${first.file.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reportName: '' }) })).json()
  assert.equal(cleared.file.reportName, null)
  assert.equal((await fetch(`${base}/files/${first.file.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reportName: 5 }) })).status, 400)
  assert.deepEqual((await (await fetch(`${base}/files`)).json()).files.map((f) => f.reportName).sort(), [null, 'F&O – FII Derivatives Statistics'].sort())
  close()
})

const SheetJS = await import('xlsx')
const workbookBytes = (bookType, tag = '') => {
  const ws = SheetJS.utils.aoa_to_sheet([['Participant', 'Long', 'Short'], ['FII', 150000, 90000], ['DII', 80000, 120000 + [...tag].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) % 9973]]) // tag: makes the bytes differ so a second upload is not a duplicate
  const wb = SheetJS.utils.book_new()
  SheetJS.utils.book_append_sheet(wb, ws, 'OI')
  return Buffer.from(SheetJS.write(wb, { type: 'buffer', bookType }))
}

test('POST /files: every Excel family (xlsx, xlsm, xltx, xls, xlt, xlsb, ods), CSV in any encoding and JSON are accepted', async () => {
  const { base, store, close } = await start()
  for (const [ext, bookType] of [['xlsx', 'xlsx'], ['xlsm', 'xlsm'], ['xltx', 'xlsx'], ['xls', 'biff8'], ['xlt', 'biff8'], ['xlsb', 'xlsb'], ['ods', 'ods']]) {
    const res = await upload(base, `book-${ext}.${ext}`, workbookBytes(bookType, ext))
    assert.equal(res.status, 201, `${ext}: ${res.status}`)
    const { file } = await res.json()
    assert.equal(file.kind, 'sheet')
  }
  const csvText = 'Name,Amount\nCafé,₹100\n'
  assert.equal((await upload(base, 'utf16.csv', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csvText, 'utf16le')]))).status, 201, 'UTF-16 CSV (has NUL bytes)')
  assert.equal((await upload(base, 'cp1252.csv', Buffer.from('Name,City\nJosé,Zürich\n', 'latin1'))).status, 201)
  assert.equal((await upload(base, 'semicolon.csv', Buffer.from('a;b\n1;2\n'))).status, 201)
  const json = await upload(base, 'rows.json', Buffer.from(JSON.stringify([{ a: 1 }, { a: 2 }])))
  assert.equal(json.status, 201)
  assert.deepEqual([(await json.json()).file.kind], ['json'])
  assert.equal([...store.files.values()].find((f) => f.fileName === 'book-xlsm.xlsm').mimeType, 'application/vnd.ms-excel.sheet.macroEnabled.12')
  close()
})

test('POST /files: a wrong extension, a fake workbook, broken JSON and empty data are refused with a reason', async () => {
  const { base, close } = await start()
  assert.equal((await upload(base, 'fake.xls', Buffer.from('<table><tr><td>1</td></tr></table>'))).status, 422)
  assert.equal((await upload(base, 'fake.xlsx', workbookBytes('biff8'))).status, 422, 'a binary .xls renamed .xlsx is not a zip')
  assert.equal((await upload(base, 'fake.xls', workbookBytes('xlsx'))).status, 422, 'an .xlsx renamed .xls is not an OLE file')
  const broken = await upload(base, 'broken.json', Buffer.from('{"a": '))
  assert.equal(broken.status, 422)
  assert.match((await broken.json()).error, /not valid JSON/)
  assert.equal((await upload(base, 'bin.json', Buffer.from([0x7b, 0, 0, 0x7d]))).status, 422)
  assert.equal((await upload(base, 'blank.csv', Buffer.from('  \n'))).status, 422)
  assert.equal((await upload(base, 'x.docx', Buffer.from('PK\x03\x04'))).status, 400)
  const empty = SheetJS.utils.book_new()
  SheetJS.utils.book_append_sheet(empty, SheetJS.utils.aoa_to_sheet([]), 'Empty')
  assert.equal((await upload(base, 'empty.xls', Buffer.from(SheetJS.write(empty, { type: 'buffer', bookType: 'biff8' })))).status, 422)
  close()
})

// ---- chunked upload: any size ----
const json = (base, method, path, body) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
const putChunk = (base, id, n, body) => fetch(`${base}/files/uploads/${id}/chunks/${n}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body })
const csvOfSize = (bytes) => { const line = '2026-11-23,SYMBOL,123.45\n'; return Buffer.from(`Date,Symbol,Close\n${line.repeat(Math.ceil(bytes / line.length))}`).subarray(0, bytes) }
const chunksOf = (buf) => Array.from({ length: Math.ceil(buf.length / CHUNK_BYTES) }, (_, i) => buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES))

test('chunked upload: a file of any size is stored in pieces - out of order, a repeated piece, resume, then complete', async () => {
  const { base, store, close } = await start()
  const whole = csvOfSize(2 * CHUNK_BYTES + 1000) // 3 chunks
  const init = await json(base, 'POST', '/files/uploads', { fileName: 'participant_oi_17112026.csv', sizeBytes: whole.length, reportName: 'F&O - Participant-wise Open Interest' })
  assert.equal(init.status, 201)
  const { uploadId, chunkBytes, chunkCount } = await init.json()
  assert.deepEqual([chunkBytes, chunkCount], [CHUNK_BYTES, 3])
  const pieces = chunksOf(whole)
  assert.equal((await putChunk(base, uploadId, 2, pieces[2])).status, 200, 'the last (short) chunk first')
  assert.equal((await putChunk(base, uploadId, 0, pieces[0])).status, 200)
  assert.equal((await putChunk(base, uploadId, 0, pieces[0])).status, 200, 'sending a chunk again is harmless')
  const status = await (await json(base, 'GET', `/files/uploads/${uploadId}`)).json()
  assert.deepEqual(status.received, [0, 2], 'a dropped connection can resume with chunk 1')
  const early = await json(base, 'POST', `/files/uploads/${uploadId}/complete`)
  assert.equal(early.status, 409)
  assert.deepEqual((await early.json()).missing, [1])
  assert.equal(store.files.size, 0, 'nothing shows up in the library until it is complete')
  await putChunk(base, uploadId, 1, pieces[1])
  const done = await json(base, 'POST', `/files/uploads/${uploadId}/complete`)
  assert.equal(done.status, 201)
  const body = await done.json()
  assert.deepEqual([body.file.fileName, body.file.reportDate, body.file.sizeBytes, body.file.reportName], ['participant_oi_17112026.csv', '2026-11-17', whole.length, 'F&O - Participant-wise Open Interest'])
  assert.ok(store.files.get(body.file.id).bytes.equals(whole), 'the stored bytes are exactly the file')
  assert.equal(store.uploads.size, 0)
  assert.match(store.extracts.get(body.file.id).text, /^Date,Symbol,Close/, 'the text the AI reads is saved with the file')
  // The same file again (any chunking of the same bytes) is the same document.
  const again = await json(base, 'POST', '/files/uploads', { fileName: 'participant_oi_17112026.csv', sizeBytes: whole.length })
  const id2 = (await again.json()).uploadId
  for (const [i, piece] of chunksOf(whole).entries()) await putChunk(base, id2, i, piece)
  const dup = await (await json(base, 'POST', `/files/uploads/${id2}/complete`)).json()
  assert.deepEqual([dup.duplicate, dup.file.id], [true, body.file.id])
  assert.equal(store.files.size, 1)
  assert.equal(store.uploads.size, 0, 'the duplicate upload was discarded')
  close()
})

test('chunked upload: a file above the full-parse size is stored without being parsed, its text a preview of the first lines', async () => {
  const { base, store, close } = await start()
  const whole = csvOfSize(3 * CHUNK_BYTES + 5) // ~19.7 MB
  const { uploadId } = await (await json(base, 'POST', '/files/uploads', { fileName: 'big_17112026.csv', sizeBytes: whole.length })).json()
  for (const [i, piece] of chunksOf(whole).entries()) assert.equal((await putChunk(base, uploadId, i, piece)).status, 200)
  const done = await json(base, 'POST', `/files/uploads/${uploadId}/complete`)
  assert.equal(done.status, 201)
  const { file } = await done.json()
  assert.equal(file.sizeBytes, whole.length)
  const extract = store.extracts.get(file.id)
  assert.equal(extract.truncated, true)
  assert.equal(extract.totalChars, whole.length)
  assert.ok(extract.text.length < 305000)
  close()
})

test('chunked upload: a one-chunk file has the same hash as POST /files, so it is found as a duplicate of it', async () => {
  const { base, store, close } = await start()
  const pdf = Buffer.from('%PDF-1.4 same bytes')
  const first = await (await upload(base, 'FII 14-11-2025.pdf', pdf)).json()
  const { uploadId } = await (await json(base, 'POST', '/files/uploads', { fileName: 'FII 14-11-2025.pdf', sizeBytes: pdf.length })).json()
  await putChunk(base, uploadId, 0, pdf)
  const done = await (await json(base, 'POST', `/files/uploads/${uploadId}/complete`)).json()
  assert.deepEqual([done.duplicate, done.file.id], [true, first.file.id])
  assert.equal(store.files.size, 1)
  close()
})

test('chunked upload: refusals - bad start, wrong chunk size or number, a fake file, unknown or expired upload, an unreadable workbook', async () => {
  const { base, store, close } = await start()
  assert.equal((await json(base, 'POST', '/files/uploads', { fileName: 'x.exe', sizeBytes: 10 })).status, 400)
  assert.equal((await json(base, 'POST', '/files/uploads', { fileName: 'a.csv', sizeBytes: 0 })).status, 400)
  assert.equal((await json(base, 'POST', '/files/uploads', { fileName: 'a.csv', sizeBytes: '10' })).status, 400)
  assert.equal((await json(base, 'POST', '/files/uploads', { fileName: 'a.csv', sizeBytes: 5e12 })).status, 201, 'no size limit')
  const { uploadId } = await (await json(base, 'POST', '/files/uploads', { fileName: 'a.csv', sizeBytes: CHUNK_BYTES + 10 })).json()
  assert.equal((await putChunk(base, uploadId, 0, Buffer.from('short'))).status, 400, 'a full chunk must be exactly chunkBytes')
  assert.equal((await putChunk(base, uploadId, 2, Buffer.alloc(10))).status, 400, 'chunk number out of range')
  assert.equal((await putChunk(base, uploadId, 'x', Buffer.alloc(10))).status, 400)
  assert.equal((await fetch(`${base}/files/uploads/bad!/chunks/0`, { method: 'PUT', body: 'x' })).status, 400)
  assert.equal((await fetch(`${base}/files/uploads/${'a'.repeat(20)}`)).status, 404)
  const fake = await (await json(base, 'POST', '/files/uploads', { fileName: 'fake.pdf', sizeBytes: 20 })).json()
  const sniffed = await putChunk(base, fake.uploadId, 0, Buffer.from('<html>not a pdf!!!!!'))
  assert.equal(sniffed.status, 422)
  assert.equal(store.uploads.has(fake.uploadId), false, 'a fake file is thrown away at its first chunk')
  const old = await (await json(base, 'POST', '/files/uploads', { fileName: 'old.csv', sizeBytes: 5 })).json()
  store.uploads.get(old.uploadId).expiresAt = new Date(Date.now() - 1000).toISOString()
  assert.equal((await putChunk(base, old.uploadId, 0, Buffer.from('a,b\n1'))).status, 410)
  const bad = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('garbage')])
  const wb = await (await json(base, 'POST', '/files/uploads', { fileName: 'corrupt.xlsx', sizeBytes: bad.length })).json()
  await putChunk(base, wb.uploadId, 0, bad)
  const corrupt = await json(base, 'POST', `/files/uploads/${wb.uploadId}/complete`)
  assert.equal(corrupt.status, 422)
  assert.match((await corrupt.json()).error, /Could not read the spreadsheet/)
  assert.equal(store.files.size, 0)
  close()
})

test('POST /files saves the text the AI will read next to the file; a PDF has none', async () => {
  const { base, store, close } = await start()
  const csv = await (await upload(base, 'rates_17112026.csv', Buffer.from('Symbol,Lot\nVEDL,1150\n'))).json()
  assert.deepEqual(store.extracts.get(csv.file.id), { text: 'Symbol,Lot\nVEDL,1150\n', truncated: false })
  const pdf = await (await upload(base, 'r.pdf', Buffer.from('%PDF-1.4 x'))).json()
  assert.equal(store.extracts.has(pdf.file.id), false)
  close()
})
