import { contractLoadersFile } from '@notrecode/runtime-contracts/generated-paths'
import { Effect, FileSystem, Path, Schema } from 'effect'

/**
 * The contract table `notre ops` lists, generated from the packages a build ships.
 *
 * `apps/cli/src/registry.ts` named 38 plugin contract modules in one hand-written list of static imports, so every `notre`
 * command paid for the whole table and a distribution could not change it. This generator writes the same table as data:
 * one lazy row per module, so listing an operation imports the module that holds it and a command that never lists one
 * imports nothing.
 *
 * Three things decide a row:
 *
 * 1. `packages/runtime/distribution.json` must ship the package: a build that leaves a plugin out cannot list its
 *    operations.
 * 2. `apps/cli/package.json` must declare it: a row is an import, and an import of a package the CLI does not depend on
 *    fails at run time with `ERR_MODULE_NOT_FOUND` (51 of the shipped packages are in that state until the CLI stops
 *    declaring its plugins one by one).
 * 3. The module must export the operations the row reads, as an array or one by one.
 *
 * Membership is the one thing this file still states by hand, and deliberately: `notre ops list` shows the operations a
 * person may call, and that set is a product decision, not a property of the manifest. The CLI's 379 ids are exactly the
 * ones `registry.ts` listed, plus the twelve account commands `notre --help` offers and `registry.ts` never reached; the 27
 * operations whose arrays it never listed (`artifacts.*`, `compute.adapter.*`, `web.*`) stay out until the owner answers
 * whether `notre ops` should offer them.
 */

/** The file this generator owns. `regen` writes it; nobody edits it. */
export { contractLoadersFile }

/** One module whose operations `notre ops` lists, in the order the kernel arranges them. */
export interface ContractModule {
  /** The plugin package the row imports, as `packages/runtime/distribution.json` names it. */
  readonly package: string
  /** The package subpath: `contracts`, or the module a plugin keeps its operations in (`context`, `modes`). */
  readonly subpath: string
  /** The array export the row reads: `operations` unless the plugin names its list something else. */
  readonly array?: string
  /** The exports a row wraps instead of an array: a module publishing its operations one by one. */
  readonly values?: ReadonlyArray<string>
}

/** The contract modules the CLI lists, in the order `apps/cli/src/registry.ts` used to register them. */
export const contractModules: ReadonlyArray<ContractModule> = [
  { package: '@notrecode/config', subpath: 'contracts' },
  { package: '@notrecode/threads', subpath: 'contracts' },
  { package: '@notrecode/spaces', subpath: 'contracts' },
  { package: '@notrecode/runs', subpath: 'contracts' },
  { package: '@notrecode/observability', subpath: 'usage', array: 'usageOperations' },
  { package: '@notrecode/observability', subpath: 'decisions', array: 'decisionsOperations' },
  { package: '@notrecode/activity', subpath: 'contracts', values: ['activityList'] },
  { package: '@notrecode/budgets', subpath: 'contracts' },
  { package: '@notrecode/models', subpath: 'contracts' },
  { package: '@notrecode/tools-core', subpath: 'contracts', array: 'toolOperations' },
  { package: '@notrecode/tools-core', subpath: 'contracts', array: 'approvalOperations' },
  // Opening any file on the machine (owner round 108): `notre ops run fs.open`, reachable from the owner's page too.
  { package: '@notrecode/tools-core', subpath: 'contracts', array: 'anyPathOperations' },
  { package: '@notrecode/instructions', subpath: 'contracts' },
  { package: '@notrecode/memory', subpath: 'contracts' },
  { package: '@notrecode/relay', subpath: 'contracts' },
  { package: '@notrecode/pairing', subpath: 'contracts' },
  { package: '@notrecode/assist', subpath: 'contracts' },
  { package: '@notrecode/workspace', subpath: 'contracts', array: 'workspaceOperations' },
  { package: '@notrecode/integration-queue', subpath: 'contracts' },
  { package: '@notrecode/inbox', subpath: 'contracts' },
  { package: '@notrecode/drafts', subpath: 'contracts' },
  { package: '@notrecode/drop', subpath: 'contracts' },
  { package: '@notrecode/mcp', subpath: 'contracts' },
  { package: '@notrecode/checkpoints', subpath: 'contracts', array: 'checkpointOperations' },
  { package: '@notrecode/processes', subpath: 'contracts', array: 'processOperations' },
  { package: '@notrecode/processes', subpath: 'contracts', array: 'supervisorOperations' },
  { package: '@notrecode/terminal', subpath: 'contracts', array: 'terminalOperations' },
  { package: '@notrecode/plugin-manager', subpath: 'contracts' },
  { package: '@notrecode/portals', subpath: 'contracts' },
  { package: '@notrecode/code-intel', subpath: 'contracts', array: 'codeIntelOperations' },
  { package: '@notrecode/agent-loop', subpath: 'contracts' },
  { package: '@notrecode/agents', subpath: 'contracts' },
  { package: '@notrecode/annotations', subpath: 'contracts' },
  { package: '@notrecode/comments', subpath: 'contracts' },
  { package: '@notrecode/agent-loop', subpath: 'context' },
  { package: '@notrecode/agent-loop', subpath: 'modes' },
  { package: '@notrecode/federation', subpath: 'contracts' },
  { package: '@notrecode/fleet', subpath: 'contracts' },
  { package: '@notrecode/compute', subpath: 'contracts', array: 'clientOperations' },
  { package: '@notrecode/compute-microvm', subpath: 'contracts' },
  { package: '@notrecode/watchtower', subpath: 'contracts', array: 'watchtowerOperations' },
  { package: '@notrecode/webmcp', subpath: 'contracts' },
  { package: '@notrecode/web-app', subpath: 'contracts', values: ['serversCheck', 'serversAdd', 'serversSuggest'] },
  { package: '@notrecode/sessions', subpath: 'contracts' },
  { package: '@notrecode/sessions', subpath: 'settings-contracts' },
  { package: '@notrecode/triggers', subpath: 'contracts' },
  { package: '@notrecode/delegation', subpath: 'contracts' },
  { package: '@notrecode/handoff', subpath: 'contracts' },
  { package: '@notrecode/reviews', subpath: 'contracts', array: 'reviewOperations' },
  { package: '@notrecode/reviews', subpath: 'contracts', array: 'envelopeOperations' },
  { package: '@notrecode/skills', subpath: 'contracts' },
  { package: '@notrecode/prompt-stash', subpath: 'contracts' },
  { package: '@notrecode/whiteboard', subpath: 'contracts', array: 'whiteboardOperations' },
  { package: '@notrecode/ui-kit', subpath: 'contracts', array: 'kitOperations' },
  // Recovering a warm Claude Code session's unposted answers (incident 2026-12-12-warm-unposted): `notre ops run` reaches them.
  { package: '@notrecode/agent-runtimes', subpath: 'warm-unposted', array: 'warmUnpostedOperations' },
  { package: '@notrecode/ai-accounts', subpath: 'provision-contracts', array: 'provisionOperations' },
  { package: '@notrecode/ai-accounts', subpath: 'panel-contracts', array: 'accountPanelOperations' },
  // The account commands `notre --help` offers and `plugins/ai-accounts/src/exposures.ts` exposes as tools, named one by one:
  // `accountsOperations` also holds the model-routing seam (`accounts.rank`, `accounts.select`, `accounts.markRefused`,
  // `accounts.observeRateLimits`), which has no command and no tool, so a row reading that array would list internals.
  {
    package: '@notrecode/ai-accounts',
    subpath: 'contracts',
    values: [
      'accountsList',
      'accountsAdd',
      'accountsLogin',
      'accountsStatus',
      'accountsQuota',
      'accountsEnable',
      'accountsDisable',
      'accountsRemove',
      'accountsRefresh',
      'accountsDetect',
      'accountsAdopt',
      'accountsDeclare',
    ],
  },
]

/** A row's operations: the array it reads, or the exports it wraps. */
const picked = (module: ContractModule) =>
  module.values === undefined ? `module.${module.array ?? 'operations'}` : `[${module.values.map(name => `module.${name}`).join(', ')}]`

/**
 * `.oxfmtrc.json`'s print width. The generated file is formatted like every other one, so a row wider than this is a row
 * oxfmt would reflow into a shape this generator does not write, and `regen --check` would call the file stale the moment
 * `fmt` ran. A wide row therefore names a helper this file declares: the same twelve names, one per line, and a row that
 * fits.
 */
const printWidth = 160

/** The helper a wide values row names: the package and subpath, camel-cased, so two rows never share one. */
const helperNameOf = (module: ContractModule): string =>
  `${module.package.replace('@notrecode/', '')}-${module.subpath}`.replace(/[^a-zA-Z0-9]+(.)/g, (_, letter: string) => letter.toUpperCase()).concat('Values')

/** The row as one line, when it fits. */
const inlineRowOf = (module: ContractModule): string =>
  `  { package: '${module.package}', operations: () => import('${module.package}/${module.subpath}').then(module => ${picked(module)}) },`

/** True when a values row is wider than `printWidth`, so a helper carries the names and `fmt` leaves the file alone. */
const wideRow = (module: ContractModule): boolean => module.values !== undefined && inlineRowOf(module).length > printWidth

/** The row's own line: the inline form when it fits, else the call the helper declaration above it answers. */
const rowOf = (module: ContractModule): string =>
  wideRow(module)
    ? `  { package: '${module.package}', operations: () => import('${module.package}/${module.subpath}').then(module => ${helperNameOf(module)}(module)) },`
    : inlineRowOf(module)

/** The declaration a wide values row names: the exports it reads, typed by the module it imports. */
const helperOf = (module: ContractModule): ReadonlyArray<string> => [
  `/** The \`${module.package}/${module.subpath}\` exports \`notre ops\` lists one by one, kept off the row that names them. */`,
  `const ${helperNameOf(module)} = (module: typeof import('${module.package}/${module.subpath}')): ReadonlyArray<AnyOperation> => [`,
  ...(module.values ?? []).map(name => `  module.${name},`),
  ']',
  '',
]

const header = '// Generated by node tooling/plugin-contracts/main.ts. Do not edit.\n'

/** The generated file's text: one lazy row per module, then the type that keeps a row honest. */
export const renderContractLoaders = (modules: ReadonlyArray<ContractModule>): string =>
  [
    header,
    "import type { AnyOperation } from '@notrecode/kernel/operation'",
    '',
    '/**',
    ' * One contract module `notre ops` lists, and the import that reads it. The import is the row: V8 compiles a chunk only',
    ' * when a registry command asks for it, so `notre threads list` never reads a plugin contract module it has no use for.',
    ' */',
    'export interface ContractRow {',
    '  /** The plugin package the row reads: one `packages/runtime/distribution.json` ships and `apps/cli` declares. */',
    '  readonly package: string',
    '  /** The operations of that module, imported on first use. */',
    '  readonly operations: () => Promise<ReadonlyArray<AnyOperation>>',
    '}',
    '',
    ...modules.filter(wideRow).flatMap(helperOf),
    "/** Every contract module `notre ops` lists; the runtime's own operations are added beside these (`contracts.ts`). */",
    'export const contractRows: ReadonlyArray<ContractRow> = [',
    ...modules.map(rowOf),
    ']',
    '',
  ].join('\n')

const Distribution = Schema.Struct({ packages: Schema.Array(Schema.String) })
const Manifest = Schema.Struct({
  name: Schema.String,
  exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json)])),
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

/** An export subpath's target source file, or nothing when the manifest does not state one. */
const targetOf = (manifest: typeof Manifest.Type, subpath: string): string | undefined => {
  if (manifest.exports === undefined || typeof manifest.exports === 'string') return undefined
  const target = manifest.exports[`./${subpath}`]
  return typeof target === 'string' ? target : undefined
}

/** A row the tree cannot carry: the generator refuses to write a table whose import would fail or read nothing. */
class ContractRowRejected extends Schema.TaggedError<ContractRowRejected>()('ContractRowRejected', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Refuses the rows the tree at `root` cannot carry: a package `packages/runtime/distribution.json` does not ship, one
 * `apps/cli` does not declare, a subpath the package does not export, or an export the module does not have.
 */
export const validateContractModules = Effect.fn('plugin contracts validate')(function* (root: string, modules: ReadonlyArray<ContractModule>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const distribution = yield* fs
    .readFileString(path.join(root, 'packages/runtime/distribution.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Distribution))))
  const shipped = new Set(distribution.packages)
  const cli = yield* fs
    .readFileString(path.join(root, 'apps/cli/package.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))))
  const declared = new Set(Object.keys(cli.dependencies ?? {}))
  const plugins = path.join(root, 'plugins')
  const directories = yield* fs.readDirectory(plugins)
  const manifests = yield* Effect.forEach(directories, directory =>
    Effect.gen(function* () {
      const file = path.join(plugins, directory, 'package.json')
      if (!(yield* fs.exists(file))) return undefined

      return { directory, manifest: yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest)))) }
    }),
  )
  const byName = new Map(manifests.filter(entry => entry !== undefined).map(entry => [entry.manifest.name, entry]))
  for (const module of modules) {
    if (!shipped.has(module.package))
      return yield* new ContractRowRejected({
        message: `tooling/plugin-contracts lists ${module.package}, which packages/runtime/distribution.json does not ship`,
        hint: `Add ${module.package} to the manifest's \`packages\`, or drop its row from tooling/plugin-contracts/generate.ts.`,
      })
    if (!declared.has(module.package))
      return yield* new ContractRowRejected({
        message: `tooling/plugin-contracts lists ${module.package}, which apps/cli/package.json does not declare`,
        hint: 'Declare the dependency in apps/cli/package.json, or drop the row from tooling/plugin-contracts/generate.ts.',
      })
    const plugin = byName.get(module.package)
    if (plugin === undefined)
      return yield* new ContractRowRejected({
        message: `tooling/plugin-contracts lists ${module.package}, which no plugins/* manifest names`,
        hint: 'A contract row reads a plugin package: name a package under plugins/, or drop the row.',
      })
    const target = targetOf(plugin.manifest, module.subpath)
    if (target === undefined)
      return yield* new ContractRowRejected({
        message: `${module.package} does not export ./${module.subpath}, which a contract row reads`,
        hint: `Export ./${module.subpath} from ${module.package}'s package.json, or drop the row.`,
      })
    const source = yield* fs.readFileString(path.join(plugins, plugin.directory, target))
    for (const name of module.values ?? [module.array ?? 'operations'])
      if (!source.includes(`export const ${name} `))
        return yield* new ContractRowRejected({
          message: `${module.package}/${module.subpath} does not export \`${name}\`, which a contract row reads`,
          hint: `Export \`${name}\` from ${target}, or name the export the row reads in tooling/plugin-contracts/generate.ts.`,
        })
  }
})

/** The generated file's text for the tree at `root`, or a failure naming the row that cannot be written. */
export const contractLoadersOf = (root: string) => Effect.map(validateContractModules(root, contractModules), () => renderContractLoaders(contractModules))
