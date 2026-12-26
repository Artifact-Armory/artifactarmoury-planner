import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { OptionGroup } from '../../utils/modelOptions'

/** Up to this many options show as buttons; longer lists get a menu with back/next arrows. */
const MAX_BUTTONS = 8

interface Props {
  groups: OptionGroup[]
  picks: number[]
  onPick: (groupIndex: number, optionIndex: number) => void
}

/** One row of choices per group ("Turret: short gun / long gun / none"). */
const OptionPicker: React.FC<Props> = ({ groups, picks, onPick }) => (
  <div className="space-y-4">
    {groups.map((g, gi) => {
      const current = picks[gi] ?? g.defaultIndex
      const step = (d: number) => onPick(gi, (current + d + g.options.length) % g.options.length)
      const arrow =
        'flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background text-foreground hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'
      return (
        <div key={gi} role="group" aria-label={g.name}>
          <p className="text-sm font-medium text-foreground">{g.name}</p>
          {g.options.length <= MAX_BUTTONS ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {g.options.map((o, oi) => (
                <button
                  key={oi}
                  type="button"
                  aria-pressed={oi === current}
                  onClick={() => onPick(gi, oi)}
                  className={`min-h-10 rounded-md border px-3 py-1.5 text-left text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                    oi === current
                      ? 'border-primary bg-primary font-medium text-primary-foreground'
                      : 'border-border bg-background text-foreground hover:bg-muted'
                  }`}
                >
                  {o.name}
                </button>
              ))}
            </div>
          ) : (
            <div className="mt-2 flex items-center gap-2">
              <button type="button" className={arrow} onClick={() => step(-1)} aria-label={`Previous ${g.name}`}>
                <ChevronLeft size={18} />
              </button>
              <select
                value={current}
                onChange={(e) => onPick(gi, Number(e.target.value))}
                aria-label={g.name}
                className="h-10 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm text-foreground"
              >
                {g.options.map((o, oi) => <option key={oi} value={oi}>{o.name}</option>)}
              </select>
              <button type="button" className={arrow} onClick={() => step(1)} aria-label={`Next ${g.name}`}>
                <ChevronRight size={18} />
              </button>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{current + 1} of {g.options.length}</span>
            </div>
          )}
        </div>
      )
    })}
  </div>
)

export default OptionPicker
