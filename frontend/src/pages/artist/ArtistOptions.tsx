import React from 'react'
import { TutorialVideo } from '../../components/artist/TutorialVideo'
import { Link, useParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeft, Plus, Wand2, X } from 'lucide-react'
import { modelsApi } from '../../api/endpoints/models'
import type { TerrainModel } from '../../api/types'
import Button from '../../components/ui/Button'
import Spinner from '../../components/ui/Spinner'
import OptionPicker from '../../components/options/OptionPicker'
import type { PartBox } from '../../components/options/OptionsViewer'
import {
  NO_PLACEMENT, buildSummary, carrySocket, groupColours, headlessFigure, isHead, optionParts, partColour, pickedPartIds, placementFor,
  shownPartIds, withHeads,
  type OptionChoice, type OptionGroup, type OptionPart, type OptionPlacement, type OptionsConfig,
} from '../../utils/modelOptions'
import { figureFiles, headSprueFiles, mirrorPlacements, suggestOptions } from '../../utils/suggestOptions'

const OptionsViewer = React.lazy(() => import('../../components/options/OptionsViewer'))

const EMPTY: OptionsConfig = { base: [], groups: [], placement: {} }
/** How often to check whether the 3D previews being made are ready. */
const POLL_MS = 15_000

const field = 'h-10 min-w-0 rounded-md border border-border bg-background px-2 text-sm text-foreground'

/** The files in one option, with a menu to add another. */
const FileList: React.FC<{
  ids: string[]
  files: OptionPart[]
  onChange: (ids: string[]) => void
  addLabel: string
}> = ({ ids, files, onChange, addLabel }) => (
  <div className="flex flex-wrap items-center gap-2">
    {ids.map((id) => {
      const f = files.find((p) => p.id === id)
      return (
        <span key={id} className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-1 text-xs text-foreground">
          <span className="truncate">{f?.name ?? 'Removed file'}</span>
          {f && !f.glbUrl && <span className="shrink-0 text-amber-700">{f.error ? '· 3D preview failed' : '· no 3D preview yet'}</span>}
          <button
            type="button"
            onClick={() => onChange(ids.filter((x) => x !== id))}
            aria-label={`Remove ${f?.name ?? 'file'}`}
            className="shrink-0 rounded-sm p-1 text-muted-foreground hover:text-foreground"
          >
            <X size={12} />
          </button>
        </span>
      )
    })}
    <select
      value=""
      onChange={(e) => { if (e.target.value) onChange([...ids, e.target.value]) }}
      aria-label={addLabel}
      className={ids.length ? 'h-7 w-28 rounded-md bg-transparent px-1 text-xs text-primary' : `${field} max-w-full`}
    >
      <option value="">{addLabel}</option>
      {files.filter((f) => !ids.includes(f.id)).map((f) => (
        <option key={f.id} value={f.id}>{f.name}{f.isAssembledPreview ? ' (shows your preview model)' : ''}</option>
      ))}
    </select>
  </div>
)

/** Artist setup for the product page's mix-and-match options. */
const ArtistOptions: React.FC = () => {
  const { id } = useParams<{ id: string }>()
  const [model, setModel] = React.useState<TerrainModel | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const [config, setConfig] = React.useState<OptionsConfig>(EMPTY)
  const [picks, setPicks] = React.useState<number[]>([])
  const [movingId, setMovingId] = React.useState<string | null>(null)
  /** Tipping a spare head: just that head wherever it goes, or whatever head this figure wears. */
  const [tiltAll, setTiltAll] = React.useState(false)
  const [boxes, setBoxes] = React.useState<Record<string, PartBox>>({})
  const [dirty, setDirty] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [showVideo, setShowVideo] = React.useState(false)
  const [suggested, setSuggested] = React.useState<{ note: string; unsure: string[]; unsureWhy?: string } | null>(null)
  /** Splitting heads off their sprue: what it is doing now, or waiting for 3D previews to be made first. */
  const [headStep, setHeadStep] = React.useState<string | null>(null)
  const [headsWaiting, setHeadsWaiting] = React.useState(false)

  React.useEffect(() => {
    if (!id) return
    modelsApi.getModelById(id)
      .then((m) => {
        const saved = m.options ?? EMPTY
        setModel(m)
        setConfig(saved)
        setPicks(saved.groups.map((g) => g.defaultIndex))
      })
      .catch(() => setLoadError(true))
  }, [id])

  const listed = React.useMemo(() => (model ? optionParts(model) : []), [model])
  const files = React.useMemo(() => withHeads(listed, config), [listed, config])
  const usedIds = new Set([...config.base, ...config.groups.flatMap((g) => g.options.flatMap((o) => o.partIds))])
  const used = files.filter((f) => usedIds.has(f.id))
  const [askFailed, setAskFailed] = React.useState(false)
  const waiting = headsWaiting || (!askFailed && used.some((f) => !f.glbUrl && !f.error))

  // Files start getting their 3D preview as soon as they are picked, so there is something to check before saving.
  const asked = React.useRef(new Set<string>())
  const missing = used.filter((f) => !f.glbUrl && !f.error && f.id !== 'primary' && !isHead(f.id)).map((f) => f.id).join()
  React.useEffect(() => {
    const ids = missing.split(',').filter((f) => f && !asked.current.has(f))
    if (!id || !ids.length) return
    ids.forEach((f) => asked.current.add(f))
    setAskFailed(false)
    modelsApi.queueOptionPreviews(id, ids).catch(() => {
      ids.forEach((f) => asked.current.delete(f))
      setAskFailed(true)
      toast.error('Could not start the 3D previews. Saving will try again.')
    })
  }, [id, missing])

  React.useEffect(() => {
    if (!id || !waiting) return
    const timer = window.setInterval(() => {
      // Only the files' preview state is refreshed; anything being edited stays.
      modelsApi.getModelById(id).then(setModel).catch(() => undefined)
    }, POLL_MS)
    return () => window.clearInterval(timer)
  }, [id, waiting])

  const change = (next: OptionsConfig) => { setConfig(next); setDirty(true) }
  const setGroup = (gi: number, g: OptionGroup) => change({ ...config, groups: config.groups.map((x, i) => (i === gi ? g : x)) })
  const setOption = (gi: number, oi: number, o: OptionChoice) =>
    setGroup(gi, { ...config.groups[gi], options: config.groups[gi].options.map((x, i) => (i === oi ? o : x)) })
  const setPlacement = (partId: string, at: OptionPlacement) => {
    setConfig((c) => {
      const next = { ...c, placement: { ...c.placement, [partId]: at } }
      const socket = c.sockets?.[partId], box = boxes[partId]
      if (!socket || !box) return next
      // A figure takes its head with it.
      const middle = box.min.map((m, i) => (m + box.max[i]) / 2) as [number, number, number]
      return { ...next, sockets: { ...c.sockets, [partId]: carrySocket(socket, middle, c.placement[partId] ?? NO_PLACEMENT, at) } }
    })
    setDirty(true)
  }

  const show = (gi: number, oi: number) => setPicks(config.groups.map((g, i) => (i === gi ? oi : picks[i] ?? g.defaultIndex)))

  /** Files needed to put spare heads on figures that have no 3D preview yet. */
  const missingForHeads = () => [...headSprueFiles(listed), ...figureFiles(listed)].filter((f) => !f.glbUrl && !f.error)

  /** Sort the files into choices, for the artist to check before saving. */
  const suggest = async () => {
    if (config.groups.length + config.base.length > 0 && !window.confirm('Replace what you have set up here with our suggestion?')) return
    if (!headSprueFiles(listed).length) { suggestFromNames(); return }
    const missing = missingForHeads()
    if (!missing.length || !id) { await suggestHeads(); return }
    setHeadStep('Checking which files need a 3D preview')
    try {
      await modelsApi.queueOptionPreviews(id, missing.map((f) => f.id))
      setHeadsWaiting(true)
    } catch {
      toast.error('Could not start the 3D previews. Please try again.')
    } finally {
      setHeadStep(null)
    }
  }

  /** Rows of spare heads: take each head off and fit it to the listing's figures. */
  const suggestHeads = async () => {
    if (!model) return
    setHeadStep('Separating heads')
    try {
      const { fitHeads } = await import('../../components/options/previewMeshes')
      const fit = await fitHeads(listed, model.name, model.defaultPitchDeg ?? 0, model.defaultRollDeg ?? 0, setHeadStep)
      if (!fit) { suggestFromNames(); return }
      change(fit.config)
      setPicks(fit.config.groups.map((g) => g.defaultIndex))
      setMovingId(null)
      const figures = Object.keys(fit.config.sockets ?? {}).length
      setSuggested({
        note: `We separated ${fit.heads} heads and fitted them to ${figures === 1 ? 'your figure' : `${figures} figures`}. `
          + 'Click through each figure and check its head sits right before you save. Moving one head moves them all on that figure.',
        unsure: fit.leftOut,
        unsureWhy: 'Left out, because they already have a head or we couldn’t find a neck',
      })
    } catch {
      toast.error('Could not load the 3D previews. Please try again.')
    } finally {
      setHeadStep(null)
    }
  }

  // The previews asked for by `suggest` have all arrived (or failed): carry on from there.
  const headsReady = headsWaiting && missingForHeads().length === 0
  React.useEffect(() => {
    if (!headsReady) return
    setHeadsWaiting(false)
    void suggestHeads()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headsReady])

  const suggestFromNames = () => {
    const s = suggestOptions(listed, model?.name)
    if (s.config.groups.length === 0) {
      setSuggested({
        note: s.config.base.length > 1
          ? 'Going by the file names, this listing has no parts to swap, so it doesn’t need options.'
          : 'We couldn’t work this one out from the file names. You can still add the choices yourself below.',
        unsure: [],
      })
      return
    }
    change(s.config)
    setPicks(s.config.groups.map((g) => g.defaultIndex))
    setMovingId(null)
    setSuggested({
      note: 'Here’s our suggestion. Click through each option and check it looks right before you save.'
        + (s.skipped.length ? ` We left out ${s.skipped.length} file${s.skipped.length === 1 ? '' : 's'} that repeat a part already shown.` : ''),
      unsure: s.unsure.map((u) => listed.find((f) => f.id === u)?.name ?? '').filter(Boolean),
    })
  }

  /** Once shapes have loaded, put a stray left or right part opposite its partner. */
  const onBoxes = (next: Record<string, PartBox>) => {
    setBoxes(next)
    if (!suggested) return
    setConfig((c) => {
      const found = Object.entries(mirrorPlacements(c, files, next)).filter(([pid]) => !c.placement[pid])
      return found.length ? { ...c, placement: { ...c.placement, ...Object.fromEntries(found) } } : c
    })
  }

  const removeOption = (gi: number, oi: number) => {
    const g = config.groups[gi]
    setGroup(gi, {
      ...g,
      options: g.options.filter((_, i) => i !== oi),
      defaultIndex: g.defaultIndex === oi ? 0 : g.defaultIndex > oi ? g.defaultIndex - 1 : g.defaultIndex,
    })
    setPicks(picks.map((p, i) => (i !== gi ? p : p === oi ? 0 : p > oi ? p - 1 : p)))
  }

  async function save(next: OptionsConfig | null) {
    if (!id) return
    setBusy(true)
    try {
      const { previewsQueued } = await modelsApi.saveOptions(id, next)
      setDirty(false)
      setAskFailed(false)
      if (!next) { setConfig(EMPTY); setPicks([]); setMovingId(null) }
      setModel(await modelsApi.getModelById(id))
      toast.success(
        !next ? 'Options removed from the product page'
          : previewsQueued ? `Saved. Making 3D previews for ${previewsQueued} file${previewsQueued === 1 ? '' : 's'}; they appear here when ready.`
          : 'Options saved',
      )
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Could not save the options. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  if (loadError) return <p className="text-sm text-muted-foreground">We couldn&apos;t load this listing. Reload the page to try again.</p>
  if (!model) return <div className="flex min-h-[40vh] items-center justify-center"><Spinner size="lg" /></div>

  const pickedIds = pickedPartIds(config, picks)
  const shownIds = shownPartIds(config, picks)
  const shown = shownIds.flatMap((pid) => files.filter((f) => f.id === pid))
  const placement = placementFor(config, shownIds)
  /** The figure whose neck the picked head is on, or could go on. */
  const figureId = headlessFigure(config, shownIds)
  const bareId = !figureId && pickedIds.some(isHead) ? pickedIds.find((p) => !isHead(p) && boxes[p]) : undefined
  const viewable = shown.filter((f) => f.glbUrl).map((f) => ({ id: f.id, url: f.glbUrl as string, colour: partColour(config, f) }))
  const moving = shown.find((f) => f.id === movingId)
  const namedGroups = config.groups.map((g, i) => ({
    ...g,
    name: g.name || `Choice ${i + 1}`,
    options: g.options.map((o, oi) => ({ ...o, name: o.name || `Option ${oi + 1}` })),
  }))
  const at = (moving && placement[moving.id]) || NO_PLACEMENT

  const setSocket = (fileId: string, to: OptionPlacement | null) => {
    setConfig((c) => {
      const { [fileId]: _old, ...rest } = c.sockets ?? {}
      return { ...c, sockets: to ? { ...rest, [fileId]: to } : rest }
    })
    setDirty(true)
  }
  const headPicked = !!moving && isHead(moving.id)
  const tilted: OptionPlacement = (moving && (headPicked && tiltAll ? figureId && config.sockets?.[figureId] : config.placement[moving.id])) || NO_PLACEMENT
  const tilt = (lean: number, side: number) => {
    if (!moving) return
    const next = { ...tilted, lean, side }
    if (headPicked && tiltAll) { if (figureId) setSocket(figureId, next) } else setPlacement(moving.id, next)
  }
  const tiltNote = [
    tilted.lean ? `${Math.abs(Math.round(tilted.lean))}° ${tilted.lean > 0 ? 'forward' : 'back'}` : '',
    tilted.side ? `${Math.abs(Math.round(tilted.side))}° ${tilted.side > 0 ? 'left' : 'right'}` : '',
  ].filter(Boolean).join(', ')

  /** Start a head near the top of the figure, for the artist to drag onto the neck. */
  const addSocket = (fileId: string) => {
    const b = boxes[fileId], p = config.placement[fileId] ?? NO_PLACEMENT
    setSocket(fileId, { x: (b.min[0] + b.max[0]) / 2 + p.x, y: b.max[1] + p.y, z: (b.min[2] + b.max[2]) / 2 + p.z, turn: 0 })
  }

  /** Line a stray file up with the middle of the always-shown files, or rest it on their top. */
  const moveToModel = (partId: string, where: 'middle' | 'top') => {
    const box = boxes[partId]
    const others = config.base.filter((b) => b !== partId && boxes[b])
    if (!box || others.length === 0) return
    const edge = (b: string, side: 'min' | 'max', axis: 0 | 1 | 2) =>
      boxes[b][side][axis] + (config.placement[b]?.[(['x', 'y', 'z'] as const)[axis]] ?? 0)
    const mid = (axis: 0 | 1 | 2) =>
      (Math.min(...others.map((b) => edge(b, 'min', axis))) + Math.max(...others.map((b) => edge(b, 'max', axis)))) / 2
    const round = (n: number) => Math.round(n * 10) / 10
    setPlacement(partId, {
      ...at,
      x: round(mid(0) - (box.min[0] + box.max[0]) / 2),
      y: round(where === 'top'
        ? Math.max(...others.map((b) => edge(b, 'max', 1))) - box.min[1]
        : mid(1) - (box.min[1] + box.max[1]) / 2),
      z: round(mid(2) - (box.min[2] + box.max[2]) / 2),
    })
  }

  return (
    <div>
      <Link to={`/artist/models/${id}/edit`} className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
        <ArrowLeft size={14} /> Back to {model.name}
      </Link>
      <h1 className="mt-3 text-2xl font-semibold text-foreground">Model variant showcase</h1>
      <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
        Show buyers every version of your model in 3D, and let them swap turrets, hatches or heads on the product
        page. It only changes what they see: the price stays the same and they still download every file.
      </p>
      <TutorialVideo open={showVideo} onToggle={setShowVideo} name="variant-showcase-tutorial" length="2 min" />

      <div className="mt-6 grid gap-8 lg:grid-cols-2">
        <div className="min-w-0 space-y-6">
          <section className="rounded-lg border border-border p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                We’ll read your file names and sort them into choices for you to check. Nothing goes live until you save.
              </p>
              <Button type="button" variant="outline" leftIcon={<Wand2 size={16} />} onClick={suggest} disabled={listed.length < 2 || headsWaiting || !!headStep}>
                Create model variant showcase
              </Button>
            </div>
            {(headStep || headsWaiting) && (
              <p role="status" className="mt-3 border-t border-border pt-3 text-sm text-foreground">
                {headStep ? `${headStep}…`
                  : `Making 3D previews first: ${missingForHeads().length} file${missingForHeads().length === 1 ? '' : 's'} to go, usually a minute or two each. `
                    + 'Leave this page open and we’ll carry on by ourselves, or come back later and press the button again.'}
              </p>
            )}
            {suggested && !headStep && !headsWaiting && (
              <div role="status" className="mt-3 border-t border-border pt-3 text-sm text-foreground">
                <p>{suggested.note}</p>
                {suggested.unsure.length > 0 && (
                  <p className="mt-1 text-muted-foreground">{suggested.unsureWhy ?? 'Not placed, because we weren’t sure'}: {suggested.unsure.join(', ')}.</p>
                )}
              </div>
            )}
          </section>

          <section>
            <h2 className="text-base font-semibold text-foreground">Always shown</h2>
            <p className="mb-2 mt-1 text-sm text-muted-foreground">
              The part everything else attaches to, such as the hull. Leave it empty if you&apos;re offering whole versions.
            </p>
            <FileList ids={config.base} files={files} addLabel={config.base.length ? '+ Add file' : 'Pick a file…'} onChange={(base) => change({ ...config, base })} />
          </section>

          {config.groups.map((g, gi) => (
            <section key={gi} className="rounded-lg border border-border p-4">
              <div className="flex items-center gap-2">
                <input
                  value={g.name}
                  maxLength={60}
                  onChange={(e) => setGroup(gi, { ...g, name: e.target.value })}
                  placeholder="What buyers choose, e.g. Turret"
                  aria-label={`Choice ${gi + 1} name`}
                  className={`${field} flex-1 font-medium`}
                />
                <button
                  type="button"
                  onClick={() => {
                    change({ ...config, groups: config.groups.filter((_, i) => i !== gi) })
                    setPicks(picks.filter((_, i) => i !== gi))
                  }}
                  className="shrink-0 px-2 py-2 text-sm text-muted-foreground hover:text-destructive"
                >
                  Remove
                </button>
              </div>

              <ul className="mt-4 divide-y divide-border">
                {g.options.map((o, oi) => (
                  <li key={oi} className="space-y-2 py-3 first:pt-0">
                    <div className="flex items-center gap-2">
                      <input
                        value={o.name}
                        maxLength={60}
                        onChange={(e) => setOption(gi, oi, { ...o, name: e.target.value })}
                        placeholder="Option name, e.g. Long gun"
                        aria-label={`Option ${oi + 1} name`}
                        className={`${field} flex-1`}
                      />
                      <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <input
                          type="radio"
                          name={`default-${gi}`}
                          checked={g.defaultIndex === oi}
                          onChange={() => { setGroup(gi, { ...g, defaultIndex: oi }); show(gi, oi) }}
                        />
                        Shown first
                      </label>
                      <button
                        type="button"
                        onClick={() => removeOption(gi, oi)}
                        aria-label={`Remove option ${o.name || oi + 1}`}
                        className="shrink-0 rounded-sm p-2 text-muted-foreground hover:text-destructive"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <FileList
                      ids={o.partIds}
                      files={files}
                      addLabel={o.partIds.length ? '+ Add file' : 'Pick its file (or leave empty for none)…'}
                      onChange={(partIds) => {
                        // An unnamed option takes its first file's name.
                        const first = files.find((f) => f.id === partIds[0])?.name.slice(0, 60)
                        setOption(gi, oi, { name: o.name || first || '', partIds })
                        show(gi, oi)
                      }}
                    />
                  </li>
                ))}
              </ul>
              <Button
                type="button" variant="outline" size="sm" leftIcon={<Plus size={14} />}
                onClick={() => setGroup(gi, { ...g, options: [...g.options, { name: '', partIds: [] }] })}
              >
                Add option
              </Button>
            </section>
          ))}

          <Button
            type="button" variant="outline" leftIcon={<Plus size={16} />}
            onClick={() => change({
              ...config,
              groups: [...config.groups, { name: '', defaultIndex: 0, options: [{ name: '', partIds: [] }, { name: '', partIds: [] }] }],
            })}
          >
            Add a choice
          </Button>

          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-4">
            <Button type="button" onClick={() => save(config)} disabled={busy || !dirty || config.groups.length === 0}>
              {busy ? 'Saving…' : 'Save options'}
            </Button>
            {model.options && (
              <button
                type="button" disabled={busy}
                onClick={() => { if (window.confirm('Remove the options from this product page? Your files are not affected.')) save(null) }}
                className="text-sm text-muted-foreground hover:text-destructive"
              >
                Remove all options
              </button>
            )}
          </div>
        </div>

        <div className="min-w-0 lg:sticky lg:top-20 lg:self-start">
          <h2 className="text-base font-semibold text-foreground">What buyers will see</h2>
          <div className="relative mt-2 h-80 overflow-hidden rounded-lg bg-muted sm:h-96">
            {viewable.length > 0 ? (
              <React.Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">Loading 3D view…</div>}>
                <OptionsViewer
                  name={model.name}
                  parts={viewable}
                  caption={namedGroups.length ? buildSummary({ ...config, groups: namedGroups }, picks) : undefined}
                  placement={placement}
                  pitchDeg={model.defaultPitchDeg ?? 0}
                  rollDeg={model.defaultRollDeg ?? 0}
                  movingId={moving?.id ?? null}
                  onMove={(partId, to) => (isHead(partId) ? figureId && setSocket(figureId, to) : setPlacement(partId, to))}
                  onTilt={({ lean, side }) => tilt(lean, side)}
                  own={headPicked && !tiltAll}
                  onSelect={setMovingId}
                  onBoxes={onBoxes}
                />
              </React.Suspense>
            ) : (
              <p className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
                {!shown.length ? 'Pick some files to see them here.'
                  : waiting ? 'We’re making 3D previews of these files, usually a minute or two each. They appear here by themselves.'
                  : 'These files have no 3D preview. Save to try making them again.'}
              </p>
            )}
            {moving && (headPicked || tiltNote) && (
              <div className="absolute inset-x-3 bottom-9 flex flex-wrap justify-center gap-2 text-xs text-white">
                {headPicked && (
                  <div role="group" aria-label="What the tilt ring moves" className="flex overflow-hidden rounded-md border border-white/25 bg-black/40">
                    {([[false, 'Tilt this head'], [true, 'Tilt all on this figure']] as const).map(([every, label]) => (
                      <button
                        key={label} type="button" aria-pressed={tiltAll === every} onClick={() => setTiltAll(every)}
                        className={`px-2.5 py-1.5 ${tiltAll === every ? 'bg-white font-medium text-black' : 'hover:bg-white/15'}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                {tiltNote && (
                  <button type="button" onClick={() => tilt(0, 0)} className="rounded-md border border-white/25 bg-black/40 px-2.5 py-1.5 hover:bg-white/15">
                    {tiltNote} · Undo tilt
                  </button>
                )}
              </div>
            )}
          </div>
          {used.some((f) => !f.glbUrl) && (
            <p className="mt-2 text-xs text-amber-700">
              {waiting
                ? 'Some 3D previews are still being made. This page updates by itself, and buyers only see options that are ready.'
                : 'Files without a 3D preview are left out. Save to try making them again.'}
            </p>
          )}

          {config.groups.length > 0 && (
            <div className="mt-4">
              <OptionPicker
                groups={namedGroups}
                colours={groupColours(config)}
                picks={picks}
                onPick={show}
              />
            </div>
          )}

          {viewable.length > 0 && (
            <div className="mt-6 rounded-lg border border-border p-4">
              <h3 className="text-sm font-semibold text-foreground">Part in the wrong place?</h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Files saved in their assembled position line up by themselves. For any that don&apos;t, click the part in the
                3D view and drag it into place. Drag an arrow to raise or lower it, the white ring to turn it, or the pink ring to tilt it.
              </p>
              <select
                value={moving?.id ?? ''}
                onChange={(e) => setMovingId(e.target.value || null)}
                aria-label="File to move"
                className={`${field} mt-3 w-full`}
              >
                <option value="">Or pick it from this list…</option>
                {shown.filter((f) => f.glbUrl).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
              </select>
              {/* Always here, only greyed out, so picking a part doesn't shift the 3D view under the pointer. */}
              {bareId && (
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  This figure has nowhere set for a head.
                  <Button type="button" variant="outline" size="sm" onClick={() => addSocket(bareId)}>Add the head</Button>
                </div>
              )}
              <fieldset disabled={!moving} className={moving ? '' : 'opacity-50'}>
                <div className="mt-3 flex flex-wrap gap-2">
                  {!(moving && isHead(moving.id)) && config.base.some((b) => b !== moving?.id && boxes[b]) && (
                    <>
                      <Button type="button" variant="outline" size="sm" onClick={() => moving && moveToModel(moving.id, 'middle')}>
                        Bring it to the model
                      </Button>
                      <Button type="button" variant="outline" size="sm" onClick={() => moving && moveToModel(moving.id, 'top')}>
                        Sit it on top
                      </Button>
                    </>
                  )}
                  {moving && isHead(moving.id) ? (
                    <Button type="button" variant="outline" size="sm" onClick={() => { if (figureId) setSocket(figureId, null); setMovingId(null) }}>
                      No spare heads on this figure
                    </Button>
                  ) : (
                    <Button type="button" variant="outline" size="sm" onClick={() => moving && setPlacement(moving.id, NO_PLACEMENT)}>
                      Reset position
                    </Button>
                  )}
                </div>
              </fieldset>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default ArtistOptions
