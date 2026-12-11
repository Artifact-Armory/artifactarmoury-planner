/**
 * Opens ZIP files in the artist's browser and turns the model files inside
 * into ordinary File objects, so they go through the normal direct-to-R2
 * upload like any hand-picked file. The server never sees or unpacks the ZIP.
 *
 * Reads the ZIP lazily with File.slice (only the central directory and one
 * entry at a time), so a multi-GB catalogue ZIP doesn't have to fit in memory.
 * Uses the browser's built-in DecompressionStream; no extra library.
 *
 * Safety:
 * - zip bombs: every entry's real unpacked size is counted as it streams and
 *   stops at the size the ZIP declared, the per-file cap and the per-ZIP cap.
 * - path tricks ("../", absolute paths, backslashes): names are cleaned and
 *   only used as a label/folder name. Nothing is written to disk.
 * - corrupt files: CRC-32 is checked for every entry.
 */

export const ZIP_RE = /\.zip$/i
const MESH_RE = /\.(stl|obj|3mf)$/i

// Same per-file cap as the listing form (CreateModel MAX_MODEL_FILE_MB).
const MAX_ENTRY_BYTES = 900 * 1024 * 1024
// Total unpacked size per ZIP. Keeps a bad ZIP from filling the artist's disk.
const MAX_ZIP_TOTAL_BYTES = 20 * 1024 * 1024 * 1024
// Entries looked at per ZIP (all kinds, not only models). Library cap is 20000.
const MAX_ZIP_ENTRIES = 10000
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024

const SIG_EOCD = 0x06054b50
const SIG_EOCD64 = 0x06064b50
const SIG_EOCD64_LOCATOR = 0x07064b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

type Entry = {
  path: string // cleaned, "/"-separated, no leading slash, no ".."
  method: number
  flags: number
  crc: number
  compSize: number
  size: number
  localOffset: number
  modified: number
}

export type ZipExpandResult = {
  /** Model files from the ZIPs plus every non-ZIP file that was chosen, in order. */
  files: File[]
  zipsOpened: number
  /** Models found inside ZIPs. */
  fromZips: number
  /** Non-model files inside ZIPs that were left out (readme, images, nested ZIPs...). */
  skippedInZips: number
  /** One plain message per problem ZIP or entry. */
  errors: string[]
}

export function hasZip(files: File[]): boolean {
  return files.some((f) => ZIP_RE.test(f.name))
}

/** Replace any ZIPs in `chosen` with the .stl/.obj/.3mf files inside them. */
export async function expandZips(
  chosen: File[],
  onProgress?: (msg: string) => void,
): Promise<ZipExpandResult> {
  const out: ZipExpandResult = { files: [], zipsOpened: 0, fromZips: 0, skippedInZips: 0, errors: [] }
  for (const file of chosen) {
    if (!ZIP_RE.test(file.name)) { out.files.push(file); continue }
    if (typeof DecompressionStream === 'undefined') {
      out.errors.push(`${file.name}: this browser can't open ZIP files. Update it, or unzip first and upload the files.`)
      continue
    }
    try {
      onProgress?.(`Opening ${file.name}…`)
      const r = await unpackZip(file, onProgress)
      out.zipsOpened++
      out.fromZips += r.files.length
      out.skippedInZips += r.skipped
      out.files.push(...r.files)
      out.errors.push(...r.errors)
    } catch (err) {
      out.errors.push(`${file.name}: ${(err as Error)?.message || 'could not be opened'}`)
    }
  }
  return out
}

/** One short line for a toast, or null when there's nothing worth saying. */
export function zipSummary(r: ZipExpandResult): string | null {
  if (!r.zipsOpened && !r.errors.length) return null
  const parts: string[] = []
  if (r.zipsOpened) {
    parts.push(`Found ${r.fromZips} model file${r.fromZips === 1 ? '' : 's'} in ${r.zipsOpened} ZIP${r.zipsOpened === 1 ? '' : 's'}.`)
  }
  if (r.skippedInZips) {
    parts.push(`${r.skippedInZips} other file${r.skippedInZips === 1 ? ' was' : 's were'} left out (only .stl, .obj and .3mf are used).`)
  }
  if (r.errors.length) {
    parts.push(r.errors.slice(0, 3).join(' '))
    if (r.errors.length > 3) parts.push(`(+${r.errors.length - 3} more problems)`)
  }
  return parts.join(' ')
}

// ---------------------------------------------------------------------------

async function readBytes(file: Blob, start: number, end: number): Promise<DataView> {
  const buf = await file.slice(start, end).arrayBuffer()
  return new DataView(buf)
}

function u64(dv: DataView, at: number): number {
  const v = dv.getBigUint64(at, true)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('is too large to open')
  return Number(v)
}

/** "a\\..\\b/./c.stl" -> "b/c.stl"; returns null for unusable names. */
function cleanPath(raw: string): string | null {
  const segs = raw.replace(/\\/g, '/').split('/')
  const keep: string[] = []
  for (const s of segs) {
    if (!s || s === '.' || s === '..') continue
    if (/^[a-z]:$/i.test(s)) continue // drive letter
    keep.push(s.replace(/[\u0000-\u001f]/g, ''))
  }
  return keep.length ? keep.join('/') : null
}

function isJunk(path: string): boolean {
  const segs = path.split('/')
  const base = segs[segs.length - 1]
  return segs.some((s) => s === '__MACOSX') || base.startsWith('._') || base === '.DS_Store' || base === 'Thumbs.db'
}

function dosTime(time: number, date: number): number {
  const d = new Date(
    ((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0x0f) - 1, date & 0x1f,
    (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2,
  )
  return isNaN(d.getTime()) ? Date.now() : d.getTime()
}

async function readCentralDirectory(zip: File): Promise<Entry[]> {
  const size = zip.size
  if (size < 22) throw new Error("isn't a valid ZIP file")
  const tailStart = Math.max(0, size - (65535 + 22))
  const tail = await readBytes(zip, tailStart, size)
  let eocd = -1
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === SIG_EOCD) { eocd = i; break }
  }
  if (eocd < 0) throw new Error("isn't a valid ZIP file (or it's damaged)")

  let count = tail.getUint16(eocd + 10, true)
  let cdSize = tail.getUint32(eocd + 12, true)
  let cdOffset = tail.getUint32(eocd + 16, true)

  // ZIP64 (over 4 GB or over 65,535 files).
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const loc = eocd - 20
    if (loc < 0 || tail.getUint32(loc, true) !== SIG_EOCD64_LOCATOR) throw new Error('is damaged (ZIP64 record missing)')
    const eocd64At = u64(tail, loc + 8)
    const z = await readBytes(zip, eocd64At, eocd64At + 56)
    if (z.getUint32(0, true) !== SIG_EOCD64) throw new Error('is damaged (ZIP64 record missing)')
    count = u64(z, 32)
    cdSize = u64(z, 40)
    cdOffset = u64(z, 48)
  }

  if (count > MAX_ZIP_ENTRIES) throw new Error(`has ${count} files inside; the most one ZIP can hold here is ${MAX_ZIP_ENTRIES}. Split it into smaller ZIPs.`)
  if (cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset + cdSize > size) throw new Error('is damaged (bad file list)')

  const cd = await readBytes(zip, cdOffset, cdOffset + cdSize)
  const utf8 = new TextDecoder('utf-8')
  const entries: Entry[] = []
  let p = 0
  for (let n = 0; n < count; n++) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== SIG_CENTRAL) throw new Error('is damaged (bad file list)')
    const flags = cd.getUint16(p + 8, true)
    const method = cd.getUint16(p + 10, true)
    const time = cd.getUint16(p + 12, true)
    const date = cd.getUint16(p + 14, true)
    const crc = cd.getUint32(p + 16, true)
    let compSize = cd.getUint32(p + 20, true)
    let fileSize = cd.getUint32(p + 24, true)
    const nameLen = cd.getUint16(p + 28, true)
    const extraLen = cd.getUint16(p + 30, true)
    const commentLen = cd.getUint16(p + 32, true)
    let localOffset = cd.getUint32(p + 42, true)
    const nameStart = p + 46
    if (nameStart + nameLen + extraLen > cd.byteLength) throw new Error('is damaged (bad file list)')
    const raw = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + nameStart, nameLen))

    // ZIP64 extra field: only the values that were 0xFFFFFFFF are present, in this order.
    let e = nameStart + nameLen
    const extraEnd = e + extraLen
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true)
      const len = cd.getUint16(e + 2, true)
      if (id === 0x0001) {
        let q = e + 4
        if (fileSize === 0xffffffff && q + 8 <= e + 4 + len) { fileSize = u64(cd, q); q += 8 }
        if (compSize === 0xffffffff && q + 8 <= e + 4 + len) { compSize = u64(cd, q); q += 8 }
        if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) { localOffset = u64(cd, q); q += 8 }
      }
      e += 4 + len
    }
    p = extraEnd + commentLen

    if (raw.endsWith('/') || raw.endsWith('\\')) continue // folder entry
    const path = cleanPath(raw)
    if (!path || isJunk(path)) continue
    entries.push({ path, method, flags, crc, compSize, size: fileSize, localOffset, modified: dosTime(time, date) })
  }
  return entries
}

// CRC-32 (same as ZIP/PNG).
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

/** Pass-through stream that counts bytes, enforces a hard cap and checks CRC-32. */
function guard(limit: number, expectedSize: number, expectedCrc: number, label: string): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0
  let crc = 0xffffffff
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctrl) {
      seen += chunk.byteLength
      if (seen > limit || seen > expectedSize) {
        ctrl.error(new Error(`${label} unpacks to more than it says (possible ZIP bomb), so it was stopped`))
        return
      }
      for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8)
      ctrl.enqueue(chunk)
    },
    flush(ctrl) {
      if (seen !== expectedSize || ((crc ^ 0xffffffff) >>> 0) !== expectedCrc >>> 0) {
        ctrl.error(new Error(`${label} is damaged inside the ZIP`))
      }
    },
  })
}

async function unpackZip(zip: File, onProgress?: (msg: string) => void): Promise<{ files: File[]; skipped: number; errors: string[] }> {
  const entries = await readCentralDirectory(zip)
  const stem = (cleanPath(zip.name.replace(ZIP_RE, '')) ?? 'ZIP').replace(/\//g, '_')
  const files: File[] = []
  const errors: string[] = []
  let skipped = 0
  let total = 0

  const models = entries.filter((en) => MESH_RE.test(en.path))
  skipped = entries.length - models.length
  if (!models.length) throw new Error('has no .stl, .obj or .3mf files inside')

  for (let i = 0; i < models.length; i++) {
    const en = models[i]
    const base = en.path.split('/').pop()!
    const label = `${zip.name} › ${base}`
    if (en.flags & 0x1) { errors.push(`${label} is password-protected and was skipped.`); continue }
    if (en.method !== 0 && en.method !== 8) { errors.push(`${label} uses a compression type that can't be opened here; re-zip it with normal settings.`); continue }
    if (en.size > MAX_ENTRY_BYTES) { errors.push(`${label} is over 900 MB and was skipped.`); continue }
    if (total + en.size > MAX_ZIP_TOTAL_BYTES) { errors.push(`${zip.name} unpacks to over 20 GB; the rest was skipped. Split it into smaller ZIPs.`); break }

    onProgress?.(`Unpacking ${zip.name}: ${i + 1} of ${models.length}`)
    try {
      const lh = await readBytes(zip, en.localOffset, en.localOffset + 30)
      if (lh.getUint32(0, true) !== SIG_LOCAL) throw new Error(`${label} is damaged inside the ZIP`)
      const dataStart = en.localOffset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true)
      if (dataStart + en.compSize > zip.size) throw new Error(`${label} is damaged inside the ZIP`)
      const packed = zip.slice(dataStart, dataStart + en.compSize)

      let stream: ReadableStream<Uint8Array> = packed.stream()
      if (en.method === 8) stream = stream.pipeThrough(new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>)
      const blob = await new Response(stream.pipeThrough(guard(MAX_ENTRY_BYTES, en.size, en.crc, label))).blob()
      total += blob.size

      const f = new File([blob], base, { type: 'application/octet-stream', lastModified: en.modified })
      // Keep the folder it was in (shown as a folder in My files), like a folder upload.
      Object.defineProperty(f, 'webkitRelativePath', { value: `${stem}/${en.path}` })
      files.push(f)
    } catch (err) {
      errors.push((err as Error)?.message || `${label} could not be unpacked`)
    }
  }
  return { files, skipped, errors }
}
