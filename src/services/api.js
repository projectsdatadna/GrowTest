import axios from 'axios'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5055'

const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Documents / FII / chatbot live on the same server locally. In production they are served by a
// dedicated long-running function (uploads and agent runs outlast the main API's limits), so
// they have their own base URL, falling back to the main one.
export const ASSISTANT_BASE_URL = import.meta.env.VITE_ASSISTANT_API_BASE_URL || API_BASE_URL
const assistantClient = axios.create({ baseURL: ASSISTANT_BASE_URL, headers: { 'Content-Type': 'application/json' } })

// Persist the Groww access token pasted in from the Greek Analysis tab -
// every Groww-dependent route (including the unattended watchlistTick
// scheduler) reads this same stored value server-side.
export const saveGrowwAccessToken = async (access_token) => {
  try {
    const response = await apiClient.post('/groww-access-token', { access_token })
    return response.data
  } catch (error) {
    console.error('Error saving Groww access token:', error)
    throw error
  }
}

// Get the canonical underlying-symbol list for the searchable dropdown
export const getUnderlyingSymbols = async () => {
  try {
    const response = await apiClient.get('/underlying-symbols')
    return response.data
  } catch (error) {
    console.error('Error fetching underlying symbols:', error)
    throw error
  }
}

// Get current quote for a symbol
export const getCurrentQuote = async (symbol, exchange = 'NSE') => {
  try {
    const response = await apiClient.get('/quote', {
      params: {
        symbol,
        exchange,
      },
    })
    return response.data
  } catch (error) {
    console.error('Error fetching current quote:', error)
    throw error
  }
}

// Get option chain for a symbol
export const getOptionChain = async (underlying_symbol, exchange = 'NSE', expiry_date = null) => {
  try {
    const params = {
      underlying_symbol,
      exchange,
    }
    
    if (expiry_date) {
      params.expiry_date = expiry_date
    }
    
    const response = await apiClient.get('/option-chain', {
      params,
    })
    return response.data
  } catch (error) {
    console.error('Error fetching option chain:', error)
    throw error
  }
}

// Analyze option chain within a +/- points range, with full Greeks, via AI
export const analyzeOptionChainRange = async (data) => {
  try {
    const response = await apiClient.post('/analyze-option-chain-range', data)
    return response.data
  } catch (error) {
    console.error('Error analyzing option chain range:', error)
    throw error
  }
}

// Compare two Greek Analysis snapshots (e.g. latest vs ~15 min prior) for an AI trend inference
export const compareOptionChainSnapshots = async (previous, latest, promptType = 'master_prompt') => {
  try {
    const response = await apiClient.post('/compare-option-chain-snapshots', { previous, latest, prompt_type: promptType })
    return response.data
  } catch (error) {
    console.error('Error comparing option chain snapshots:', error)
    throw error
  }
}

// List saved option-chain analysis snapshots (lightweight metadata only), optionally filtered by underlying symbol
export const getOptionChainSnapshots = async (underlying_symbol, limit = 50) => {
  try {
    const response = await apiClient.get('/option-chain-snapshots', {
      params: { underlying_symbol, limit },
    })
    return response.data
  } catch (error) {
    console.error('Error fetching option chain snapshots:', error)
    throw error
  }
}

// Get one full saved snapshot by ID (for feeding into compareOptionChainSnapshots)
export const getOptionChainSnapshotById = async (id) => {
  try {
    const response = await apiClient.get(`/option-chain-snapshots/${id}`)
    return response.data
  } catch (error) {
    console.error('Error fetching option chain snapshot:', error)
    throw error
  }
}

// Regenerates a saved snapshot's AI analysis from its own filtered_strikes
// (no previous-snapshot context) and persists it back - used by the Compare
// tab to upgrade a legacy-schema snapshot to the full institutional report.
export const regenerateSnapshotAnalysis = async (id, promptType = 'master_prompt') => {
  try {
    const response = await apiClient.post(`/option-chain-snapshots/${id}/regenerate-analysis`, { prompt_type: promptType })
    return response.data
  } catch (error) {
    console.error('Error regenerating snapshot analysis:', error)
    throw error
  }
}

// Watchlist - server-driven tracking (see functions/watchlistScheduler.js).
// The background job only refreshes snapshot data - AI analysis is
// triggered on demand via generateWatchlistAnalysis below.
export const addWatchlistEntry = async ({ underlying_symbol, exchange, expiry_date, points_range }) => {
  try {
    const response = await apiClient.post('/watchlist', { underlying_symbol, exchange, expiry_date, points_range })
    return response.data
  } catch (error) {
    console.error('Error adding watchlist entry:', error)
    throw error
  }
}

export const getWatchlistEntries = async () => {
  try {
    const response = await apiClient.get('/watchlist')
    return response.data
  } catch (error) {
    console.error('Error fetching watchlist entries:', error)
    throw error
  }
}

export const removeWatchlistEntry = async (id) => {
  try {
    const response = await apiClient.delete(`/watchlist/${id}`)
    return response.data
  } catch (error) {
    console.error('Error removing watchlist entry:', error)
    throw error
  }
}

export const getLatestWatchlistAnalysis = async (watchlistId, tier) => {
  try {
    const response = await apiClient.get(`/watchlist/${watchlistId}/analysis/${tier}`)
    return response.data
  } catch (error) {
    console.error('Error fetching watchlist analysis:', error)
    throw error
  }
}

// Triggers a fresh AI comparison (current vs ~tier-minutes-ago snapshot) for
// one entry's tier - the only way this feature calls AI now that the
// background job is pure data-refresh. promptType is 'master_prompt' or
// 'summarized_recommendations'; only that one style is computed.
export const generateWatchlistAnalysis = async (watchlistId, tier, promptType) => {
  try {
    const response = await apiClient.post(`/watchlist/${watchlistId}/analysis/${tier}/generate`, { prompt_type: promptType })
    return response.data
  } catch (error) {
    console.error('Error generating watchlist analysis:', error)
    throw error
  }
}

// The automatic Difference-column comparison - refreshed by watchlistTick
// itself on this tier's own cadence, unlike the full report above which only
// updates on demand.
export const getWatchlistDifference = async (watchlistId, tier) => {
  try {
    const response = await apiClient.get(`/watchlist/${watchlistId}/difference/${tier}`)
    return response.data
  } catch (error) {
    console.error('Error fetching watchlist difference:', error)
    throw error
  }
}

// Get AI inference
export const getAIInference = async (data) => {
  try {
    const response = await apiClient.post('/ai/inference', data)
    return response.data
  } catch (error) {
    console.error('Error getting AI inference:', error)
    throw error
  }
}

// datetime-local inputs give 'YYYY-MM-DDTHH:mm' - Groww's own API (and this
// app's backend, which parses it as IST wall-clock time) wants
// 'YYYY-MM-DD HH:MM:SS'.
const toGrowwDateTimeParam = (datetimeLocalValue) => `${datetimeLocalValue.replace('T', ' ')}:00`

// Historical Chart - fetches (and, server-side, stores) OHLC candles for a
// symbol/exchange/interval/date-range on demand, matching Groww's own
// start_time/end_time contract directly (no invented "count" parameter).
// Backed by GET /historical-data, which checks Firestore first and only
// calls Groww for what's missing/stale.
export const getHistoricalCandles = async (symbol, { exchange = 'NSE', interval = '1day', startTime, endTime }) => {
  try {
    const response = await apiClient.get('/historical-data', {
      params: { symbol, exchange, interval, start_time: toGrowwDateTimeParam(startTime), end_time: toGrowwDateTimeParam(endTime) },
    })
    return response.data
  } catch (error) {
    console.error('Error fetching historical candles:', error)
    throw error
  }
}

// Fetches (and stores) one or more indicator series computed from the same
// stored candles. `indicators` is a comma-separated spec string, e.g.
// "SMA:20,EMA:50,BB:20:2,RSI:14,MACD:12:26:9".
export const getIndicatorSeries = async (symbol, { exchange = 'NSE', interval = '1day', startTime, endTime, indicators }) => {
  try {
    const response = await apiClient.get('/historical-data/indicators', {
      params: { symbol, exchange, interval, start_time: toGrowwDateTimeParam(startTime), end_time: toGrowwDateTimeParam(endTime), indicators },
    })
    return response.data
  } catch (error) {
    console.error('Error fetching indicator series:', error)
    throw error
  }
}

// On-demand AI insight over the historical candles/indicators for a range -
// reads the server's own Firestore-cached data for this range, never sends
// series data itself. `indicators` is the same comma-separated spec string
// getIndicatorSeries takes.
export const getHistoricalAiInsight = async (symbol, { exchange = 'NSE', interval = '1day', startTime, endTime, indicators }) => {
  try {
    const response = await apiClient.post('/historical-data/ai-insight', {
      symbol,
      exchange,
      interval,
      start_time: toGrowwDateTimeParam(startTime),
      end_time: toGrowwDateTimeParam(endTime),
      indicators,
    })
    return response.data
  } catch (error) {
    console.error('Error getting historical AI insight:', error)
    throw error
  }
}

// Historical Watchlist - tracks (symbol, exchange, interval) combinations
// for automated background refresh (see functions/historicalWatchlistScheduler.js).
// The background job (Cloud Tasks) only refreshes candle/indicator data -
// AI insight is triggered on demand via generateHistoricalWatchlistInsight
// below.
export const addHistoricalWatchlistEntry = async ({ symbol, exchange, interval, indicatorSpecs }) => {
  try {
    const response = await apiClient.post('/historical-watchlist', { symbol, exchange, interval, indicatorSpecs })
    return response.data
  } catch (error) {
    console.error('Error adding historical watchlist entry:', error)
    throw error
  }
}

export const getHistoricalWatchlistEntries = async () => {
  try {
    const response = await apiClient.get('/historical-watchlist')
    return response.data
  } catch (error) {
    console.error('Error fetching historical watchlist entries:', error)
    throw error
  }
}

export const removeHistoricalWatchlistEntry = async (id) => {
  try {
    const response = await apiClient.delete(`/historical-watchlist/${id}`)
    return response.data
  } catch (error) {
    console.error('Error removing historical watchlist entry:', error)
    throw error
  }
}

// Latest automated AI insight for one entry (or null if none has run yet) -
// computed server-side on the entry's own configured interval, same prompt
// the on-demand "AI Insight" button uses (getHistoricalAiInsight below).
export const getHistoricalWatchlistAnalysis = async (id) => {
  try {
    const response = await apiClient.get(`/historical-watchlist/${id}/analysis`)
    return response.data
  } catch (error) {
    console.error('Error fetching historical watchlist analysis:', error)
    throw error
  }
}

// Triggers a fresh AI insight for one Historical Watchlist entry - the only
// way this feature calls AI now that the background job is pure data-
// refresh. Persists, so a subsequent getHistoricalWatchlistAnalysis call
// picks up the fresh result.
export const generateHistoricalWatchlistInsight = async (id) => {
  try {
    const response = await apiClient.post(`/historical-watchlist/${id}/ai-insight`)
    return response.data
  } catch (error) {
    console.error('Error generating historical watchlist insight:', error)
    throw error
  }
}

export const getHistoricalWatchlistNotifications = async (unreadOnly = false) => {
  try {
    const response = await apiClient.get('/historical-watchlist/notifications', { params: { unreadOnly } })
    return response.data
  } catch (error) {
    console.error('Error fetching historical watchlist notifications:', error)
    throw error
  }
}

export const markHistoricalWatchlistNotificationRead = async (id) => {
  try {
    const response = await apiClient.post(`/historical-watchlist/notifications/${id}/read`)
    return response.data
  } catch (error) {
    console.error('Error marking historical watchlist notification read:', error)
    throw error
  }
}

export const markAllHistoricalWatchlistNotificationsRead = async () => {
  try {
    const response = await apiClient.post('/historical-watchlist/notifications/mark-all-read')
    return response.data
  } catch (error) {
    console.error('Error marking all historical watchlist notifications read:', error)
    throw error
  }
}

// Search NSE/BSE cash-equity instruments by symbol OR company name (see
// functions/instrumentMasterSync.js) - backs the Chart tab's symbol picker.
export const searchInstruments = async (query) => {
  try {
    const response = await apiClient.get('/instrument-search', { params: { q: query } })
    return response.data
  } catch (error) {
    console.error('Error searching instruments:', error)
    throw error
  }
}

// Crossover Scanner - hourly crossover scan over a user-editable symbol list
// (see functions/crossoverScanner.js). Alerts arrive through the existing
// notification bell (type 'crossover'); these wrappers manage the list and
// the recent-alerts table.
export const getCrossoverScannerSymbols = async () => {
  try {
    const response = await apiClient.get('/crossover-scanner/symbols')
    return response.data
  } catch (error) {
    console.error('Error fetching crossover scanner symbols:', error)
    throw error
  }
}

export const addCrossoverScannerSymbol = async ({ symbol, exchange = 'NSE' }) => {
  try {
    const response = await apiClient.post('/crossover-scanner/symbols', { symbol, exchange })
    return response.data
  } catch (error) {
    console.error('Error adding crossover scanner symbol:', error)
    throw error
  }
}

export const removeCrossoverScannerSymbol = async (id) => {
  try {
    const response = await apiClient.delete(`/crossover-scanner/symbols/${id}`)
    return response.data
  } catch (error) {
    console.error('Error removing crossover scanner symbol:', error)
    throw error
  }
}

export const getCrossoverEvents = async (limit = 50) => {
  try {
    const response = await apiClient.get('/crossover-scanner/events', { params: { limit } })
    return response.data
  } catch (error) {
    console.error('Error fetching crossover events:', error)
    throw error
  }
}

// Settings (which timeframes run / pop up), automatic-scan status, and bulk add
// for the single scanner symbol list.
export const getCrossoverSettings = async () => {
  try {
    const response = await apiClient.get('/crossover-scanner/settings')
    return response.data
  } catch (error) {
    console.error('Error fetching crossover scanner settings:', error)
    throw error
  }
}

export const saveCrossoverSettings = async ({ enabledIntervals, popupIntervals, minAgreement }) => {
  try {
    const response = await apiClient.put('/crossover-scanner/settings', { enabledIntervals, popupIntervals, minAgreement })
    return response.data
  } catch (error) {
    console.error('Error saving crossover scanner settings:', error)
    throw error
  }
}

// Overview page data: every scanner symbol with each timeframe's crossover
// summary (latest crossover per indicator).
export const getCrossoverOverview = async () => {
  try {
    const response = await apiClient.get('/crossover-scanner/overview')
    return response.data
  } catch (error) {
    console.error('Error fetching crossover overview:', error)
    throw error
  }
}

export const getCrossoverStatus = async () => {
  try {
    const response = await apiClient.get('/crossover-scanner/status')
    return response.data
  } catch (error) {
    console.error('Error fetching crossover scanner status:', error)
    throw error
  }
}

// Saves the table order as the display order everywhere (cards, overview,
// export). `symbols` = symbol names in priority order.
// NRML margin of one scanner symbol (number >= 0, or null / '' to clear it).
export const saveCrossoverSymbolMargin = async (id, nrmlMargin) => {
  try {
    const response = await apiClient.put(`/crossover-scanner/symbols/${encodeURIComponent(id)}/margin`, { nrmlMargin })
    return response.data
  } catch (error) {
    console.error('Error saving NRML margin:', error)
    throw error
  }
}

// Symbol sheet (SYMBOL | Margin | Price | Lot Size, .xlsx) -> lot size, sheet price and
// NRML margin on the scanner symbols. dryRun previews without saving. The file
// goes as base64 in the JSON body (the sheet is a few KB).
export const importSymbolSheet = async (file, { overwrite = true, dryRun = false } = {}) => {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    const response = await apiClient.post('/crossover-scanner/symbols/import-sheet', { fileBase64: btoa(binary), overwrite, dryRun }, { timeout: 60000 })
    return response.data
  } catch (error) {
    console.error('Error importing symbol sheet:', error)
    throw error
  }
}

// Lot size typed on a Notifications card (whole number > 0; null / '' resets it). Resolves
// { symbol, lotSize, lotSizeSource } - the lot size now in effect and where it comes from.
export const saveCrossoverSymbolLotSize = async (id, lotSize) => {
  try {
    const response = await apiClient.put(`/crossover-scanner/symbols/${encodeURIComponent(id)}/lot-size`, { lotSize })
    return response.data
  } catch (error) {
    console.error('Error saving lot size:', error)
    throw error
  }
}

export const saveCrossoverSymbolOrder = async (symbols) => {
  try {
    const response = await apiClient.put('/crossover-scanner/symbols/order', { symbols })
    return response.data
  } catch (error) {
    console.error('Error saving crossover scanner symbol order:', error)
    throw error
  }
}

// setOrder: true also makes the pasted order the display order (indices are
// always pinned first).
export const bulkAddCrossoverScannerSymbols = async (symbols, { setOrder = false } = {}) => {
  try {
    const response = await apiClient.post('/crossover-scanner/symbols/bulk', { symbols, setOrder })
    return response.data
  } catch (error) {
    console.error('Error bulk-adding crossover scanner symbols:', error)
    throw error
  }
}

// "Run now": one bounded pass of the scanner (same dispatcher as the scheduled
// tick). Returns {scanned, newAlerts, errors, remaining, ...}; call again while
// `remaining` > 0. 409 = another manual run is in progress.
export const runCrossoverScan = async ({ force = false } = {}) => {
  try {
    const response = await apiClient.post('/crossover-scanner/run', { force }, { timeout: 130000 })
    return response.data
  } catch (error) {
    console.error('Error running crossover scan:', error)
    throw error
  }
}

// Excel export (Notification List template). `filters` = the Notifications page
// filters (type, unreadOnly, symbol, indicator, direction, adx, from, to), so the
// file matches the table; no dates = the latest crossover whatever the day.
// Resolves to {blob, filename, cards, symbols}.
export const exportNotificationsExcel = async (filters = {}) => {
  try {
    const response = await apiClient.get('/crossover-scanner/export.xlsx', { params: filters, responseType: 'blob', timeout: 120000 })
    const [cards, symbols] = String(response.headers?.['x-export-count'] || '').split('|').map(Number)
    const disposition = response.headers?.['content-disposition'] || ''
    const filename = /filename="([^"]+)"/.exec(disposition)?.[1] || 'Notification List.xlsx'
    return { blob: response.data, filename, cards, symbols }
  } catch (error) {
    console.error('Error exporting notifications:', error)
    throw error
  }
}

// Live Daily Change / Daily Change % (Groww quote API) for up to 40 symbols:
// items = [{exchange, symbol}] -> { "NSE:RELIANCE": {dayChange, dayChangePct, lastPrice, prevClose} | null }.
export const getDayChangeQuotes = async (items) => {
  try {
    const symbols = items.map((i) => `${i.exchange}:${i.symbol}`).join(',')
    const response = await apiClient.get('/notifications/quotes', { params: { symbols }, timeout: 60000 })
    return response.data.quotes || {}
  } catch (error) {
    console.error('Error fetching day-change quotes:', error)
    throw error
  }
}

// Option-chain change behind one crossover card's hover: snapshot at the card's
// bar vs one card-interval earlier (previous, current, difference, %).
export const getCrossoverGroupOptionChain = async (groupId, { all = false } = {}) => {
  try {
    const response = await apiClient.get(`/notifications/groups/${encodeURIComponent(groupId)}/option-chain`, { params: all ? { all: 1 } : {} })
    return response.data
  } catch (error) {
    console.error('Error fetching option chain change:', error)
    throw error
  }
}

// Hover chart of one crossover card: stored candles around the crossover bar
// plus the series for its indicators.
export const getCrossoverGroupChart = async (groupId) => {
  try {
    const response = await apiClient.get(`/notifications/groups/${encodeURIComponent(groupId)}/chart`)
    return response.data
  } catch (error) {
    console.error('Error fetching card chart:', error)
    throw error
  }
}

// Numbered page of one timeframe's crossover groups (one card per symbol + bar,
// indices first) under the Notifications page filters. Returns {groups, total, indexTotal}.
export const getNotificationGroups = async (section, filters = {}, page = 1, pageSize = 25) => {
  try {
    const response = await apiClient.get('/notifications/groups', { params: { section, page, pageSize, ...filters } })
    return response.data
  } catch (error) {
    console.error('Error fetching notification groups:', error)
    throw error
  }
}

export const markAllNotificationsRead = async () => {
  try {
    const response = await apiClient.post('/notifications/mark-all-read')
    return response.data
  } catch (error) {
    console.error('Error marking all notifications read:', error)
    throw error
  }
}

// Unified notifications (every type) for the Notifications page and the bell.
export const getNotifications = async (limit = 300) => {
  try {
    const response = await apiClient.get('/notifications', { params: { limit } })
    return response.data
  } catch (error) {
    console.error('Error fetching notifications:', error)
    throw error
  }
}

// Live feed: notifications created after `cursor` (ISO), oldest first, with the
// popup settings. See functions/crossoverScannerRoutes.js (/notifications/since).
export const getNotificationsSince = async (cursor, limit = 500) => {
  try {
    const response = await apiClient.get('/notifications/since', { params: { cursor, limit } })
    return response.data
  } catch (error) {
    console.error('Error fetching new notifications:', error)
    throw error
  }
}

// Numbered page of one Notifications section (a timeframe key, or 'system') under
// the given filters ({type, unreadOnly, indicator, direction, symbol}).
export const getNotificationsPage = async (section, filters = {}, page = 1, pageSize = 25) => {
  try {
    const response = await apiClient.get('/notifications/page', { params: { section, page, pageSize, ...filters } })
    return response.data
  } catch (error) {
    console.error('Error fetching notifications page:', error)
    throw error
  }
}

// {[section]: {total, unread, bullish, bearish}} for every Notifications section under the same filters
// (filters may include ISO `from` / `to`).
export const getNotificationCounts = async (filters = {}) => {
  try {
    const response = await apiClient.get('/notifications/counts', { params: filters })
    return response.data
  } catch (error) {
    console.error('Error fetching notification counts:', error)
    throw error
  }
}

// Bulk delete by date range + sections. `body` = {from, to, intervals} (ISO dates;
// intervals are timeframe keys and/or 'system'). Preview returns {count}; delete
// returns {deleted, hasMore} (call again while hasMore).
export const previewDeleteNotifications = async (body) => {
  try {
    const response = await apiClient.post('/notifications/delete-preview', body)
    return response.data
  } catch (error) {
    console.error('Error previewing notification delete:', error)
    throw error
  }
}

export const deleteNotifications = async (body) => {
  try {
    const response = await apiClient.post('/notifications/delete', body)
    return response.data
  } catch (error) {
    console.error('Error deleting notifications:', error)
    throw error
  }
}

export const getUnreadNotificationCount = async () => {
  try {
    const response = await apiClient.get('/notifications/unread-count')
    return response.data
  } catch (error) {
    console.error('Error fetching unread notification count:', error)
    throw error
  }
}

// ids = notification ids; groupIds = crossover group (card) ids.
export const markNotificationsRead = async (ids, groupIds = []) => {
  try {
    const response = await apiClient.post('/notifications/mark-read', { ids, groupIds })
    return response.data
  } catch (error) {
    console.error('Error marking notifications read:', error)
    throw error
  }
}

export default apiClient

// ---------- files + chat (the chat widget) ----------

/** The message to show for a failed request: the server's own error text if it sent one. */
export const errorText = (error) => error?.response?.data?.error || error?.message || 'Something went wrong'

// Same list as FILE_TYPES in functions/ingest/uploadRequest.js: PDF, every Excel format, CSV and JSON.
export const SPREADSHEET_EXTENSIONS = ['xlsx', 'xlsm', 'xltx', 'xltm', 'xls', 'xlt', 'xlsb', 'ods', 'csv']
export const UPLOAD_EXTENSIONS = ['pdf', ...SPREADSHEET_EXTENSIONS, 'json']
export const UPLOAD_ACCEPT = UPLOAD_EXTENSIONS.map((e) => `.${e}`).join(',') // the file picker's accept=
export const UPLOAD_KINDS_TEXT = 'PDF, Excel, CSV or JSON'

// There is NO limit on the size or the number of files. A file up to SINGLE_UPLOAD_MAX_BYTES goes as one request; a bigger one
// is cut into the server's chunks (about 6 MB each), sent three at a time with a retry per chunk, and completed at the end.
export const SINGLE_UPLOAD_MAX_BYTES = 6 * 1024 * 1024
const CHUNKS_IN_FLIGHT = 3
const FILES_IN_FLIGHT = 2 // many files at once are uploaded two at a time, the rest wait their turn

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let activeUploads = 0
const waiting = []
const uploadSlot = async (job) => {
  if (activeUploads >= FILES_IN_FLIGHT) await new Promise((resolve) => waiting.push(resolve))
  activeUploads += 1
  try {
    return await job()
  } finally {
    activeUploads -= 1
    waiting.shift()?.()
  }
}

// A 4xx (other than "too many requests" / "timeout") will not get better by trying again.
const retryable = (error) => {
  const status = error?.response?.status
  return !status || status >= 500 || status === 408 || status === 429
}

async function putChunk(uploadId, number, blob, onBytes) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await assistantClient.put(`/files/uploads/${uploadId}/chunks/${number}`, blob, {
        headers: { 'Content-Type': 'application/octet-stream' },
        onUploadProgress: (e) => onBytes(e.loaded),
        timeout: 300000,
        maxBodyLength: Infinity,
      })
      return
    } catch (error) {
      if (attempt >= 4 || !retryable(error)) throw error
      onBytes(0)
      await sleep(500 * 2 ** (attempt - 1))
    }
  }
}

/** Uploads a file of any size in chunks (stored as they arrive). Resolves like uploadFile: { duplicate, file, version, siblings }. */
export async function uploadFileChunked(file, { reportDate, reportName, onProgress } = {}) {
  const { data: start } = await assistantClient.post('/files/uploads', { fileName: file.name, sizeBytes: file.size, reportDate: reportDate || undefined, reportName: reportName || undefined })
  const { uploadId, chunkBytes, chunkCount } = start
  const sent = new Array(chunkCount).fill(0)
  const report = () => onProgress?.(Math.min(1, sent.reduce((a, b) => a + b, 0) / file.size))
  let next = 0
  let failed = false
  const worker = async () => {
    while (next < chunkCount && !failed) {
      const n = next++
      const blob = file.slice(n * chunkBytes, Math.min(file.size, (n + 1) * chunkBytes))
      try {
        await putChunk(uploadId, n, blob, (loaded) => {
          sent[n] = Math.min(loaded, blob.size)
          report()
        })
      } catch (error) {
        failed = true
        throw error
      }
      sent[n] = blob.size
      report()
    }
  }
  await Promise.all(Array.from({ length: Math.min(CHUNKS_IN_FLIGHT, chunkCount) }, worker))
  return (await assistantClient.post(`/files/uploads/${uploadId}/complete`, undefined, { timeout: 300000 })).data
}

/** Uploads one file (any size; stored in Firestore). Resolves { duplicate, file, version, siblings }. reportName = the NSE report it is for. */
export const uploadFile = (file, options = {}) =>
  uploadSlot(() =>
    file.size > SINGLE_UPLOAD_MAX_BYTES
      ? uploadFileChunked(file, options)
      : assistantClient
          .post('/files', file, {
            headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name), ...(options.reportDate ? { 'X-Report-Date': options.reportDate } : {}), ...(options.reportName ? { 'X-Report-Name': encodeURIComponent(options.reportName) } : {}) },
            onUploadProgress: (e) => e.total && options.onProgress?.(e.loaded / e.total),
            timeout: 180000,
            maxBodyLength: Infinity,
          })
          .then((r) => r.data)
  )

export const listFiles = () => assistantClient.get('/files').then((r) => r.data.files)
export const updateFile = (id, fields) => assistantClient.patch(`/files/${id}`, fields).then((r) => r.data.file)
export const deleteFile = (id) => assistantClient.delete(`/files/${id}`).then((r) => r.data)
export const fileDownloadUrl = (id) => `${ASSISTANT_BASE_URL}/files/${id}/download`

/** One question (+ the conversation and file ids) -> the full answer. Can take a while with big PDFs. */
export const sendChat = ({ message, conversationId, fileIds, optionChain, wordLimit }) =>
  assistantClient
    .post('/chat', { message, conversationId: conversationId || undefined, fileIds: fileIds?.length ? fileIds : undefined, optionChain: optionChain || undefined, wordLimit: wordLimit || undefined }, { timeout: 300000 })
    .then((r) => r.data)

/** Saved 15-minute option chain snapshots: the symbols that have them and the first / last day -> { symbols, earliestDate, latestDate }. */
export const getOptionChainSymbols = () => assistantClient.get('/option-chain-history/symbols').then((r) => r.data)
/** The snapshot times one symbol has on one IST day -> [{ time: '10:15', expiry, underlyingLtp }]. */
export const getOptionChainSlots = (symbol, date) => assistantClient.get('/option-chain-history/slots', { params: { symbol, date } }).then((r) => r.data.slots)

/** The standard questions: [{ topic, reports: [{ report, questions: [{ id, no, text, movement, signal? }] }] }]. */
export const getQuestionBank = () => assistantClient.get('/question-bank').then((r) => r.data.topics)

export const getConversation = (id) => assistantClient.get(`/chat/conversations/${id}`).then((r) => r.data)
