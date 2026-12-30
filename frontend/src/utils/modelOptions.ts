// Mix-and-match options on a listing (backend services/modelOptions.ts): the artist
// groups files into choices, the buyer switches between them on a 3D view.
import type { TerrainModel } from '../api/types'

/** Admins only for now; the backend has its own switch of the same name, which is the real lock. */
export const OPTIONS_ADMIN_ONLY = true

/** Nudge for a file that wasn't exported in its assembled position (mm, degrees). */
export interface OptionPlacement { x: number; y: number; z: number; turn: number }
export interface OptionChoice { name: string; partIds: string[] }
export interface OptionGroup { name: string; defaultIndex: number; options: OptionChoice[] }
export interface OptionsConfig {
  /** Files always shown. 'primary' is the listing's own first file. */
  base: string[]
  groups: OptionGroup[]
  placement: Record<string, OptionPlacement>
}

export const NO_PLACEMENT: OptionPlacement = { x: 0, y: 0, z: 0, turn: 0 }

export interface OptionPart { id: string; name: string; glbUrl?: string; error?: string; isAssembledPreview: boolean }

/** Every file in a listing, with 'primary' standing for its own first file. */
export function optionParts(model: TerrainModel): OptionPart[] {
  return [
    {
      id: 'primary',
      name: model.primaryPartName || model.primaryGroupName || 'Main file',
      glbUrl: model.glbUrl,
      isAssembledPreview: !!model.primaryHasPreview,
    },
    ...(model.parts ?? []).map((p, i) => ({
      id: p.id,
      name: p.name || `Part ${i + 2}`,
      glbUrl: p.glbUrl,
      error: p.processingError,
      isAssembledPreview: !!p.hasPreview,
    })),
  ]
}

/**
 * What a buyer can switch between right now: options whose 3D previews are all
 * ready. Null when there is nothing to choose, or an always-shown file isn't ready.
 */
export function readyOptions(config: OptionsConfig | null | undefined, parts: OptionPart[]): OptionsConfig | null {
  if (!config) return null
  const ready = new Set(parts.filter((p) => p.glbUrl).map((p) => p.id))
  if (!config.base.every((id) => ready.has(id))) return null
  const groups = config.groups.flatMap((g) => {
    const chosen = g.options[g.defaultIndex]
    const options = g.options.filter((o) => o.partIds.every((id) => ready.has(id)))
    return options.length < 2 ? [] : [{ ...g, options, defaultIndex: Math.max(0, options.indexOf(chosen)) }]
  })
  return groups.length ? { ...config, groups } : null
}

/** File ids on show for a set of picks (one option index per group). */
export function shownPartIds(config: OptionsConfig, picks: number[]): string[] {
  return [...new Set([
    ...config.base,
    ...config.groups.flatMap((g, i) => g.options[picks[i] ?? g.defaultIndex]?.partIds ?? []),
  ])]
}

/** Muted model-paint tones, one per choice, so swapped parts read apart from the rest. */
const GROUP_COLOURS = ['#8f9b68', '#d0b581', '#7f9ab8', '#b87d5c', '#9a86a8', '#6fa095']
const BASE_COLOUR = '#9ba1a8'
const RUNNING_GEAR_COLOUR = '#4b4e53'

/** Colour of each choice's parts in the 3D view; none when buyers only pick between whole versions. */
export function groupColours(config: OptionsConfig): Array<string | undefined> {
  if (!config.base.length && config.groups.length < 2) return [undefined]
  return config.groups.map((_, i) => GROUP_COLOURS[i % GROUP_COLOURS.length])
}

/** Colour of one file in the 3D view. */
export function partColour(config: OptionsConfig, part: { id: string; name: string }): string | undefined {
  const gi = config.groups.findIndex((g) => g.options.some((o) => o.partIds.includes(part.id)))
  if (/\b(tracks?|wheels?|tyres?|tires?)\b/i.test(part.name) && !/\b(hull|body|turret|assembl\w*|full)\b/i.test(part.name)) return RUNNING_GEAR_COLOUR
  return gi >= 0 ? groupColours(config)[gi] : BASE_COLOUR
}

/** "Hull: With skirts · Turret: None" */
export const buildSummary = (config: OptionsConfig, picks: number[]) =>
  config.groups.map((g, i) => `${g.name}: ${g.options[picks[i] ?? g.defaultIndex]?.name ?? ''}`).join(' · ')
