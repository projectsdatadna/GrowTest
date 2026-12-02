/**
 * The Option Chain popup: where the data comes from (live Groww chain, or a saved 15-minute snapshot of a past
 * date and time), the symbol, what to compare it with, an optional word limit - then the Option Chain question.
 * Clicking a question copies it into the message box (it is never sent); the data itself is fetched by the
 * server when the question is sent, so nothing has to be attached.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { getQuestionBank, getUnderlyingSymbols, getOptionChainSymbols, getOptionChainSlots, errorText } from '../../services/api'
import Spinner from '../Spinner'
import { PickerShell, Field, fieldClass, LoadState, QuestionList } from './pickerParts'
import SymbolSelect from './SymbolSelect'
import { findReports, groupQuestions, joinGroup, wordLimitProblem, pickedContext, dateLabel, COMPARE_OPTIONS, NO_COMPARISON, OPTION_CHAIN_TOPIC, WORD_LIMIT_RANGE } from './questionBank'

/** current = the context already on the chat ({ optionChain, wordLimit }), used to pre-fill the fields. */
export default function OptionChainPicker({ current, onPick, onClose }) {
  const oc = current?.optionChain
  const [topics, setTopics] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [source, setSource] = useState(oc?.asOf ? 'saved' : 'live')
  const [liveSymbols, setLiveSymbols] = useState(null) // null = loading, [] = could not be loaded
  const [saved, setSaved] = useState(null) // { symbols, earliestDate, latestDate }; null = loading
  const [symbol, setSymbol] = useState(oc?.symbol ?? '')
  const [expiryDate, setExpiryDate] = useState(oc?.expiryDate ?? '')
  const [date, setDate] = useState(oc?.asOf?.date ?? '')
  const [time, setTime] = useState(oc?.asOf?.time ?? '')
  const [slots, setSlots] = useState(null) // null = not asked / loading
  const [slotError, setSlotError] = useState('')
  const [compareWith, setCompareWith] = useState(oc?.compareWith ?? (oc?.asOf ? '15m' : ''))
  const [wordLimit, setWordLimit] = useState(current?.wordLimit ? String(current.wordLimit) : '')
  const [problem, setProblem] = useState('')

  const load = useCallback(() => {
    setLoadError('')
    getQuestionBank().then(setTopics).catch((err) => setLoadError(errorText(err)))
  }, [])
  useEffect(load, [load])
  // A list that cannot be loaded leaves a plain text box, so a symbol can still be typed.
  useEffect(() => {
    getUnderlyingSymbols().then((r) => setLiveSymbols(r.symbols ?? [])).catch(() => setLiveSymbols([]))
    getOptionChainSymbols().then(setSaved).catch(() => setSaved({ symbols: [] }))
  }, [])

  // The snapshot times that exist for this symbol on this day.
  useEffect(() => {
    if (source !== 'saved' || !symbol.trim() || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setSlots(null)
      return undefined
    }
    let cancelled = false
    setSlots(null)
    setSlotError('')
    getOptionChainSlots(symbol.trim().toUpperCase(), date)
      .then((list) => {
        if (cancelled) return
        setSlots(list)
        setTime((t) => (list.some((s) => s.time === t) ? t : ''))
      })
      .catch((err) => !cancelled && (setSlotError(errorText(err)), setSlots([])))
    return () => {
      cancelled = true
    }
  }, [source, symbol, date])

  const questions = useMemo(() => findReports(topics, OPTION_CHAIN_TOPIC).flatMap((r) => r.questions), [topics])
  const groups = useMemo(() => groupQuestions(questions), [questions])

  const chooseSource = (value) => {
    setSource(value)
    setProblem('')
    setCompareWith((c) => (value === 'saved' ? c || '15m' : c)) // a saved snapshot is always compared with an earlier one
  }
  const touch = (setter) => (value) => {
    setter(value)
    setProblem('')
  }

  // One question, or a whole group as one bulleted message (only the word limit is checked; symbol, expiry and date are optional).
  const pickText = (text) => {
    const fields = { source, symbol, expiryDate, date, time, compareWith, wordLimit }
    const why = wordLimitProblem(wordLimit)
    if (why) return setProblem(why)
    onPick(text, pickedContext({ topic: OPTION_CHAIN_TOPIC, ...fields }), [])
    onClose()
  }
  const pick = (question) => pickText(question.text)
  const pickGroup = (group, list) => pickText(joinGroup(group, list))

  const suggestions = source === 'saved' ? saved?.symbols ?? null : liveSymbols
  const noSnapshots = source === 'saved' && slots && slots.length === 0 && !slotError
  return (
    <PickerShell title="Option Chain questions" description="Choose the data, then a question. The question is copied into the message box — edit it, then send. The option chain is fetched when you send." onClose={onClose}>
      <LoadState topics={topics} loadError={loadError} onRetry={load} />
      <div className="grid gap-md sm:grid-cols-2">
        <Field label="Data" hint={source === 'live' ? 'Fetched from Groww when you send. After 15:30 or on a weekend it is the last close. There is no time interval for live data.' : 'The stored 15-minute snapshot of the date and time you pick.'}>
          <select value={source} onChange={(e) => chooseSource(e.target.value)} className={fieldClass} aria-label="Data source">
            <option value="live">Live now (as of sending)</option>
            <option value="saved">Saved snapshot (past date and time)</option>
          </select>
        </Field>
        <Field label="Symbol">
          <SymbolSelect symbols={suggestions} value={symbol} onChange={touch(setSymbol)} />
        </Field>
      </div>

      {source === 'live' ? (
        <div className="grid gap-md sm:grid-cols-2">
          <Field label="Expiry date">
            <input type="date" value={expiryDate} onChange={(e) => touch(setExpiryDate)(e.target.value)} className={fieldClass} aria-label="Option chain expiry date" />
          </Field>
          <Field label="Compare with (optional)">
            <select value={compareWith} onChange={(e) => setCompareWith(e.target.value)} className={fieldClass} aria-label="Compare with">
              <option value="">Latest saved snapshot</option>
              {COMPARE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label} earlier</option>)}
              <option value={NO_COMPARISON}>No comparison</option>
            </select>
          </Field>
        </div>
      ) : (
        <>
          <div className="grid gap-md sm:grid-cols-[1fr_1.5fr_1fr]">
            <Field label="Date" hint={saved?.earliestDate ? `Saved from ${dateLabel(saved.earliestDate)}` : undefined}>
              <input type="date" value={date} min={saved?.earliestDate || undefined} max={saved?.latestDate || undefined} onChange={(e) => touch(setDate)(e.target.value)} className={fieldClass} aria-label="Snapshot date" />
            </Field>
            <Field label="Snapshot time (IST)">
              <select value={time} onChange={(e) => touch(setTime)(e.target.value)} disabled={!slots?.length} className={fieldClass} aria-label="Snapshot time">
                <option value="">{slots?.length ? 'Select a time' : 'Pick a symbol and date'}</option>
                {(slots ?? []).map((s) => <option key={s.time} value={s.time}>{s.time}{s.expiry ? ` · exp ${s.expiry}` : ''}</option>)}
              </select>
            </Field>
            <Field label="Compare with (optional)">
              <select value={compareWith} onChange={(e) => setCompareWith(e.target.value)} className={fieldClass} aria-label="Compare with">
                {COMPARE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label} earlier</option>)}
                <option value={NO_COMPARISON}>No comparison</option>
              </select>
            </Field>
          </div>
          {symbol.trim() && /^\d{4}-\d{2}-\d{2}$/.test(date) && slots === null && !slotError && <div className="flex items-center gap-xs text-xs text-on-surface-variant"><Spinner />Looking for saved snapshots…</div>}
          {noSnapshots && <p className="text-xs text-bearish" role="status">No saved snapshots for {symbol.trim().toUpperCase()} on {dateLabel(date)}. They exist for the scanner's symbols on trading days since {saved?.earliestDate ? dateLabel(saved.earliestDate) : 'the scheduler started'}.</p>}
          {slotError && <p className="text-xs text-bearish" role="alert">{slotError}</p>}
          <p className="text-[11px] text-on-surface-variant">Saved snapshots are taken every 15 minutes (09:15–15:30) for the nearest expiry only, and have no volume.</p>
        </>
      )}

      <p className="text-[11px] text-on-surface-variant">Questions about OI added or unwound, or Delta / Gamma / IV changing, need a comparison with an earlier snapshot; with “No comparison” the answer covers this one moment only.</p>

      <div className="max-w-[240px]">
        <Field label="Word limit (optional)">
          <input type="number" min={WORD_LIMIT_RANGE[0]} max={WORD_LIMIT_RANGE[1]} value={wordLimit} onChange={(e) => touch(setWordLimit)(e.target.value)} placeholder={`${WORD_LIMIT_RANGE[0]}–${WORD_LIMIT_RANGE[1]} words`} className={fieldClass} aria-label="Word limit" />
        </Field>
      </div>

      <QuestionList questions={topics ? questions : null} groups={groups} onPick={pick} onPickGroup={pickGroup} emptyText="Loading the questions…" problem={problem} />
    </PickerShell>
  )
}
