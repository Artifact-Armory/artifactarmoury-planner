import React from 'react'
import toast from 'react-hot-toast'
import { useBasketReminderStore } from '../../store/basketReminderStore'

/** On/off box for the basket reminder email (on unless they opted out). Hidden until we know the current setting. */
const BasketReminderToggle: React.FC<{ className?: string }> = ({ className = '' }) => {
  const enabled = useBasketReminderStore((s) => s.enabled)
  const setEnabled = useBasketReminderStore((s) => s.setEnabled)
  if (enabled === null) return null

  return (
    <label className={`${className} flex cursor-pointer items-start gap-2 text-xs text-muted-foreground`}>
      <input
        type="checkbox"
        className="mt-0.5"
        checked={enabled}
        onChange={(e) => {
          setEnabled(e.target.checked).catch(() => toast.error('Could not save your preference'))
        }}
      />
      <span>Email me a reminder if I leave something in my basket (untick to stop these)</span>
    </label>
  )
}

export default BasketReminderToggle
