// src/api/endpoints/files.ts
// Artist file library ("My files"): upload many model files once (files, a
// folder or a ZIP), get them as model cards (name, picture, parts, preview),
// then pick them when creating a listing instead of uploading again.
import apiClient from '../client'

export interface LibraryFile {
  id: string
  fileName: string
  folder: string | null
  modelId: string | null
  size: number
  useCount: number
  lastUsedAt?: string | null
  createdAt: string
}

/** One card on My files: a model made of one or more part files. */
export interface LibraryModel {
  id: string
  name: string
  /** The upload it came from (ZIP or folder name), used to group cards. */
  section: string | null
  thumbnailUrl: string | null
  /** One of the model's own files, used only for the preview. */
  previewFileId: string | null
  /** Taxonomy tokens "facetSlug:termPath", filled in on the listing form. */
  tags: string[]
  createdAt: string
}

export interface LibraryListing {
  files: LibraryFile[]
  models: LibraryModel[]
  /** Tags given to every model the artist uploads from now on. */
  defaultTags: string[]
  totalBytes: number
  maxFiles: number
  maxBytes: number
}

export const filesApi = {
  async list(): Promise<LibraryListing> {
    const res = await apiClient.get('/api/files')
    const models = (res.data.models ?? []).map((m: LibraryModel) => ({ ...m, tags: m.tags ?? [] }))
    return { ...res.data, models, defaultTags: res.data.defaultTags ?? [] }
  },
  /** Register a file already uploaded to R2 under the `library` prefix. */
  async register(key: string, fileName: string, folder: string | null, modelId?: string | null): Promise<LibraryFile> {
    const res = await apiClient.post('/api/files', { key, fileName, folder, modelId: modelId ?? undefined })
    return res.data.file
  },
  async remove(ids: string[]): Promise<number> {
    const res = await apiClient.post('/api/files/delete', { ids })
    return res.data.deleted
  },
  /** Copy a library file to a fresh upload key for a listing. */
  async use(id: string): Promise<{ key: string; fileName: string }> {
    const res = await apiClient.post(`/api/files/${id}/use`, {}, { timeout: 120_000 })
    return res.data
  },
  /** Move one file out of its model into a model of its own. */
  async split(fileId: string): Promise<LibraryModel> {
    const res = await apiClient.post(`/api/files/${fileId}/split`)
    return res.data.model
  },

  async createModels(models: { name: string; section: string | null }[]): Promise<LibraryModel[]> {
    const res = await apiClient.post('/api/files/models', { models })
    return res.data.models
  },
  async updateModel(id: string, patch: { name?: string; previewFileId?: string | null }): Promise<LibraryModel> {
    const res = await apiClient.patch(`/api/files/models/${id}`, patch)
    return res.data.model
  },
  /** Tag many models at once: add to their tags, replace them, or remove these. */
  async tagModels(ids: string[], tags: string[], mode: 'add' | 'replace' | 'remove'): Promise<LibraryModel[]> {
    const res = await apiClient.post('/api/files/models/tags', { ids, tags, mode })
    return res.data.models
  },
  async setDefaultTags(tags: string[]): Promise<string[]> {
    const res = await apiClient.put('/api/files/default-tags', { tags })
    return res.data.defaultTags
  },
  async mergeModels(ids: string[], name?: string): Promise<LibraryModel> {
    const res = await apiClient.post('/api/files/models/merge', { ids, name })
    return res.data.model
  },
  async deleteModels(ids: string[]): Promise<number> {
    const res = await apiClient.post('/api/files/models/delete', { ids })
    return res.data.deleted
  },
  /** Set a card's picture. `image` is a data: URL (PNG/JPEG/WebP). */
  async setThumbnail(id: string, image: string): Promise<LibraryModel> {
    const res = await apiClient.post(`/api/files/models/${id}/thumbnail`, { image }, { timeout: 60_000 })
    return res.data.model
  },
  /** The card's picture as a real File, so the listing form can use it like a chosen image. */
  async thumbnailFile(model: LibraryModel): Promise<File | null> {
    if (!model.thumbnailUrl) return null
    const res = await apiClient.get(`/api/files/models/${model.id}/thumbnail`, { responseType: 'blob' })
    const blob = res.data as Blob
    const ext = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png'
    const safe = model.name.replace(/[^\w\-. ]+/g, '').trim().slice(0, 60) || 'thumbnail'
    return new File([blob], `${safe}.${ext}`, { type: blob.type || 'image/png' })
  },
}

// A picked library file travels through the listing forms as a normal File
// (so names, size checks and the file list just work) with no bytes in it and
// the library id attached. uploadsApi.uploadDirect sees the id and asks the
// server to copy the stored file instead of uploading anything.
const LIBRARY_ID = '__aaLibraryFileId'

export function makeLibraryFile(f: LibraryFile): File {
  const file = new File([], f.fileName)
  Object.defineProperty(file, 'size', { value: f.size })
  Object.defineProperty(file, LIBRARY_ID, { value: f.id })
  return file
}

export function libraryFileId(file: File): string | null {
  return ((file as any)[LIBRARY_ID] as string | undefined) ?? null
}

/** A library model ready for the listing form: parts, preview and picture as Files. */
export interface PickedLibraryModel {
  name: string
  files: File[]
  previewFile: File | null
  thumbnailFile: File | null
}

/** Turn library models into what the listing form needs (fetches each picture). */
export async function pickLibraryModels(models: LibraryModel[], files: LibraryFile[]): Promise<PickedLibraryModel[]> {
  const out: PickedLibraryModel[] = []
  for (const m of models) {
    const own = files
      .filter((f) => f.modelId === m.id)
      .sort((a, b) => (a.folder ?? '').localeCompare(b.folder ?? '') || a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
    const preview = own.find((f) => f.id === m.previewFileId) ?? null
    const parts = own.filter((f) => f.id !== m.previewFileId)
    let thumbnailFile: File | null = null
    try { thumbnailFile = await filesApi.thumbnailFile(m) } catch { thumbnailFile = null }
    out.push({
      name: m.name,
      // A model whose only file is the preview: sell that file too.
      files: (parts.length ? parts : own).map(makeLibraryFile),
      previewFile: preview && parts.length ? makeLibraryFile(preview) : null,
      thumbnailFile,
    })
  }
  return out
}
