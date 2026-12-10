import { useLayoutEffect, useRef, useState } from 'react'
import '../accessibility.css'

const labels = {
  'large-text': 'Larger text',
  'colorblind': 'Colorblind-friendly colors',
  'reduce-motion': 'Reduce motion',
}
type Option = keyof typeof labels
const options = Object.keys(labels) as Option[]
const storageKey = 'transproxy-accessibility'

function readOptions(): Option[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]')
    return options.filter(option => Array.isArray(saved) && saved.includes(option))
  } catch { return [] }
}

export function AccessibilityOptions() {
  const [enabled, setEnabled] = useState(readOptions)
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    for (const option of options) document.documentElement.toggleAttribute('data-' + option, enabled.includes(option))
    window.dispatchEvent(new Event('accessibility-motion-change'))
  }, [enabled])

  function toggle(option: Option) {
    const next = enabled.includes(option) ? enabled.filter(value => value !== option) : [...enabled, option]
    setEnabled(next)
    try { localStorage.setItem(storageKey, JSON.stringify(next)) } catch { /* Available for this visit. */ }
  }

  return <>
    <button type="button" className="access-trigger" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>Disability options</button>
    <dialog ref={dialog} className="access-dialog" aria-labelledby="access-title" onKeyDown={event => event.stopPropagation()}>
      <h2 id="access-title">Disability options</h2>
      {options.map(option => <label key={option}><input type="checkbox" checked={enabled.includes(option)} onChange={() => toggle(option)} />{labels[option]}</label>)}
      <button type="button" onClick={() => dialog.current?.close()}>Close</button>
    </dialog>
  </>
}
