/**
 * Chat with the stored files. One question in, one answer out - no search, no tools:
 *   conversation id + file ids -> load the files from Firestore -> send files + question to the model.
 *
 * Which files: the ones attached to the conversation, any the user just attached, and any stored
 * file whose report date the question mentions ("compare with 14 Nov", "between 10 and 14 Nov",
 * "the latest report"). Pure helpers are exported for tests; runChat takes every outside effect as `deps`.
 */

import { extractDateFilter } from './dateFilter.js'
import { systemPrompt } from './prompts.js'
import { sheetToText, cutText, EXTRACT_CHARS } from '../ingest/extract.js'
import { groupFamilies, versionInfo, currentAndPrevious, effectiveDate, istDay } from './fileFamily.js'

// There is no limit on how many files a question can carry, only on what the model can read:
//  - PDFs go to the model as they are, and a request can carry about 20 MB of them (PDF_BYTES_BUDGET);
//  - spreadsheets / CSV / JSON go as text, and the text of all of them together is held to a character budget that is
//    shared out between them (contextCharBudget) - a file that does not fit whole is cut and the cut is reported.
// MAX_FILE_IDS_PER_REQUEST only guards the request itself against abuse; MAX_AUTO_SELECTED_FILES caps the files picked by
// a date or "latest / previous" wording in the question (a date shared by 14 files must not send all 14).
export const PDF_BYTES_BUDGET = 20 * 1024 * 1024
export const DEFAULT_CONTEXT_CHAR_BUDGET = 600000
export const MAX_FILE_IDS_PER_REQUEST = 500
export const MAX_AUTO_SELECTED_FILES = 5
const HISTORY_MESSAGES = 10
export const MAX_ANSWER_TOKENS = 1500
export const OPTION_CHAIN_MAX_TOKENS = 2500
/** Label put in front of an option chain block carried over from an earlier answer, so the model knows whose data it is. */
const inheritedNotice = (chosen) => {
  const which = chosen?.symbol ? `${chosen.symbol}${chosen.expiryDate ? ` expiry ${chosen.expiryDate}` : ''}` : 'the symbol in the heading below'
  return `NOTE: this option chain data is carried over from an EARLIER answer and was not fetched for this question. It is for ${which} only. If the question is about another symbol or expiry, say you do not have that data.`
}
const CUT_OFF_NOTE = '(The answer was cut off because it hit the length limit - ask me to continue, or ask for fewer points at a time.)'
export { sheetToText }

/** Characters of spreadsheet text one question may carry (env ASSISTANT_CONTEXT_CHAR_BUDGET; default sized for gpt-4.1-mini). */
export function contextCharBudget(env = process.env) {
  const n = Number(env.ASSISTANT_CONTEXT_CHAR_BUDGET)
  return Number.isFinite(n) && n >= 10000 ? Math.floor(n) : DEFAULT_CONTEXT_CHAR_BUDGET
}

/** Shares `budget` between files that want `wants[i]` characters each: equal shares, what a small file does not use goes to the others. */
export function allocateChars(wants, budget) {
  const share = wants.map(() => 0)
  let left = budget
  let open = wants.map((_, i) => i)
  while (open.length && left > 0) {
    const each = Math.floor(left / open.length)
    if (each <= 0) break
    const satisfied = open.filter((i) => wants[i] - share[i] <= each)
    if (!satisfied.length) {
      open.forEach((i) => { share[i] += each })
      left -= each * open.length
      break
    }
    for (const i of satisfied) {
      left -= wants[i] - share[i]
      share[i] = wants[i]
    }
    open = open.filter((i) => !satisfied.includes(i))
  }
  return share
}

export class ChatError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Stored files whose report date the question mentions -> { fileIds, note }. `note` goes to the model when a date has no file. */
export function chooseFilesByDate(message, library, { now = new Date() } = {}) {
  const filter = extractDateFilter(message, { now })
  const dated = library.filter((f) => effectiveDate(f))
  const available = [...new Set(dated.map((f) => effectiveDate(f)))].sort().reverse()
  const stored = `Stored report dates: ${available.slice(0, 15).join(', ') || 'none'}.`
  let matched = []
  let note = null
  if (filter.dates.length) {
    const missing = []
    for (const date of filter.dates) {
      const found = dated.filter((f) => effectiveDate(f) === date)
      if (found.length) matched.push(...found)
      else missing.push(date)
    }
    if (missing.length) note = `The user mentioned report date${missing.length > 1 ? 's' : ''} ${missing.join(', ')}, but no stored file has ${missing.length > 1 ? 'those dates' : 'that date'}. ${stored} Tell the user; do not guess.`
  } else if (filter.range) {
    matched = dated.filter((f) => effectiveDate(f) >= filter.range.from && effectiveDate(f) <= filter.range.to)
    if (!matched.length) note = `The user mentioned report dates ${filter.range.from} to ${filter.range.to}, but no stored file falls in that range. ${stored} Tell the user; do not guess.`
  }
  matched = [...matched].sort((a, b) => effectiveDate(a).localeCompare(effectiveDate(b))).slice(-MAX_AUTO_SELECTED_FILES)
  return { fileIds: matched.map((f) => f.id), note }
}

// "previous / latest" can name a document ("compare with the previous DII flows", "the latest report"), but "the previous
// message" or "explain the latest answer" point back into the chat: those phrases are removed before looking for version wording.
const PREVIOUS_RE = /\b(previous|prior|preceding)\b|\b(earlier|older)\s+(version|upload|report|file|copy|one|date|day)\b|\blast\s+(version|upload|time|report|file|copy)\b|\bbefore\s+(this|that|the\s+(latest|current|new))\b|\bsince\s+(the\s+)?(last|previous|earlier)\b/i
const CURRENT_RE = /\b(latest|newest|most recent)\b|\bcurrent\s+(version|upload|report|file|copy|one)\b|\bnew(ly)?\s+uploaded\b|\bjust\s+uploaded\b/i
// Phrases that point back into the chat itself.
const CONVERSATION_REF_RE = /\b(?:previous|prior|preceding|last|above|earlier|latest|recent)\s+(?:message|answer|response|reply|question|chat|conversation|output|explanation)s?\b/gi
// Words that say nothing about WHICH document is meant.
const GENERIC_WORDS = new Set(['report', 'reports', 'file', 'files', 'data', 'daily', 'copy', 'the', 'and', 'for', 'new', 'old', 'final'])

/**
 * "The current and the previous report", "what changed since the previous version", "the latest report":
 * picks the newest version of one document (and the one before it) -> { fileIds (oldest first), note, roles: {id: 'current'|'previous'} }.
 * Which document: the one whose name the question mentions, else the one(s) already in the conversation, else the newest upload.
 * Questions that name dates are left to chooseFilesByDate.
 */
export function chooseFilesByVersion(message, library, { conversationFiles = [], now = new Date() } = {}) {
  const text = String(message).replace(CONVERSATION_REF_RE, ' ')
  const wantsPrevious = PREVIOUS_RE.test(text)
  if (!wantsPrevious && !CURRENT_RE.test(text)) return { fileIds: [], note: null, roles: {} }
  const filter = extractDateFilter(message, { now })
  if (filter.dates.length || filter.range) return { fileIds: [], note: null, roles: {} }
  if (!library.length) return { fileIds: [], note: null, roles: {} }

  const families = groupFamilies(library)
  const words = new Set(String(message).toLowerCase().match(/[a-z0-9&]+/g) ?? [])
  // How well the question names a document: distinctive words matched, then any word matched ("report" too), then fewer words left over.
  const score = (key) => {
    const own = key.split(' ').filter((w) => w.length >= 2)
    const distinct = own.filter((w) => !GENERIC_WORDS.has(w) && words.has(w)).length
    const any = own.filter((w) => words.has(w)).length
    return distinct > 0 ? [distinct, any, -(own.length - any)] : [0, 0, 0]
  }
  const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const newestUpload = (key) => families.get(key).reduce((max, f) => (String(f.uploadedAt || '') > max ? String(f.uploadedAt || '') : max), '')
  const inConversation = new Set(conversationFiles.map((f) => [...families].find(([, files]) => files.some((x) => x.id === f.id))?.[0]).filter(Boolean))

  let keys = []
  const scored = [...families.keys()].map((k) => [k, score(k)])
  const best = scored.reduce((top, [, sc]) => (compare(sc, top) > 0 ? sc : top), [0, 0, 0])
  if (best[0] > 0) keys = scored.filter(([, sc]) => compare(sc, best) === 0).map(([k]) => k)
  if (keys.length > 1) {
    const narrowed = keys.filter((k) => inConversation.has(k))
    keys = narrowed.length ? narrowed : [keys.sort((a, b) => newestUpload(b).localeCompare(newestUpload(a)))[0]]
  }
  if (!keys.length) keys = [...inConversation]
  if (!keys.length) keys = [[...families.keys()].sort((a, b) => newestUpload(b).localeCompare(newestUpload(a)))[0]]

  const picked = []
  const roles = {}
  const notes = []
  for (const key of keys) {
    const { current, previous } = currentAndPrevious(families.get(key))
    if (previous && wantsPrevious) {
      picked.push(previous)
      roles[previous.id] = 'previous'
    }
    picked.push(current)
    roles[current.id] = 'current'
    if (wantsPrevious && !previous) notes.push(`Only one version of "${current.title}" is stored (report date ${effectiveDate(current)}), so there is no previous version to compare with. Tell the user to upload another version.`)
  }
  return { fileIds: picked.map((f) => f.id), note: notes.join(' ') || null, roles }
}

/**
 * Which files this question can send: every file, except PDFs beyond the PDF byte budget (the most recently attached PDFs win).
 * Returns { included (original order), dropped } - `dropped` are only PDFs that did not fit; the caller says so.
 */
export function selectFilesForRequest(files, { maxPdfBytes = PDF_BYTES_BUDGET } = {}) {
  const keep = new Set(files.map((f) => f.id))
  let bytes = 0
  for (let i = files.length - 1; i >= 0; i -= 1) {
    if (files[i].kind !== 'pdf') continue
    if (bytes + files[i].sizeBytes <= maxPdfBytes) bytes += files[i].sizeBytes
    else keep.delete(files[i].id)
  }
  return { included: files.filter((f) => keep.has(f.id)), dropped: files.filter((f) => !keep.has(f.id)) }
}

/**
 * Message content parts for the files: a label line each, then the PDF itself or the sheet as text.
 * The sheets' text shares `charBudget` (allocateChars); one that does not fit whole is cut and reported.
 * deps: getBytes(file); loadText(file) -> { text, truncated, totalChars? } | { unavailable } (default: read the bytes and convert, capped at EXTRACT_CHARS).
 * -> { parts, truncated: [{ ...file, coverage }] (coverage 0-1, or null when the file's full size is unknown), unreadable: [{ ...file, reason }] }
 */
export async function buildFileParts(files, { getBytes, loadText, versions = new Map(), charBudget = contextCharBudget() }) {
  const read = loadText ?? (async (file) => sheetToText(file, await getBytes(file), { maxChars: EXTRACT_CHARS }))
  const texts = new Map()
  for (const file of files) if (file.kind !== 'pdf') texts.set(file.id, await read(file))
  const sheets = files.filter((f) => texts.has(f.id) && !texts.get(f.id).unavailable)
  const shares = new Map(allocateChars(sheets.map((f) => texts.get(f.id).text.length), charBudget).map((n, i) => [sheets[i].id, n]))

  const parts = []
  const truncated = []
  const unreadable = []
  for (const [i, file] of files.entries()) {
    const uploaded = istDay(file.uploadedAt)
    const version = versions.get(file.id)
    const label = `File ${i + 1}: "${file.title}" (${file.fileName}); report date: ${file.reportDate || 'unknown'}${uploaded ? `; uploaded: ${uploaded}` : ''}${version && version.of > 1 ? `; version ${version.n} of ${version.of} of this document` : ''}`
    parts.push({ type: 'text', text: label })
    if (file.kind === 'pdf') {
      const bytes = await getBytes(file)
      parts.push({ type: 'file', file: { filename: file.fileName, file_data: `data:application/pdf;base64,${bytes.toString('base64')}` } })
      continue
    }
    const stored = texts.get(file.id)
    if (stored.unavailable) {
      parts.push({ type: 'text', text: `[This file is stored but its contents could not be read for you: ${stored.unavailable}. Say so; do not guess its contents.]` })
      unreadable.push({ ...file, reason: stored.unavailable })
      continue
    }
    const cut = cutText(stored.text, shares.get(file.id), { totalChars: stored.truncated ? stored.totalChars ?? null : null })
    parts.push({ type: 'text', text: cut.text })
    if (cut.truncated || stored.truncated) truncated.push({ ...file, coverage: cut.coverage })
  }
  return { parts, truncated, unreadable }
}

/** system -> files -> earlier messages -> the new question (with any note appended). The files come first so the prompt prefix stays stable between turns. */
export function buildMessages({ now, parts, history = [], message, note, optionChain = null, wordLimit = null }) {
  const messages = [{ role: 'system', content: systemPrompt({ now, wordLimit, hasOptionChain: Boolean(optionChain), hasFiles: parts.length > 0 }) }]
  if (parts.length) messages.push({ role: 'user', content: [{ type: 'text', text: 'These are the files attached to this conversation:' }, ...parts] })
  if (optionChain) messages.push({ role: 'user', content: optionChain })
  for (const m of history.slice(-HISTORY_MESSAGES)) if ((m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content) messages.push({ role: m.role, content: m.content.slice(0, 6000) })
  // Only a first question with nothing to work from is sent to the paperclip; a follow-up is answered from the conversation.
  const sourceNote = parts.length || optionChain ? null : history.length ? 'No file or option chain data comes with this question; answer from the conversation so far.' : 'No file is attached to this conversation yet. If the question needs a file, ask the user to attach one with the paperclip.'
  const notes = [note, sourceNote].filter(Boolean)
  messages.push({ role: 'user', content: notes.length ? `${message}\n\n[Note for the assistant, not written by the user: ${notes.join(' ')}]` : message })
  return messages
}

const brief = ({ id, title, reportDate, uploadedAt, kind, sizeBytes }) => ({ id, title, reportDate: reportDate ?? null, uploadedAt: uploadedAt ?? null, kind, sizeBytes })
const coverageText = (coverage) => (coverage == null ? 'only the first part read' : `about ${Math.max(1, Math.round(coverage * 100))}% read`)

/**
 * deps: conversations { create, get, setFiles, listMessages, appendMessages },
 *       files { list, getBytes, getText? (file -> the stored text of a sheet: { text, truncated, totalChars? } | { unavailable }) }, optionChain(context, now) -> text block (only called when the request has one), chat(messages, options) -> { message: { content }, usage }, logUsage?, now?
 */
export async function runChat({ conversationId, message, fileIds = [], optionChain = null, wordLimit = null }, deps) {
  const now = deps.now ?? new Date()
  let conversation = null
  if (conversationId) {
    conversation = await deps.conversations.get(conversationId)
    if (!conversation) throw new ChatError(404, 'Conversation not found')
  }
  const library = await deps.files.list()
  const byId = new Map(library.map((f) => [f.id, f]))
  if (fileIds.some((id) => !byId.has(id))) throw new ChatError(400, 'One of the attached files no longer exists')

  // The newest messages, oldest first. The newest user message also says what the last answer was based on.
  const history = conversation ? await deps.conversations.listMessages(conversation.id, { limit: HISTORY_MESSAGES, newest: true }) : []
  const lastUser = [...history].reverse().find((m) => m.role === 'user')

  const previous = (conversation?.fileIds ?? []).filter((id) => byId.has(id))
  const byDate = chooseFilesByDate(message, library, { now })
  const byVersion = chooseFilesByVersion(message, library, { conversationFiles: [...previous, ...fileIds].map((id) => byId.get(id)), now })
  const auto = { fileIds: [...new Set([...byDate.fileIds, ...byVersion.fileIds])], note: [byDate.note, byVersion.note].filter(Boolean).join(' ') || null }

  // Where this answer comes from:
  //  - an Option Chain question: the option chain data only (plus files attached to this very request); stored files, dates
  //    and "previous / latest" wording are not looked at;
  //  - a follow-up to an option chain answer (nothing new attached, no stored file asked for): the SAME data as that answer,
  //    saved with it, not a new fetch;
  //  - anything else: the files of the conversation, as before.
  const inherited = !optionChain && !fileIds.length && !auto.fileIds.length && !auto.note && typeof lastUser?.optionChainBlock === 'string' && lastUser.optionChainBlock ? lastUser : null
  const optionChainMode = Boolean(optionChain || inherited)
  const thisTurn = optionChain ? [...fileIds] : inherited ? [] : [...new Set([...fileIds, ...auto.fileIds])]
  const attached = [...new Set([...previous, ...thisTurn])] // what the conversation keeps
  const requestIds = optionChain ? [...fileIds] : inherited ? (lastUser.fileIds ?? []).filter((id) => byId.has(id)) : attached // what this question sees
  const { included, dropped } = selectFilesForRequest(requestIds.map((id) => byId.get(id)))
  const droppedNote = dropped.length ? `These PDFs were left out because a question can carry only about ${PDF_BYTES_BUDGET / 1024 / 1024} MB of PDFs: ${dropped.map((f) => `"${f.title}"`).join(', ')}. Tell the user, and suggest asking about fewer PDFs at a time.` : null

  const { parts, truncated, unreadable } = await buildFileParts(included, { getBytes: deps.files.getBytes, loadText: deps.files.getText, versions: versionInfo(library) })
  const truncatedNote = truncated.length ? `These files are longer than the model can read in one question, so only part of each was included: ${truncated.map((f) => `"${f.title}" (${coverageText(f.coverage)})`).join(', ')}. Say so if the answer might depend on the rest.` : null
  const unreadableNote = unreadable.length ? `These files could not be read: ${unreadable.map((f) => `"${f.title}" (${f.reason})`).join('; ')}. Tell the user.` : null
  // Fetched after the cheap checks above, so a bad conversation or file id never costs a Groww call.
  const optionChainBlock = optionChain ? await deps.optionChain(optionChain, now) : inherited ? `${inheritedNotice(inherited.optionChain)}\n${inherited.optionChainBlock}` : null
  const optionChainUsed = optionChain ?? (inherited ? inherited.optionChain ?? null : null)
  const notes = [optionChainMode ? null : auto.note, droppedNote, unreadableNote, truncatedNote].filter(Boolean).join(' ') || null
  const messages = buildMessages({ now, parts, history, message, note: notes, optionChain: optionChainBlock, wordLimit })

  // An option chain question can list several asks (a whole group), so it gets room for a longer answer.
  const reply = await deps.chat(messages, { maxTokens: optionChainMode ? OPTION_CHAIN_MAX_TOKENS : MAX_ANSWER_TOKENS, temperature: 0.2 })
  const raw = String(reply?.message?.content ?? '').trim()
  const cutOff = Boolean(raw) && reply?.finishReason === 'length'
  const answer = cutOff ? `${raw}\n\n${CUT_OFF_NOTE}` : raw
  if (!answer) throw new ChatError(502, 'The model returned an empty answer')

  if (!conversation) conversation = await deps.conversations.create({ title: message.slice(0, 60) })
  if (attached.length !== (conversation.fileIds ?? []).length || attached.some((id) => !(conversation.fileIds ?? []).includes(id))) await deps.conversations.setFiles(conversation.id, attached)
  await deps.conversations.appendMessages(conversation.id, [
    // The option chain data the answer used is saved with the question, so a follow-up can use the same data.
    { role: 'user', content: message, fileIds: inherited ? requestIds : thisTurn, ...(optionChainBlock ? { optionChain: optionChainUsed, optionChainBlock: inherited ? inherited.optionChainBlock : optionChainBlock } : {}) },
    { role: 'assistant', content: answer, usage: reply.usage ?? null },
  ])
  await deps.logUsage?.({ feature: 'file_chat', usage: reply.usage, metadata: { conversationId: conversation.id, files: included.length } })

  const newly = attached.filter((id) => !previous.includes(id))
  return {
    conversationId: conversation.id,
    answer,
    files: included.map(brief),
    newlyAttached: newly.map((id) => ({ ...brief(byId.get(id)), auto: !fileIds.includes(id), role: byVersion.roles[id] ?? null })),
    dropped: dropped.map(brief),
    truncated: truncated.map((f) => ({ ...brief(f), coverage: f.coverage })),
    unreadable: unreadable.map((f) => ({ ...brief(f), reason: f.reason })),
    optionChain: optionChainBlock ? { ...optionChainUsed, carriedOver: Boolean(inherited) } : null,
    answerCutOff: cutOff,
    usage: reply.usage ?? null,
  }
}
