/**
 * Helpers for My files uploads: turn chosen files (from a ZIP, a folder or
 * picked by hand) into model cards, guess which file is the preview, and
 * shrink chosen pictures before sending them.
 */

export type UploadGroup = {
  name: string
  /** The ZIP or folder it came from; null for files picked by hand. */
  section: string | null
  files: File[]
}

/**
 * A ZIP/folder with more than one loose file (not in a subfolder): we ask how to
 * group those. `mixed` = it also has subfolders, which become models as usual.
 */
export type FlatSection = { section: string; count: number; mixed: boolean }

const stem = (fileName: string) => fileName.replace(/\.(stl|obj|3mf)$/i, '') || fileName

function relPath(f: File): string[] {
  const rel = ((f as any).webkitRelativePath as string | undefined) || f.name
  return rel.split('/').filter(Boolean)
}

/**
 * Group files into models:
 * - Each ZIP / chosen folder is a section.
 * - A wrapper folder every file shares (e.g. "Tanks.zip" > "Tanks/") is ignored.
 * - Each first-level subfolder is one model, named after the folder, with every
 *   file under it as a part ("Sherman/Hull/a.stl" and "Sherman/b.stl" → "Sherman").
 * - Loose files are one model each, unless `flatAsOne` says that section is one model.
 */
export function groupForUpload(files: File[], flatAsOne: Set<string> = new Set()): UploadGroup[] {
  type Info = { file: File; section: string | null; inner: string[] }
  const infos: Info[] = files.map((file) => {
    const segs = relPath(file)
    const dirs = segs.slice(0, -1)
    return { file, section: dirs[0] ?? null, inner: dirs.slice(1) }
  })

  // Strip the folder path every file in a section shares.
  const bySection = new Map<string | null, Info[]>()
  for (const i of infos) {
    if (!bySection.has(i.section)) bySection.set(i.section, [])
    bySection.get(i.section)!.push(i)
  }
  for (const list of bySection.values()) {
    let common = list[0].inner.slice()
    for (const i of list) {
      let n = 0
      while (n < common.length && n < i.inner.length && common[n] === i.inner[n]) n++
      common = common.slice(0, n)
    }
    if (common.length) for (const i of list) i.inner = i.inner.slice(common.length)
  }

  const groups = new Map<string, UploadGroup>()
  infos.forEach((i, idx) => {
    const sec = i.section
    let key: string
    let name: string
    if (i.inner.length) {
      key = `${sec ?? ''}\u0000${i.inner[0]}`
      name = i.inner[0]
    } else if (sec != null && flatAsOne.has(sec)) {
      key = `${sec}\u0000*`
      name = sec
    } else {
      key = `${sec ?? ''}\u0000#${idx}`
      name = stem(i.file.name)
    }
    if (!groups.has(key)) groups.set(key, { name: name.slice(0, 200), section: sec, files: [] })
    groups.get(key)!.files.push(i.file)
  })
  for (const g of groups.values()) {
    g.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  }
  return Array.from(groups.values())
}

/** ZIPs/folders with more than one loose file, whether or not they also have subfolders. */
export function flatSections(files: File[]): FlatSection[] {
  const groups = groupForUpload(files)
  const loose = new Map<string, number>()
  const hasFolders = new Set<string>()
  for (const g of groups) {
    if (g.section == null) continue
    if (g.files.length === 1 && stem(g.files[0].name) === g.name) loose.set(g.section, (loose.get(g.section) ?? 0) + 1)
    else hasFolders.add(g.section)
  }
  return Array.from(loose.entries())
    .filter(([, n]) => n > 1)
    .map(([section, count]) => ({ section, count, mixed: hasFolders.has(section) }))
}

/** A file named like a preview ("preview", "full assembly", "assembled", "full model"). */
export function guessPreview(files: File[]): File | null {
  if (files.length < 2) return null
  const re = /(preview|assembl|full[ _-]?model|complete|display)/i
  const hits = files.filter((f) => re.test(f.name))
  return hits.length === 1 ? hits[0] : null
}

/** Shrink a chosen image to at most `max` px on its longest side, as a JPEG data URL. */
export async function imageFileToDataUrl(file: File, max = 1024): Promise<string> {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const w = Math.max(1, Math.round(bmp.width * scale))
  const h = Math.max(1, Math.round(bmp.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Could not read that image')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, w, h)
  ctx.drawImage(bmp, 0, 0, w, h)
  bmp.close()
  return canvas.toDataURL('image/jpeg', 0.88)
}
