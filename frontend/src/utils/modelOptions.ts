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
  /** Where a spare head's chin goes on each headless figure, by the figure's file id. */
  sockets?: Record<string, OptionPlacement>
}

/** A head taken off a sprue is "<file id>#<its place in the row>"; the file is split in the browser (headSprue.ts). */
export const headId = (fileId: string, n: number) => `${fileId}#${n}`
export const isHead = (id: string) => id.includes('#')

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

/** The files plus an entry for each separate head the options use. */
export function withHeads(files: OptionPart[], config: OptionsConfig | null | undefined): OptionPart[] {
  const ids = new Set((config?.groups ?? []).flatMap((g) => g.options.flatMap((o) => o.partIds)).concat(config?.base ?? []).filter(isHead))
  return [...files, ...[...ids].flatMap((id) => {
    const [fileId, n] = id.split('#')
    const file = files.find((f) => f.id === fileId)
    return file ? [{ ...file, id, name: `${file.name}, head ${Number(n) + 1}` }] : []
  })]
}

/** The figure on show that a spare head would go on. */
export const headlessFigure = (config: OptionsConfig, ids: string[]) => ids.find((id) => config.sockets?.[id])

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

/** File ids picked for a set of choices (one option index per group). */
export function pickedPartIds(config: OptionsConfig, picks: number[]): string[] {
  return [...new Set([
    ...config.base,
    ...config.groups.flatMap((g, i) => g.options[picks[i] ?? g.defaultIndex]?.partIds ?? []),
  ])]
}

/** File ids on show: a spare head only appears when there is a figure to put it on. */
export function shownPartIds(config: OptionsConfig, picks: number[]): string[] {
  const ids = pickedPartIds(config, picks)
  return headlessFigure(config, ids) ? ids : ids.filter((id) => !isHead(id))
}

/** Where everything on show goes; heads sit on whichever figure is picked. */
export function placementFor(config: OptionsConfig, ids: string[]): OptionsConfig['placement'] {
  const figure = headlessFigure(config, ids)
  const heads = figure ? ids.filter(isHead) : []
  if (!figure || !heads.length) return config.placement
  return { ...config.placement, ...Object.fromEntries(heads.map((id) => [id, config.sockets![figure]])) }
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

/** "Hull: With skirts · Turret: None"; a choice that already says what it is stands alone ("Figure 5 · Head 17"). */
export const buildSummary = (config: OptionsConfig, picks: number[]) =>
  config.groups.map((g, i) => {
    const choice = g.options[picks[i] ?? g.defaultIndex]?.name ?? ''
    return g.name && choice.toLowerCase().startsWith(`${g.name.toLowerCase()} `) ? choice : `${g.name}: ${choice}`
  }).join(' · ')
