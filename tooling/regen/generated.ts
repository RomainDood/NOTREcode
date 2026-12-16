import { registryInputs } from '../gate-cache/inputs.ts'
import { aliasLevelsFile } from './alias-levels.ts'
import { researchIndexFile } from './research-index.ts'
import { kitSourcesFile, pageRoutesFile, pluginIslandsFile, themeDecorationsFile } from '../plugin-islands/generate.ts'
import { surfaceFiles } from '../plugin-surfaces/generate.ts'
import { pluginLoadersFile } from '../composition/loaders.ts'
import { contractLoadersFile } from '../plugin-contracts/generate.ts'
import {
  ciCircleciFile,
  cliExposedFile,
  docsReferenceFiles,
  marketplaceFile,
  pnpmLockFile,
  sdkOperationsFile,
} from '@notrecode/runtime-contracts/generated-paths'

/**
 * The generated files, as one list every tool reads. `regen` writes them from source, the land tool restores them from
 * main and CI proves them current with `regen --check`. A listed file is never merged by hand: a file holding conflict
 * markers is regenerated, the way pnpm rebuilds its lockfile.
 */

/** One generator: the files it owns, the command that rewrites them from source, and its cheap staleness check. */
export interface Generated {
  /** What `--only` accepts and what a log line names. */
  readonly name: string
  /** Repository-relative files this generator owns; the land tool restores exactly these from main. */
  readonly paths: ReadonlyArray<string>
  /**
   * The files its answer depends on, as repository-relative globs. `regen --check` skips a generator whose inputs and
   * generated files hash to the values of its last green run (see `tooling/gate-cache`): a glob here is what makes that
   * skip sound, so it is deliberately coarse — one matching too much only reruns, one matching too little is a wrong
   * verdict. `regen` adds the generator's own `paths`, so a hand-edited generated file always reruns it.
   */
  readonly inputs: ReadonlyArray<string>
  /**
   * argv that rewrites the files from source. `node` runs through the interpreter running `regen` (a PATH lookup can
   * stall under Nix shims); `{root}` is the tree being regenerated, a scratch directory for tests.
   */
  readonly regenerate: (root: string) => ReadonlyArray<string>
  /** argv that exits non-zero while a file is stale, when the generator has a cheap check. */
  readonly verify?: (root: string) => ReadonlyArray<string>
  /** Where the command runs: `root` for a tool reading its own tree (pnpm's lockfile), the checkout for this repo's scripts. */
  readonly cwd?: 'root' | 'checkout'
}

export const generated: ReadonlyArray<Generated> = [
  {
    name: 'pnpm-lock',
    paths: [pnpmLockFile],
    inputs: ['**/package.json', 'pnpm-workspace.yaml'],
    // pnpm ignores a lockfile it cannot parse and re-resolves it from the manifests: no marker parsing, no merge.
    regenerate: () => ['pnpm', 'install', '--lockfile-only', '--prefer-offline'],
    cwd: 'root',
  },
  {
    name: 'packages/sdk',
    paths: [sdkOperationsFile],
    inputs: registryInputs,
    regenerate: root => ['node', 'packages/sdk/src/bin/sdk-gen.ts', '--out', `${root}/${sdkOperationsFile}`],
    verify: root => ['node', 'packages/sdk/src/bin/sdk-gen.ts', '--out', `${root}/${sdkOperationsFile}`, '--check'],
  },
  {
    name: 'docs/reference',
    paths: docsReferenceFiles,
    inputs: [...registryInputs, 'apps/tui/src/**/*.ts', 'docs/src/**/*.ts'],
    regenerate: root => ['node', 'docs/src/main.ts', 'reference', '--reference-dir', `${root}/docs/reference`],
    verify: root => ['node', 'docs/src/main.ts', 'check', '--reference-dir', `${root}/docs/reference`],
  },
  {
    // The alias levels `notre` reads on every start: the declared commands and their letters, resolved once
    // (`apps/cli/src/command-aliases.ts` reads the table instead of walking the paths).
    name: 'cli-alias-levels',
    paths: [aliasLevelsFile],
    inputs: ['apps/cli/src/**/*.ts', 'plugins/*/package.json'],
    regenerate: root => ['node', 'tooling/regen/alias-levels.ts', root],
    verify: root => ['node', 'tooling/regen/alias-levels.ts', root, '--check'],
  },
  {
    name: 'plugin-islands',
    paths: [pluginIslandsFile, themeDecorationsFile, kitSourcesFile, pageRoutesFile],
    // The distribution decides which plugin packages the tables hold, so a build that ships a different set reruns this.
    inputs: ['plugins/*/package.json', 'packages/*/package.json', 'packages/runtime/distribution.json'],
    regenerate: root => ['node', 'tooling/plugin-islands/main.ts', root],
    verify: root => ['node', 'tooling/plugin-islands/main.ts', root, '--check'],
  },
  {
    name: 'plugin-surfaces',
    paths: surfaceFiles,
    // The distribution decides which plugin packages the tables hold, so a build that ships a different set reruns this.
    inputs: ['plugins/*/package.json', 'plugins/*/src/**/*.ts', 'packages/runtime/src/**/*.ts', 'packages/runtime/distribution.json'],
    regenerate: root => ['node', 'tooling/plugin-surfaces/main.ts', root],
    verify: root => ['node', 'tooling/plugin-surfaces/main.ts', root, '--check'],
  },
  {
    name: 'cli-exposed',
    paths: [cliExposedFile],
    inputs: registryInputs,
    regenerate: root => ['node', 'tooling/cli-exposed-snapshot/main.ts', root],
    verify: root => ['node', 'tooling/cli-exposed-snapshot/main.ts', root, '--check'],
  },
  {
    // The core's plugin loader table: which packages a built-in entry loads, answered by the distribution manifest.
    name: 'distribution-loaders',
    paths: [pluginLoadersFile],
    inputs: ['packages/runtime/src/**/*.ts', 'packages/runtime/distribution.json', 'plugins/*/package.json'],
    regenerate: root => ['node', 'tooling/composition/loaders.ts', root],
    verify: root => ['node', 'tooling/composition/loaders.ts', root, '--check'],
  },
  {
    // The contract table `notre ops` lists: one lazy row per plugin contract module, decided by the distribution manifest.
    name: 'plugin-contracts',
    paths: [contractLoadersFile],
    inputs: ['packages/runtime/distribution.json', 'apps/cli/package.json', 'plugins/*/package.json', 'plugins/*/src/**/*.ts'],
    regenerate: root => ['node', 'tooling/plugin-contracts/main.ts', root],
    verify: root => ['node', 'tooling/plugin-contracts/main.ts', root, '--check'],
  },
  {
    // The marketplace data `plugins.catalog` serves: pitch, use cases, features and screenshots per plugin, so a build
    // carries its own catalog (plans/work/marketplace-plan.md D1).
    name: 'marketplace',
    paths: [marketplaceFile],
    inputs: ['plugins/*/features.json', 'docs/catalog/*.md', 'docs/src/catalog.ts', 'docs/src/catalog-projection.ts', 'docs/src/marketplace-data.ts'],
    regenerate: root => ['node', 'docs/src/marketplace-data.ts', root],
    verify: root => ['node', 'docs/src/marketplace-data.ts', root, '--check'],
  },
  {
    // The research index: one row per note from its first heading and dated file name, so no helper edits a shared table.
    name: 'research-index',
    paths: [researchIndexFile],
    inputs: ['research/*.md'],
    regenerate: root => ['node', 'tooling/regen/research-index.ts', root],
    verify: root => ['node', 'tooling/regen/research-index.ts', root, '--check'],
  },
  {
    // The copy of `ci.yml` CircleCI validates and runs: literal `runs-on`, no GitHub-only job (tooling/ci-circleci).
    name: 'ci-circleci',
    paths: [ciCircleciFile],
    inputs: ['.github/workflows/ci.yml', '.github/actions/**'],
    regenerate: root => ['node', 'tooling/ci-circleci/main.ts', root],
    verify: root => ['node', 'tooling/ci-circleci/main.ts', root, '--check'],
  },
]

/** Every generated path, for a tool that restores them (the land script) or lints them. */
export { generatedPaths } from '@notrecode/runtime-contracts/generated-paths'

/**
 * One generator's whole cache input set: what it reads, and the files it owns. Its own outputs are part of the hash so a
 * hand-edited or conflicted generated file reruns its generator instead of being trusted as current.
 */
export const cacheInputsOf = (entry: Generated): ReadonlyArray<string> => [...entry.inputs, ...entry.paths, 'tooling/**/*.ts', 'package.json', 'pnpm-lock.yaml']

/**
 * A line that opens a conflict section: git's diff3 (`<<<<<<<`, `=======`, `>>>>>>>`) and jj's diff and snapshot styles
 * (`%%%%%%%`, `+++++++`, `-------`, `|||||||`). Seven markers, as both tools write them.
 */
const conflictMarker = /^(?:<{7,}|={7,}|>{7,}|\|{7,}|%{7,}|\+{7,}|-{7,})(?: |$)/mu

/** Whether a generated file holds conflict markers: its content is not a result, so it must be regenerated. */
export const isConflicted = (text: string) => conflictMarker.test(text)
