import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { OptionGroup } from '../../utils/modelOptions'

/** Up to this many options show as buttons; longer lists get a slider with back/next arrows. */
const MAX_BUTTONS = 8

interface Props {
  groups: OptionGroup[]
  picks: number[]
  onPick: (groupIndex: number, optionIndex: number) => void
  /** The buyer is pointing at an option they may pick next. */
  onAim?: (groupIndex: number, optionIndex: number) => void
  /** Colour each group's parts have in the 3D view. */
  colours?: Array<string | undefined>
}

/** One row of choices per group ("Turret: short gun / long gun / none"). */
const OptionPicker: React.FC<Props> = ({ groups, picks, onPick, onAim, colours }) => (
  <div className={`grid gap-x-8 gap-y-5 ${groups.length > 1 ? 'sm:grid-cols-2' : ''}`}>
    {groups.map((g, gi) => {
      const current = picks[gi] ?? g.defaultIndex
      const step = (d: number) => onPick(gi, (current + d + g.options.length) % g.options.length)
      const long = g.options.length > MAX_BUTTONS
      const arrow =
        'flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-border bg-background text-foreground hover:bg-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-primary'
      return (
        <div key={gi} role="group" aria-label={g.name} className={`min-w-0 ${long ? 'sm:col-span-full' : ''}`}>
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            {colours?.[gi] && (
              <span aria-hidden className="h-3 w-3 shrink-0 rounded-full ring-1 ring-black/15" style={{ backgroundColor: colours[gi] }} />
            )}
            {g.name}
            {long && (
              <span className="ml-auto min-w-0 truncate font-normal text-muted-foreground">
                {g.options[current]?.name} <span className="tabular-nums">({current + 1} of {g.options.length})</span>
              </span>
            )}
          </p>
          {!long ? (
            <div className="mt-2 flex flex-wrap gap-2">
              {g.options.map((o, oi) => (
                <button
                  key={oi}
                  type="button"
                  aria-pressed={oi === current}
                  onClick={() => onPick(gi, oi)}
                  onPointerEnter={() => onAim?.(gi, oi)}
                  onFocus={() => onAim?.(gi, oi)}
                  className={`min-h-10 rounded-md border px-3 py-1.5 text-left text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
                    oi === current
                      ? 'border-primary bg-accent font-medium text-accent-foreground ring-1 ring-primary'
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
              <input
                type="range"
                min={0}
                max={g.options.length - 1}
                value={current}
                onChange={(e) => onPick(gi, Number(e.target.value))}
                aria-label={g.name}
                aria-valuetext={g.options[current]?.name}
                className="h-10 min-w-0 flex-1 accent-primary"
              />
              <button type="button" className={arrow} onClick={() => step(1)} aria-label={`Next ${g.name}`}>
                <ChevronRight size={18} />
              </button>
            </div>
          )}
        </div>
      )
    })}
  </div>
)

export default OptionPicker
