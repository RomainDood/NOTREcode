#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Console, Effect, FileSystem, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeIgnoreCheck } from '../../tooling/agents-md/gitignore.ts'
import { Catalog, type CatalogData, type CatalogEntry, CatalogInvalid } from './catalog.ts'
import { type CatalogProjection, type FeatureInput, FeatureProof, galleryMarkdown, Media, Projection, ProjectionProblems } from './catalog-projection.ts'
import { collectInstallation } from './collect.ts'
import { CommandMentions } from './command-mentions.ts'
import { ReferencePages } from './reference.ts'
import { Site } from './site.ts'
import { stagedDist } from './staged-dist.ts'
import { type PathKind, type SitePage, Starlight } from './starlight.ts'

const usage = `node docs/src/main.ts build      regenerate docs/reference/ from the registry, then build the Starlight site into docs/site/dist/
node docs/src/main.ts reference  regenerate docs/reference/ from the registry, without the Astro build
node docs/src/main.ts manifests  write the generated manifests a test reads, without the Astro build (tests)
node docs/src/main.ts check      fail when a committed reference page is stale, a built-in has no catalog page or a page links to a missing file (CI)
  --reference-dir <d>   compare against <d> instead of docs/reference (tests)
  --out-dir <d>         write the site, its generated manifests and its media into <d> instead of docs/site (tests)`

class DocsFailed extends Schema.TaggedError<DocsFailed>()('DocsFailed', { message: Schema.String, hint: Schema.String }) {}

/** Every hand-written and README page: Start, Guides, Reference, and each package, plugin and app README. */
const sourcePages = (options: { readonly repo: string; readonly reference: ReadonlyArray<readonly [string, string]> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const read = (relative: string) => fs.readFileString(path.join(options.repo, relative))
    const readmes = (directory: string, label: string) =>
      Effect.gen(function* () {
        const names = (yield* fs.readDirectory(path.join(options.repo, directory))).sort()
        const pages = yield* Effect.forEach(names, name =>
          Effect.map(Effect.option(read(`${directory}/${name}/README.md`)), (text): ReadonlyArray<SitePage> =>
            text._tag === 'None' ? [] : [{ route: `${label}/${name}`, title: name, source: `${directory}/${name}/README.md`, markdown: text.value }],
          ),
        )

        return pages.flat()
      })
    const guideDirectory = path.join(options.repo, 'docs', 'guide')
    const guideFiles = new Map<string, string>()
    const guideRaw = yield* read('docs/guide/plugin-author.md')
    for (const match of guideRaw.matchAll(/<!-- include: ([^\s]+) -->/gu)) {
      const file = match[1] ?? ''
      guideFiles.set(file, yield* fs.readFileString(path.join(guideDirectory, file)))
    }
    const titles = new Map<string, readonly [string, number]>([
      ['operations.md', ['Operations', 1]],
      ['commands.md', ['Commands', 2]],
      ['config.md', ['Configuration', 3]],
    ])
    // Start is what a person reads to get going (tutorial, then explanation); the contributor rules live under Guides.
    const start: ReadonlyArray<SitePage> = [
      { route: '', title: 'Overview', source: 'README.md', markdown: yield* read('README.md') },
      {
        route: 'start/quick-start',
        title: 'Quick start',
        source: 'docs/start/quick-start.md',
        markdown: yield* read('docs/start/quick-start.md'),
        order: 0,
      },
      {
        route: 'start/concepts',
        title: 'Concepts',
        source: 'docs/start/concepts.md',
        markdown: yield* read('docs/start/concepts.md'),
        order: 1,
      },
      {
        route: 'guides/what-you-can-do',
        title: 'What you can do',
        source: 'docs/guide/what-you-can-do.md',
        markdown: yield* read('docs/guide/what-you-can-do.md'),
        order: 0,
      },
      {
        route: 'guides/channels',
        title: 'Operations and channels',
        source: 'docs/guide/channels.md',
        markdown: yield* read('docs/guide/channels.md'),
        order: 1,
      },
      {
        route: 'guides/plugin-author',
        title: 'Write a plugin',
        source: 'docs/guide/plugin-author.md',
        markdown: Site.expandIncludes(guideRaw, file => guideFiles.get(file)),
        order: 2,
      },
      { route: 'guides/docs', title: 'About these docs', source: 'docs/README.md', markdown: yield* read('docs/README.md'), order: 3 },
      { route: 'guides/principles', title: 'Principles', source: 'PRINCIPLES.md', markdown: yield* read('PRINCIPLES.md'), order: 4 },
      {
        route: 'guides/golden-rules',
        title: 'Golden rules',
        source: 'AGENTS.md',
        markdown: Site.goldenRules(yield* read('AGENTS.md')),
        order: 5,
      },
      ...options.reference.flatMap(([file, markdown]): ReadonlyArray<SitePage> => {
        const known = titles.get(file)
        if (known === undefined) return []
        return [{ route: `reference/${file.replace(/\.md$/u, '')}`, title: known[0], source: `docs/reference/${file}`, markdown, order: known[1] }]
      }),
    ]

    return [...start, ...(yield* readmes('packages', 'packages')), ...(yield* readmes('plugins', 'plugins')), ...(yield* readmes('apps', 'apps'))]
  })

/** `docs/catalog/<id>.md` for every file there, parsed; a malformed one fails with its fix. */
const readEntries = (repo: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(repo, 'docs', 'catalog')
    const files = (yield* fs.readDirectory(directory)).filter(file => file.endsWith('.md') && file !== 'README.md').sort()
    return yield* Effect.forEach(files, file =>
      Effect.flatMap(fs.readFileString(path.join(directory, file)), text => {
        const entry = Catalog.parseEntry({ id: file.replace(/\.md$/u, ''), text })
        return entry instanceof CatalogInvalid ? Effect.fail(entry) : Effect.succeed(entry)
      }),
    )
  })

/** The fields the projection reads from a `features.json`: the file also carries `vision`, `reach` and `evidenceVersion`. */
const ProjectionFeatures = Schema.Struct({
  plugin: Schema.String,
  features: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      summary: Schema.String,
      surfaces: Schema.Array(Schema.String),
      operations: Schema.Array(Schema.String),
      settings: Schema.optionalKey(Schema.Array(Schema.String)),
      proof: Schema.Array(FeatureProof),
    }),
  ),
})

/**
 * `plugins/<id>/features.json`: the optional enrichment of the projection. Most built-ins ship none, and a malformed
 * file fails the build instead of silently dropping its features.
 */
const readFeatures = (repo: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const found = new Map<string, ReadonlyArray<FeatureInput>>()
    for (const name of (yield* fs.readDirectory(path.join(repo, 'plugins'))).sort()) {
      const file = path.join(repo, 'plugins', name, 'features.json')
      if (!(yield* fs.exists(file))) continue
      const decoded = yield* Schema.decodeUnknownEffect(ProjectionFeatures)(JSON.parse(yield* fs.readFileString(file)))
      found.set(
        name,
        decoded.features.map(feature => ({ ...feature, settings: feature.settings ?? [] })),
      )
    }

    return found
  })

/** The catalog pages: the front page and one per built-in, with its recordings read from disk. */
const catalogPages = (options: {
  readonly repo: string
  readonly catalog: CatalogData
  readonly entries: ReadonlyArray<CatalogEntry>
  readonly projection: CatalogProjection
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = new Map(options.entries.map(entry => [entry.id, entry] as const))
    const pages = yield* Effect.forEach(options.catalog.plugins, plugin =>
      Effect.gen(function* () {
        const entry = entries.get(plugin.id)
        if (entry === undefined) return []
        const recordings = yield* Effect.forEach(entry.recordings, file =>
          Effect.map(fs.readFileString(path.join(options.repo, file)), text => [file, text] as const),
        )

        const page: SitePage = {
          route: `catalog/${plugin.id}`,
          title: plugin.id,
          source: `docs/catalog/${plugin.id}.md`,
          markdown: Catalog.page({ plugin, entry, recordings }),
        }
        return [plugin.enabledByDefault ? page : { ...page, badge: { text: 'off', variant: 'caution' as const } }]
      }),
    )

    const index: SitePage = {
      route: 'catalog',
      title: 'Plugin catalog',
      source: 'docs/catalog/README.md',
      markdown: Catalog.indexPage({ catalog: options.catalog, entries }),
      order: 0,
      label: 'All plugins',
    }
    // Discover: the projection rendered on its own, so the page can only show what the manifest holds.
    const discover: SitePage = {
      route: 'catalog/discover',
      title: 'Discover',
      source: 'docs/src/catalog-projection.ts',
      markdown: galleryMarkdown(options.projection),
      label: 'Discover',
    }
    return [index, discover, ...pages.flat()]
  })

/** What the profile builder page imports: the catalog plus each entry's pitch and key-setting explanations. */
const builderData = (catalog: CatalogData, entries: ReadonlyArray<CatalogEntry>) =>
  `${JSON.stringify(
    {
      catalog,
      entries: Object.fromEntries(
        entries.map(entry => [
          entry.id,
          { pitch: (entry.body.split('\n\n')[0] ?? '').replace(/\n/gu, ' '), keySettings: Object.fromEntries(entry.keySettings) },
        ]),
      ),
    },
    null,
    2,
  )}\n`

/** `astro build` in docs/site with the absolute node binary (a PATH lookup can stall under Nix shims), writing `dist` under `out` when a test named one. */
const astroBuild = (options: { readonly site: string; readonly out: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* Host
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // `builder.astro` imports `src/generated/builder-data.json` from the site tree, so an out-of-tree build still
      // imports the manifests of a real build. It therefore only runs once the site tree holds them (see runDocs).
      const outDirectory = { NOTRECODE_DOCS_OUT_DIR: options.out }
      const env = { ASTRO_TELEMETRY_DISABLED: '1', ...outDirectory }
      const handle = yield* spawner.spawn(
        // Astro stages prerendered assets under the output directory only when that directory is inside its working
        // directory, and otherwise under <site>/.astro, then renames them across: EXDEV when the output is on another
        // filesystem (a tmpfs /tmp). Running from the output directory with --root keeps both on one filesystem.
        ChildProcess.make(host.execPath, [path.join(options.site, '..', 'node_modules', 'astro', 'bin', 'astro.mjs'), 'build', '--root', options.site], {
          cwd: options.out,
          stdin: 'ignore',
          env,
          extendEnv: true,
        }),
      )
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })
      const code = yield* handle.exitCode
      if (code !== 0)
        return yield* new DocsFailed({
          message: `astro build exited ${code}:\n${`${stdout}\n${stderr}`.trim().split('\n').slice(-40).join('\n')} docs/site/dist was left as it was.`,
          hint: 'Fix the page or link it names (generated pages come from the source shown in their editUrl), then run pnpm run docs:build again.',
        })

      return stdout
    }),
  ).pipe(Effect.withSpan('docs astro build'))

/** Replace a generated directory with these files. */
const writeTree = (options: { readonly root: string; readonly files: ReadonlyArray<readonly [string, string | Uint8Array]> }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.remove(options.root, { recursive: true }).pipe(Effect.ignore)
    yield* Effect.forEach(
      options.files,
      ([file, content]) =>
        Effect.andThen(
          fs.makeDirectory(path.dirname(path.join(options.root, file)), { recursive: true }),
          typeof content === 'string' ? fs.writeFileString(path.join(options.root, file), content) : fs.writeFile(path.join(options.root, file), content),
        ),
      { concurrency: 16, discard: true },
    )
  })

const parseArguments = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const [mode, ...rest] = args
    if (mode !== 'build' && mode !== 'check' && mode !== 'reference' && mode !== 'manifests')
      return yield* new DocsFailed({ message: `unknown mode ${mode ?? '(none)'}`, hint: usage })
    // A test points both at temporary directories: the build then reads and writes nothing of the checkout it runs in.
    const named: Array<{ flag: string; value: string | undefined }> = []
    const stray: Array<string> = []
    for (let index = 0; index < rest.length; index += 2) {
      const flag = rest[index] ?? ''
      const value = rest[index + 1]
      if (flag !== '--reference-dir' && flag !== '--out-dir') stray.push(flag)
      else if (value === undefined) return yield* new DocsFailed({ message: `${flag} needs a directory`, hint: usage })
      else named.push({ flag, value })
    }
    if (stray.length > 0) return yield* new DocsFailed({ message: `unknown arguments ${stray.join(' ')}`, hint: usage })

    const valueOf = (flag: string) => named.find(entry => entry.flag === flag)?.value
    return { mode, referenceDirectory: valueOf('--reference-dir'), outDirectory: valueOf('--out-dir') }
  })

const staleFiles = (options: { readonly reference: ReadonlyArray<readonly [string, string]>; readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const currentOf = (file: string) =>
      Effect.gen(function* () {
        const target = path.join(options.directory, file)
        return (yield* fs.exists(target)) ? yield* fs.readFileString(target) : ''
      })
    return yield* Effect.filter(options.reference, ([file, text]) => Effect.map(currentOf(file), current => current !== text))
  })

/** Write the reference pages the registry changed, naming them: `node docs/src/main.ts reference`, the regen step. */
const refreshReference = (options: { readonly repo: string; readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const installation = yield* collectInstallation(options.repo)
    const reference = ReferencePages.all(installation.registry)
    const stale = yield* staleFiles({ reference, directory: options.directory })
    yield* fs.makeDirectory(options.directory, { recursive: true })
    yield* Effect.forEach(stale, ([file, text]) => fs.writeFileString(path.join(options.directory, file), text), { discard: true })
    return yield* Console.log(`docs/reference: ${stale.length === 0 ? 'unchanged' : `updated ${stale.map(([file]) => file).join(', ')}`}`)
  })

/** Build the site (and refresh the reference) or check that the committed reference, the catalog and every link are current. */
export const runDocs = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const options = yield* parseArguments(args)
    const repo = path.resolve(yield* path.fromFileUrl(new URL('../..', import.meta.url)))
    const referenceDirectory = options.referenceDirectory ?? path.join(repo, 'docs', 'reference')
    // The generated tree and the built site: docs/site for a real build, a temporary directory for a test that must leave
    // the checkout untouched (the manifests are gitignored, so a rebuild of them is only ever reproducible, never a diff).
    const site = path.join(repo, 'docs', 'site')
    const out = options.outDirectory ?? site
    if (options.mode === 'reference') return yield* refreshReference({ repo, directory: referenceDirectory })
    const [installation, entries, features, pluginFolders] = yield* Effect.all(
      [collectInstallation(repo), readEntries(repo), readFeatures(repo), (yield* FileSystem.FileSystem).readDirectory(path.join(repo, 'plugins'))],
      { concurrency: 'unbounded' },
    )
    const pluginIds = new Set([...pluginFolders, ...installation.catalog.enabled.map(plugin => plugin.id)])
    const { registry, catalog: catalogRegistry } = installation
    const catalog = Catalog.data({ registry, catalog: catalogRegistry })
    const reference = ReferencePages.all(registry)
    const stale = yield* staleFiles({ reference, directory: referenceDirectory })
    // The reference pages are generated, gitignored and rewritten from the registry here and in `check`: this run holds
    // the text, so a page the site links to is present even when the tree does not carry it, and a page the tree does
    // carry can only be a stale leftover of a rebuild.
    const generatedReference = new Map<string, string>(reference.map(([file, text]) => [`docs/reference/${file}`, text]))
    const ignored = yield* makeIgnoreCheck({ root: repo })
    const ignoredPages = yield* Effect.forEach(reference, ([file]) =>
      Effect.map(ignored({ path: `docs/reference/${file}`, directory: false }), isIgnored => (isIgnored ? [`docs/reference/${file}`] : [])),
    )
    const untracked = new Set<string>(ignoredPages.flat())
    // `check` diffs only what git carries: a gitignored page is rebuilt from source by every build, so it cannot be stale.
    const staleTracked = stale.filter(([file]) => !untracked.has(`docs/reference/${file}`))

    const schemas = ReferencePages.schemaFiles(registry)
    const served = new Map(schemas.map(([file]) => [`docs/reference/schemas/${file}`, `/reference/schemas/${file}`] as const))
    const mentioned = new Set(entries.flatMap(entry => [entry.readme, ...entry.screenshots, ...entry.recordings]))
    // A feature's test or check reference is metadata: it is named here, and nothing links to it.
    const proofReferences = new Set([...features.values()].flatMap(list => list.flatMap(feature => feature.proof.flatMap(proof => Media.proofFiles(proof)))))
    // Two passes: learn every repository path the pages, entries and feature declarations name (the projection reports a
    // missing artifact instead of dropping it), stat each once, then generate for real. A page's links, and only those,
    // are learned while generating, so the pass sees the pages, and the real pass sees every path the site serves.
    const pages = yield* sourcePages({ repo, reference })
    Starlight.generate({
      pages,
      served,
      kind: relative => {
        mentioned.add(relative)
        return 'file'
      },
    })
    for (const file of proofReferences) mentioned.add(file)
    const kinds = new Map<string, PathKind>()
    const ignoredPaths = new Set<string>()
    yield* Effect.forEach(
      [...mentioned],
      relative =>
        Effect.gen(function* () {
          // Resolve against the repository: a page link (`../../VISION.md`) reaches `path.resolve` as its own literal
          // `..` segments, and joining those onto the checkout would probe its parent directory.
          const target = path.resolve(repo, relative)
          if (target !== repo && !target.startsWith(`${repo}${path.sep}`)) return kinds.set(relative, undefined)
          // A page this run regenerates from the registry is present whether or not the tree carries it: only the build
          // writes it, and only for a reader.
          if (generatedReference.has(relative)) return kinds.set(relative, 'file')
          const info = yield* Effect.option(fs.stat(target))
          if (info._tag === 'None') return kinds.set(relative, undefined)
          const directory = info.value.type === 'Directory'
          if (yield* ignored({ path: path.relative(repo, target), directory })) {
            kinds.set(relative, undefined)
            ignoredPaths.add(relative)
            return
          }
          kinds.set(relative, directory ? 'directory' : 'file')
        }),
      { concurrency: 32, discard: true },
    )
    const generated = Starlight.generate({ pages, served, kind: relative => kinds.get(relative) })
    const stats = new Map<string, number>()
    for (const [relative, kind] of kinds) {
      if (kind !== 'file') continue
      const text = generatedReference.get(relative)
      stats.set(relative, text === undefined ? Number((yield* fs.stat(path.join(repo, relative))).size) : new TextEncoder().encode(text).length)
    }
    // A proof reference to a test or a check is metadata: it must exist, but it is never copied into the export.
    const known = new Set([...kinds.keys(), ...generated.media.map(([from]) => from)])
    const projection = Projection.of({
      catalog,
      entries,
      registry: pluginIds,
      features,
      exists: file => known.has(file),
      size: file => stats.get(file) ?? 0,
    })
    const findings = ProjectionProblems.all({ catalog, entries, registry: pluginIds, features, exists: file => known.has(file) })
    // The Discover page renders from the projection alone: a renderer that never reads docs sources still gets a gallery.
    const discover = yield* catalogPages({ repo, catalog, entries, projection })
    const rendered = [...pages, ...discover]
    const generatedPages = Starlight.generate({ pages: rendered, served, kind: relative => kinds.get(relative) })
    const catalogProblems = [
      ...Catalog.validate({ catalog, entries, exists: file => kinds.get(file) !== undefined }),
      ...findings.filter(finding => finding.kind === 'broken').map(finding => finding.message),
    ]
    // A feature naming another plugin's operation is legitimate: these stay advisory, as `features:check` decides them.
    for (const finding of findings) if (finding.kind === 'citation') yield* Console.warn(`catalog projection: ${finding.message}`)
    // Every `notre …` a Start, Guides or catalog page tells someone to run must be a command the registry publishes.
    const commandProblems = CommandMentions.validate({ pages: rendered, commands: installation.registry.commands })

    const linkProblems = generatedPages.missing.map(link =>
      ignoredPaths.has(link.target)
        ? `/${link.page} links to ${link.target}, which is gitignored (machine-local; cite it as code text or commit it)`
        : `/${link.page} links to ${link.target}, which does not exist (fix the link in its source)`,
    )
    if (catalogProblems.length > 0 || commandProblems.length > 0 || linkProblems.length > 0)
      return yield* new DocsFailed({
        message: [...catalogProblems, ...commandProblems, ...linkProblems].join('\n'),
        hint: 'Every built-in needs docs/catalog/<id>.md, every link a target and every `notre` command a row in the command table; fix the files named above, then rerun.',
      })

    if (options.mode === 'check') {
      if (staleTracked.length > 0)
        return yield* new DocsFailed({
          message: `stale: ${staleTracked.map(([file]) => `docs/reference/${file}`).join(', ')}`,
          hint: 'Run node --run docs:build to rewrite the page; the registry (operations, exposure, commands, settings or built-ins) changed since. A gitignored reference page is rebuilt by every build and is never diffed here.',
        })
      return yield* Console.log(
        `docs are current: ${reference.length} reference pages generated from the registry, ${catalog.plugins.length} catalog pages, ${generatedPages.pages.length} pages render`,
      )
    }

    // The manifests a test reads and `builder.astro` imports: the same bytes in a build and in mode `manifests`.
    const manifestFiles: ReadonlyArray<readonly [string, string]> = [
      ['builder-data.json', builderData(catalog, entries)],
      ['catalog.json', Catalog.json(catalog)],
      ['catalog-projection.json', `${JSON.stringify(projection, null, 2)}\n`],
    ]
    // A test needs the generated manifests a fresh build writes, not the site: mode `manifests` runs the same catalog
    // checks and page generation, writes the manifests under --out-dir and stops before the reference, the media and the
    // Astro build (2026-12-08: the two site builds were the whole 296 s of docs/test/catalog-projection.test.ts; the site
    // itself is built and served by docs/test/build-deterministic.system.test.ts and docs/test/site.system.test.ts).
    if (options.mode === 'manifests') {
      yield* writeTree({ root: path.join(out, 'src', 'generated'), files: manifestFiles })
      return yield* Console.log(
        `manifests written to ${path.relative(repo, path.join(out, 'src', 'generated'))}: ${catalog.plugins.length} catalog pages, ${projection.entries.length} projection entries, ${projection.media.length} artifacts`,
      )
    }

    yield* fs.makeDirectory(referenceDirectory, { recursive: true })
    yield* Effect.forEach(stale, ([file, text]) => fs.writeFileString(path.join(referenceDirectory, file), text), { discard: true })
    yield* writeTree({ root: path.join(out, 'src', 'content', 'docs'), files: generatedPages.pages })
    const media = yield* Effect.forEach(generatedPages.media, ([from, to]) => Effect.map(fs.readFile(path.join(repo, from)), bytes => [to, bytes] as const), {
      concurrency: 16,
    })
    yield* writeTree({ root: path.join(out, 'public', 'media'), files: media })
    yield* writeTree({ root: path.join(out, 'public', 'reference'), files: schemas.map(([file, text]) => [`schemas/${file}`, text] as const) })
    // The site tree keeps `src/generated/`: `builder.astro` imports that path at build time whatever the output directory,
    // and it is gitignored, so a test's build writes the same manifests a real build does and only `dist` moves.
    yield* writeTree({ root: path.join(site, 'src', 'generated'), files: manifestFiles })
    const inventory = yield* stagedDist({
      out,
      build: staging =>
        Effect.gen(function* () {
          yield* astroBuild({ site, out: staging })
          // The projection's inventory lands after the build, which owns public/: a consumer reads the JSON and fetches each
          // path it lists. Only paths the projection lists are copied, so a stray file cannot leak through the export.
          const inventory = yield* Effect.forEach(
            projection.media,
            entry => Effect.map(fs.readFile(path.join(repo, entry.path)), bytes => [`catalog-media/${entry.path}`, bytes] as const),
            { concurrency: 16 },
          )
          yield* Effect.forEach(
            inventory,
            ([file, bytes]) =>
              Effect.andThen(fs.makeDirectory(path.dirname(path.join(staging, file)), { recursive: true }), fs.writeFile(path.join(staging, file), bytes)),
            { concurrency: 16, discard: true },
          )

          return inventory
        }),
    })
    yield* Console.log(
      `built ${path.relative(repo, out)}/dist: ${generatedPages.pages.length} pages (${catalog.plugins.length} catalog pages, ${media.length} images); projection: ${projection.entries.length} entries, ${inventory.length} artifacts at /catalog-media/; docs/reference: ${stale.length === 0 ? 'unchanged' : `updated ${stale.map(([file]) => file).join(', ')}`}`,
    )
  }).pipe(Effect.catchTag('DocsFailed', error => Console.error(`${error.message}\n${error.hint}`).pipe(Effect.andThen(Effect.fail(error)))))

const program = Effect.gen(function* () {
  const args = (yield* (yield* Stdio.Stdio).args).filter(arg => arg !== '--')
  return yield* runDocs(args)
}).pipe(Effect.catchTag('CatalogInvalid', error => Console.error(`${error.message}\n${error.hint}`).pipe(Effect.andThen(Effect.fail(error)))))

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
