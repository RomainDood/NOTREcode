import {
  parseSync,
  type Argument,
  type CallExpression,
  type Directive,
  type Expression,
  type IdentifierReference,
  type Program,
  type Statement,
} from 'oxc-parser'
import type { Plugin } from 'vite'

/**
 * Effect UI component HMR for the dev server, without the Effect UI devtools overlay: the hot half of
 * `@effect/ui-devtools`'s Vite plugin (`DevToolsVite`), kept in our config so a component edit swaps in place by
 * default. The page's `@effect/ui` dev build (`#hot` → `hotOn.ts`) already owns the swap and the state snapshot across
 * a reload; it only needs three things from the dev server, which this plugin adds:
 *
 * 1. `experimental.hmrPartialAccept`, so Vite accepts `import.meta.hot.acceptExports` (a partial self-accept).
 * 2. A footer on every module that exports an Effect UI component, accepting just those exports and calling
 *    `@effect/ui`'s swap hook; a component it cannot swap in place (a provided layer, queries, parts, a reshaped
 *    Model) saves its roots' Models (`hotOn`'s `sessionStorage` snapshot) and reloads the page instead.
 * 3. A small client module that saves every open root's state before a full reload and restores the scroll offsets of
 *    inner scrollers after it, since `@effect/ui`'s snapshot only keeps the window's scroll.
 *
 * A production build never runs it (`apply: 'serve'`), and `@effect/ui-devtools` is still the optional overlay and MCP
 * server (`NOTRECODE_EFFECT_UI_DEVTOOLS=1`).
 */

const hotClientPath = '/@notrecode/hot'
const resolvedHotClientPath = '\0notrecode-hot-client'
const scriptFile = /\.[cm]?[jt]sx?$/u

const hotClient = `
const hotKey = Symbol.for('@effect/ui/hot')
const scrollSaveKey = Symbol.for('notrecode/hot/scroll/save')
const scrollStorageKey = 'notrecode:hot-scroll'
const pathOf = (element, root) => {
  const path = []
  let current = element
  while (current !== null && current !== root) {
    const parent = current.parentElement
    if (parent === null) return undefined
    path.unshift(Array.prototype.indexOf.call(parent.children, current))
    current = parent
  }
  return current === root ? path : undefined
}
const elementAt = (root, path) => {
  let current = root
  for (const index of path) {
    current = current.children[index] ?? null
    if (current === null) return null
  }
  return current
}
const saveScrolls = () => {
  if (typeof document === 'undefined' || document.documentElement === null) return
  const root = document.documentElement
  const items = []
  for (const element of root.querySelectorAll('*')) {
    if (element.scrollTop === 0 && element.scrollLeft === 0) continue
    const path = pathOf(element, root)
    if (path !== undefined) items.push({ path, top: element.scrollTop, left: element.scrollLeft })
  }
  try {
    sessionStorage.setItem(scrollStorageKey, JSON.stringify({ url: location.pathname + location.search, items }))
  } catch {}
}
const restoreScrolls = () => {
  if (typeof document === 'undefined' || document.documentElement === null) return
  let saved
  try {
    const raw = sessionStorage.getItem(scrollStorageKey)
    if (raw === null) return
    sessionStorage.removeItem(scrollStorageKey)
    saved = JSON.parse(raw)
  } catch {
    return
  }
  if (saved?.url !== location.pathname + location.search || !Array.isArray(saved.items) || saved.items.length === 0) return
  const root = document.documentElement
  let pending = saved.items.filter(item => Array.isArray(item.path) && typeof item.top === 'number' && typeof item.left === 'number')
  let frames = 0
  const tick = () => {
    if (pending.length === 0 || frames > 600) return
    frames += 1
    pending = pending.filter(item => {
      const element = elementAt(root, item.path)
      if (element === null) return true
      if (element.scrollTop !== item.top) element.scrollTop = item.top
      if (element.scrollLeft !== item.left) element.scrollLeft = item.left
      return element.scrollTop !== item.top || element.scrollLeft !== item.left
    })
    if (pending.length > 0) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}
if (import.meta.hot) {
  if (typeof globalThis[scrollSaveKey] === 'undefined') globalThis[scrollSaveKey] = saveScrolls
  import.meta.hot.on('vite:beforeFullReload', () => {
    globalThis[hotKey]?.()
    saveScrolls()
  })
}
restoreScrolls()
`

type AstNode = Statement | Directive | Expression | Argument | null | undefined

interface MemberCall {
  readonly property: string
  readonly object: Expression
  readonly args: ReadonlyArray<Argument>
}

const memberCallOf = (node: AstNode): MemberCall | undefined => {
  if (node?.type !== 'CallExpression' || node.callee.type !== 'MemberExpression') return undefined
  const property = node.callee.property
  if (property.type !== 'Identifier') return undefined
  return { property: property.name, object: node.callee.object, args: node.arguments }
}

const isCall = (node: AstNode, names: ReadonlyArray<string>): node is CallExpression => {
  const call = memberCallOf(node)
  return call !== undefined && names.includes(call.property)
}

const isIdentifier = (node: AstNode): node is IdentifierReference => node?.type === 'Identifier'

const isDefinition = (node: AstNode): boolean => isCall(node, ['component', 'define'])

const isComponent = (node: AstNode, consts: ReadonlyMap<string, Expression>): boolean => {
  const call = memberCallOf(node)
  if (call === undefined) return false
  if (call.property === 'provide') return true
  if (call.property !== 'make' && call.property !== 'pipe') return false
  if (call.property === 'pipe') return call.args.some(arg => isCall(arg, ['provide']))
  return isDefinition(call.object) || (isIdentifier(call.object) && isDefinition(consts.get(call.object.name)))
}

/** The named exports of `program` whose initializer makes an Effect UI component, as `[exported, local]` pairs. */
const componentExports = (program: Program): ReadonlyArray<readonly [string, string]> => {
  const consts = new Map<string, Expression>()
  const exportedLocals = new Map<string, string>()
  for (const statement of program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
    if (declaration?.type === 'VariableDeclaration') {
      for (const declarator of declaration.declarations) {
        if (declarator.id.type !== 'Identifier' || declarator.init === null) continue
        consts.set(declarator.id.name, declarator.init)
        if (declaration !== statement) exportedLocals.set(declarator.id.name, declarator.id.name)
      }
    }
    if (statement.type === 'ExportNamedDeclaration' && statement.source === null) {
      for (const specifier of statement.specifiers) {
        if (specifier.local.type !== 'Identifier' || specifier.exported.type !== 'Identifier') continue
        exportedLocals.set(specifier.exported.name, specifier.local.name)
      }
    }
  }
  return [...exportedLocals].filter(([, local]) => isComponent(consts.get(local), consts))
}

const quoted = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

/** The footer that makes a module exporting components accept updates to just those exports. */
const hotFooter = (exports: ReadonlyArray<readonly [string, string]>): string => {
  const names = JSON.stringify(exports.map(([exported]) => exported))
  return [
    '',
    'if (import.meta.hot) {',
    '  const __notreHotFirst = (import.meta.hot.data["@effect/ui"] ??= {});',
    ...exports.map(([exported, local]) => `  __notreHotFirst[${quoted(exported)}] ??= ${local};`),
    `  import.meta.hot.acceptExports(${names}, (next) => {`,
    '    if (next === undefined) return;',
    '    const swap = globalThis[Symbol.for("@effect/ui/hot/swap")];',
    `    if (swap?.(__notreHotFirst, next, ${names}) === true) return;`,
    '    globalThis[Symbol.for("@effect/ui/hot")]?.();',
    '    globalThis[Symbol.for("notrecode/hot/scroll/save")]?.();',
    '    location.reload();',
    '  });',
    '}',
    '',
  ].join('\n')
}

const languageOf = (file: string): 'js' | 'jsx' | 'ts' | 'tsx' => {
  if (file.endsWith('.tsx')) return 'tsx'
  if (file.endsWith('.jsx')) return 'jsx'
  if (/\.(?:ts|mts|cts)$/u.test(file)) return 'ts'
  return 'js'
}

/** What `transform` does for a module: `undefined` when the module exports no component that can accept HMR. */
export const hotTransform = (code: string, id: string): string | undefined => {
  const file = id.split('?')[0] ?? id
  if (!scriptFile.test(file) || file.startsWith('\0') || file.includes('/node_modules/') || code.includes('import.meta.hot')) return undefined
  const parsed = parseSync(file, code, { lang: languageOf(file), sourceType: 'module' })
  if (parsed.errors.length > 0) return undefined
  const exports = componentExports(parsed.program)
  if (exports.length === 0) return undefined
  return code + hotFooter(exports)
}

export const viteHot = (): Plugin => {
  let partial = false
  return {
    name: 'notrecode:web-hot',
    apply: 'serve',
    config: config => (config.experimental?.hmrPartialAccept === undefined ? { experimental: { hmrPartialAccept: true } } : undefined),
    configResolved: config => {
      partial = config.experimental?.hmrPartialAccept === true
    },
    resolveId: id => (id === hotClientPath ? resolvedHotClientPath : undefined),
    load: id => (id === resolvedHotClientPath ? hotClient : undefined),
    transform(code, id, options) {
      if (!partial || options?.ssr === true) return undefined
      const next = hotTransform(code, id)
      return next === undefined ? undefined : { code: next, map: null }
    },
    transformIndexHtml: () => [{ tag: 'script', attrs: { type: 'module', src: hotClientPath }, injectTo: 'head' }],
  }
}
