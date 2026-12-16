import { contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Context, Effect, FileSystem, Layer, Path } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { cloneOperations } from './clone-contracts.ts'
import { cloneContributions } from './clone.ts'
import { workspaceOperations } from './contracts.ts'
import { vcsOperations } from './vcs-contracts.ts'
import { makeGit } from './git.ts'
import { gitGuardContributions } from './git-guard.ts'
import { localMainGuardContributions } from './local-main-guard.ts'
import { landingContributions } from './landing.ts'
import { messageAnchorContributions } from './message-anchor.ts'
import { makeJj } from './jj.ts'
import { jjWorkspaceLeftovers } from './jj-leftovers.ts'
import { WorkspaceLeftovers } from './leftover-actions.ts'
import { entries as catalogRows } from './exposures.ts'
import { workspaceLeftovers } from './leftovers.ts'
import { shellTrailerContributions } from './shell-trailers.ts'
import { makeRecipeStore, makeStore, migrationLedger, migrations } from './store.ts'
import { startContributions } from './start.ts'
import {
  changesCard,
  landCommand,
  missingWorkspaceNotice,
  pullRequestPanel,
  revisionChip,
  revisionCodeChip,
  threadPrChip,
  turnLand,
  vcsHistoryPanel,
  workspaceChip,
  workspacesPanel,
} from './ui-metadata.ts'

/**
 * What this plugin adds to `ui.contributions`: everything when no slot is asked, else its items in that slot (the header
 * Land, the newest turn's Land, the timeline's revision chips).
 */
const slotEntries = (input: { readonly entries: ReadonlyArray<unknown>; readonly slot: string | undefined }): ReadonlyArray<unknown> => {
  if (input.slot === undefined)
    return [
      ...input.entries,
      pullRequestPanel,
      vcsHistoryPanel,
      workspacesPanel,
      workspaceChip,
      turnLand,
      revisionChip,
      revisionCodeChip,
      landCommand,
      changesCard,
      threadPrChip,
      missingWorkspaceNotice,
    ]
  return [
    ...input.entries,
    ...[workspaceChip, turnLand, revisionChip, revisionCodeChip, threadPrChip, missingWorkspaceNotice].filter(item => item.slot === input.slot),
  ]
}
import { vcsHistoryContributions } from './vcs-history.ts'
import { type AutoWorkspace, workspaceContributions } from './workspaces.ts'

export interface WorkspaceOptions {
  /** Revision a new workspace branches from unless `workspaces.create` names one. Default `main`. */
  readonly base?: string
  /**
   * Provision a workspace when `threads.create` creates the thread, instead of waiting for `workspaces.create`.
   * Off by default: an installation that wants per-thread isolation passes the project root here.
   */
  readonly autoWorkspace?: AutoWorkspace | undefined
  /** Parent directory for `thread-<id>` workspace folders. Default `<project>/../<project name>-threads`. */
  readonly workspacesDirectory?: string
  /**
   * Parent directory for each generation's shell trailer configs, for example under the installation home, so a process
   * that dies without running its finalizers leaves them where its owner's cleanup removes them. Default the host's
   * temporary directory.
   */
  readonly trailerDirectory?: string
  /**
   * Extra environment for the `jj` and `git` child processes, for example `JJ_USER` / `JJ_EMAIL` or `GIT_AUTHOR_NAME`.
   * Merged over the host's.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** The `git` executable and its environment/timeout; defaults to `git` on `PATH` with the `environment` above. */
  readonly git?: {
    readonly command?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs?: number
  }
  /**
   * The VCS graph (`vcs.*`) reads a jj repository through jj. False reads a colocated checkout through git, as a plain
   * git repository is read. Default true; a machine without `jj` reads every repository through git either way.
   */
  readonly vcsJj?: boolean | undefined
  /** The `jj` executable; `jj` on `PATH` by default. */
  readonly command?: string
  /** A `jj` command still running after this long is killed. Default 60 s. */
  readonly timeoutMs?: number
  /**
   * A recipe setup command still running after this long is killed with its process group. Default 10 min: installing
   * dependencies in a fresh workspace is the slow case, and a shorter default would abandon a working setup.
   */
  readonly setupTimeoutMs?: number
  /** A `projects.clone` still running after this long is killed and its folder removed. Default 30 min: a large repository on a slow link. */
  readonly cloneTimeoutMs?: number
  /**
   * `thread.pullRequest.open` and `thread.pullRequest.list`. Absent keeps publishing off: the operations refuse with the
   * one config command that turns them on. `secret` is a `secret:ALIAS` reference resolved server-side, never a token.
   */
  readonly pullRequests?:
    | {
        readonly secret: string
        /** Default `https://api.github.com`; tests replay a recorded fixture through their own transport. */
        readonly apiBase?: string | undefined
        /** The transport; the fetch client by default. */
        readonly http?: HttpClient.HttpClient | undefined
      }
    | undefined
}

/** What a clone runs with: the plugin's own `jj` and `git` executables and environment. */
const cloneDependencies = (input: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly options: Pick<WorkspaceOptions, 'command' | 'environment' | 'git' | 'cloneTimeoutMs'>
}) => ({
  spawner: input.spawner,
  fs: input.fs,
  path: input.path,
  jjCommand: input.options.command ?? 'jj',
  gitCommand: input.options.git?.command ?? 'git',
  environment: Object.assign({}, input.options.environment, input.options.git?.environment),
  timeoutMs: input.options.cloneTimeoutMs ?? 30 * 60_000,
})

/**
 * One workspace per thread (a jj workspace, or a git worktree for a plain git repository), beside the project, with
 * integrate and remove as operations and a `workspace.root`
 * implementation that scopes the file and shell tools to the calling thread's workspace. A project's
 * `.notrecode/workspace.json` recipe provisions each new workspace: untracked files copied from the project, setup
 * commands, and a per-workspace port offset exported as `NOTRECODE_PORT_<NAME>`.
 *
 * Setup needs the `SqlClient` the entry point provides (the workspace records), plus `FileSystem`, `Path` and
 * `ChildProcessSpawner` (all in `NodeServices.layer`). It contributes to `workspace.root`, which `@notrecode/tools-core`
 * defines, so load both in the same kernel.
 */
export const workspacePlugin = (options: WorkspaceOptions = {}) =>
  definePlugin({
    id: 'workspace',
    version: '0.1.0',
    operations: workspaceOperations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* migrate({ plugin: migrationLedger, migrations })
      const jj = yield* makeJj({
        command: options.command ?? 'jj',
        environment: options.environment ?? {},
        timeoutMs: options.timeoutMs ?? 60_000,
      })
      const git = yield* makeGit({
        command: options.git?.command ?? 'git',
        environment: Object.assign({}, options.environment, options.git?.environment),
        timeoutMs: options.git?.timeoutMs ?? options.timeoutMs ?? 60_000,
      })
      const store = makeStore(sql)
      // The jj config files that tag a commit made in an agent's own shell: one directory per generation, removed with it,
      // and never inside a workspace, where a commit would snapshot it. A machine that cannot make one keeps every other
      // workspace operation: only the trailer is off.
      const trailerParent = options.trailerDirectory
      const trailerConfigs = yield* Effect.acquireRelease(
        (trailerParent === undefined
          ? fs.makeTempDirectory({ prefix: 'notrecode-shell-trailers-' })
          : fs
              .makeDirectory(trailerParent, { recursive: true })
              .pipe(Effect.andThen(fs.makeTempDirectory({ directory: trailerParent, prefix: 'shell-trailers-' })))
        ).pipe(Effect.orElseSucceed(() => undefined)),
        directory => (directory === undefined ? Effect.void : fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore)),
      )
      const pullRequests =
        options.pullRequests === undefined
          ? undefined
          : {
              secret: options.pullRequests.secret,
              apiBase: options.pullRequests.apiBase,
              http: options.pullRequests.http ?? Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient),
            }

      return [
        // The harness catalog's workspace, vcs and project rows, next to the plugin that owns them (composition wave 6c):
        // `defaults: true` keeps their `harnessDefault` mark, so `mcp.defaultExposures: false` still drops them.
        whenLoaded(exposeTools({ name: 'workspace-catalog', defaults: true, entries: catalogRows })),
        ...workspaceContributions({
          store,
          recipes: makeRecipeStore(sql),
          jj,
          git,
          spawner,
          fs,
          path,
          base: options.base ?? 'main',
          workspacesDirectory: options.workspacesDirectory,
          autoWorkspace: options.autoWorkspace,
          setupTimeoutMs: options.setupTimeoutMs ?? 10 * 60_000,
          pullRequests,
        }),
        // The landing board: every project's workspaces, what each needs to land, and a project's Land all.
        ...landingContributions({ store, jj, git, fs }),
        // A project from a remote: the picker's Clone a repository….
        ...cloneContributions(cloneDependencies({ spawner, fs, path, options })),
        // Where a new thread works: the start bar's options, the remembered choice per project, a thread with its workspace.
        ...startContributions({ sql, jj, git, fs, path, base: options.base ?? 'main' }),
        // A command an agent runs itself gets the environment that makes jj stamp its own commit trailer.
        ...shellTrailerContributions({ store, jj, fs, path, directory: trailerConfigs }),
        // A destructive git command in a colocated checkout is refused before it runs: jj could not undo it.
        ...gitGuardContributions({ fs, path }),
        // Agents land through the queue: a shell command that moves or publishes local main is refused before it runs.
        ...localMainGuardContributions(),
        // An agent's message carries the revision it was written against, so a file it names opens as it read then.
        ...messageAnchorContributions.map(whenLoaded),
        // Its leftover kinds: contributed only when the leftovers plugin is in the generation too.
        ...workspaceLeftovers,
        ...jjWorkspaceLeftovers({ jj, fs, path }),
        ...WorkspaceLeftovers.detail({ jj, fs, path }),
        ...WorkspaceLeftovers.land({ jj }),
        ...WorkspaceLeftovers.abandon({ jj }),
        // The VCS graph: one repository's history and its writes, through git, or jj when the repository is jj's.
        ...vcsHistoryContributions({ jj, git, fs, path, jjBackend: options.vcsJj ?? true }),
        // Its panel: selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout plugin
        // keeps this entry and workspace never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-pull-request',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) => Effect.succeed(slotEntries({ entries, slot: input.slot })),
          }),
        }),
      ]
    }),
  })

/** The VCS graph's own entries: its panel and the timeline's revision chips, every one when no slot is asked. */
const vcsSlotEntries = (input: { readonly entries: ReadonlyArray<unknown>; readonly slot: string | undefined }): ReadonlyArray<unknown> => {
  if (input.slot === undefined) return [...input.entries, vcsHistoryPanel, revisionChip, revisionCodeChip]
  return [...input.entries, ...[revisionChip, revisionCodeChip].filter(item => item.slot === input.slot)]
}

/**
 * The VCS graph alone (`vcs.*` and its panel), for a kernel that needs no thread workspace records (no `SqlClient`):
 * each thread's graph reads the repository of the folder the thread was started in. Same plugin id as the full plugin.
 */
export const vcsGraphPlugin = (options: Pick<WorkspaceOptions, 'command' | 'environment' | 'git' | 'timeoutMs' | 'vcsJj' | 'cloneTimeoutMs'> = {}) =>
  definePlugin({
    id: 'workspace',
    version: '0.1.0',
    operations: [...vcsOperations, ...cloneOperations],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const jj = yield* makeJj({ command: options.command ?? 'jj', environment: options.environment ?? {}, timeoutMs: options.timeoutMs ?? 60_000 })
      const git = yield* makeGit({
        command: options.git?.command ?? 'git',
        environment: Object.assign({}, options.environment, options.git?.environment),
        timeoutMs: options.git?.timeoutMs ?? options.timeoutMs ?? 60_000,
      })
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      return [
        // The harness catalog's workspace, vcs and project rows, next to the plugin that owns them (composition wave 6c):
        // `defaults: true` keeps their `harnessDefault` mark, so `mcp.defaultExposures: false` still drops them.
        whenLoaded(exposeTools({ name: 'workspace-catalog', defaults: true, entries: catalogRows })),
        ...vcsHistoryContributions({ jj, git, fs, path, jjBackend: options.vcsJj ?? true }),
        ...cloneContributions(cloneDependencies({ spawner, fs, path, options })),
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-vcs-graph',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(vcsSlotEntries({ entries, slot: input.slot })),
          }),
        }),
      ]
    }),
  })
