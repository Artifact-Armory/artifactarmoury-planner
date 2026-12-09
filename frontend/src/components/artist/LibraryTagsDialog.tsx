import React from 'react'
import { X } from 'lucide-react'
import TermPicker from '../taxonomy/TermPicker'
import FacetSelects from '../taxonomy/FacetSelects'
import { MODEL_CLASSES, MODEL_CLASS_SLUG, type TaxFacet, type TaxTerm } from '../../api/endpoints/taxonomy'
import { PRINT_PROCESS_PATH, LICENCE_FACET } from '../../utils/derivedTerms'

// Same as the listing form (CreateModel.tsx): the type facet depends on the class.
const TYPE_FACET_BY_CLASS: Record<string, string> = {
  terrain: 'terrain-type',
  vehicles: 'vehicle-type',
  characters: 'character-type',
}

/** token "facetSlug:path" → readable name ("28mm", "World War Two"). */
export function tagNameMap(tree: TaxFacet[]): Map<string, string> {
  const map = new Map<string, string>()
  const walk = (slug: string, terms: TaxTerm[]) => {
    for (const t of terms) {
      map.set(`${slug}:${t.path}`, t.name)
      if (t.children?.length) walk(slug, t.children)
    }
  }
  for (const f of tree) walk(f.slug, f.terms)
  return map
}

/** The model class picked in a token list, or null. */
export function classOf(tokens: string[]): string | null {
  const tok = tokens.find((t) => t.startsWith(`${MODEL_CLASS_SLUG}:`))
  return tok ? tok.slice(MODEL_CLASS_SLUG.length + 1) : null
}

/**
 * Pick tags for My files models (or for new uploads), with the same pickers as
 * the listing form. The class is optional here: an artist may tag a mixed ZIP
 * with only "WW2" and "28mm".
 */
export default function LibraryTagsDialog({
  title, intro, initial, facetTree, saveLabel, extra, onSave, onClose,
}: {
  title: string
  intro?: React.ReactNode
  initial: string[]
  facetTree: TaxFacet[]
  saveLabel: string
  /** Extra options under the pickers (e.g. "replace their other tags"). */
  extra?: React.ReactNode
  onSave: (tags: string[]) => Promise<void>
  onClose: () => void
}) {
  const [tags, setTags] = React.useState<string[]>(initial)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const modelClass = classOf(tags)

  const appliesToBySlug = React.useMemo(() => {
    const m = new Map<string, string[] | null>()
    for (const f of facetTree) m.set(f.slug, f.appliesTo)
    return m
  }, [facetTree])

  // Choosing a class drops tags of class-only facets that no longer apply;
  // clicking the chosen class again clears it.
  const setModelClass = (slug: string | null) => {
    setTags((prev) => {
      const next: string[] = []
      for (const tok of prev) {
        const facetSlug = tok.slice(0, tok.indexOf(':'))
        if (facetSlug === MODEL_CLASS_SLUG) continue
        const appliesTo = appliesToBySlug.get(facetSlug)
        const scoped = appliesTo && appliesTo.length > 0
        if (!scoped || (slug && appliesTo!.includes(slug))) next.push(tok)
      }
      if (slug) next.push(`${MODEL_CLASS_SLUG}:${slug}`)
      return next
    })
  }

  const headline = [
    ...(modelClass ? [TYPE_FACET_BY_CLASS[modelClass] ?? 'terrain-type'] : []),
    'setting-era',
    'scale',
    ...(modelClass === 'characters' ? [] : ['condition']),
  ]
  const labels: Record<string, string> = {
    'terrain-type': 'Model type',
    'vehicle-type': 'Model type',
    'character-type': 'Model type',
    'setting-era': 'Theme / Era',
    scale: 'Scale',
    condition: 'Condition',
  }

  async function save() {
    setSaving(true)
    setError(null)
    try {
      await onSave(tags)
      onClose()
    } catch (err: any) {
      setError(err?.response?.data?.message || err?.message || 'Could not save the tags')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4" role="dialog" aria-modal="true">
      <div className="my-8 w-full max-w-2xl rounded-sm border bg-background shadow-lg">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close" disabled={saving} className="rounded-sm p-1 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-4 p-4">
          {intro && <div className="text-sm text-muted-foreground">{intro}</div>}

          <div>
            <p className="mb-2 text-sm font-medium">Model class <span className="font-normal text-muted-foreground">(optional)</span></p>
            <div className="flex flex-wrap gap-2">
              {MODEL_CLASSES.map((c) => (
                <button
                  key={c.slug}
                  type="button"
                  disabled={saving}
                  onClick={() => setModelClass(modelClass === c.slug ? null : c.slug)}
                  className={`rounded-full border px-4 py-1.5 text-sm font-medium transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none ${
                    modelClass === c.slug ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:border-primary/50'
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          <FacetSelects facetSlugs={headline} labels={labels} value={tags} onChange={setTags} disabled={saving} />

          <div>
            <p className="mb-2 text-sm font-medium">More tags <span className="font-normal text-muted-foreground">(optional)</span></p>
            <TermPicker
              value={tags}
              onChange={setTags}
              disabled={saving}
              excludeFacets={[...headline, LICENCE_FACET]}
              excludeTermPaths={[PRINT_PROCESS_PATH]}
              modelClass={modelClass}
            />
          </div>

          {extra}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <div className="flex justify-end gap-2 border-t px-4 py-3">
          <button type="button" className="rounded-sm border px-4 py-2 text-sm transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-muted" onClick={onClose} disabled={saving}>Cancel</button>
          <button
            type="button"
            className="rounded-sm bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-60 transition-all duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none hover:bg-primary/80"
            onClick={save}
            disabled={saving}
          >
            {saving ? 'Saving…' : saveLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
