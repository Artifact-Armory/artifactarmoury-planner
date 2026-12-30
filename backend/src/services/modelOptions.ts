// backend/src/services/modelOptions.ts
//
// Mix-and-match options on a listing's product page (migration 092). The artist
// groups files they have already uploaded into choices; the buyer switches between
// them on a 3D view. A preview only: price, purchase and download are unchanged.
//
// The 3D view uses each file's protected preview GLB, the same mesh the planner
// serves. Download-only files (067) don't have one, so saving options queues a bake
// for any that need it. They stay download-only in the planner.

import { enqueueFullGlbJob } from './fullGlb/queue'
import { db } from '../db'
import { ValidationError } from '../middleware/error'
import { enqueueBakeJob, isBakeWorkerEnabled } from './proxyBake/queue'
import { SOURCE_FORMAT_SQL, SOURCE_KEY_SQL } from './proxyBake/rebake'

/**
 * Being tried out by admins on the live site first (Callum, 30 Dec 2026). While true,
 * nobody else can see or save options. To open it to everyone, set this to false and
 * OPTIONS_ADMIN_ONLY in frontend/src/utils/modelOptions.ts to false.
 */
export const OPTIONS_ADMIN_ONLY = true

export function canUseOptions(user: { role?: string } | null | undefined): boolean {
  return !OPTIONS_ADMIN_ONLY || user?.role === 'admin'
}

/** `lean` tips forward, `side` tips left seen from the front; a spare head's own tilt is under its id in `placement`. */
export interface OptionPlacement { x: number; y: number; z: number; turn: number; lean?: number; side?: number }
export interface OptionChoice { name: string; partIds: string[] }
export interface OptionGroup { name: string; defaultIndex: number; options: OptionChoice[] }
export interface OptionsConfig {
  /** Files always shown. 'primary' is the listing's own first file. */
  base: string[]
  groups: OptionGroup[]
  /** Nudges for files that weren't exported in their assembled position (mm, degrees). */
  placement: Record<string, OptionPlacement>
  /** Where a spare head's chin goes on each headless figure, by the figure's file id. */
  sockets?: Record<string, OptionPlacement>
}

/**
 * One head of a row printed on a frame is "<file id>#<its place in the row>". The browser
 * splits the file's preview (frontend/src/utils/headSprue.ts); here it is just that file.
 */
const MAX_HEADS_PER_FILE = 60
const fileOf = (id: string) => id.split('#')[0]
function isKnown(id: string, known: Set<string>): boolean {
  const [file, head, ...rest] = id.split('#')
  if (!known.has(file) || rest.length) return false
  return head === undefined || (/^\d{1,2}$/.test(head) && Number(head) < MAX_HEADS_PER_FILE)
}

export const MAX_OPTION_GROUPS = 20
export const MAX_OPTIONS_PER_GROUP = 40
const MAX_FILES_PER_OPTION = 20
const MAX_NAME = 60
const MAX_OFFSET_MM = 5000

function cleanName(value: unknown, what: string): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name) throw new ValidationError(`${what} needs a name`)
  if (name.length > MAX_NAME) throw new ValidationError(`${what}: names can be at most ${MAX_NAME} characters`)
  return name
}

function cleanIds(value: unknown, known: Set<string>, what: string): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${what}: files are missing`)
  const ids = [...new Set(value)]
  if (ids.length > MAX_FILES_PER_OPTION) throw new ValidationError(`${what}: at most ${MAX_FILES_PER_OPTION} files`)
  for (const id of ids) {
    if (typeof id !== 'string' || !isKnown(id, known)) {
      throw new ValidationError(`${what}: one of its files is no longer in this listing. Reload the page and pick it again.`)
    }
  }
  return ids as string[]
}

function cleanNumber(value: unknown, max: number): number {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n) || Math.abs(n) > max) throw new ValidationError('A position is out of range')
  return Math.round(n * 100) / 100
}

/** Check what the artist sent. `known` = every file id in the listing, plus 'primary'. */
export function parseOptionsConfig(input: any, known: Set<string>): OptionsConfig | null {
  if (input == null) return null
  if (typeof input !== 'object' || !Array.isArray(input.groups)) throw new ValidationError('Invalid options')
  if (input.groups.length === 0) throw new ValidationError('Add at least one choice')
  if (input.groups.length > MAX_OPTION_GROUPS) throw new ValidationError(`At most ${MAX_OPTION_GROUPS} choices per listing`)

  const base = cleanIds(input.base ?? [], known, 'Always shown')
  const groups: OptionGroup[] = input.groups.map((g: any, gi: number) => {
    const name = cleanName(g?.name, `Choice ${gi + 1}`)
    if (!Array.isArray(g.options) || g.options.length < 2) throw new ValidationError(`"${name}" needs at least two options`)
    if (g.options.length > MAX_OPTIONS_PER_GROUP) throw new ValidationError(`"${name}" can have at most ${MAX_OPTIONS_PER_GROUP} options`)
    const options = g.options.map((o: any, oi: number) => {
      const optionName = cleanName(o?.name, `"${name}" option ${oi + 1}`)
      return { name: optionName, partIds: cleanIds(o.partIds ?? [], known, `"${optionName}"`) }
    })
    if (options.filter((o: OptionChoice) => o.partIds.length === 0).length > 1) {
      throw new ValidationError(`"${name}" has more than one option with no files`)
    }
    const d = Number(g.defaultIndex ?? 0)
    return { name, options, defaultIndex: Number.isInteger(d) && d >= 0 && d < options.length ? d : 0 }
  })

  const used = usedParts({ base, groups })
  const placement = cleanPlacements(input.placement, used)
  for (const [id, p] of Object.entries(placement)) if (!p.x && !p.y && !p.z && !p.turn && !p.lean && !p.side) delete placement[id]
  const sockets = cleanPlacements(input.sockets, used)
  return { base, groups, placement, ...(Object.keys(sockets).length ? { sockets } : {}) }
}

function cleanPlacements(input: unknown, used: Set<string>): Record<string, OptionPlacement> {
  const out: Record<string, OptionPlacement> = {}
  for (const [id, p] of Object.entries<any>(input ?? {})) {
    if (!used.has(id)) continue
    out[id] = {
      x: cleanNumber(p?.x, MAX_OFFSET_MM), y: cleanNumber(p?.y, MAX_OFFSET_MM), z: cleanNumber(p?.z, MAX_OFFSET_MM),
      turn: cleanNumber(p?.turn, 360),
    }
    const lean = cleanNumber(p?.lean, 180), side = cleanNumber(p?.side, 180)
    if (lean) out[id].lean = lean
    if (side) out[id].side = side
  }
  return out
}

export function usedParts(c: Pick<OptionsConfig, 'base' | 'groups'>): Set<string> {
  return new Set([...c.base, ...c.groups.flatMap((g) => g.options.flatMap((o) => o.partIds))])
}

/**
 * The stored options with removed files taken out. An option that lost a file is
 * dropped whole (half a turret is worse than none), then any choice left with fewer
 * than two options. A lost always-shown file switches the options off.
 */
export function visibleOptions(stored: OptionsConfig | null | undefined, known: Set<string>): OptionsConfig | null {
  if (!stored || !stored.base.every((id) => isKnown(id, known))) return null
  const groups = stored.groups.flatMap((g) => {
    const chosen = g.options[g.defaultIndex]
    const options = g.options.filter((o) => o.partIds.every((id) => isKnown(id, known)))
    return options.length < 2 ? [] : [{ ...g, options, defaultIndex: Math.max(0, options.indexOf(chosen)) }]
  })
  return groups.length ? { ...stored, groups } : null
}

/**
 * Queue a preview bake for each of these download-only files that has none, and the copy
 * without the logo that the artist, admins and people who own the model see (fullGlb).
 */
export async function queueMissingOptionPreviews(modelId: string, fileIds: Iterable<string>): Promise<number> {
  const ids = [...new Set([...fileIds].map(fileOf))].filter((id) => id !== 'primary')
  if (ids.length === 0) return 0
  const { rows: noFull } = await db.query(
    `SELECT id, COALESCE(display_stl_path, stl_file_path) AS source_key
       FROM model_parts
      WHERE model_id = $1 AND id = ANY($2::uuid[])
        AND preview_skipped = true AND processing_status = 'ready' AND full_glb_status IS NULL`,
    [modelId, ids],
  )
  for (const r of noFull) await enqueueFullGlbJob({ modelId, partId: r.id, sourceKey: r.source_key })
  if (!isBakeWorkerEnabled()) return 0
  const { rows } = await db.query(
    `SELECT p.id, ${SOURCE_KEY_SQL('p')} AS source_key, ${SOURCE_FORMAT_SQL('p')} AS source_format, p.proxy_bake_config
       FROM model_parts p
      WHERE p.model_id = $1 AND p.id = ANY($2::uuid[])
        AND p.preview_skipped = true AND p.processing_status = 'ready' AND p.glb_file_path IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM proxy_bake_jobs j WHERE j.part_id = p.id AND j.status IN ('queued', 'running')
        )`,
    [modelId, ids],
  )
  for (const r of rows) {
    await db.query('UPDATE model_parts SET processing_error = NULL WHERE id = $1', [r.id])
    await enqueueBakeJob({
      modelId, partId: r.id, sourceKey: r.source_key, sourceFormat: r.source_format, overrides: r.proxy_bake_config ?? null,
    })
  }
  return rows.length
}
