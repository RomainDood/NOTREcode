/**
 * The repository's generated and derived paths, as one shared predicate: what `regen` owns plus the evidence it does not
 * write (recorded transcripts, captures, screenshots, budget files the lander measures). The lander restores them from
 * main, the conflict resolver takes main's copy, and a landed-copy check ignores changes on them.
 */

export const pnpmLockFile = 'pnpm-lock.yaml'
export const sdkOperationsFile = 'packages/sdk/src/generated/operations.ts'
export const docsReferenceFiles = ['docs/reference/commands.md', 'docs/reference/config.md', 'docs/reference/operations.md'] as const
export const aliasLevelsFile = 'apps/cli/src/command-aliases.gen.ts'
export const pluginIslandsFile = 'apps/web/src/web/plugin-islands.gen.ts'
export const themeDecorationsFile = 'apps/web/src/web/theme-decorations.gen.ts'
export const kitSourcesFile = 'plugins/ui-kit/src/kit-sources.gen.ts'
export const pageRoutesFile = 'apps/web/src/web/page-routes.gen.ts'
export const pluginIslandFiles = [pluginIslandsFile, themeDecorationsFile, kitSourcesFile, pageRoutesFile] as const
export const surfaceFiles = [
  'apps/cli/src/contributed.gen.ts',
  'apps/cli/src/contributed-syntax.gen.ts',
  'apps/cli/src/contributed-loaders.gen.ts',
  'apps/cli/src/contributed-entries.gen.ts',
  'apps/tui/src/app/screens.gen.ts',
  'apps/cli/src/replaces.gen.ts',
  'apps/cli/src/contributed-help.gen.ts',
  'packages/runtime/src/http-mounts.gen.ts',
] as const
export const cliExposedFile = 'apps/cli/src/exposed/builtin-operations.gen.ts'
export const pluginLoadersFile = 'packages/runtime/src/plugin-loaders.gen.ts'
export const contractLoadersFile = 'apps/cli/src/contract-loaders.gen.ts'
export const marketplaceFile = 'plugins/plugin-manager/src/marketplace.gen.json'
export const researchIndexFile = 'research/README.md'
export const ciCircleciFile = '.circleci/github-actions-ci.yml'

/** Every path `regen` owns, in generator order (the order land restores them). */
export const generatedPaths: ReadonlyArray<string> = [
  pnpmLockFile,
  sdkOperationsFile,
  ...docsReferenceFiles,
  aliasLevelsFile,
  ...pluginIslandFiles,
  ...surfaceFiles,
  cliExposedFile,
  pluginLoadersFile,
  contractLoadersFile,
  marketplaceFile,
  researchIndexFile,
  ciCircleciFile,
]

/** Evidence written by separate commands, not by `regen`. */
const recordedPaths = ['docs/start/quick-start.transcript.txt', 'apps/cli/artifacts/render-parity', 'apps/tui/test/__screens__']

/** The four size-budget files `land` measures and rewrites. */
const sizeBudgetFiles: ReadonlyArray<string> = [
  'apps/web/src/bundle-size.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'plugins/docklayout/test/bundle-size.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
]

const captureStampsDir = 'apps/web/artifacts/capture-stamps'
const captureStampsFile = 'apps/web/artifacts/capture-stamps.json'
const generatedPatterns = [/(^|\/)generated\//, /\.gen\.[^/]+$/]

const within = (file: string, root: string) => file === root || file.startsWith(`${root}/`)

/** Only these exact files can change as a result of `regen`. */
export const isRegeneratedPath = (file: string): boolean => generatedPaths.includes(file)

/** What a generator other than `regen` writes: a `.gen.*` output or a `generated/` folder. */
export const isGeneratedOutputPath = (file: string): boolean => isRegeneratedPath(file) || generatedPatterns.some(pattern => pattern.test(file))

/** A picture, capture stamp or snapshot main retakes after a push. */
export const isCapturePath = (file: string): boolean => /\.(?:png|webp|snap)$/iu.test(file) || file.startsWith(`${captureStampsDir}/`)

/** Evidence, captures and size budgets: paths a landed copy may fold without changing the candidate's source change. */
const isDerivedPath = (file: string): boolean =>
  recordedPaths.some(root => within(file, root)) || sizeBudgetFiles.includes(file) || isCapturePath(file) || file === captureStampsFile

/** Every generated or derived path: the lander restores it, and a landed-copy check ignores its changes. */
export const isGeneratedPath = (file: string): boolean => isGeneratedOutputPath(file) || isDerivedPath(file)
