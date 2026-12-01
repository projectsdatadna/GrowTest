/**
 * Searchable dropdown for the "+" popups (react-select, styled like the Greek Analysis one): type to filter, click to pick.
 * Its menu is rendered into document.body above the popup (the popup is a fixed dialog with its own scroll).
 */

import Select from 'react-select'

const classNames = {
  control: ({ isDisabled }) => `bg-surface-container-low border border-terminal-border rounded-lg text-sm px-xs min-h-9 text-on-surface ${isDisabled ? 'opacity-50' : ''}`,
  valueContainer: () => 'px-xs',
  placeholder: () => 'text-on-surface-variant',
  input: () => 'text-on-surface',
  singleValue: () => 'text-on-surface',
  menu: () => 'bg-surface-container-low border border-terminal-border rounded-lg mt-xs overflow-hidden',
  menuList: () => 'py-xs',
  option: ({ isFocused, isSelected }) => `px-md py-sm text-sm cursor-pointer ${isSelected ? 'bg-primary-container text-on-primary-container' : isFocused ? 'bg-surface-container-highest text-on-surface' : 'text-on-surface'}`,
  noOptionsMessage: () => 'text-on-surface-variant text-sm px-md py-sm',
  indicatorSeparator: () => 'bg-terminal-border',
  dropdownIndicator: () => 'text-on-surface-variant px-xs',
  clearIndicator: () => 'text-on-surface-variant px-xs',
}

// react-select's own z-index (1) beats a Tailwind class, and the popup is at z-[60]: set it inline.
const styles = { menuPortal: (base) => ({ ...base, zIndex: 9999 }) }

/** options: string[]; value: the chosen string or ''; onChange(string) ('' when cleared). `loading` shows a spinner in the control. */
export default function SearchSelect({ options, value, onChange, placeholder = 'Select or type', ariaLabel, inputId, isDisabled = false, loading = false, noOptionsText = 'No matches' }) {
  return (
    <Select
      inputId={inputId}
      aria-label={ariaLabel}
      unstyled
      isClearable
      isDisabled={isDisabled}
      isLoading={loading}
      options={options.map((o) => ({ value: o, label: o }))}
      value={value ? { value, label: value } : null}
      onChange={(picked) => onChange(picked?.value ?? '')}
      placeholder={placeholder}
      noOptionsMessage={() => noOptionsText}
      classNames={classNames}
      styles={styles}
      menuPortalTarget={document.body}
    />
  )
}
