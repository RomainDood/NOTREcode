import { DevToolsVite } from '@effect/ui-devtools/node'
import type { InlineConfig, Plugin } from 'vite'
import { yumcssExtractVite } from 'yumcss/vite'
import { ViewManifests } from './view-manifest.ts'
import { viteHot } from './vite-hot.ts'
import { UiSourceStamp } from '@notrecode/web-plugin/vite-ui-source'
import { css } from '@notrecode/design/css'

/**
 * The Vite config the dev server and the production build share. YumCSS replaces every `css()` call of the views with
 * its class string and serves the atomic stylesheet as `yumcss:css`.
 */
/**
 * Calls that only build a value, so a contract module's unused schemas and operations drop out of the page: a
 * `defineOperation` or `Schema.Struct` at module scope is otherwise kept as a possible side effect. Constructors only:
 * `Schema.asserts` / `Schema.decodeUnknownSync` statements throw on purpose and must stay.
 */
const schemaConstructors = [
  'Schema.Struct',
  'Schema.TaggedStruct',
  'Schema.TaggedError',
  'Schema.TaggedClass',
  'Schema.Class',
  'Schema.Union',
  'Schema.Literal',
  'Schema.Literals',
  'Schema.Array',
  'Schema.NonEmptyArray',
  'Schema.Record',
  'Schema.Tuple',
  'Schema.NullOr',
  'Schema.optionalKey',
  'Schema.optional',
  'Schema.String',
  'Schema.Number',
  'Schema.Int',
  'Schema.Boolean',
  'Schema.NonEmptyString',
  'Schema.Json',
  'Schema.Unknown',
  'Schema.fromJsonString',
  'Schema.suspend',
]

const repositoryRoot = new URL('../../..', import.meta.url).pathname

/**
 * Bundled plugin islands share the page's atomic stylesheet even though their JavaScript loads later. A plugin's boot
 * page and the shell pieces it lends live under `src/web/` (`PageRoutes`, 0de5362b): folded the same way, or their css()
 * calls ship the runtime.
 */
const scannedSources = [/\/apps\/web\/src\//, /\/packages\/(?:design|web-plugin)\/src\//, /\/plugins\/docklayout\/src\//, /\/plugins\/[^/]+\/src\/(?:ui|web)\//]

/**
 * The stylesheet comes from a scan, not the module graph: rooted at the repository so an atom only the layout uses is
 * emitted whatever directory the server started in; yumcss reloads the preset by a URL from Vite's own root.
 */
export const cssExtractor = () => yumcssExtractVite(css, { root: repositoryRoot, include: scannedSources })

/** Vite's eight-character content hash in a built file name: `assets/style-Sd2llkWG.css`. */
const hashedName = /^(?<stem>.+)-[\w-]{8}\.css$/u

/**
 * Names the stylesheet after what it holds. YumCSS writes the atomic rules into the CSS asset in its own
 * `generateBundle`, after Vite hashed the file name over a one-line anchor, so the name never changed with the rules:
 * served `immutable` and kept cache-first by the service worker (`public/sw.js`), a browser that once loaded the page
 * kept the first stylesheet forever, and every rule added since (new icon masks, popover surfaces) never reached it.
 * Runs after YumCSS (`order: 'post'`, later in the plugin list) and rewrites the one page that links the file.
 */
const stylesheetContentHash = (): Plugin => ({
  name: 'notrecode:stylesheet-content-hash',
  apply: 'build',
  generateBundle: {
    order: 'post',
    async handler(_options, bundle) {
      for (const output of Object.values(bundle)) {
        const stem = output.type === 'asset' && typeof output.source === 'string' ? hashedName.exec(output.fileName)?.groups?.['stem'] : undefined
        if (output.type !== 'asset' || typeof output.source !== 'string' || stem === undefined) continue
        const renamed = `${stem}-${await ViewManifests.contentHash(output.source)}.css`
        if (renamed === output.fileName) continue
        delete bundle[output.fileName]
        this.emitFile({ type: 'asset', fileName: renamed, source: output.source })
        for (const page of Object.values(bundle))
          if (page.type === 'asset' && typeof page.source === 'string' && page.fileName.endsWith('.html'))
            page.source = page.source.replaceAll(`/${output.fileName}`, `/${renamed}`)
      }
    },
  },
})

/**
 * The lazy modules every load of the shell runs before the composer takes input: the served page's session check, the
 * shell's parts and the composer, exactly the chunks a desktop load had fetched when the composer appeared. The timeline,
 * the onboarding card and the header controls come after it and stay off the list: preloading them measured slower,
 * since a cold phone then downloads them before the composer instead of after. Each stays its own chunk and runs only when the shell draws it, but a
 * cold load used to discover them one `import()` wave at a time, a round trip each (eight to ten waves before the
 * composer; on a phone over 4G 150 ms apiece, `verification/bench/tti/README.md`). Named here, `index.html` preloads them with the
 * entry. A path no chunk holds fails the build: a renamed view updates this list, it never silently drops off it.
 */
const bootModules = [
  '/plugins/web-auth/src/web/session.ts',
  '/apps/web/src/web/shell/tips-host.ts',
  '/apps/web/src/web/shell/panel-badge-counts.ts',
  '/apps/web/src/web/shell/row-press.ts',
  '/apps/web/src/web/shell-actions.ts',
  '/apps/web/src/web/ui-control/run-command.ts',
  '/apps/web/src/web/views/column-handle-component.ts',
  '/plugins/threads/src/ui/composer-component.ts',
  '/plugins/threads/src/ui/composer-tray-component.ts',
  '/plugins/docklayout/src/ui/sources.ts',
  '/plugins/docklayout/src/keys.ts',
  '/packages/web-plugin/src/column-handle.ts',
  // The contract fingerprints the transport computes on each operation's first call.
  '/packages/transport/src/contract-documents.ts',
]

/**
 * The two view tables (`view-manifest.ts`): the module that defines each and the fixed file it is served as, so a changed
 * view rewrites its table without renaming it, and the entry that imports the table keeps its own name.
 */
const viewTables = [
  { kind: 'island', module: '/apps/web/src/web/effect-ui/island-loaders.ts', fileName: `${ViewManifests.tableDirectory}/island-loaders.js` },
  { kind: 'plugin', module: '/apps/web/src/web/plugin-islands.gen.ts', fileName: `${ViewManifests.tableDirectory}/plugin-islands.js` },
] as const

/** Every other chunk keeps Vite's content-hashed name. */
const chunkFileName = (chunk: { readonly facadeModuleId: string | null }) =>
  viewTables.find(table => chunk.facadeModuleId?.endsWith(table.module) === true)?.fileName ?? 'assets/[name]-[hash].js'

/**
 * Writes `views/manifest.json` (`view-manifest.ts`) and names its build in the page (`<meta name="notrecode-build">`): a
 * page compares the two to learn a new build is served and which of its views it can swap in place. Runs after the
 * stylesheet got its final name, which the page links and the manifest carries.
 */
const viewManifest = (): Plugin => ({
  name: 'notrecode:view-manifest',
  apply: 'build',
  generateBundle: {
    order: 'post',
    async handler(_options, bundle) {
      const chunks = Object.values(bundle).flatMap(output => (output.type === 'chunk' ? [output] : []))
      const tables = viewTables.flatMap(table => {
        const chunk = chunks.find(candidate => candidate.fileName === table.fileName)
        return chunk === undefined
          ? []
          : [{ kind: table.kind, fileName: chunk.fileName, views: ViewManifests.tableViewsOf({ code: chunk.code, fileName: chunk.fileName }) }]
      })
      const pages = Object.values(bundle).flatMap(output =>
        output.type === 'asset' && typeof output.source === 'string' && output.fileName.endsWith('.html') ? [output] : [],
      )
      const stylesheet =
        pages.map(page => /<link\b[^>]*rel="stylesheet"[^>]*href="\/([^"]+\.css)"/u.exec(String(page.source))?.[1]).find(found => found !== undefined) ?? null
      // A worker is emitted as an asset, and is code the page loads by its content-hashed name: shell, like a shared chunk.
      const workers = Object.values(bundle).flatMap(output =>
        output.type === 'asset' && output.fileName.endsWith('.js') ? [{ fileName: output.fileName, isEntry: false }] : [],
      )
      const manifest = await ViewManifests.of({ chunks: [...chunks, ...workers], tables, stylesheet, hash: ViewManifests.contentHash })
      this.emitFile({ type: 'asset', fileName: ViewManifests.path, source: `${JSON.stringify(manifest)}\n` })
      for (const page of pages)
        page.source = String(page.source).replace('  </head>', `    <meta name="notrecode-build" content="${manifest.build}">\n  </head>`)
    },
  },
})

const preloadBootChunks = (): Plugin => ({
  name: 'notrecode:preload-boot-chunks',
  apply: 'build',
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      const chunks = Object.values(bundle).flatMap(output => (output.type === 'chunk' ? [output] : []))
      const wanted = new Set<string>()
      const add = (fileName: string) => {
        if (wanted.has(fileName)) return
        wanted.add(fileName)
        for (const imported of chunks.find(chunk => chunk.fileName === fileName)?.imports ?? []) add(imported)
      }
      for (const module of bootModules) {
        const chunk = chunks.find(candidate => candidate.moduleIds.some(id => id.endsWith(module)))
        if (chunk === undefined) throw new Error(`no chunk holds ${module}: update bootModules in apps/web/src/vite-config.ts`)
        add(chunk.fileName)
      }
      for (const page of Object.values(bundle)) {
        if (page.type !== 'asset' || typeof page.source !== 'string' || !page.fileName.endsWith('.html')) continue
        const html = page.source
        const links = [...wanted]
          .filter(fileName => !html.includes(`/${fileName}"`))
          .map(fileName => `    <link rel="modulepreload" crossorigin href="/${fileName}">\n`)
          .join('')
        page.source = html.replace('  </head>', `${links}  </head>`)
      }
    },
  },
})

/**
 * The namespaces the app takes from Effect UI's two barrels, each re-exported from its own module. Rolldown keeps every
 * module an `export * as` barrel names, used or not, so `import { Html } from '@effect/ui/html'` put the Markdown
 * renderer, hydration, `Canvas` and the server renderer in the page, and `@effect/ui` its `Router`, `Query` and
 * `MessageLog`. Measured with `node apps/web/src/bundle-size.ts` on an M-series Mac, 2026-12-04: initial 361 655 →
 * 312 885 B gz; the same module naming every barrel export measured 362 450, so the list is the fix. A name missing
 * here fails the build with `MISSING_EXPORT` on `notrecode:narrow/…`: add it, or import that module by its own path
 * (`@effect/ui/html/Markdown`) when only a lazy view needs it.
 */
const narrowedBarrels = new Map([
  ['@effect/ui', ['Command', 'Component', 'Head', 'Mount', 'Subscription', 'UiSchema', 'View']],
  ['@effect/ui/html', ['BrowserHost', 'Html', 'HtmlCommand', 'HtmlFiles', 'HtmlSubscription']],
])

const narrowedPrefix = '\0notrecode:narrow/'

/**
 * Build only: the dev server prebundles the barrels (`optimizeDeps`), and a deep import beside a prebundled copy would
 * load Effect UI twice. Imports from `node_modules` (ui-kit's own) keep the real barrel.
 */
const narrowEffectUiBarrels = (): Plugin => ({
  name: 'notrecode:narrow-effect-ui-barrels',
  apply: 'build',
  enforce: 'pre',
  resolveId(source, importer) {
    if (importer === undefined || importer.includes('/node_modules/') || !narrowedBarrels.has(source)) return null
    return `${narrowedPrefix}${source}`
  },
  load(id) {
    if (!id.startsWith(narrowedPrefix)) return null
    const barrel = id.slice(narrowedPrefix.length)
    return (narrowedBarrels.get(barrel) ?? []).map(name => `export * as ${name} from '${barrel}/${name}'`).join('\n')
  },
})

/**
 * `vendor` is the Effect runtime the page and every chunk share: a group takes every module its test matches, also one
 * only a lazy chunk uses, so it names the packages it holds instead of taking all of `node_modules`. Measured
 * 2026-12-05 (`node apps/web/src/bundle-size.ts`, M-series Mac): with the old "every `node_modules` module except a
 * deny list" test the group held exactly `effect` and `@effect/platform-browser`, and the whiteboard's Excalidraw editor
 * (a lazy chunk, 110 packages with React and Mermaid) pulled 2.5 MB gz into it. Every other library (Effect UI, XState,
 * Yjs, the WebMCP polyfill, Pele, `uqr`, React) is split by the bundler with the chunk that imports it.
 */
const vendorPackages = ['/node_modules/effect/', '/node_modules/@effect/platform-browser/']
/** Effect modules only a lazy chunk uses stay out of `vendor`. */
const lazyEffect = [
  // Effect's crypto: the relay handshake, loaded with the pairing page.
  '/effect/dist/crypto/',
  // Effect's JSON Schema conversion: only a plugin's page command decodes its input with it, in the lazy action table.
  '/effect/dist/JsonSchema.js',
  '/effect/dist/SchemaRepresentation.js',
  '/effect/dist/internal/schema/fromJsonSchemaDocument.js',
  '/effect/dist/internal/schema/toJsonSchemaDocument.js',
  // The terminal panel's emulator (`plugins/terminal`, xterm.js and its fit addon): fetched when a terminal mounts.
  '/@xterm/',
]
const vendorModule = (id: string) => vendorPackages.some(path => id.includes(path)) && !lazyEffect.some(path => id.includes(path))

/** `<workspace package> > <dependency>` names a dependency apps/web itself does not list (Vite's nested form). */
const pageDependencies = [
  '@effect/platform-browser/BrowserSocket',
  '@effect/ui',
  '@effect/ui-devtools',
  '@effect/ui-kit',
  '@effect/ui/html',
  '@effect/ui/html/HtmlKeyboard',
  '@effect/ui/html/Markdown',
  '@effect/ui/html/MarkdownParser',
  '@notrecode/webmcp > @mcp-b/global',
  'effect',
  'effect/crypto',
  'effect/crypto/Digest',
  'effect/encoding',
  'effect/http',
  'effect/socket',
  'effect/sql',
  '@notrecode/diagrams > pele/lazy',
  // The one syntax highlighter (`highlight.ts`): shiki's core, its engine and each grammar, all loaded on first use.
  '@notrecode/web-plugin > shiki/core',
  '@notrecode/web-plugin > shiki/engine/javascript',
  '@notrecode/web-plugin > @shikijs/langs/css',
  '@notrecode/web-plugin > @shikijs/langs/diff',
  '@notrecode/web-plugin > @shikijs/langs/docker',
  '@notrecode/web-plugin > @shikijs/langs/go',
  '@notrecode/web-plugin > @shikijs/langs/ini',
  '@notrecode/web-plugin > @shikijs/langs/json',
  '@notrecode/web-plugin > @shikijs/langs/jsonc',
  '@notrecode/web-plugin > @shikijs/langs/make',
  '@notrecode/web-plugin > @shikijs/langs/markdown',
  '@notrecode/web-plugin > @shikijs/langs/nix',
  '@notrecode/web-plugin > @shikijs/langs/python',
  '@notrecode/web-plugin > @shikijs/langs/rust',
  '@notrecode/web-plugin > @shikijs/langs/scss',
  '@notrecode/web-plugin > @shikijs/langs/shellscript',
  '@notrecode/web-plugin > @shikijs/langs/sql',
  '@notrecode/web-plugin > @shikijs/langs/toml',
  '@notrecode/web-plugin > @shikijs/langs/tsx',
  '@notrecode/web-plugin > @shikijs/langs/typescript',
  '@notrecode/web-plugin > @shikijs/langs/yaml',
  '@notrecode/web-plugin > uqr',
  '@notrecode/docklayout > xstate',
  '@notrecode/docklayout > xstate/fsm',
  '@notrecode/runs > xstate/persist',
  '@notrecode/compositions > yaml',
  // The whiteboard's editor chunk (`plugins/whiteboard/src/ui/canvas.ts`).
  '@notrecode/whiteboard > @excalidraw/excalidraw',
  '@notrecode/whiteboard > react',
  '@notrecode/whiteboard > react-dom/client',
  // The terminal panel's emulator (`plugins/terminal`).
  '@notrecode/terminal > @xterm/addon-fit',
  '@notrecode/terminal > @xterm/xterm',
  '@notrecode/drafts > yjs',
  'yumcss/css',
  'yumcss/preset',
]

/** Set to `1` in the dev server's environment to turn the islands' Effect UI devtools on; anything else leaves them off. */
const devtoolsEnv = 'NOTRECODE_EFFECT_UI_DEVTOOLS'

/** The port of the devtools MCP server, `DevToolsServer.defaultPort` (4774) unless set. */
const devtoolsPortEnv = 'NOTRECODE_EFFECT_UI_DEVTOOLS_PORT'

/**
 * Effect UI's devtools (`@effect/ui-devtools`) for the islands, for a local dev server only: the inspector overlay the
 * island layer mounts (`web/effect-ui/island.ts`), its message log and time travel, and a loopback MCP server an agent
 * reads the island state, the logs and the entries from. Three rules hold it to a dev tool:
 *
 * 1. Off unless `NOTRECODE_EFFECT_UI_DEVTOOLS=1`; the plugin also refuses every `command` but `serve`, so a build never
 *    runs it (`bundle-budget.test.ts` proves no devtools code reaches a production bundle).
 * 2. `dispatch: false`: no MCP client sends a message into an island, and the package's own WebMCP bridge stays off
 *    (`webMcp: false` in the island layer). `plugins/webmcp` is the only way an agent drives a tab.
 * 3. Loopback only, as `DevToolsServer.layer` has no option to listen elsewhere; when the port is taken the plugin warns
 *    and serves no devtools rather than reaching another project's server.
 */
const effectUiDevtools = (env: Readonly<Record<string, string | undefined>>): DevToolsVite.Plugin | undefined => {
  if (env[devtoolsEnv] !== '1') return undefined
  const requested = Number(env[devtoolsPortEnv])
  const port = Number.isInteger(requested) && requested > 0 ? requested : undefined
  return DevToolsVite.plugin({
    port,
    dispatch: false,
    // The island layer mounts the overlay, so it draws only with an island open; the plugin owns the server and the tag.
    overlay: false,
  })
}

/**
 * Set to a directory (absolute, or relative to the web root) in the dev server's environment to keep its prebundled dependencies
 * there instead of the shared `node_modules/.vite`. Two dev servers that share one directory both optimize a cold cache
 * at once, and the second commits its result by moving the first one's directory away while that server is still
 * serving from it; each browser test session keeps its own in its temp directory (`test/dev-session.ts`).
 */
const cacheDirEnv = 'NOTRECODE_WEB_VITE_CACHE_DIR'

/** Set to `0` to keep the dev server from stamping elements with their source (`packages/web-plugin/src/vite-ui-source.ts`); on otherwise. */
const uiSourcesEnv = 'NOTRECODE_UI_SOURCES'

/**
 * `env` is the dev server's environment: only `vite dev` can turn the islands' devtools on (`effectUiDevtools`), and
 * `buildWeb` passes none, so the production build never carries them. Component HMR is `viteHot` (`vite-hot.ts`), always
 * on in dev and never part of a build.
 */
/** What `@notrecode/docklayout` reads to keep a swapped view's state, `true` only in the `--hot` watch build. */
export const hotBuildDefine = 'import.meta.env.NOTRECODE_HOT'

export const webViteConfig = (options: { readonly root: string; readonly env?: Readonly<Record<string, string | undefined>> }): InlineConfig => {
  const env = options.env ?? {}
  const devtools = effectUiDevtools(env)
  const cacheDir = env[cacheDirEnv]
  const config: InlineConfig = {
    root: options.root,
    configFile: false,
    logLevel: 'warn',
    plugins: [
      narrowEffectUiBarrels(),
      ...(env[uiSourcesEnv] === '0' ? [] : [UiSourceStamp.plugin({ root: repositoryRoot })]),
      viteHot(),
      cssExtractor(),
      stylesheetContentHash(),
      preloadBootChunks(),
      viewManifest(),
      ...(devtools === undefined ? [] : [devtools]),
    ],
    // Every dependency the page imports, its lazy chunks included, prebundled once at startup and never discovered later:
    // a dependency found after the first load re-optimizes the prebundle, and the page's requests for the old one
    // answer `504 Outdated Optimize Dep`. `test/vite-optimize-deps.test.ts` asks Vite's scanner for the list.
    optimizeDeps: { include: pageDependencies, noDiscovery: true },
    // Only the build `notre serve --hot` watches carries the swap-time model carry (`build.ts` sets it): `false` drops it.
    define: { [hotBuildDefine]: 'false' },
    build: {
      // One atomic stylesheet: the lazily loaded view bodies use the same `yumcss:css` classes as the page.
      cssCodeSplit: false,
      // Libraries (Effect, Effect UI) in their own chunk: a change to the app's views does not invalidate the cached vendor
      // code. A group takes every matching module, also one only a lazy chunk uses, so Effect's crypto (the relay
      // handshake, loaded with the pairing page) stays out of it.
      rolldownOptions: {
        treeshake: { manualPureFunctions: [...schemaConstructors, 'defineOperation'] },
        output: { chunkFileNames: chunkFileName, codeSplitting: { groups: [{ name: 'vendor', test: vendorModule }] } },
      },
    },
  }
  if (cacheDir !== undefined && cacheDir !== '') config.cacheDir = cacheDir
  return config
}
