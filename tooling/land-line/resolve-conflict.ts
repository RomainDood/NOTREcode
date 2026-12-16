import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { GeneratedPaths } from '@notrecode/runtime-contracts/generated-paths'
import { Config, Effect, FileSystem, Option, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * One conflict resolver for every path a line's rebase meets, so a person's `jj resolve --tool`, intake
 * (`land-line.sh` → [`resolve.sh`](resolve.sh)) and the lander's git rebase reach the same verdict on the same triple.
 *
 *   node tooling/land-line/resolve-conflict.ts <base> <main> <line> <output> <path>
 *
 * Exit codes: `0` resolved (written to `<output>`); `1` a real conflict, nothing written, three lines on stdout (the
 * path, the keys or the region, and the side to look at); `3` take main's content (written) and regenerate it, which is
 * what `@notrecode/runtime-contracts/generated-paths` owns. `merge-tool.ts` keeps the same argv and delegates here, mapping `3` to
 * "resolved with main's bytes" because jj and the lander's rebase only ever read the written output.
 *
 * Strategies, first match wins:
 *
 * 1. Generated file: a path `@notrecode/runtime-contracts/generated-paths` owns → main's copy plus `regen`; a capture or
 *    binary (`*.webp`, `*.png`, `*.snap`, `apps/web/artifacts/capture-stamps/*`) → main's copy.
 * 2. `.md`: keyed union — table rows keyed by their first cell, list items and headings by their text; take the base
 *    order and insert new keys after their neighbour, union both sides. A key both sides changed differently is a
 *    conflict naming it, and so is a delete on one side against an edit on the other (never a silent pick). A number
 *    both sides allocated to a new item is renamed on the line's side. A prose line both sides changed differently
 *    falls back to the word-level merge below, then to a conflict.
 * 3. TypeScript source (`*.ts`, `*.tsx`): the `weave-driver` entity merge when the driver is on `PATH` and `WEAVE` is
 *    not `0`; otherwise a conflict. Never for a generated file.
 * 4. Anything else is a conflict that names the file.
 *
 * Determinism: no clock, randomness, network or locale comparison (code points, never `localeCompare`), so the same
 * triple produces the same bytes on macOS and Linux.
 */

/** The three sides of a rebase conflict: the line's merge base, main's side, and the line's side. */
export interface Sides {
  readonly base: string
  readonly main: string
  readonly line: string
}

/** What the resolver decided for one path, before it is written or printed. */
export type Decision =
  | { readonly kind: 'resolved'; readonly rule: string; readonly text: string; readonly reason: string }
  | {
      readonly kind: 'take-main'
      readonly rule: 'generated' | 'capture' | 'stamps'
      readonly text: string
      readonly regenerate: boolean
      readonly reason: string
    }
  | { readonly kind: 'conflict'; readonly rule: string; readonly keys: ReadonlyArray<string>; readonly detail: string }

/** A line as Markdown reads it: oxfmt re-pads a whole table when one row grows, so a side that added a long row also
 * "changed" every other row's padding. Lines match on their words, and the merged file is formatted again. */
const wordsOf = (text: string) => text.trim().replaceAll(/\s+/g, ' ').replaceAll(/-{3,}/g, '---')

/** Base lines `from` to `to` (exclusive) read as `lines` on one side; `from === to` is a pure addition. */
interface Hunk {
  readonly from: number
  readonly to: number
  readonly lines: ReadonlyArray<string>
}

interface Edits {
  readonly hunks: ReadonlyArray<Hunk>
  /** The side's own text of each base line it kept, which may differ from the base in padding only. */
  readonly kept: ReadonlyArray<string | undefined>
}

/**
 * One side's edits to the base, from the longest common subsequence of their lines. `key` decides when two lines are the
 * same line: word for word by default, the structural key ([`markdownKey`]) for the keyed Markdown union.
 */
const editsOf = (input: { readonly base: ReadonlyArray<string>; readonly side: ReadonlyArray<string>; readonly key?: (line: string) => string }): Edits => {
  const key = input.key ?? wordsOf
  const base = input.base.map(line => key(line))
  const side = input.side.map(line => key(line))
  let head = 0
  while (head < base.length && head < side.length && base[head] === side[head]) head++
  let tail = 0
  while (tail < base.length - head && tail < side.length - head && base[base.length - 1 - tail] === side[side.length - 1 - tail]) tail++
  const rows = base.length - head - tail
  const columns = side.length - head - tail
  const width = columns + 1
  const common = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i--)
    for (let j = columns - 1; j >= 0; j--)
      common[i * width + j] =
        base[head + i] === side[head + j]
          ? (common[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(common[(i + 1) * width + j] ?? 0, common[i * width + j + 1] ?? 0)
  const kept: Array<string | undefined> = Array.from({ length: base.length }, () => undefined)
  for (let k = 0; k < head; k++) kept[k] = input.side[k] ?? ''
  for (let k = 1; k <= tail; k++) kept[base.length - k] = input.side[side.length - k] ?? ''
  const hunks: Array<Hunk> = []
  let from = head
  let lines: Array<string> = []
  const close = (to: number) => {
    if (to > from || lines.length > 0) hunks.push({ from, to, lines })
    lines = []
  }
  let i = 0
  let j = 0
  while (i < rows || j < columns) {
    if (i < rows && j < columns && base[head + i] === side[head + j] && common[i * width + j] === (common[(i + 1) * width + j + 1] ?? 0) + 1) {
      close(head + i)
      kept[head + i] = input.side[head + j] ?? ''
      i++
      j++
      from = head + i
    } else if (j < columns && (i === rows || (common[i * width + j + 1] ?? 0) >= (common[(i + 1) * width + j] ?? 0))) {
      lines.push(input.side[head + j] ?? '')
      j++
    } else i++
  }
  close(head + rows)
  return { hunks, kept }
}

const isAddition = (hunk: Hunk) => hunk.from === hunk.to
const overlap = (a: Hunk, b: Hunk) => a.from === b.from || (a.from < b.to && b.from < a.to)

/**
 * A three-way merge, line by line and word for word: edits that touch different base lines both apply, a base line
 * reads as main has it, and two edits at the same spot merge only when both only add lines (main's first, once when
 * equal). None when the sides overlap in any other way: that conflict is a person's.
 */
const unionAdditions = (sides: Sides): Option.Option<string> => {
  const base = sides.base.split('\n')
  const main = editsOf({ base, side: sides.main.split('\n') })
  const line = editsOf({ base, side: sides.line.split('\n') })
  if (main.hunks.some(ours => line.hunks.some(theirs => overlap(ours, theirs) && !(isAddition(ours) && isAddition(theirs))))) return Option.none()
  const additionAt = (edits: Edits, at: number) => edits.hunks.find(hunk => isAddition(hunk) && hunk.from === at)?.lines ?? []
  const changes = [...main.hunks, ...line.hunks].filter(hunk => !isAddition(hunk))
  const merged: Array<string> = []
  let at = 0
  while (at <= base.length) {
    const ours = additionAt(main, at)
    const theirs = additionAt(line, at)
    merged.push(...(ours.map(wordsOf).join('\n') === theirs.map(wordsOf).join('\n') ? ours : [...ours, ...theirs]))
    if (at === base.length) break
    const change = changes.find(hunk => hunk.from === at)
    if (change !== undefined) {
      merged.push(...change.lines)
      at = change.to
    } else {
      merged.push(main.kept[at] ?? base[at] ?? '')
      at++
    }
  }
  return Option.some(merged.join('\n'))
}

/** The flat capture-stamps file, before the split into `capture-stamps/<group>` directories. */
const stampsPath = 'apps/web/artifacts/capture-stamps.json'
const Stamps = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))

/** Key by key: a stamp the line changed (or removed) since the base wins, every other key keeps main's value. */
const mergeStamps = (sides: Sides): Option.Option<string> => {
  const decode = Schema.decodeUnknownOption(Stamps)
  return Option.all([decode(sides.base), decode(sides.main), decode(sides.line)]).pipe(
    Option.map(([base, main, line]) => {
      const keys = [...new Set([...Object.keys(main), ...Object.keys(line)])].toSorted()
      const merged = keys.flatMap(key => {
        const value = base[key] === line[key] ? main[key] : line[key]
        return value === undefined ? [] : [[key, value] as const]
      })
      return `${JSON.stringify(Object.fromEntries(merged), null, 2)}\n`
    }),
  )
}

/**
 * The identity a Markdown line keeps across a rebase: a table row by its first cell, a list item or heading by its text
 * (never its number, which two lines can allocate twice), a fenced-code or prose line by its words.
 */
const markdownKey = (text: string): string => {
  const line = text.trim()
  if (line === '') return 'blank'
  if (line.startsWith('```')) return 'fence'
  const heading = /^(#{1,6})\s+(.*)$/.exec(line)
  if (heading !== null) return `heading:${wordsOf(heading[2] ?? '')}`
  if (/^\|[\s:|-]+\|$/.test(line)) return 'table-rule'
  if (line.startsWith('|')) {
    const first = line.slice(1).split(/(?<!\\)\|/)[0] ?? ''
    return `row:${wordsOf(first)}`
  }
  const numbered = /^(\d+)\.\s+(.*)$/.exec(line)
  if (numbered !== null) return `item:${wordsOf(numbered[2] ?? '')}`
  const bullet = /^([-*+])\s+(.*)$/.exec(line)
  if (bullet !== null) return `bullet:${wordsOf(bullet[2] ?? '')}`
  return `text:${wordsOf(line)}`
}

const numberOf = (text: string): number | undefined => {
  const numbered = /^(\d+)\.\s+/.exec(text.trim())
  return numbered === null ? undefined : Number(numbered[1])
}

const withoutNumber = (text: string) => text.trim().replace(/^\d+\.\s+/, '')

/** Two lines that read the same, numbering aside: a renumbered entry is the same entry. */
const sameLine = (a: string, b: string): boolean => {
  if (wordsOf(a) === wordsOf(b)) return true
  return numberOf(a) !== undefined && numberOf(b) !== undefined && wordsOf(withoutNumber(a)) === wordsOf(withoutNumber(b))
}

const sameLines = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
  a.length === b.length && a.every((line, index) => sameLine(line, b[index] ?? ''))

/** One emitted line and the side it came from: main's numbering stays, the line's new numbers can move. */
interface Emitted {
  readonly text: string
  readonly from: 'main' | 'line' | 'base'
}

type UnionResult =
  | { readonly kind: 'merged'; readonly text: string; readonly reason: string }
  | { readonly kind: 'conflict'; readonly keys: ReadonlyArray<string>; readonly detail: string }

/** The two kinds of line the keyed rules speak about: a table row and a numbered list item (headings and bullets too). */
const isKeyedLine = (key: string) => key.startsWith('row:') || key.startsWith('item:') || key.startsWith('bullet:') || key.startsWith('heading:')

/**
 * Both sides as keyed entries over the base order. `keys` holds every key the sides disagree on, so the refusal names
 * them; a delete on one side and an edit on the other, or two values for one key, never resolves.
 */
const keyedUnion = (sides: Sides): UnionResult => {
  const base = sides.base.split('\n')
  const baseKeys = new Set(base.map(line => markdownKey(line)))
  const mainEdits = editsOf({ base, side: sides.main.split('\n'), key: markdownKey })
  const lineEdits = editsOf({ base, side: sides.line.split('\n'), key: markdownKey })
  const emitted: Array<Emitted> = []
  const conflictKeys: Array<string> = []
  let conflictDetail: string | undefined

  const additionAt = (edits: Edits, at: number) => edits.hunks.find(hunk => isAddition(hunk) && hunk.from === at)?.lines
  const disagree = (keys: ReadonlyArray<string>, detail: string) => {
    conflictKeys.push(...keys)
    conflictDetail = conflictDetail ?? detail
  }
  /** The change one side makes starting at a base line: a replacement or deletion, an in-place value edit, or nothing. */
  const changeAt = (edits: Edits, at: number): { readonly to: number; readonly lines: ReadonlyArray<string> } | undefined => {
    const hunk = edits.hunks.find(candidate => !isAddition(candidate) && candidate.from === at)
    if (hunk !== undefined) return { to: hunk.to, lines: hunk.lines }
    const baseText = base[at]
    if (baseText === undefined) return undefined
    const kept = edits.kept[at] ?? baseText
    return sameLine(kept, baseText) ? undefined : { to: at + 1, lines: [kept] }
  }
  /** The keys of everything the other side changes inside a range this side consumes: dropping them is not allowed. */
  const insideKeys = (edits: Edits, from: number, to: number): ReadonlyArray<string> => {
    const keys: Array<string> = []
    for (const hunk of edits.hunks)
      if (hunk.from > from && hunk.from < to)
        keys.push(...(hunk.lines.length > 0 ? hunk.lines.map(line => markdownKey(line)) : base.slice(hunk.from, hunk.to).map(line => markdownKey(line))))
    for (let index = from + 1; index < to && index < base.length; index++) {
      const baseText = base[index] ?? ''
      if (!sameLine(edits.kept[index] ?? baseText, baseText)) keys.push(markdownKey(baseText))
    }
    return keys
  }

  /**
   * The lines each side added at one base position. An identical block is kept once (main's); otherwise both blocks are
   * kept, main's first, with the blank lines or padded lines they share at the edges kept once. A keyed line both sides
   * added with a different value is a disagreement, never two copies.
   */
  const additions = (at: number) => {
    const mainAdds = additionAt(mainEdits, at) ?? []
    const lineAdds = additionAt(lineEdits, at) ?? []
    if (mainAdds.length === 0 && lineAdds.length === 0) return
    if (sameLines(mainAdds, lineAdds)) {
      for (const text of mainAdds) emitted.push({ text, from: 'main' })
      return
    }
    let head = 0
    while (head < mainAdds.length && head < lineAdds.length && sameLine(mainAdds[head] ?? '', lineAdds[head] ?? '')) head++
    let tail = 0
    while (
      tail < mainAdds.length - head &&
      tail < lineAdds.length - head &&
      sameLine(mainAdds[mainAdds.length - 1 - tail] ?? '', lineAdds[lineAdds.length - 1 - tail] ?? '')
    )
      tail++
    const mainCore = mainAdds.slice(head, mainAdds.length - tail)
    const lineCore = lineAdds.slice(head, lineAdds.length - tail)
    const mainByKey = new Map<string, string>()
    for (const text of mainCore) {
      const key = markdownKey(text)
      if (isKeyedLine(key)) mainByKey.set(key, text)
    }
    for (const text of lineCore) {
      const key = markdownKey(text)
      if (!isKeyedLine(key)) continue
      const mainText = mainByKey.get(key)
      if (mainText !== undefined && !sameLine(mainText, text)) disagree([key], 'both sides added this key with a different value; pick one on the line')
    }
    for (const text of mainAdds.slice(0, head)) emitted.push({ text, from: 'main' })
    for (const text of mainCore) emitted.push({ text, from: 'main' })
    for (const text of lineCore) emitted.push({ text, from: 'line' })
    for (const text of mainAdds.slice(mainAdds.length - tail)) emitted.push({ text, from: 'main' })
  }

  let at = 0
  while (at < base.length) {
    additions(at)
    if (conflictKeys.length > 0) break
    const baseText = base[at] ?? ''
    const mainChange = changeAt(mainEdits, at)
    const lineChange = changeAt(lineEdits, at)
    const droppedByMain = mainChange === undefined ? [] : insideKeys(lineEdits, at, mainChange.to)
    const droppedByLine = lineChange === undefined ? [] : insideKeys(mainEdits, at, lineChange.to)
    if (droppedByMain.length > 0) disagree(droppedByMain, 'the line edits inside the region main rewrote; look at both sides')
    if (droppedByLine.length > 0) disagree(droppedByLine, 'main edits inside the region the line rewrote; look at both sides')
    if (conflictKeys.length > 0) break
    if (mainChange === undefined && lineChange === undefined) {
      emitted.push({ text: mainEdits.kept[at] ?? baseText, from: 'base' })
      at++
      continue
    }
    if (lineChange === undefined && mainChange !== undefined) {
      for (const text of mainChange.lines) emitted.push({ text, from: 'main' })
      at = mainChange.to
      continue
    }
    if (mainChange === undefined && lineChange !== undefined) {
      for (const text of lineChange.lines) emitted.push({ text, from: 'line' })
      at = lineChange.to
      continue
    }
    if (mainChange === undefined || lineChange === undefined) continue
    const covered = base.slice(at, Math.max(mainChange.to, lineChange.to)).map(line => markdownKey(line))
    if (mainChange.to !== lineChange.to || !sameLines(mainChange.lines, lineChange.lines)) {
      if (mainChange.lines.length === 0 || lineChange.lines.length === 0) disagree(covered, 'a side deleted lines the other changed; never resolved silently')
      else disagree(covered, 'both sides changed these lines differently; look at the line and at main')
      break
    }
    for (const text of mainChange.lines) emitted.push({ text, from: 'main' })
    at = mainChange.to
  }
  additions(base.length)

  if (conflictKeys.length > 0) return { kind: 'conflict', keys: conflictKeys, detail: conflictDetail ?? 'the sides disagree on these keys' }

  const notes = new Set<string>()
  const countAdded = (from: Emitted['from']) => emitted.filter(line => line.from === from && !baseKeys.has(markdownKey(line.text))).length
  const merged = renumber(emitted)
  notes.add(`${countAdded('main')} line(s) added by main, ${countAdded('line')} by the line`)
  for (const note of merged.notes) notes.add(note)
  return { kind: 'merged', text: merged.lines.map(line => line.text).join('\n'), reason: [...notes].join('; ') }
}

/**
 * Numbers both sides can allocate twice in one list. Main's numbering is authoritative (its numbers have referents), so
 * a line-sourced item that repeats a number moves to the next free number of its own list.
 */
const renumber = (lines: ReadonlyArray<Emitted>) => {
  const next = lines.map(line => ({ ...line }))
  const notes: Array<string> = []
  let at = 0
  while (at < next.length) {
    if (numberOf(next[at]?.text ?? '') === undefined) {
      at++
      continue
    }
    const run: Array<number> = [at]
    let cursor = at + 1
    while (cursor < next.length) {
      if (numberOf(next[cursor]?.text ?? '') !== undefined) {
        run.push(cursor)
        cursor++
        continue
      }
      if ((next[cursor]?.text ?? '').trim() === '') {
        cursor++
        continue
      }
      break
    }
    const numbers = run.map(index => numberOf(next[index]?.text ?? '') ?? 0)
    let nextFree = Math.max(...numbers) + 1
    const taken = new Map<number, number>()
    const victims: Array<number> = []
    for (const index of run) {
      const line = next[index]
      if (line === undefined) continue
      const number = numberOf(line.text)
      if (number === undefined) continue
      const holder = taken.get(number)
      if (holder === undefined) {
        taken.set(number, index)
        continue
      }
      const other = next[holder]
      const victim = line.from === 'line' || other?.from !== 'line' ? index : holder
      const kept = victim === index ? holder : index
      const target = next[victim]
      if (target === undefined) continue
      const before = numberOf(target.text) ?? 0
      next[victim] = { ...target, text: target.text.replace(/^(\s*)\d+\./, `$1${nextFree}.`) }
      notes.push(`renumbered ${before} → ${nextFree}`)
      victims.push(victim)
      taken.set(number, kept)
      nextFree++
    }
    if (victims.length > 0) {
      // A new entry goes at the end of its list, where the next one reads, never between two numbered neighbours.
      const keptFirst = run.filter(index => !victims.includes(index))
      const ordered = [...keptFirst, ...victims]
      const snapshot = next.map(line => ({ ...line }))
      for (const [slot, index] of run.entries()) {
        const source = snapshot[ordered[slot] ?? index]
        if (source !== undefined) next[index] = { ...source }
      }
    }
    at = cursor
  }
  return { lines: next, notes }
}

/**
 * The Markdown rule: the proven word-level three-way merge first, then the keyed union where that refuses. Both are
 * checked for the one thing the resolver must never do — keep two different values of one key — and the numbers of new
 * entries are settled afterwards (main's numbering is authoritative).
 */
/** A resolution may never keep two values of one key, drop a line, or edit one side's change out of the merge. */
const refuseUnsafe = (sides: Sides, emitted: ReadonlyArray<Emitted>): UnionResult | undefined => {
  const duplicates = duplicatedKeys(sides, emitted)
  if (duplicates.length > 0) return { kind: 'conflict', keys: duplicates, detail: 'both sides added this key with a different value; pick one on the line' }
  const dropped = droppedKeys(sides, emitted)
  if (dropped.length > 0) return { kind: 'conflict', keys: dropped, detail: 'the merge would lose a line one side added; look at both sides' }
  const covered = overwrittenChanges(sides)
  if (covered.length > 0)
    return { kind: 'conflict', keys: covered, detail: 'one side changed a line inside a region the other side rewrote; look at both sides' }
  return undefined
}

/** A line one side changed in place, inside a region the other side replaced, is a disagreement a merge cannot settle. */
const overwrittenChanges = (sides: Sides): ReadonlyArray<string> => {
  const base = sides.base.split('\n')
  const editsOfSide = (side: string) => editsOf({ base, side: side.split('\n'), key: markdownKey })
  const main = editsOfSide(sides.main)
  const line = editsOfSide(sides.line)
  const keys: Array<string> = []
  for (const [edits, other] of [
    [main, line],
    [line, main],
  ] as const)
    for (let at = 0; at < base.length; at++) {
      const baseText = base[at] ?? ''
      const changedInPlace = !edits.hunks.some(hunk => !isAddition(hunk) && hunk.from === at) && !sameLine(edits.kept[at] ?? baseText, baseText)
      if (!changedInPlace) continue
      const covered = other.hunks.some(hunk => !isAddition(hunk) && hunk.from <= at && at < hunk.to)
      if (covered) keys.push(markdownKey(baseText))
    }
  return [...new Set(keys)]
}

/** A file with no table, list or heading in it: the word-level merge owns prose, and nothing else does. */
const isProseOnly = (sides: Sides): boolean =>
  !sides.base.split('\n').some(text => isKeyedLine(markdownKey(text))) &&
  !sides.main.split('\n').some(text => isKeyedLine(markdownKey(text))) &&
  !sides.line.split('\n').some(text => isKeyedLine(markdownKey(text)))

const markdownMerge = (sides: Sides): UnionResult => {
  const wordLevel = isProseOnly(sides) ? unionAdditions(sides) : Option.none()
  if (Option.isSome(wordLevel)) {
    const emitted = withProvenance(sides, wordLevel.value)
    const unsafe = refuseUnsafe(sides, emitted)
    if (unsafe !== undefined) return unsafe
    const merged = renumber(emitted)
    const baseKeys = new Set(sides.base.split('\n').map(line => markdownKey(line)))
    const added = (from: Emitted['from']) => emitted.filter(line => line.from === from && !baseKeys.has(markdownKey(line.text))).length
    const notes = [`word-level merge: ${added('main')} line(s) added by main, ${added('line')} by the line`]
    return { kind: 'merged', text: merged.lines.map(line => line.text).join('\n'), reason: [...notes, ...merged.notes].join('; ') }
  }
  const keyed = keyedUnion(sides)
  if (keyed.kind === 'conflict') return keyed
  const unsafe = refuseUnsafe(sides, withProvenance(sides, keyed.text))
  if (unsafe !== undefined) return unsafe
  return keyed
}

/** Which side each merged line came from, so a renumber only moves the line's own new entries. */
const withProvenance = (sides: Sides, text: string): ReadonlyArray<Emitted> => {
  const mainLines = new Set(sides.main.split('\n').map(line => wordsOf(line)))
  const lineLines = new Set(sides.line.split('\n').map(line => wordsOf(line)))
  return text.split('\n').map(line => ({
    text: line,
    from: mainLines.has(wordsOf(line)) ? 'main' : lineLines.has(wordsOf(line)) ? 'line' : 'base',
  }))
}

/**
 * Keys the merge repeated more often than either side has them. A merge never needs a second copy of a record: two
 * copies of one key, one from each side, is exactly the silent pick the resolver refuses. Structural noise (blank
 * lines, fences, table rules) is exempt, and so is a key one side already repeats.
 */
const duplicatedKeys = (sides: Sides, emitted: ReadonlyArray<Emitted>): ReadonlyArray<string> => {
  const count = (lines: ReadonlyArray<string>) => {
    const counts = new Map<string, number>()
    for (const line of lines) {
      const key = markdownKey(line)
      if (!isKeyedLine(key) && !key.startsWith('text:')) continue
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }
  const main = count(sides.main.split('\n'))
  const line = count(sides.line.split('\n'))
  const merged = count(emitted.map(entry => entry.text))
  const duplicates = new Set<string>()
  for (const [key, seen] of merged) {
    const allowed = Math.max(main.get(key) ?? 0, line.get(key) ?? 0)
    if (seen > allowed) duplicates.add(key)
  }
  return [...duplicates]
}

/** Keys one side added that the merge does not contain: a resolution that loses a line is not a resolution. */
const droppedKeys = (sides: Sides, emitted: ReadonlyArray<Emitted>): ReadonlyArray<string> => {
  const keys = (lines: ReadonlyArray<string>) => {
    const found = new Set<string>()
    for (const line of lines) {
      const key = markdownKey(line)
      if (isKeyedLine(key) || key.startsWith('text:')) found.add(key)
    }
    return found
  }
  const base = keys(sides.base.split('\n'))
  const merged = keys(emitted.map(entry => entry.text))
  const dropped: Array<string> = []
  for (const side of [sides.main, sides.line]) for (const key of keys(side.split('\n'))) if (!base.has(key) && !merged.has(key)) dropped.push(key)
  return [...new Set(dropped)]
}

const isMarkdownPath = (path: string): boolean => /\.md$/i.test(path)
const isTypeScriptPath = (path: string): boolean => /\.tsx?$/i.test(path)

export interface ResolveInput extends Sides {
  readonly path: string
}

/** The verdict for one conflict, rules 1 to 4 in order. Spawning the weave driver is the CLI's job, not a pure rule. */
export const resolveConflict = (input: ResolveInput): Decision => {
  if (GeneratedPaths.isGeneratedOutputPath(input.path))
    return {
      kind: 'take-main',
      rule: 'generated',
      text: input.main,
      regenerate: true,
      reason: `${input.path} is generated by regen: main's copy, then regenerate it`,
    }
  if (GeneratedPaths.isCapturePath(input.path))
    return {
      kind: 'take-main',
      rule: 'capture',
      text: input.main,
      regenerate: false,
      reason: `${input.path} is a capture or a binary: main's copy wins and main retakes the group`,
    }
  if (input.path === stampsPath) {
    const merged = mergeStamps(input)
    if (Option.isSome(merged)) return { kind: 'resolved', rule: 'stamps', text: merged.value, reason: 'merged key by key' }
    return {
      kind: 'conflict',
      rule: 'stamps',
      keys: [stampsPath],
      detail: 'a stamps side is not a flat JSON object of file names; main retakes the groups instead',
    }
  }
  if (isMarkdownPath(input.path)) {
    const merged = markdownMerge(input)
    if (merged.kind === 'merged') return { kind: 'resolved', rule: 'markdown', text: merged.text, reason: merged.reason }
    return { kind: 'conflict', rule: 'markdown', keys: merged.keys, detail: merged.detail }
  }
  if (isTypeScriptPath(input.path))
    return {
      kind: 'conflict',
      rule: 'typescript',
      keys: [input.path],
      detail: 'no weave-driver on PATH (or WEAVE=0): an entity merge is the only automatic resolution for TypeScript',
    }
  return { kind: 'conflict', rule: 'unhandled', keys: [input.path], detail: 'no rule owns this path; resolve it on the line and land again' }
}

/** The three lines a refusal prints: the path, the keys or region, and the side to look at. */
const describeDecision = (decision: Decision, path: string): ReadonlyArray<string> => {
  if (decision.kind === 'resolved') return [`resolved ${decision.rule} ${path}: ${decision.reason}`]
  if (decision.kind === 'take-main') return [`take-main ${decision.rule} ${path}: ${decision.reason}`]
  return [`conflict ${path}`, `keys ${decision.keys.length === 0 ? '(none named)' : decision.keys.join(', ')}`, `detail ${decision.detail}`]
}

interface WeaveOutcome {
  readonly exitCode: number
  readonly output: string
  readonly error: string
}

const weave = (input: {
  readonly sides: Sides
  readonly path: string
}): Effect.Effect<WeaveOutcome, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem> =>
  Effect.scoped(
    Effect.gen(function* () {
      const weaveSetting = yield* Config.String('WEAVE').pipe(Config.withDefault(''))
      if (weaveSetting === '0') return { exitCode: 1, output: '', error: 'WEAVE=0' }
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'land-line-weave-' })
      const sides = [input.sides.base, input.sides.main, input.sides.line]
      const files: Array<string> = []
      for (const [index, text] of sides.entries()) {
        const file = `${root}/${index}`
        yield* fs.writeFileString(file, text)
        files.push(file)
      }
      const handle = yield* spawner.spawn(ChildProcess.make('weave-driver', [...files, '7', input.path])).pipe(Effect.option)
      if (Option.isNone(handle)) return { exitCode: 1, output: '', error: 'weave-driver is not on PATH' }
      const [code, output, error] = yield* Effect.all(
        [handle.value.exitCode, Stream.mkString(Stream.decodeText(handle.value.stdout)), Stream.mkString(Stream.decodeText(handle.value.stderr))],
        { concurrency: 'unbounded' },
      )

      return { exitCode: Number(code), output, error }
    }),
  ).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, output: '', error: 'the weave run did not start' })))

/**
 * Resolve one conflict the way the CLI does: read nothing (the caller passes the argv), decide, and hand back the text
 * to write plus the lines to print. `takeMainResolves` is the `merge-tool.ts` contract, where a `3` is just "main's
 * bytes, written" because the caller taking main's copy knows to regenerate.
 */
/** What one resolution needs: the three sides, the path, and which exit codes the caller maps. */
interface DecideInput {
  readonly sides: Sides
  readonly path: string
  readonly takeMainResolves: boolean
}

const decide = Effect.fn('conflict resolver decide')(function* (input: DecideInput) {
  const decision = resolveConflict({ ...input.sides, path: input.path })
  if (decision.kind !== 'conflict') {
    const code = decision.kind === 'take-main' && decision.regenerate && !input.takeMainResolves ? 3 : 0
    return { code, lines: describeDecision(decision, input.path), text: decision.text }
  }
  // Rule 3 lives here: it needs a process, and a pure rule cannot spawn one.
  if (!isTypeScriptPath(input.path)) return { code: 1 as const, lines: describeDecision(decision, input.path), text: undefined }
  const woven = yield* weave({ sides: input.sides, path: input.path })
  if (woven.exitCode === 0) return { code: 0 as const, lines: [`resolved weave ${input.path}: entity merge of both sides`], text: woven.output }
  const refusal: Decision = {
    kind: 'conflict',
    rule: 'typescript',
    keys: [input.path],
    detail: `no weave-driver on PATH, WEAVE=0, or it refused (${(woven.error.split('\n')[0] ?? 'no output').slice(0, 120)}); an entity merge is the only automatic resolution for TypeScript`,
  }

  return { code: 1 as const, lines: describeDecision(refusal, input.path), text: undefined }
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const args = yield* (yield* Stdio.Stdio).args
  const [basePath, mainPath, linePath, outputPath, path] = args
  if (args.length < 5 || basePath === undefined || mainPath === undefined || linePath === undefined || outputPath === undefined || path === undefined)
    return yield* Effect.fail(new Error('expected <base> <main> <line> <output> <path>'))
  const sides = { base: yield* fs.readFileString(basePath), main: yield* fs.readFileString(mainPath), line: yield* fs.readFileString(linePath) }
  const outcome = yield* decide({ sides, path, takeMainResolves: false })
  if (outcome.text !== undefined) yield* fs.writeFileString(outputPath, outcome.text)
  for (const line of outcome.lines) process.stdout.write(`${line}\n`)
  process.exitCode = outcome.code
})

/**
 * The resolver's surface, for the two entry points that share it: what a conflict resolves to, and the two primitives
 * `merge-tool.ts` keeps exporting for its own callers.
 */
export class ConflictResolver {
  static readonly stampsPath = stampsPath
  static readonly unionAdditions = unionAdditions
  static readonly mergeStamps = mergeStamps
  static readonly resolveConflict = resolveConflict
  static readonly describeDecision = describeDecision
  static readonly decide = decide
}

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
