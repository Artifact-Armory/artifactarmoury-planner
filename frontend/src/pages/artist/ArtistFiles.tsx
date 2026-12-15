import React from 'react'
import { useNavigate } from 'react-router-dom'
import { AlertCircle, Box, ChevronDown, ChevronUp, FolderUp, ImagePlus, Loader2, Merge, PlayCircle, Plus, Tag, Trash2, Upload, X } from 'lucide-react'
import { filesApi, LibraryFile, LibraryModel } from '../../api/endpoints/files'
import { uploadsApi } from '../../api/endpoints/uploads'
import { expandZips, hasZip, zipSummary } from '../../utils/zipUnpack'
import LibraryTagsDialog, { tagNameMap } from '../../components/artist/LibraryTagsDialog'
import { taxonomyApi, type TaxFacet } from '../../api/endpoints/taxonomy'
import { flatSections, FlatSection, groupForUpload, guessPreview, imageFileToDataUrl, UploadGroup } from '../../utils/libraryUpload'

const MESH_RE = /\.(stl|obj|3mf)$/i
const CONCURRENCY = 3
// Must match the listing form's MAX_COMPONENTS (CreateModel.tsx).
const MAX_MODELS_PER_LISTING = 250
// Model cards shown per page.
const PAGE_SIZE = 50
const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`
const gb = (bytes: number) => `${(bytes / 1_073_741_824).toFixed(1)} GB`

type QueueItem = {
  file: File
  folder: string | null
  modelId: string | null
  status: 'waiting' | 'uploading' | 'done' | 'failed'
  pct: number
  error?: string
}

function errMessage(err: unknown, fallback: string): string {
  const anyErr = err as any
  return anyErr?.response?.data?.message || anyErr?.message || fallback
}

/** Busy server, rate limit or dropped connection: worth another go. A bad file isn't. */
function isRetryable(err: unknown): boolean {
  const status = (err as any)?.response?.status as number | undefined
  return status == null || status === 429 || status >= 500
}

/** Runs fn, trying again up to 3 more times (after 3, 10 and 30 seconds) on a passing problem. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  const waits = [3000, 10000, 30000]
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= waits.length || !isRetryable(err)) throw err
      await new Promise((r) => setTimeout(r, waits[attempt]))
    }
  }
}

/** Folder a file came from when a whole folder or ZIP was chosen ("Tanks/Shermans"), else null. */
function folderOf(file: File): string | null {
  const rel = (file as any).webkitRelativePath as string | undefined
  if (!rel || !rel.includes('/')) return null
  return rel.split('/').slice(0, -1).join('/')
}

/**
 * My files: the artist's library, shown as model cards grouped by the ZIP or
 * folder they came from. Upload once (files, a folder or a ZIP), fix names,
 * pictures and the preview file on each card, then "Create new listing" takes
 * the chosen models into the listing form.
 */
export default function ArtistFiles() {
  const navigate = useNavigate()
  const [files, setFiles] = React.useState<LibraryFile[] | null>(null)
  const [models, setModels] = React.useState<LibraryModel[]>([])
  const [limits, setLimits] = React.useState<{ totalBytes: number; maxFiles: number; maxBytes: number } | null>(null)
  const [queue, setQueue] = React.useState<QueueItem[]>([])
  const [uploading, setUploading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<string | null>(null)
  const [query, setQuery] = React.useState('')
  const [page, setPage] = React.useState(0)
  const [selected, setSelected] = React.useState<string[]>([])
  const [working, setWorking] = React.useState(false)
  const [flatAsk, setFlatAsk] = React.useState<{ sections: FlatSection[]; resolve: (asOne: Set<string> | null) => void } | null>(null)
  const [flatChoice, setFlatChoice] = React.useState<Record<string, boolean>>({})
  const [defaultTags, setDefaultTags] = React.useState<string[]>([])
  const [facetTree, setFacetTree] = React.useState<TaxFacet[]>([])
  const [tagDialog, setTagDialog] = React.useState<'models' | 'defaults' | null>(null)
  const [replaceTags, setReplaceTags] = React.useState(false)
  const [tagExisting, setTagExisting] = React.useState(false)
  // How-to video: open by default until the artist has any models.
  const [showVideo, setShowVideo] = React.useState<boolean | null>(null)
  const fileInput = React.useRef<HTMLInputElement>(null)
  React.useEffect(() => { taxonomyApi.getTree().then(setFacetTree).catch(() => {}) }, [])
  const tagNames = React.useMemo(() => tagNameMap(facetTree), [facetTree])
  const folderInput = React.useRef<HTMLInputElement>(null)

  const load = React.useCallback(async () => {
    try {
      const r = await filesApi.list()
      setFiles(r.files)
      setModels(r.models)
      setDefaultTags(r.defaultTags)
      setLimits({ totalBytes: r.totalBytes, maxFiles: r.maxFiles, maxBytes: r.maxBytes })
    } catch (err) {
      setError(errMessage(err, 'Could not load your files'))
    }
  }, [])
  React.useEffect(() => { load() }, [load])

  // Warn before leaving the page mid-upload.
  React.useEffect(() => {
    if (!uploading) return
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [uploading])

  /** Ask how to group ZIPs/folders that only hold loose files. Resolves null if cancelled. */
  function askFlat(sections: FlatSection[]): Promise<Set<string> | null> {
    setFlatChoice(Object.fromEntries(sections.map((s) => [s.section, false])))
    return new Promise((resolve) => setFlatAsk({ sections, resolve }))
  }

  async function startUpload(picked: File[]) {
    setError(null)
    setNotice(null)
    setUploading(true)
    try {
      // 1. Open any ZIPs in the browser.
      let chosen = picked
      const notes: string[] = []
      if (hasZip(picked)) {
        setStatus('Opening ZIP…')
        const r = await expandZips(picked, setStatus)
        chosen = r.files
        const s = zipSummary(r)
        if (s) (r.errors.length ? setError : setNotice)(s)
      }
      const meshes = chosen.filter((f) => MESH_RE.test(f.name))
      const skipped = chosen.length - meshes.length
      if (skipped) notes.push(`${skipped} file${skipped === 1 ? ' was' : 's were'} skipped (only .stl, .obj and .3mf files go in your library).`)
      if (notes.length) setNotice((n) => [n, ...notes].filter(Boolean).join(' '))
      if (!meshes.length) return

      // 2. Group into models (one per subfolder), asking about folder-less ZIPs.
      let asOne = new Set<string>()
      const flat = flatSections(meshes)
      if (flat.length) {
        setStatus(null)
        const answer = await askFlat(flat)
        if (!answer) return
        asOne = answer
      }
      const groups: UploadGroup[] = groupForUpload(meshes, asOne)

      // 3. Create the cards, then upload each file into its card.
      setStatus(`Setting up ${groups.length} model${groups.length === 1 ? '' : 's'}…`)
      const created: LibraryModel[] = []
      for (let i = 0; i < groups.length; i += 2000) {
        created.push(...(await filesApi.createModels(groups.slice(i, i + 2000).map((g) => ({ name: g.name, section: g.section })))))
      }
      const modelOf = new Map<File, string>()
      groups.forEach((g, gi) => g.files.forEach((f) => modelOf.set(f, created[gi].id)))
      setStatus(null)
      const uploaded = new Map<File, string>() // file → library file id
      await uploadQueue(groups.flatMap((g) => g.files).map((file) => ({
        file, folder: folderOf(file), modelId: modelOf.get(file) ?? null, status: 'waiting' as const, pct: 0,
      })), uploaded)

      // 4. Preview guess + automatic pictures, while the files are still in memory.
      const { renderModelThumbnail, disposeThumbnailRenderer } = await import('../../utils/renderThumbnail')
      let n = 0
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        const model = created[gi]
        const ok = g.files.filter((f) => uploaded.has(f))
        if (!ok.length) continue
        n++
        setStatus(`Making pictures: ${n} of ${groups.length}`)
        const preview = guessPreview(ok)
        try {
          if (preview) await filesApi.updateModel(model.id, { previewFileId: uploaded.get(preview)! })
          const img = await renderModelThumbnail(preview ? [preview] : ok)
          if (img) await withRetry(() => filesApi.setThumbnail(model.id, img))
        } catch {
          // A missing picture isn't worth stopping for; the artist can add one.
        }
      }
      disposeThumbnailRenderer()
    } catch (err) {
      setError(errMessage(err, 'Upload failed'))
    } finally {
      setStatus(null)
      setUploading(false)
      load()
    }
  }

  async function uploadQueue(items: QueueItem[], uploaded?: Map<File, string>) {
    setQueue(items)
    const update = (i: number, patch: Partial<QueueItem>) =>
      setQueue((q) => q.map((it, idx) => (idx === i ? { ...it, ...patch } : it)))
    let next = 0
    async function worker() {
      while (next < items.length) {
        const i = next++
        const it = items[i]
        update(i, { status: 'uploading' })
        try {
          const { key } = await uploadsApi.uploadDirect(it.file, 'library', (pct) => update(i, { pct }))
          // The file is already in storage, so only the save is tried again.
          const saved = await withRetry(() => filesApi.register(key, it.file.name, it.folder, it.modelId))
          uploaded?.set(it.file, saved.id)
          update(i, { status: 'done', pct: 100 })
        } catch (err) {
          update(i, { status: 'failed', error: errMessage(err, 'Upload failed') })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker))
  }

  async function retryFailed() {
    setUploading(true)
    try {
      await uploadQueue(queue.filter((q) => q.status === 'failed').map((q) => ({ ...q, status: 'waiting', pct: 0, error: undefined })))
    } finally {
      setUploading(false)
      load()
    }
  }

  async function run(fn: () => Promise<unknown>, fallback: string) {
    setWorking(true)
    setError(null)
    try { await fn() } catch (err) { setError(errMessage(err, fallback)) } finally { setWorking(false) }
  }

  const patchModel = (m: LibraryModel) => setModels((list) => list.map((x) => (x.id === m.id ? m : x)))

  async function deleteSelected() {
    if (!selected.length) return
    if (!window.confirm(`Delete ${selected.length} model${selected.length === 1 ? '' : 's'} and all their files from your library? Listings that already use them are not affected.`)) return
    await run(async () => {
      await filesApi.deleteModels(selected)
      setSelected([])
      await load()
    }, 'Could not delete those models')
  }

  async function mergeSelected() {
    if (selected.length < 2) return
    await run(async () => {
      const m = await filesApi.mergeModels(selected)
      setSelected([m.id])
      await load()
    }, 'Could not merge those models')
  }

  // Tags every ticked model shares; the dialog starts with these.
  const sharedTags = React.useMemo(() => {
    const chosen = models.filter((m) => selected.includes(m.id))
    if (!chosen.length) return []
    return chosen[0].tags.filter((t) => chosen.every((m) => m.tags.includes(t)))
  }, [models, selected])

  /** Apply the dialog to the ticked models: add what's new, remove what was unticked. */
  async function saveModelTags(tags: string[]) {
    const ids = selected
    let updated: LibraryModel[] = []
    if (replaceTags) {
      updated = await filesApi.tagModels(ids, tags, 'replace')
    } else {
      const added = tags.filter((t) => !sharedTags.includes(t))
      const removed = sharedTags.filter((t) => !tags.includes(t))
      if (removed.length) updated = await filesApi.tagModels(ids, removed, 'remove')
      if (added.length) updated = await filesApi.tagModels(ids, added, 'add')
    }
    const byId = new Map(updated.map((m) => [m.id, m]))
    setModels((list) => list.map((m) => byId.get(m.id) ?? m))
  }

  async function saveDefaultTags(tags: string[]) {
    setDefaultTags(await filesApi.setDefaultTags(tags))
    if (tagExisting && tags.length) {
      const ids = models.map((m) => m.id)
      for (let i = 0; i < ids.length; i += 2000) await filesApi.tagModels(ids.slice(i, i + 2000), tags, 'add')
      await load()
    }
  }

  const tagLabel = (t: string) => tagNames.get(t) ?? t.split(':')[1]?.split('/').pop() ?? t

  function createListing() {
    if (selected.length > MAX_MODELS_PER_LISTING) {
      setError(`A listing can hold up to ${MAX_MODELS_PER_LISTING} models. Untick some, or make a bundle afterwards.`)
      return
    }
    // Keep the order they are shown in.
    const order = shownModels.map((m) => m.id).filter((id) => selected.includes(id))
    navigate(order.length ? `/artist/models/new?library=${order.join(',')}` : '/artist/models/new')
  }

  const filesByModel = React.useMemo(() => {
    const map = new Map<string, LibraryFile[]>()
    for (const f of files ?? []) {
      if (!f.modelId) continue
      if (!map.has(f.modelId)) map.set(f.modelId, [])
      map.get(f.modelId)!.push(f)
    }
    for (const list of map.values()) list.sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
    return map
  }, [files])

  const shownModels = React.useMemo(() => {
    const q = query.trim().toLowerCase()
    return models
      .filter((m) => (filesByModel.get(m.id)?.length ?? 0) > 0)
      .filter((m) => !q
        || m.name.toLowerCase().includes(q)
        || (m.section ?? '').toLowerCase().includes(q)
        || (filesByModel.get(m.id) ?? []).some((f) => f.fileName.toLowerCase().includes(q)))
  }, [models, filesByModel, query])

  // Sections in upload order (newest first), cards by name inside each.
  const sections = React.useMemo(() => {
    const map = new Map<string, LibraryModel[]>()
    for (const m of shownModels) {
      const k = m.section ?? ''
      if (!map.has(k)) map.set(k, [])
      map.get(k)!.push(m)
    }
    for (const list of map.values()) list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    return Array.from(map.entries())
  }, [shownModels])

  // Pages of PAGE_SIZE cards, in the same order as the sections above.
  const ordered = React.useMemo(() => sections.flatMap(([, list]) => list), [sections])
  const pageCount = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE))
  const pageNo = Math.min(page, pageCount - 1)
  const pageSections = React.useMemo(() => {
    const onPage = new Set(ordered.slice(pageNo * PAGE_SIZE, (pageNo + 1) * PAGE_SIZE).map((m) => m.id))
    return sections
      .map(([section, list]) => [section, list, list.filter((m) => onPage.has(m.id))] as const)
      .filter(([, , shown]) => shown.length > 0)
  }, [sections, ordered, pageNo])
  React.useEffect(() => { setPage(0) }, [query])
  const allShownTicked = ordered.length > 0 && ordered.every((m) => selected.includes(m.id))

  const done = queue.filter((q) => q.status === 'done').length
  const failed = queue.filter((q) => q.status === 'failed')
  const uploadingNow = queue.some((q) => q.status === 'uploading' || q.status === 'waiting')
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))
  const busy = uploading || working

  return (
    <div className="px-4 py-10 max-w-6xl mx-auto">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold">My files</h1>
          <p className="text-muted-foreground mt-1 max-w-2xl">
            Upload a ZIP, a folder or single files. Each subfolder becomes one model. Check the names, pictures and
            preview files, then tick the models you want and press <b>Create new listing</b>.
          </p>
        </div>
        <button
          onClick={createListing}
          disabled={busy}
          className="inline-flex shrink-0 items-center justify-center gap-2 rounded-sm bg-primary px-6 py-3 text-base font-semibold text-primary-foreground shadow hover:shadow-md disabled:opacity-60 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-primary/80"
        >
          <Plus className="h-5 w-5" />
          Create new listing{selected.length ? ` (${selected.length} model${selected.length === 1 ? '' : 's'})` : ''}
        </button>
      </div>

      <TutorialVideo
        open={showVideo ?? (files !== null && models.length === 0)}
        onToggle={(o) => setShowVideo(o)}
      />

      <div className="mt-6 flex flex-col sm:flex-row gap-2">
        <input
          ref={fileInput}
          type="file"
          multiple
          accept=".stl,.obj,.3mf,.zip"
          className="hidden"
          onChange={(e) => { const f = Array.from(e.target.files ?? []); e.target.value = ''; startUpload(f) }}
        />
        <input
          ref={folderInput}
          type="file"
          multiple
          className="hidden"
          {...({ webkitdirectory: '', directory: '' } as any)}
          onChange={(e) => { const f = Array.from(e.target.files ?? []); e.target.value = ''; startUpload(f) }}
        />
        <button
          onClick={() => fileInput.current?.click()}
          disabled={busy}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm border disabled:opacity-60 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"
        >
          <Upload className="h-4 w-4" /> Upload a ZIP or files
        </button>
        <button
          onClick={() => folderInput.current?.click()}
          disabled={busy}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-sm border disabled:opacity-60 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"
        >
          <FolderUp className="h-4 w-4" /> Upload a folder
        </button>
        {limits && (
          <span className="sm:ml-auto self-center text-sm text-muted-foreground">
            {(files ?? []).length} of {limits.maxFiles} files · {gb(limits.totalBytes)} of {gb(limits.maxBytes)}
          </span>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">Tags for new uploads:</span>
        {defaultTags.length
          ? defaultTags.map((t) => <span key={t} className="rounded-full bg-muted px-2 py-0.5 text-xs">{tagLabel(t)}</span>)
          : <span className="text-muted-foreground">none</span>}
        <button
          className="inline-flex items-center gap-1 text-primary transition-colors hover:underline underline-offset-4 focus-visible:outline-none focus-visible:underline"
          disabled={busy}
          onClick={() => { setTagExisting(false); setTagDialog('defaults') }}
        >
          <Tag className="h-3.5 w-3.5" /> {defaultTags.length ? 'Change' : 'Set tags'}
        </button>
      </div>

      {flatAsk && (
        <div className="mt-4 rounded-sm border border-primary/40 bg-primary/5 p-4 text-sm">
          <p className="font-medium">Some files aren't in a subfolder. How should we group them?</p>
          {flatAsk.sections.some((s) => s.mixed) && (
            <p className="mt-1 text-muted-foreground">Files in subfolders still become one model per subfolder.</p>
          )}
          <ul className="mt-3 space-y-2">
            {flatAsk.sections.map((s) => (
              <li key={s.section} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
                <span className="font-medium sm:w-64 truncate">{s.section} <span className="font-normal text-muted-foreground">({s.count} {s.mixed ? 'loose files' : 'files'})</span></span>
                <label className="flex items-center gap-2">
                  <input type="radio" checked={!flatChoice[s.section]} onChange={() => setFlatChoice((c) => ({ ...c, [s.section]: false }))} />
                  Each {s.mixed ? 'loose file' : 'file'} is its own model
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" checked={!!flatChoice[s.section]} onChange={() => setFlatChoice((c) => ({ ...c, [s.section]: true }))} />
                  All {s.mixed ? 'loose files' : 'files'} are parts of one model
                </label>
              </li>
            ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <button
              className="rounded-sm bg-primary px-4 py-2 text-primary-foreground transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-primary/80"
              onClick={() => {
                const asOne = new Set(Object.entries(flatChoice).filter(([, v]) => v).map(([k]) => k))
                flatAsk.resolve(asOne)
                setFlatAsk(null)
              }}
            >
              Continue upload
            </button>
            <button className="rounded-sm border px-4 py-2 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted" onClick={() => { flatAsk.resolve(null); setFlatAsk(null) }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {status && (
        <p className="mt-4 text-sm flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin" /> {status}
        </p>
      )}

      {queue.length > 0 && (
        <div className="mt-4 border rounded-sm p-3 text-sm">
          <p className="font-medium flex items-center gap-2">
            {uploadingNow && <Loader2 className="h-4 w-4 animate-spin" />}
            {uploadingNow ? `Uploading… ${done} of ${queue.length} done` : `Uploaded ${done} of ${queue.length}`}
            {failed.length > 0 && <span className="text-destructive">, {failed.length} failed</span>}
          </p>
          {uploading && <p className="text-xs text-muted-foreground mt-1">Keep this page open until it finishes.</p>}
          <ul className="mt-2 max-h-48 overflow-y-auto space-y-0.5">
            {queue.filter((q) => q.status !== 'done').map((q, i) => (
              <li key={i} className={q.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}>
                {q.folder ? `${q.folder.split('/').pop()}/` : ''}{q.file.name}:{' '}
                {q.status === 'failed' ? q.error : q.status === 'uploading' ? `${Math.round(q.pct)}%` : 'waiting'}
              </li>
            ))}
          </ul>
          {!uploading && failed.length > 0 && (
            <button className="mt-2 px-3 py-1.5 rounded-sm border text-sm transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted" onClick={retryFailed}>
              Retry failed files
            </button>
          )}
        </div>
      )}

      {notice && <p className="mt-4 text-sm text-muted-foreground">{notice}</p>}

      {error && (
        <div className="mt-4 flex items-start gap-2 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <div className="mt-8 flex flex-col sm:flex-row gap-2 sm:items-center">
        <input
          className="flex-1 border rounded-sm px-3 py-2 text-sm"
          placeholder="Search models, ZIPs or file names"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query.trim() && ordered.length > 0 && (
          <button
            onClick={() => setSelected((s) => (allShownTicked
              ? s.filter((id) => !ordered.some((m) => m.id === id))
              : Array.from(new Set([...s, ...ordered.map((m) => m.id)]))))}
            className="px-3 py-2 rounded-sm border text-sm transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted whitespace-nowrap"
          >
            {allShownTicked ? 'Untick' : 'Tick'} all {ordered.length} found
          </button>
        )}
        {selected.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <button
              onClick={mergeSelected}
              disabled={busy || selected.length < 2}
              title="Put the ticked models' files into one model"
              className="inline-flex items-center gap-2 px-3 py-2 rounded-sm border text-sm disabled:opacity-50 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"
            >
              <Merge className="h-4 w-4" /> Merge into one model
            </button>
            <button
              onClick={() => { setReplaceTags(false); setTagDialog('models') }}
              disabled={busy}
              title="Add tags such as era and scale to the ticked models"
              className="inline-flex items-center gap-2 px-3 py-2 rounded-sm border text-sm disabled:opacity-50 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"
            >
              <Tag className="h-4 w-4" /> Tags
            </button>
            <button
              onClick={deleteSelected}
              disabled={busy}
              className="inline-flex items-center gap-2 px-3 py-2 rounded-sm border text-sm text-destructive disabled:opacity-50 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-destructive/10"
            >
              <Trash2 className="h-4 w-4" /> Delete
            </button>
            <button onClick={() => setSelected([])} className="px-3 py-2 rounded-sm border text-sm transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted">
              Clear ({selected.length})
            </button>
          </div>
        )}
      </div>

      {!files && !error && <p className="mt-6 text-sm text-muted-foreground">Loading…</p>}
      {files && shownModels.length === 0 && queue.length === 0 && (
        <p className="mt-6 text-sm text-muted-foreground">
          {query ? 'No models match.' : 'No files yet. Upload a ZIP, a folder or single files to get started.'}
        </p>
      )}

      {pageCount > 1 && <Pager page={pageNo} pageCount={pageCount} total={ordered.length} onPage={setPage} />}

      <div className="mt-4 space-y-8">
        {pageSections.map(([section, list, shown]) => {
          const allTicked = list.every((m) => selected.includes(m.id))
          return (
            <section key={section}>
              <div className="flex items-center gap-3 border-b pb-2">
                <h2 className="font-semibold">{section || 'Single uploads'}</h2>
                <span className="text-sm text-muted-foreground">{list.length} model{list.length === 1 ? '' : 's'}</span>
                <button
                  className="ml-auto text-sm text-primary transition-colors hover:underline underline-offset-4 focus-visible:outline-none focus-visible:underline"
                  onClick={() => setSelected((s) => (allTicked
                    ? s.filter((id) => !list.some((m) => m.id === id))
                    : Array.from(new Set([...s, ...list.map((m) => m.id)]))))}
                >
                  {allTicked ? 'Untick all' : 'Tick all'}
                </button>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {shown.map((m) => (
                  <ModelCard
                    key={m.id}
                    model={m}
                    files={filesByModel.get(m.id) ?? []}
                    selected={selected.includes(m.id)}
                    onToggle={() => toggle(m.id)}
                    disabled={busy}
                    onChanged={patchModel}
                    onError={setError}
                    onReload={load}
                    tagLabel={tagLabel}
                  />
                ))}
              </div>
            </section>
          )
        })}
      </div>

      {pageCount > 1 && (
        <Pager page={pageNo} pageCount={pageCount} total={ordered.length} onPage={(n) => { setPage(n); window.scrollTo({ top: 0 }) }} />
      )}

      {tagDialog === 'models' && (
        <LibraryTagsDialog
          title={`Tags for ${selected.length} model${selected.length === 1 ? '' : 's'}`}
          intro="These go on the listing form when you press Create new listing. Shown ticked: tags all these models already share."
          initial={sharedTags}
          facetTree={facetTree}
          saveLabel="Save tags"
          extra={selected.length > 1 || models.some((m) => selected.includes(m.id) && m.tags.length > sharedTags.length) ? (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={replaceTags} onChange={(e) => setReplaceTags(e.target.checked)} />
              Remove their other tags too (each model gets exactly these)
            </label>
          ) : undefined}
          onSave={saveModelTags}
          onClose={() => setTagDialog(null)}
        />
      )}
      {tagDialog === 'defaults' && (
        <LibraryTagsDialog
          title="Tags for new uploads"
          intro="Only sell one kind of model, like WW2 28mm? Set it once here and every model you upload gets these tags. You can still change them on each model."
          initial={defaultTags}
          facetTree={facetTree}
          saveLabel="Save"
          extra={models.length > 0 ? (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={tagExisting} onChange={(e) => setTagExisting(e.target.checked)} />
              Also add them to the {models.length} model{models.length === 1 ? '' : 's'} already in My files
            </label>
          ) : undefined}
          onSave={saveDefaultTags}
          onClose={() => setTagDialog(null)}
        />
      )}
    </div>
  )
}

/** The silent how-to video (ZIP → cards → tags → listing), with captions burnt in. */
function TutorialVideo({ open, onToggle }: { open: boolean; onToggle: (open: boolean) => void }) {
  return (
    <div className="mt-4">
      <button
        type="button"
        onClick={() => onToggle(!open)}
        className="inline-flex items-center gap-2 text-sm font-medium text-primary transition-colors hover:underline underline-offset-4 focus-visible:outline-none focus-visible:underline"
        aria-expanded={open}
      >
        <PlayCircle className="h-4 w-4" />
        {open ? 'Hide the how-to video' : 'Watch how it works (2 min video)'}
      </button>
      {open && (
        <div className="mt-2 max-w-3xl overflow-hidden rounded-sm border bg-black">
          <video
            className="block aspect-video w-full"
            src="/videos/my-files-tutorial.mp4"
            poster="/videos/my-files-tutorial.jpg"
            controls
            playsInline
            preload="none"
          >
            Your browser can't play this video.
          </video>
        </div>
      )}
    </div>
  )
}


/** "Page 2 of 6 · 287 models" with Previous / Next. */
function Pager({ page, pageCount, total, onPage }: { page: number; pageCount: number; total: number; onPage: (n: number) => void }) {
  const btn = 'px-3 py-1.5 rounded-sm border text-sm transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 disabled:pointer-events-none hover:bg-muted'
  return (
    <div className="mt-4 flex items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">Page {page + 1} of {pageCount} · {total} models</span>
      <div className="flex gap-2">
        <button className={btn} disabled={page === 0} onClick={() => onPage(page - 1)}>Previous</button>
        <button className={btn} disabled={page >= pageCount - 1} onClick={() => onPage(page + 1)}>Next</button>
      </div>
    </div>
  )
}

function ModelCard({
  model, files, selected, onToggle, disabled, onChanged, onError, onReload, tagLabel,
}: {
  model: LibraryModel
  files: LibraryFile[]
  selected: boolean
  onToggle: () => void
  disabled: boolean
  onChanged: (m: LibraryModel) => void
  onError: (msg: string | null) => void
  onReload: () => Promise<void>
  tagLabel: (token: string) => string
}) {
  const [name, setName] = React.useState(model.name)
  const [saving, setSaving] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  React.useEffect(() => setName(model.name), [model.name])

  const total = files.reduce((n, f) => n + f.size, 0)
  const parts = files.filter((f) => f.id !== model.previewFileId)

  async function act(fn: () => Promise<void>, fallback: string) {
    setSaving(true)
    onError(null)
    try { await fn() } catch (err) { onError(errMessage(err, fallback)) } finally { setSaving(false) }
  }

  const saveName = () => {
    const v = name.trim()
    if (!v || v === model.name) { setName(model.name); return }
    act(async () => onChanged(await filesApi.updateModel(model.id, { name: v })), 'Could not rename the model')
  }

  const off = disabled || saving

  return (
    <div className={`flex flex-col rounded-sm border bg-background transition-shadow duration-200 hover:shadow-md ${selected ? 'border-primary ring-2 ring-primary/40' : ''}`}>
      <div className="relative aspect-square overflow-hidden rounded-t-sm bg-muted">
        {model.thumbnailUrl ? (
          <img src={model.thumbnailUrl} alt="" className="h-full w-full object-cover" loading="lazy" />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-xs text-muted-foreground">
            <Box className="h-8 w-8" /> No picture yet
          </div>
        )}
        <label className="absolute left-2 top-2 flex cursor-pointer items-center gap-1 rounded-sm bg-background/90 px-2 py-1 text-xs shadow">
          <input type="checkbox" checked={selected} onChange={onToggle} /> Use
        </label>
        <label className={`absolute bottom-2 right-2 flex cursor-pointer items-center gap-1 rounded-sm bg-background/90 px-2 py-1 text-xs shadow transition-all duration-150 hover:bg-background hover:shadow-md active:translate-y-px ${off ? 'pointer-events-none opacity-50' : ''}`}>
          <ImagePlus className="h-3.5 w-3.5" /> {model.thumbnailUrl ? 'Change picture' : 'Add picture'}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            disabled={off}
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (f) act(async () => onChanged(await filesApi.setThumbnail(model.id, await imageFileToDataUrl(f))), 'Could not save that picture')
            }}
          />
        </label>
        {saving && (
          <div className="absolute inset-0 flex items-center justify-center bg-background/50">
            <Loader2 className="h-6 w-6 animate-spin" />
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-2 p-3">
        <input
          className="w-full rounded-sm border px-2 py-1.5 text-sm font-medium"
          value={name}
          disabled={off}
          maxLength={200}
          onChange={(e) => setName(e.target.value)}
          onBlur={saveName}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
          aria-label="Model name"
        />
        <p className="text-xs text-muted-foreground">
          {parts.length} part{parts.length === 1 ? '' : 's'} · {mb(total)}
        </p>
        {model.tags.length > 0 && (
          <div className="flex flex-wrap gap-1" title={model.tags.map(tagLabel).join(', ')}>
            {model.tags.filter((t) => !t.startsWith('model-class:')).slice(0, 4).map((t) => (
              <span key={t} className="rounded-full bg-muted px-2 py-0.5 text-[11px]">{tagLabel(t)}</span>
            ))}
            {model.tags.filter((t) => !t.startsWith('model-class:')).length > 4 && (
              <span className="px-1 text-[11px] text-muted-foreground">+{model.tags.filter((t) => !t.startsWith('model-class:')).length - 4}</span>
            )}
          </div>
        )}

        {files.length > 1 && (
          <label className="text-xs">
            <span className="text-muted-foreground">Preview file (not sold, just shown)</span>
            <select
              className="mt-1 w-full rounded-sm border px-2 py-1 text-xs"
              value={model.previewFileId ?? ''}
              disabled={off}
              onChange={(e) => act(async () => onChanged(await filesApi.updateModel(model.id, { previewFileId: e.target.value || null })), 'Could not set the preview')}
            >
              <option value="">None: preview the parts</option>
              {files.map((f) => <option key={f.id} value={f.id}>{f.fileName}</option>)}
            </select>
          </label>
        )}

        <button type="button" className="mt-auto flex items-center gap-1 text-xs text-primary transition-colors hover:underline underline-offset-4 focus-visible:outline-none focus-visible:underline" onClick={() => setOpen((o) => !o)}>
          {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          {open ? 'Hide files' : `Show files (${files.length})`}
        </button>
        {open && (
          <ul className="space-y-1 text-xs">
            {files.map((f) => (
              <li key={f.id} className="flex items-center gap-1">
                <span className="min-w-0 flex-1 truncate" title={f.fileName}>
                  {f.fileName}
                  {f.id === model.previewFileId && <span className="ml-1 rounded-sm bg-primary/15 px-1 text-primary">preview</span>}
                </span>
                <span className="shrink-0 text-muted-foreground">{mb(f.size)}</span>
                {files.length > 1 && (
                  <button
                    type="button"
                    className="shrink-0 rounded-sm border px-1 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"
                    disabled={off}
                    title="Make this file a model of its own"
                    onClick={() => act(async () => { await filesApi.split(f.id); await onReload() }, 'Could not move that file')}
                  >
                    Own model
                  </button>
                )}
                <button
                  type="button"
                  className="shrink-0 rounded-sm text-destructive transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-destructive/10"
                  disabled={off}
                  aria-label={`Delete ${f.fileName}`}
                  onClick={() => {
                    if (!window.confirm(`Delete ${f.fileName} from your library?`)) return
                    act(async () => { await filesApi.remove([f.id]); await onReload() }, 'Could not delete that file')
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
