import React from 'react'
import type { OptionGroup } from '../../utils/modelOptions'

/** "Head 1", "Head 2"…: short enough to line up in an even grid. */
const NUMBERED = /^\p{L}{1,8} \d{1,3}$/u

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
      const numbered = g.options.length > 3 && g.options.filter((o) => NUMBERED.test(o.name)).length >= g.options.length - 1
      return (
        <div key={gi} role="group" aria-label={g.name} className={`min-w-0 ${numbered || g.options.length > 8 ? 'sm:col-span-full' : ''}`}>
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            {colours?.[gi] && (
              <span aria-hidden className="h-3 w-3 shrink-0 rounded-full ring-1 ring-black/15" style={{ backgroundColor: colours[gi] }} />
            )}
            {g.name}
          </p>
          <div className={`mt-2 gap-2 ${numbered ? 'grid grid-cols-[repeat(auto-fill,minmax(4.75rem,1fr))]' : 'flex flex-wrap'}`}>
            {g.options.map((o, oi) => (
              <button
                key={oi}
                type="button"
                aria-pressed={oi === current}
                onClick={() => onPick(gi, oi)}
                onPointerEnter={() => onAim?.(gi, oi)}
                onFocus={() => onAim?.(gi, oi)}
                className={`min-h-10 rounded-md border py-1.5 text-sm transition focus:outline-none focus-visible:ring-2 focus-visible:ring-primary ${numbered ? 'px-1 text-center tabular-nums' : 'px-3 text-left'} ${
                  oi === current
                    ? 'border-primary bg-accent font-medium text-accent-foreground ring-1 ring-primary'
                    : 'border-border bg-background text-foreground hover:bg-muted'
                }`}
              >
                {o.name}
              </button>
            ))}
          </div>
        </div>
      )
    })}
  </div>
)

export default OptionPicker
