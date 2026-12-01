import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchFilteredOptionChain } from '../growwOptionChain.js'
import { summarizeChain } from '../assistant/optionChainContext.js'
import axios from 'axios'

test('empty strikes from Groww is a 404 "no chain for this expiry", not a range error', async () => {
  const original = axios.get
  axios.get = async () => ({ data: { payload: { underlying_ltp: 2650, strikes: {} } } })
  try {
    await assert.rejects(
      fetchFilteredOptionChain({ exchange: 'NSE', underlying_symbol: 'ADANIENT', expiry_date: '2026-12-29', points_range: 1e9, groww_token: 't' }),
      (err) => err.details.status_code === 404 && /ADANIENT/.test(err.message) && !/calculated range/.test(err.message)
    )
  } finally {
    axios.get = original
  }
})

test('summarizeChain gives ATM, step, per-side OI totals and top strikes', () => {
  const rows = [
    { strike: 2600, ce: { oi: 10 }, pe: { oi: 50 } },
    { strike: 2650, ce: { oi: 20 }, pe: { oi: 5 } },
    { strike: 2700, ce: { oi: 90 }, pe: { oi: 1 } },
  ]
  const text = summarizeChain(rows, 2640)
  assert.match(text, /ATM strike 2650/)
  assert.match(text, /strike step 50/)
  assert.match(text, /Total Call \(CE\) OI 120, total Put \(PE\) OI 56/)
  assert.match(text, /Highest Call \(CE\) OI strikes: 2700 \(90\)/)
  assert.match(text, /Highest Put \(PE\) OI strikes: 2600 \(50\)/)
})
