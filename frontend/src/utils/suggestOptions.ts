// Works out a listing's mix-and-match options from its file names, so the artist
// checks a finished setup instead of building one. Pure text rules, no 3D needed.
import type { OptionGroup, OptionPart, OptionsConfig } from './modelOptions'

export interface Suggestion {
  config: OptionsConfig
  /** Files left out because they are another copy of something shown (supported, hollowed, other scale). */
  skipped: string[]
  /** Files whose names gave no clue; the artist has to say what they are. */
  unsure: string[]
}

/** The kind of part a file is. First match wins, so a "turret hatch" is a hatch. */
const KINDS: Array<[string, RegExp]> = [
  ['Track', /\b(tracks?|chenilles?)\b/],
  ['Wheel', /\b(wheels?|wheelsx?\d+|roues?|tyres?|tires?)\b/],
  ['Hatch', /\b(hatch(es)?|trappe)\b/],
  ['Ring', /\bring\b/],
  ['Turret', /\b(turrets?|tourelle|turm)\b/],
  ['Chassis', /\bchassis\b/],
  ['Hull', /\b(hull|body|caisse|jeep|truck|car|fuselage)\b/],
  ['Gun', /\b(guns?|barrels?|mg|mg\d+|mitrailleuse|canon|cannon|mortier)\b/],
  ['Head', /\b(heads?|tetes?)\b/],
  ['Roof', /\b(roofs?|toit)\b/],
  ['Floor', /\b(floors?|etage)\b/],
  ['Walls', /\b(walls?|murs?)\b/],
  ['Base', /\b(bases?|socles?|ground)\b/],
]
const CREW = /\b(driver|gunner|passenger|commander|loader|rider|co-?driver)\b/
/** Print copies of a part that looks the same assembled. */
const SUPPORTED = /\b(pre-?)?supported\b|\bwith supports?\b/
const COPY = /\bhollow(ed)?\b|\bduplicate\b|\bcopy\b/
const SCALE = /\b(?:scale )?1[_:/](\d{2,3})\b(?: ?scale)?/
const WHOLE = /\b(full(y)?[ _-]?assembl\w*|assembled|complete|one ?piece)\b/
/** A hull made to take separate tracks, and so incomplete by itself. */
const BARE = /\b(no|without|separated?|minus)\b/
const LEFT = /\b(l|left|gauche)\b/
const RIGHT = /\b(r|right|droite?)\b/
const END = /\b(front|back|rear|avant|arriere)\b/
const PIECE = /[ _-]?\b(?:pt|part|piece)[ _]?(\d+)\b/

const clean = (s: string) => s
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\.(stl|obj|3mf)$/i, '').replace(/[_–]/g, ' ').replace(/\s*\(\d\)$/, '')
  .toLowerCase().replace(/\s+/g, ' ').trim()

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

const HEADS = /\b(heads?|tetes?)\b/
/** The same figure again with its base on ("FK 3 socle"). */
const BASED = /\s*\b(socle|(with )?base)\b\s*/

/** Files that look, by name, like rows of spare heads. */
export const headSprueFiles = (files: OptionPart[]) => files.filter((f) => HEADS.test(clean(f.name)))

/** Files that could be a figure for those heads: not a preview of the whole set, nor a second copy with a base. */
export function figureFiles(files: OptionPart[]): OptionPart[] {
  const names = new Set(files.map((f) => clean(f.name)))
  return files.filter((f) => {
    const name = clean(f.name), plain = name.replace(BASED, ' ').trim()
    return !HEADS.test(name) && !f.isAssembledPreview && (plain === name || !names.has(plain))
  })
}

interface Read { file: OptionPart; text: string; kinds: string[]; whole: boolean; bare: boolean; side: 'L' | 'R' | null; crew: string | null; piece: string | null }

function read(file: OptionPart): Read {
  // Folder words come before the last " - "; the file's own name decides its kind.
  const text = clean(file.name.replace(/1[_:/](\d{2,3})/g, 'scale$1'))
  const parts = text.split(' - ')
  const own = text.split(' - ').filter((s) => !SUPPORTED.test(s) || s.split(' ').length > 1).pop() ?? text
  const drop = (s: string) => s.replace(/\((no|without|separated?)[^)]*\)|\b(no|without|separated?) \w+/g, ' ')
  // "Turret with opened hatch" is a turret.
  const main = (s: string) => drop(s).replace(/\b(no|with|without) .*/, '')
  const kindsOf = (s: string) => KINDS.filter(([, re]) => re.test(s)).map(([k]) => k)
  const joined = own.includes('+') ? kindsOf(main(own)) : []
  const crew = text.match(CREW)?.[1] ?? null
  const single = () => {
    const [k] = kindsOf(main(own))
    // "Hull - Base" is a kind of hull, not a base.
    const earlier = parts.slice(0, -1).flatMap(kindsOf)[0]
    if (k === 'Base' && earlier) return [earlier]
    return k ? [k] : kindsOf(drop(text)).slice(0, 1)
  }
  return {
    file, text, crew,
    kinds: joined.length > 1 ? joined : single(),
    whole: WHOLE.test(text), bare: BARE.test(text),
    side: LEFT.test(text) ? 'L' : RIGHT.test(text) ? 'R' : null,
    piece: text.match(PIECE)?.[1] ?? null,
  }
}

/** Words that tell the files of one choice apart ("J" and "J1", "skirts" and nothing), as the artist wrote them. */
export function labels(names: string[], listing: string): string[] {
  const words = names.map((t) => t.replace(/\.(stl|obj|3mf)$/i, '').replace(/[()+_]/g, ' ').split(/[\s-]+/).filter(Boolean))
  const has = (list: string[], w: string) => list.some((x) => x.toLowerCase() === w.toLowerCase())
  // Words from the listing's own name say nothing, unless they carry a number ("Mk.11").
  const known = listing.split(/\s+/).filter((w) => !/\d/.test(w))
  const noise = (x: string) => /^(option|version|supported)$/i.test(x)
  return words.map((w, i) => {
    const own = w.filter((x) => !words.every((o) => has(o, x)) && !noise(x))
    // "Turret with opened hatches" is about its hatches: what follows with or without stays whole.
    const phrase = names[i].match(/^(?:.* - )?[\w+]+ ((?:with|without|no) [^()-]+?)(?:\.\w+)?$/i)?.[1]
    if (phrase && own.includes(phrase.split(' ')[0])) return capital(phrase)
    const short = own.filter((x) => !has(known, x) && !KINDS.some(([, re]) => re.test(x.toLowerCase())))
    if (own.length === 1 && !short.length && names[i].toLowerCase().includes(`+${own[0].toLowerCase()}`)) return `With ${own[0].toLowerCase()}`
    return capital((short.some((x) => !/^(with|without|no)$/i.test(x)) ? short : own).join(' ')) || 'Standard'
  })
}

/**
 * A tracked vehicle built from its separate parts rather than the ready-joined files,
 * so every choice (skirts, hull, turret, machine gun) can change by itself.
 * Null when the kit isn't one: separate parts are only trusted to sit in place when the
 * artist also supplies joined files, and a "wheel X4" file is one wheel to print four times.
 */
function fromSeparateParts(all: Read[], skippedBefore: string[]): Suggestion | null {
  const split = all.map((r) => {
    const names = r.text.split(' - ')
    return { r, own: names[names.length - 1].replace(/-/g, ' ').trim(), folder: names.slice(0, -1).join(' - ') }
  })
  type Piece = (typeof split)[number]
  if (!split.some((p) => /\bhull\b.*\+/.test(p.own)) || split.some((p) => /^wheels?\b/.test(p.own) && !/without stowage/.test(p.folder))) return null
  const loose = split.filter((p) => !p.own.includes('+') && !p.r.whole)
  const used = new Set<string>()
  const use = (list: Piece[]) => list.map((p) => { used.add(p.r.file.id); return p.r.file.id })
  const match = (re: RegExp) => loose.filter((p) => re.test(p.own) && !/without stowage/.test(p.folder))

  const tracks = match(/^tracks? (l|r|left|right)$/)
  if (tracks.length !== 2 || tracks[0].r.side === tracks[1].r.side) return null
  const base = use(tracks)

  /** Every version of the hull or turret, plainest first. */
  const versions = (kind: 'hull' | 'turret'): { options: OptionGroup['options']; found: boolean } => {
    const list = loose.filter((p) => p.own.split(' ')[0] === kind && !/^\w+ hatch$/.test(p.own))
    const turretHasHatch = loose.some((p) => /^turret\b.*without hatch/.test(p.own))
    const hatches = match(kind === 'hull' ? /^(hull )?hatch$/ : /^(turret )?hatch( left| right)?$/)
      .filter((p) => p.own.startsWith(kind) || p.folder === 'turret' || (kind === 'turret') === turretHasHatch)
    const seen = list.flatMap((p) => {
      const bare = /without stowage/.test(`${p.folder} ${p.own}`)
      const open = /open(ed)? hatch/.test(p.own)
      const noHatch = /without hatch/.test(p.own)
      const rest = p.own.replace(/^\w+/, '').replace(/(with )?open(ed)? hatch|without hatch|(option )?without stowage|\b\d\b/g, '').trim()
      if (rest && !/^(\w+ )?(pose|position|up|down)$/.test(rest)) return []
      // The same part with the hatch as its own file adds nothing, unless it is the only stripped one.
      if (noHatch && !bare) return []
      const from = p.folder.replace(/option without stowage|open hatch|\b(hull|turret|option)\b|-(?= |$)/g, '').trim()
      // The artist's own spelling of what makes it different ("Mk.11").
      // A version with further loose files of its own isn't complete by itself.
      if (from && loose.some((o) => o.folder === p.folder && !/^(hull|turret|hatch)\b/.test(o.own))) return []
      const name = from && (p.r.file.name.match(/\b\S*\d\S*(?= option)/i)?.[0] ?? from)
      return [{ p, bare, open, label: [name, rest].filter(Boolean).join(' '), ids: noHatch ? [p, ...hatches] : [p] }]
    })
    const plain = seen.filter((v) => !v.bare && !v.open && !v.label)
    if (plain.length !== 1) return { options: [], found: false }
    const standard = seen.some((v) => v.open) ? 'Closed hatch' : seen.some((v) => v.bare) ? 'With stowage' : 'Standard'
    const rank = (v: (typeof seen)[number]) => (v === plain[0] ? 0 : v.label ? 2 : v.open ? 1 : 3)
    const options = [...seen].sort((a, b) => rank(a) - rank(b)).map((v) => ({
      name: capital([v.label, v.open ? 'open hatch' : '', v.bare ? 'no stowage' : ''].filter(Boolean).join(', ')) || standard,
      partIds: use(v.ids),
    }))
    return { options, found: new Set(options.map((o) => o.name)).size === options.length }
  }

  const groups: OptionGroup[] = []
  const add = (name: string, options: OptionGroup['options']) => {
    if (options.length === 1) base.push(...options[0].partIds)
    else if (options.length) groups.push({ name, defaultIndex: 0, options })
  }
  const extra = (name: string, list: Piece[]) => add(name, [{ name: 'Fitted', partIds: use(list) }, { name: 'None', partIds: [] }])

  const skirts = match(/\b(skirts?|shields?|schurzen)\b.*\b(left|right|l|r)$|^(left|right) (side )?skirt/)
  if (skirts.length === 2) extra(skirts.some((p) => /shield/.test(p.own)) ? 'Side shields' : 'Side skirts', skirts)
  const hull = versions('hull')
  if (!hull.found) return null
  add('Hull', hull.options)
  if (loose.some((p) => /^turret\b/.test(p.own))) {
    const turret = versions('turret')
    if (!turret.found) return null
    add('Turret', turret.options)
  }
  // The main gun always goes on; a roof machine gun or antenna is the buyer's choice.
  const guns = match(/^(cannon|barrel|gun|mortar)\b/)
  if (guns.length === 1) base.push(...use(guns))
  const mg = match(/^(mg\s?\d*|machine gun)\b/)
  if (mg.length === 1) extra('Machine gun', mg)
  const antenna = match(/^antennas?\b/)
  if (antenna.length === 1) extra('Antenna', antenna)
  if (!groups.length) return null

  // Joined files, loose tools and spare hatches repeat what is already shown.
  const repeats = (p: Piece) => p.own.includes('+') || p.r.whole || /without (stowage|hatch|pins)/.test(p.r.text) || /\bhatch\b/.test(p.own)
  const left = split.filter((p) => !used.has(p.r.file.id))
  return {
    config: { base, groups, placement: {} },
    skipped: [...skippedBefore, ...left.filter(repeats).map((p) => p.r.file.id)],
    unsure: left.filter((p) => !repeats(p)).map((p) => p.r.file.id),
  }
}

const combinations = (s: Suggestion) => s.config.groups.reduce((n, g) => n * g.options.length, 1)

export function suggestOptions(files: OptionPart[], listing = ''): Suggestion {
  const joined = suggestFromFiles(files, listing)
  return joined.separate && combinations(joined.separate) >= combinations(joined.main) ? joined.separate : joined.main
}

function suggestFromFiles(files: OptionPart[], listing: string): { main: Suggestion; separate: Suggestion | null } {
  const skipped: string[] = []
  const skip = (r: Read) => { skipped.push(r.file.id); return false }
  const plainName = (r: Read) => r.text.replace(SUPPORTED, ' ').replace(COPY, ' ').replace(/[^a-z0-9+]+/g, ' ').trim()

  let all = files.map(read)
  // The main print scale is whichever has no scale in its name.
  if (all.some((r) => !/scale\d/.test(r.text))) all = all.filter((r) => !/scale\d/.test(r.text) || skip(r))
  // Keep a supported or hollowed copy only when the plain file isn't there.
  const plain = new Set(all.filter((r) => !SUPPORTED.test(r.text) && !COPY.test(r.text)).map(plainName))
  all = all.filter((r) => (!SUPPORTED.test(r.text) && !COPY.test(r.text)) || (!plain.has(plainName(r)) && !COPY.test(r.text) && !/ - supported - /.test(r.text) && !/^supported/.test(r.text)) || skip(r))

  const empty: Suggestion = { config: { base: [], groups: [], placement: {} }, skipped, unsure: [] }
  if (all.length < 2) return { main: empty, separate: null }
  const separate = fromSeparateParts(all, [...skipped])

  // A hull that needs separate tracks, and its tracks, only repeat a hull that already has them.
  const fullHulls = all.filter((r) => r.kinds[0] === 'Hull' && !r.bare || r.kinds.includes('Hull') && r.kinds.includes('Track'))
  if (fullHulls.length && all.some((r) => r.kinds.includes('Track'))) {
    all = all.filter((r) => !((r.kinds.includes('Hull') && r.bare) || (r.kinds.length === 1 && r.kinds[0] === 'Track')) || skip(r))
  }
  // Loose tools, ropes and wheels that go with a stripped-down hull or turret are already on the full one.
  all = all.filter((r) => !/\bwithout stowage\b/.test(r.text) || r.kinds.some((k) => k === 'Hull' || k === 'Turret') || skip(r))
  // Joined files ("turret+barrel+MG") stand in for their loose pieces.
  for (const big of [...all].filter((r) => r.kinds.length > 1).sort((a, b) => b.kinds.length - a.kinds.length)) {
    if (!all.includes(big)) continue
    all = all.filter((r) => r === big || r.whole || r.kinds.length === 0 || r.kinds.length >= big.kinds.length
      || !r.kinds.every((k) => big.kinds.includes(k)) || skip(r))
  }
  // A loose hatch belongs to the "turret without hatch" file, not to a turret that already has one.
  if (files.some((f) => /turret.*\b(no|without) hatch/i.test(f.name))) {
    all = all.filter((r) => r.kinds.length !== 1 || r.kinds[0] !== 'Hatch' || skip(r))
  }
  // Every version also comes ready assembled ("folded", "unfolded"): swap those, so nothing needs lining up.
  const wholes = all.filter((r) => r.whole && !r.crew)
  const versions = wholes.length > 1 && !all.some((r) => r.kinds.includes('Turret'))
    && all.some((r) => r.kinds.includes('Hull')) && wholes.length >= all.filter((r) => !r.whole && r.kinds.includes('Hull')).length
  if (versions) all = all.filter((r) => wholes.includes(r) || r.crew || skip(r))
  // The assembled file is only needed when there is nothing to build it from.
  const buildable = all.some((r) => r.kinds.includes('Hull')) && all.some((r) => r.kinds.includes('Turret') || r.crew)
  if (buildable && !versions) all = all.filter((r) => !r.whole || skip(r))

  const base: string[] = []
  const groups: OptionGroup[] = []
  const unsure: string[] = []
  let muddled = false
  const slots = new Map<string, Read[]>()
  for (const r of all) {
    const key = versions && wholes.includes(r) ? 'Version' : r.crew ? capital(r.crew) : r.kinds.length ? (r.kinds.includes('Hull') ? 'Hull' : r.kinds.includes('Turret') ? 'Turret' : r.kinds[0]) : ''
    if (!key) { unsure.push(r.file.id); continue }
    slots.set(key, [...(slots.get(key) ?? []), r])
  }
  for (const [name, list] of slots) {
    const pieces = list.every((r) => r.piece !== null) || list.every((r) => r.side !== null) || list.every((r) => END.test(r.text))
    // The same numbered piece twice means two versions are mixed together.
    if (pieces && new Set(list.map((r) => r.piece ?? r.text)).size < list.length) muddled = true
    if (list.length === 1 || pieces) { base.push(...list.map((r) => r.file.id)); continue }
    const text = labels(list.map((r) => r.file.name), listing)
    // "Gunner 1" and "gunner 2" are one crew, not a choice between them.
    if (list.every((r) => r.crew) && text.every((t) => /^\d+$/.test(t))) {
      groups.push({ name: 'Crew', defaultIndex: 0, options: [{ name: 'With crew', partIds: list.map((r) => r.file.id) }, { name: 'No crew', partIds: [] }] })
      continue
    }
    if (new Set(text).size < text.length) muddled = true
    // The plainest name is what the buyer sees first.
    const defaultIndex = text.includes('Standard')
      ? text.indexOf('Standard')
      : name === 'Version' ? 0
      : text.reduce((best, t, i) => (t.length < text[best].length ? i : best), 0)
    groups.push({ name, defaultIndex, options: list.map((r, i) => ({ name: text[i].slice(0, 60), partIds: [r.file.id] })) })
  }
  // Nothing holds the choices together: loose figures or scenery, not a kit.
  // Better to ask than to show a wrong build.
  if (muddled || (!versions && !slots.has('Hull') && !slots.has('Walls'))) return { main: { ...empty, unsure: all.map((r) => r.file.id) }, separate }
  return { main: { config: { base, groups, placement: {} }, skipped, unsure }, separate }
}

type Box = { min: [number, number, number]; max: [number, number, number] }

/**
 * Positions for files that weren't saved in their assembled place, from their shapes alone:
 * a left or right part is mirrored from its partner. Files already touching the model stay put.
 * Turrets and crew are not guessed: finding their socket by shape proved unreliable.
 */
export function mirrorPlacements(config: OptionsConfig, files: OptionPart[], boxes: Record<string, Box>): OptionsConfig['placement'] {
  const reads = config.base.flatMap((id) => files.filter((f) => f.id === id && boxes[id])).map(read)
  const body = reads.find((r) => r.kinds.includes('Hull'))
  if (!body) return {}
  const b = boxes[body.file.id]
  const across = b.max[0] - b.min[0] <= b.max[2] - b.min[2] ? 0 : 2
  const mid = (x: Box, a: number) => (x.min[a] + x.max[a]) / 2
  const touches = (x: Box) => [0, 1, 2].every((a) => x.min[a] <= b.max[a] + 1 && x.max[a] >= b.min[a] - 1)
  const bareName = (r: Read) => r.text.replace(LEFT, '').replace(RIGHT, '').replace(/[^a-z0-9]+/g, ' ').trim()
  const out: OptionsConfig['placement'] = {}
  for (const left of reads.filter((r) => r.side === 'L')) {
    const partners = reads.filter((r) => r.side === 'R' && bareName(r) === bareName(left))
    if (partners.length !== 1) continue
    const pair = [left.file.id, partners[0].file.id]
    const fits = pair.map((id) => touches(boxes[id]))
    if (fits[0] === fits[1]) continue
    const [good, stray] = fits[0] ? pair : [pair[1], pair[0]]
    const [g, s] = [boxes[good], boxes[stray]]
    // Only a true mirror pair: same size all round.
    if ([0, 1, 2].some((a) => Math.abs((g.max[a] - g.min[a]) - (s.max[a] - s.min[a])) > 1)) continue
    const move = [0, 1, 2].map((a) => Math.round((a === across ? 2 * mid(b, a) - mid(g, a) - mid(s, a) : g.min[a] - s.min[a]) * 10) / 10)
    out[stray] = { x: move[0], y: move[1], z: move[2], turn: 0 }
  }
  return out
}
