/**
 * Searchable symbol dropdown (a SearchSelect): type to filter, click to pick. When the symbol list could not be
 * loaded it is a plain text box, so a symbol can still be typed.
 */

import { fieldClass } from './pickerParts'
import SearchSelect from './SearchSelect'

/** symbols: string[] | null (null = still loading, [] = could not be loaded -> text box); value: the chosen symbol or ''; onChange(symbol). */
export default function SymbolSelect({ symbols, value, onChange, inputId, ariaLabel = 'Option chain symbol' }) {
  if (symbols && symbols.length === 0) {
    return <input id={inputId} value={value} onChange={(e) => onChange(e.target.value.toUpperCase())} placeholder="e.g. NIFTY" className={fieldClass} aria-label={ariaLabel} />
  }
  return <SearchSelect inputId={inputId} ariaLabel={ariaLabel} options={symbols ?? []} loading={symbols === null} value={value} onChange={onChange} placeholder="Select or type a symbol" />
}
