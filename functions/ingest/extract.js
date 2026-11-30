/**
 * A stored spreadsheet / data file -> the text the model reads (and the bounded preview of a very large one).
 *
 *   sheetToText      the whole file as text, cut at `maxChars` on a line / block boundary, with a note saying how much is shown
 *   cutText          the same cut for text that was already built (a share of the per-question budget)
 *   extractForModel  what is stored with a file at upload time (files/{id}/extract/text): sheetToText for files that can be
 *                    parsed safely in memory, a bounded preview for the huge ones, or { unavailable } when it cannot be read
 *
 * There is no limit on the size of an uploaded file, but the model can only read so much: the text of a file is capped
 * (EXTRACT_CHARS) and the per-question budget (chatEngine.js) is shared out between the files. Whatever is cut is always
 * reported (`truncated`, `coverage`), never dropped silently. Pure apart from the loaders passed in.
 */

import { parseWorkbook, parseWithSheetJs, parseJsonBuffer } from './parseSheet.js'
import { decodeText, hasUtf16Bom } from './text.js'
import { FULL_PARSE_MAX_BYTES } from './uploadRequest.js'

// The text kept per file: ~170k tokens at worst (numbers tokenize at roughly 1.7 characters per token) and still inside one Firestore document.
export const EXTRACT_CHARS = 300000
// A huge workbook is read for its first rows only; this many per sheet is more than EXTRACT_CHARS holds.
export const PREVIEW_SHEET_ROWS = 4000
// JSON is parsed whole, so a bigger one than this is not previewed.
export const JSON_PREVIEW_MAX_BYTES = 2 * FULL_PARSE_MAX_BYTES
// A workbook is unzipped in memory to read its first rows; beyond this size that could take the function down, so it is not attempted.
export const WORKBOOK_PREVIEW_MAX_BYTES = 60 * 1024 * 1024

const extensionOf = (name) => (/\.([A-Za-z0-9]+)$/.exec(name || '')?.[1] || '').toLowerCase()

const cutAtLine = (text, max) => {
  const head = text.slice(0, max)
  return head.slice(0, Math.max(head.lastIndexOf('\n'), 0) || max)
}

const truncateBlocks = (blocks, maxChars) => {
  let text = ''
  let shown = 0
  for (const block of blocks) {
    if (text.length + block.length + 2 > maxChars && shown > 0) break
    text += (shown ? '\n\n' : '') + block
    shown += 1
  }
  if (text.length > maxChars) text = cutAtLine(text, maxChars)
  const truncated = shown < blocks.length || text.length < blocks[0].length
  const totalChars = blocks.reduce((n, b) => n + b.length, 0) + 2 * (blocks.length - 1)
  return truncated
    ? { text: `${text}\n[truncated - showing ${shown} of ${blocks.length} sections; the rest of the file is not included]`, truncated: true, totalChars }
    : { text, truncated: false }
}

const cutLines = (raw, maxChars) => {
  if (raw.length <= maxChars) return { text: raw, truncated: false }
  const text = cutAtLine(raw, maxChars)
  return { text: `${text}\n[truncated - showing the first ${text.split('\n').length} of ${raw.split('\n').length} lines; the rest of the file is not included]`, truncated: true, totalChars: raw.length }
}

/**
 * A spreadsheet or data file as text for the model -> { text, truncated, totalChars? } (totalChars: the whole file's text, only when cut).
 * CSV is sent as it is (compact); Excel of any kind (.xlsx .xlsm .xls .xlsb .ods ...) as markdown tables, one block per
 * sheet / 40-row range; JSON as tables when it is an array of records, otherwise pretty-printed.
 * `preview`: the workbook is huge - read only its first PREVIEW_SHEET_ROWS rows per sheet (SheetJS, no full parse).
 */
export async function sheetToText(file, buffer, { maxChars = EXTRACT_CHARS, preview = false } = {}) {
  if (/\.csv$/i.test(file.fileName)) return cutLines(decodeText(buffer), maxChars)
  if (/\.json$/i.test(file.fileName)) {
    const { pages, text } = parseJsonBuffer(buffer)
    if (!pages.length) return cutLines(text, maxChars)
    const blocks = pages.map((p) => `### ${p.label}\n${p.text}`)
    if (text) blocks.push(`### Other fields\n${text}`)
    return truncateBlocks(blocks, maxChars)
  }
  if (preview) {
    const { pages, rowsCut } = parseWithSheetJs(buffer, { sheetRows: PREVIEW_SHEET_ROWS })
    const cut = truncateBlocks(pages.map((p) => `### ${p.label}\n${p.text}`), maxChars)
    // More rows exist than were read: the whole file's size is not known, only that this is the start of it.
    return rowsCut && !cut.truncated ? { text: `${cut.text}\n[truncated - only the first ${PREVIEW_SHEET_ROWS} rows of each sheet were read; the rest of the file is not included]`, truncated: true } : cut
  }
  const { pages } = await parseWorkbook(buffer, file.fileName)
  return truncateBlocks(pages.map((p) => `### ${p.label}\n${p.text}`), maxChars)
}

/**
 * Text that is already built (a file's stored extract) cut to `maxChars` for this question -> { text, truncated, coverage }.
 * `coverage` = the share (0-1) of the whole file that is now shown, or null when the file's full size is not known.
 * `totalChars` = the whole file's text length when the stored extract was itself cut.
 */
export function cutText(text, maxChars, { totalChars = null } = {}) {
  const whole = totalChars ?? text.length
  // A stored preview that says it was cut but not by how much (a workbook read for its first rows only) has no known share.
  const marked = totalChars == null && /\[truncated/.test(text)
  if (text.length <= maxChars) return { text, truncated: totalChars != null || marked, coverage: totalChars != null ? Math.min(1, text.length / totalChars) : marked ? null : 1 }
  const shown = cutAtLine(text, maxChars)
  const coverage = totalChars != null || !marked ? Math.min(1, shown.length / whole) : null
  const note = coverage != null ? `only the first ${Math.max(1, Math.round(coverage * 100))}% of this file is included` : 'only the first part of this file is included'
  return { text: `${shown}\n[truncated - ${note}; the rest of the file is not included]`, truncated: true, coverage }
}

/** The first `maxBytes` of a text file cut back to a whole line (and a whole UTF-16 unit), so it still decodes. */
const wholeLines = (buffer) => {
  if (hasUtf16Bom(buffer)) return buffer.subarray(0, buffer.length - (buffer.length % 2))
  const end = buffer.lastIndexOf(10)
  return end > 0 ? buffer.subarray(0, end + 1) : buffer
}

/**
 * What is stored with a file at upload time, so a chat turn never has to download and parse a big file again.
 * file = { fileName, sizeBytes }. loaders: getBytes() -> the whole file, readPrefix(maxBytes) -> its first bytes.
 * -> { text, truncated, totalChars? } | { unavailable: reason } | null (a PDF: nothing to extract).
 */
export async function extractForModel(file, { getBytes, readPrefix }) {
  const extension = extensionOf(file.fileName)
  if (extension === 'pdf') return null
  try {
    if (extension === 'csv') {
      if (file.sizeBytes <= FULL_PARSE_MAX_BYTES) return await sheetToText(file, await getBytes())
      // A huge CSV is never read whole: its first lines are the preview; its size stands in for the text length.
      const head = wholeLines(await readPrefix(EXTRACT_CHARS * 4))
      const cut = cutLines(decodeText(head), EXTRACT_CHARS)
      return { text: cut.truncated ? cut.text : `${cut.text}\n[truncated - only the first part of this file is included; the rest of the file is not included]`, truncated: true, totalChars: Math.max(file.sizeBytes, cut.text.length) }
    }
    if (extension === 'json') {
      if (file.sizeBytes > JSON_PREVIEW_MAX_BYTES) return { unavailable: `this JSON file is ${Math.round(file.sizeBytes / 1048576)} MB, too large to read for the AI - upload it as CSV or split it` }
      return await sheetToText(file, await getBytes())
    }
    if (file.sizeBytes > WORKBOOK_PREVIEW_MAX_BYTES) return { unavailable: `this workbook is ${Math.round(file.sizeBytes / 1048576)} MB, too large to read for the AI - save it as CSV (or split it) and upload that` }
    return await sheetToText(file, await getBytes(), { preview: file.sizeBytes > FULL_PARSE_MAX_BYTES })
  } catch (error) {
    return { unavailable: `${file.sizeBytes > FULL_PARSE_MAX_BYTES ? 'this very large workbook could not be read for the AI - save it as CSV' : 'it could not be read'} (${String(error.message).slice(0, 120)})` }
  }
}

/**
 * The stored text of a sheet file: the copy saved at upload time, else (a file stored before extracts existed) built now
 * from the bytes and saved for the next question. store: { getFileBytes(file), readPrefix(file, maxBytes), getExtract?(id), saveExtract?(id, extract) }.
 * A failed save never fails the question.
 */
export async function loadStoredText(store, file) {
  const cached = await store.getExtract?.(file.id)
  if (cached) return cached
  const extract = (await extractForModel(file, { getBytes: () => store.getFileBytes(file), readPrefix: (n) => store.readPrefix(file, n) })) ?? { text: '', truncated: false }
  try {
    await store.saveExtract?.(file.id, extract)
  } catch (error) {
    console.error(`Could not save the text extract of ${file.id}:`, error.message)
  }
  return extract
}
