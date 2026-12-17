import type { Component } from '@effect/ui'
import { transientAnnotation } from '@notrecode/web-plugin/transient'
import { Option, Schema, SchemaAST } from 'effect'

declare global {
  /** The Vite environment the layout reads; the repository has no `vite/client` types. */
  interface ImportMetaEnv {
    /**
     * `true` in the web build `notre serve --hot` watches (`apps/web/src/build.ts`), a literal `false` in every other build:
     * the model carry below exists only where views are swapped while they are open, and a normal build drops it.
     */
    readonly NOTRECODE_HOT: boolean
  }

  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}
/**
 * A drawn body keeps its state when a new build of its code replaces it (`notre serve --hot`, `build-swap.ts`): the last
 * Model the old instance held is encoded with the old component's model Schema and decoded with the new one's, as the
 * new instance's first Model. When the decode fails (the Model changed shape) the instance starts from
 * its own init and the swap is reported, so the host can say which view started over.
 *
 * Nothing secret crosses: a top-level field that is a `Schema.Redacted`, or marked `transient` (`@notrecode/web-plugin`),
 * takes the new instance's own initial value, and a Model holding a `Schema.Redacted` deeper starts over. Only the Model
 * crosses: the new instance's init Commands and subscriptions still run, so it reads anew what it shows.
 *
 * Effect UI's own in-place swap is internal and refuses components with queries, parts or slots (Effect-TS/effect#11590);
 * this one asks nothing of a component but its model Schema.
 */

const isRedacted = (ast: SchemaAST.AST): boolean => {
  if (!SchemaAST.isDeclaration(ast)) return false
  const representation = SchemaAST.resolve(ast)?.['representation']
  return typeof representation === 'object' && representation !== null && 'id' in representation && representation.id === 'effect/schema/Redacted'
}

const holdsRedacted = (ast: SchemaAST.AST, seen: Set<SchemaAST.AST> = new Set()): boolean => {
  if (seen.has(ast)) return false
  seen.add(ast)
  const holds = (node: SchemaAST.AST) => holdsRedacted(node, seen)
  if (isRedacted(ast) || ast.encoding?.some(link => holds(link.to)) === true) return true
  if (SchemaAST.isObjects(ast)) return ast.propertySignatures.some(field => holds(field.type)) || ast.indexSignatures.some(index => holds(index.type))
  if (SchemaAST.isArrays(ast)) return [...ast.elements, ...ast.rest].some(holds)
  if (SchemaAST.isUnion(ast)) return ast.types.some(holds)
  if (SchemaAST.isSuspend(ast)) return holds(ast.thunk())
  if (SchemaAST.isDeclaration(ast)) return ast.typeParameters.some(holds)
  return false
}

const leftBehind = (field: SchemaAST.PropertySignature) => isRedacted(field.type) || SchemaAST.resolve(field.type)?.[transientAnnotation] === true

/** What of a Model crosses a swap: the top-level fields that stay behind (secrets, `transient`), and whether a field that crosses holds a secret. */
interface Crossing {
  readonly behind: ReadonlyArray<string>
  readonly secret: boolean
}

const crossing = (ast: SchemaAST.AST): Crossing => {
  if (!SchemaAST.isObjects(ast)) return { behind: [], secret: holdsRedacted(ast) }
  return {
    behind: ast.propertySignatures.filter(leftBehind).map(field => String(field.name)),
    secret: ast.propertySignatures.some(field => !leftBehind(field) && holdsRedacted(field.type)),
  }
}

const isObject = (value: Schema.Json | undefined): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

const encodeJson = <A>(schema: Schema.Codec<A>, model: A): Schema.Json | undefined =>
  Option.getOrUndefined(Schema.encodeOption(Schema.toCodecJson(schema))(model))

/** The encoded old Model without the fields that stay behind, and the fields the new Model takes from its own init. */
const merged = (options: {
  readonly encoded: Schema.Json
  readonly fresh: Schema.Json | undefined
  readonly from: Crossing
  readonly to: Crossing
}): Schema.Json => {
  if (!isObject(options.encoded)) return options.encoded
  const kept = Object.entries(options.encoded).filter(([key]) => !options.from.behind.includes(key))
  const own = isObject(options.fresh) ? Object.entries(options.fresh).filter(([key]) => options.to.behind.includes(key)) : []
  return Object.fromEntries([...kept, ...own])
}

/**
 * The old Model as the new component's first Model, or `undefined` when it does not fit: the new Model's shape changed,
 * the old one cannot be written as JSON, or a secret sits below its top level.
 */
const carried = <A, B>(options: { readonly from: Schema.Codec<A>; readonly model: A; readonly to: Schema.Codec<B>; readonly fresh: B }): B | undefined => {
  const from = crossing(options.from.ast)
  if (from.secret) return undefined
  const encoded = encodeJson(options.from, options.model)
  if (encoded === undefined) return undefined
  const to = crossing(options.to.ast)
  const fresh = to.behind.length === 0 ? undefined : encodeJson(options.to, options.fresh)
  return Option.getOrUndefined(Schema.decodeUnknownOption(Schema.toCodecJson(options.to))(merged({ encoded, fresh, from, to })))
}

/** What an instance left under its key: the component it mounted, and its last Model as the next component's start. */
interface Held {
  readonly component: object
  readonly into: <B>(to: Schema.Codec<B>, fresh: B) => B | undefined
}

/** One scrolled element, by its child-index path from `<html>`: a swapped body keeps the same markup shape, not the node. */
interface SavedScroll {
  readonly path: ReadonlyArray<number>
  readonly top: number
  readonly left: number
}

const scrollRoot = (): Element | undefined => (typeof document === 'undefined' ? undefined : (document.documentElement ?? undefined))

const scrollPathOf = (element: Element, root: Element): ReadonlyArray<number> | undefined => {
  const path: Array<number> = []
  let current: Element | null = element
  while (current !== null && current !== root) {
    const parent: Element | null = current.parentElement
    if (parent === null) return undefined
    path.unshift(Array.prototype.indexOf.call(parent.children, current))
    current = parent
  }
  return current === root ? path : undefined
}

const scrollElementAt = (root: Element, path: ReadonlyArray<number>): Element | null => {
  let current: Element | null = root
  for (const index of path) {
    current = current?.children[index] ?? null
    if (current === null) return null
  }
  return current
}

/**
 * The Models of the bodies a layout draws, one per drawn instance (a body `key` and an `instance`). `track` makes the
 * component an instance mounts report its Model and, when it replaces another component of the same instance, start
 * from that one's Model; `restarted` answers whether it did not fit, until the key's next `forget` (its next reload).
 */
export const makeModelCarry = (options: { readonly onRestarted: () => void }) => {
  const last = new Map<string, Held>()
  /** The component each instance mounted last: one it replaced may still report while it ends, and is not heard. */
  const current = new Map<string, object>()
  const restarted = new Set<string>()
  let pendingScrolls: ReadonlyArray<SavedScroll> = []
  let scrollAttempts = 0
  const record = (at: string, held: Held) => {
    if (current.get(at) === held.component) last.set(at, held)
  }
  const instanceKey = (key: string, instance: string) => `${key}\n${instance}`
  /** Saves the scroll offsets of every scrolled element around a swap: the new body's DOM starts those at zero. */
  const captureScrolls = () => {
    const root = scrollRoot()
    if (root === undefined) return
    const byPath = new Map(pendingScrolls.map(saved => [saved.path.join(','), saved]))
    const capture = (element: Element) => {
      if (element.scrollTop === 0 && element.scrollLeft === 0) return
      const path = scrollPathOf(element, root)
      if (path !== undefined) byPath.set(path.join(','), { path, top: element.scrollTop, left: element.scrollLeft })
    }
    capture(root)
    for (const element of root.querySelectorAll('*')) capture(element)
    pendingScrolls = [...byPath.values()]
    scrollAttempts = 0
  }
  /** Restores the offsets once the swapped DOM is committed; retries a few frames while a body is still mounting. */
  const restoreScrolls = () => {
    if (pendingScrolls.length === 0) return
    const root = scrollRoot()
    if (root === undefined) {
      pendingScrolls = []
      return
    }
    scrollAttempts += 1
    const remaining: Array<SavedScroll> = []
    for (const saved of pendingScrolls) {
      const element = scrollElementAt(root, saved.path)
      if (element === null) {
        remaining.push(saved)
        continue
      }
      if (element.scrollTop !== saved.top) element.scrollTop = saved.top
      if (element.scrollLeft !== saved.left) element.scrollLeft = saved.left
      if (element.scrollTop !== saved.top || element.scrollLeft !== saved.left) remaining.push(saved)
    }
    pendingScrolls = remaining
    if (pendingScrolls.length > 0 && scrollAttempts < 120 && typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreScrolls)
    else if (scrollAttempts >= 120) pendingScrolls = []
  }
  return {
    /**
     * `made` is the instance's own copy (`Component.provide` makes one) of `component`, the body the registry loaded: a
     * new build's is a new object, a body mounted again from the same build starts from its init as before.
     */
    track: <C extends Component.Mountable<{}, unknown, unknown, never>>(track: {
      readonly key: string
      readonly instance: string
      readonly component: object
      readonly made: C
    }): C => {
      const at = instanceKey(track.key, track.instance)
      const init = track.made.init
      const update = track.made.update
      const schema = track.made.model
      const held = (model: C['model']['Type']): Held => ({ component: track.component, into: (to, fresh) => carried({ from: schema, model, to, fresh }) })
      // The instance's own copy, so its fields are its to replace (Effect UI's dev swap replaces them the same way).
      Object.defineProperty(track.made, 'init', {
        value: (props: {}) => {
          const first = init(props)
          const previous = last.get(at)
          current.set(at, track.component)
          const swapped = previous !== undefined && previous.component !== track.component
          const model = swapped ? previous.into(schema, first.model) : undefined
          record(at, held(model ?? first.model))
          if (swapped) {
            if (model === undefined) {
              restarted.add(at)
              queueMicrotask(options.onRestarted)
            }
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreScrolls)
          }
          return model === undefined ? first : { ...first, model }
        },
      })
      Object.defineProperty(track.made, 'update', {
        value: (model: C['model']['Type'], message: never, props: {}, queries?: Component.Results, shared?: Component.SharedRecord) => {
          const next = update(model, message, props, queries, shared)
          record(at, held(next.model))
          return next
        },
      })
      return track.made
    },
    restarted: (key: string, instance: string) => restarted.has(instanceKey(key, instance)),
    forget: (key: string) => {
      for (const each of restarted) if (each.startsWith(`${key}\n`)) restarted.delete(each)
      captureScrolls()
    },
  }
}

export type ModelCarry = ReturnType<typeof makeModelCarry>
