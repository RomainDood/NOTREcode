import { Console, Duration, Effect, FileSystem, Path, Schema, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GeneratedPaths } from '@notrecode/runtime-contracts/generated-paths'

/**
 * Every jj write the land pipeline makes goes through `write`: it fails on a non-zero exit, on an error line on stderr,
 * or when its postcondition (a read-only query) does not hold — so a silent `jj describe` under a busy git
 * `index.lock`, or a rebase that did not move the stack, refuses the land instead of reporting success.
 */

/** Exit codes per failure class: the lead triages a land from its code alone. */
export const exitCodes = {
  noTip: 1,
  conflicts: 2,
  badDescription: 3,
  rebase: 4,
  push: 5,
  gates: 6,
  jj: 7,
  usage: 8,
} as const

export const trunk = 'main@origin'
export const trunkBookmark = 'main'

export interface Context {
  /** The land workspace's directory: every jj command runs here, never with `-R` at another workspace. */
  readonly cwd: string
  /**
   * The repository every jj and git call acts on, passed as `jj -R <root>` and as the working directory. The land tool
   * always sets it; a test that leaves it out falls back to `cwd`, which is why the suite pins it too.
   */
  readonly root?: string | undefined
  /** Extra environment for every spawned command (tests pin `JJ_CONFIG`). */
  readonly env?: Record<string, string | undefined> | undefined
  /** Attempts after a busy git `index.lock`, and the delay between them; tests pass `0` and `Duration.zero`. */
  readonly retries?: number | undefined
  readonly retryDelay?: Duration.Input | undefined
}

class JjCommandFailed extends Schema.TaggedError<JjCommandFailed>()('JjCommandFailed', {
  message: Schema.String,
  hint: Schema.String,
  command: Schema.String,
  code: Schema.Int,
  stderr: Schema.String,
}) {}

class JjWriteNotVerified extends Schema.TaggedError<JjWriteNotVerified>()('JjWriteNotVerified', {
  message: Schema.String,
  hint: Schema.String,
  observed: Schema.String,
}) {}

/** A step the land refuses to continue: `code` is the process exit code, `detail` what a human needs to see. */
export class StepRefused extends Schema.TaggedError<StepRefused>()('StepRefused', {
  step: Schema.String,
  code: Schema.Int,
  message: Schema.String,
  hint: Schema.String,
  detail: Schema.optional(Schema.String),
}) {}

/** A busy git index: transient, so `write` retries it before failing loudly. */
class GitIndexLocked extends Schema.TaggedError<GitIndexLocked>()('GitIndexLocked', {
  command: Schema.String,
  stderr: Schema.String,
}) {}

export interface Commit {
  readonly changeId: string
  readonly commitId: string
  readonly description: string
}

const globalArgs = ['--no-pager', '--color', 'never']
const fieldSeparator = '\u001f'
const commitTemplate = `change_id.shortest(12) ++ "${fieldSeparator}" ++ commit_id ++ "${fieldSeparator}" ++ description.first_line() ++ "\\n"`

/** A git `index.lock` held by another process: jj cannot snapshot, and the old shell script swallowed this. */
const gitIndexLock = /index\.lock|Could not acquire lock/i
/** A write that exited 0 but reported a problem: never trust it. */
const failedStderr = /^Error:|Concurrent modification|stale operation|index\.lock/im
const conventionalTitle = /^[a-z][a-z0-9-]*(?:\([^)]+\))?!?: \S/u

const commandLine = (args: ReadonlyArray<string>) => `jj ${args.join(' ')}`

/** One spawned command: the binary, its arguments, and where it runs. */
interface SpawnInput {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Record<string, string | undefined> | undefined
}

/** One span per spawned process, so a trace names the unit a hung land waited on. */
const spawnProcess = Effect.fn('process spawn')(function* (input: SpawnInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
  const [code, stdout, stderr] = yield* Effect.all(
    [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
    { concurrency: 'unbounded' },
  )

  return { code: Number(code), stdout, stderr }
}, Effect.scoped)

/** A spawn whose platform failure names the binary and how to get it: no start is ever a silent defect. */
const spawn = (input: SpawnInput) =>
  spawnProcess(input).pipe(
    Effect.catchTag('PlatformError', error =>
      Effect.fail(
        new JjCommandFailed({
          message: `Could not start \`${input.command}\`: ${error.message}`,
          hint: `Check that \`${input.command}\` is on PATH.`,
          command: `${input.command} ${input.args.join(' ')}`,
          code: 0,
          stderr: '',
        }),
      ),
    ),
  )

/** The repository this context acts on: never the process's working directory, never a parent repository. */
const repositoryOf = (context: Context) => context.root ?? context.cwd

/**
 * Every jj call carries `-R <repository>`: a leaked `cwd` (a test run from inside a real workspace, a shell in another
 * checkout) then cannot make jj snapshot, restore or rewrite a repository this context was not given.
 */
const jjRun = Effect.fn('jj run')(function* (context: Context, args: ReadonlyArray<string>) {
  return yield* spawn({
    command: 'jj',
    args: [...globalArgs, '-R', repositoryOf(context), ...args],
    cwd: repositoryOf(context),
    env: context.env,
  })
})

const jjOutput = (context: Context, args: ReadonlyArray<string>, options?: { readonly snapshot?: boolean }) =>
  Effect.flatMap(jjRun(context, options?.snapshot === true ? args : ['--ignore-working-copy', ...args]), result =>
    result.code === 0 && !(options?.snapshot === true && failedStderr.test(result.stderr))
      ? Effect.succeed(result.stdout)
      : Effect.fail(
          new JjCommandFailed({
            message: `\`${commandLine(args)}\` exited ${result.code}: ${(result.stderr || result.stdout).trim()}`,
            hint: `Run \`${commandLine(args)}\` in ${repositoryOf(context)} to see the full error.`,
            command: commandLine(args),
            code: result.code,
            stderr: result.stderr,
          }),
        ),
  )

const read = (context: Context, args: ReadonlyArray<string>, options?: { readonly snapshot?: boolean }) => jjOutput(context, args, options)

/** One write: the command, its postcondition, and the retries a transient git lock earns. */
interface WriteStep {
  readonly context: Context
  readonly step: string
  readonly args: ReadonlyArray<string>
  readonly verify: Effect.Effect<void, JjWriteNotVerified | JjCommandFailed, ChildProcessSpawner.ChildProcessSpawner>
}

/** One attempt of a jj write, under a span: a failure the land triages (`index.lock`, a reported error) is classified here. */
const runAttempt = Effect.fn('jj attempt')(function* (context: Context, args: ReadonlyArray<string>, step: string) {
  const result = yield* jjRun(context, args)
  const label = commandLine(args)
  if (result.code !== 0) {
    if (gitIndexLock.test(result.stderr)) return yield* new GitIndexLocked({ command: label, stderr: result.stderr })
    return yield* new JjCommandFailed({
      message: `\`${label}\` exited ${result.code}: ${(result.stderr || result.stdout).trim()}`,
      hint: `Run \`${label}\` in ${repositoryOf(context)} to see the full error.`,
      command: label,
      code: result.code,
      stderr: result.stderr,
    })
  }
  if (failedStderr.test(result.stderr)) {
    return yield* new JjCommandFailed({
      message: `${step}: \`${label}\` exited 0 but reported a failure on stderr: ${result.stderr.trim()}`,
      hint: `Treat it as failed: run \`${label}\` in ${repositoryOf(context)} and read its output before landing again.`,
      command: label,
      code: 0,
      stderr: result.stderr,
    })
  }

  return result
})

/** One jj write: its retries, and the postcondition that says it happened, under a span named for the write step. */
const write = Effect.fn('jj write')(function* (input: WriteStep) {
  const retries = input.context.retries ?? 3
  const retryDelay = input.context.retryDelay ?? '200 millis'
  const result = yield* runAttempt(input.context, input.args, input.step).pipe(
    Effect.retry({
      schedule: Schedule.recurs(retries).pipe(Schedule.addDelay(() => Effect.succeed(retryDelay))),
      while: error => error._tag === 'GitIndexLocked',
    }),
    Effect.catchTag('GitIndexLocked', locked =>
      Effect.fail(
        new JjCommandFailed({
          message: `${input.step}: \`${locked.command}\` failed ${retries + 1} time(s) on a busy git index.lock: ${locked.stderr.trim()}`,
          hint: 'Another process holds the repository index. Wait for it, or delete the stale index.lock under .git if no git process is running, then land again.',
          command: locked.command,
          code: 0,
          stderr: locked.stderr,
        }),
      ),
    ),
  )
  yield* input.verify.pipe(
    Effect.catchTag('JjWriteNotVerified', error =>
      Effect.fail(
        new JjWriteNotVerified({
          message: `${input.step}: ${error.message} (\`${commandLine(input.args)}\`${result.stderr.trim() === '' ? '' : `: ${result.stderr.trim()}`})`,
          hint: error.hint,
          observed: error.observed,
        }),
      ),
    ),
  )

  return result
})

const parseCommits = (output: string): ReadonlyArray<Commit> =>
  output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => {
      const [changeId = '', commitId = '', description = ''] = line.split(fieldSeparator)
      return { changeId, commitId, description }
    })

/** Every commit a revset resolves to, newest first unless the revset orders otherwise. */
const commits = (context: Context, revset: string) => Effect.map(read(context, ['log', '--no-graph', '-r', revset, '-T', commitTemplate]), parseCommits)

const oneCommit = (context: Context, revset: string) => Effect.map(commits(context, revset), found => found[0])

const commitIdOf = (context: Context, revset: string) => Effect.map(oneCommit(context, revset), commit => commit?.commitId ?? '')

const changeIdOf = (context: Context, revset: string) => Effect.map(oneCommit(context, revset), commit => commit?.changeId ?? '')

const gitRemoteMain = (context: Context, remote: string) =>
  Effect.flatMap(spawn({ command: 'git', args: ['ls-remote', remote, `refs/heads/${trunkBookmark}`], cwd: repositoryOf(context), env: context.env }), result =>
    result.code === 0
      ? Effect.succeed(result.stdout.trim().split('\t')[0] ?? '')
      : Effect.fail(
          new JjCommandFailed({
            message: `\`git ls-remote ${remote} refs/heads/${trunkBookmark}\` exited ${result.code}: ${result.stderr.trim()}`,
            hint: `Check the remote: \`git remote get-url ${remote}\` in ${repositoryOf(context)}.`,
            command: `git ls-remote ${remote} refs/heads/${trunkBookmark}`,
            code: result.code,
            stderr: result.stderr,
          }),
        ),
  )

/** The commit `main@origin` names right now, read from jj's own store. */
const mainAtOrigin = (context: Context) => commitIdOf(context, trunk)

const fetchMain = (context: Context) =>
  write({
    context,
    step: 'fetch main@origin',
    args: ['git', 'fetch'],
    verify: Effect.gen(function* () {
      const fetched = yield* mainAtOrigin(context)
      const remote = yield* gitRemoteMain(context, 'origin')
      if (fetched !== remote) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj git fetch\`, main@origin is ${fetched || 'absent'} but origin/main is ${remote || 'absent'}`,
          hint: 'The fetch did not bring the remote bookmark: check `jj git remote list` and the remote URL, then fetch again.',
          observed: `main@origin=${fetched} ls-remote=${remote}`,
        })
      }
    }),
  }).pipe(Effect.asVoid)

/** `latest(::<workspace>@ ~ empty())`: the newest described commit the agent workspace holds. */
const tipOf = Effect.fn('tip of')(function* (context: Context, workspace: string) {
  const revset = `latest(::${workspace}@ ~ empty())`
  const found = yield* commits(context, revset).pipe(
    Effect.catchTag('JjCommandFailed', error =>
      Effect.fail(
        new StepRefused({
          step: 'tip',
          code: exitCodes.noTip,
          message: `Cannot resolve ${revset}: ${(error.stderr || error.message).trim()}`,
          hint: `Run \`jj workspace list\` in ${repositoryOf(context)}: the workspace \`${workspace}\` must exist and hold a described commit.`,
        }),
      ),
    ),
  )
  const tip = found[0]
  if (tip === undefined) {
    return yield* new StepRefused({
      step: 'tip',
      code: exitCodes.noTip,
      message: `No commit to land: ${revset} is empty.`,
      hint: `The workspace \`${workspace}\` holds no described commit above its base. Describe its work first, or land another workspace.`,
    })
  }

  return tip
})

const stackOf = (context: Context, tipChangeId: string) => commits(context, `${trunk}..${tipChangeId}`)

const describeList = (found: ReadonlyArray<Commit>) =>
  found.map(commit => `${commit.changeId} ${commit.description === '' ? '(no description)' : commit.description}`).join('\n')

const assertNoDivergence = Effect.fn('assert no divergence')(function* (context: Context, found: ReadonlyArray<Commit>) {
  const divergent = yield* commits(context, 'divergent()')
  const changeIds = new Set(found.map(commit => commit.changeId))
  const clashes = divergent.filter(commit => changeIds.has(commit.changeId))
  if (clashes.length === 0) return
  yield* Effect.fail(
    new StepRefused({
      step: 'history',
      code: exitCodes.badDescription,
      message: `The stack holds ${clashes.length} divergent change(s); landing one would rewrite the other.`,
      hint: 'Resolve the divergence first (the jj-recover skill walks through it), then land again.',
      detail: describeList(clashes),
    }),
  )
})

/** `jj describe`, verified: the description was set, and it is neither empty nor `wip`. The shell script trusted this write. */
const describe = (context: Context, revision: string, message: string) =>
  write({
    context,
    step: `describe ${revision}`,
    args: ['describe', '-r', revision, '-m', message],
    verify: Effect.gen(function* () {
      const observed = yield* oneCommit(context, revision)
      const description = observed?.description ?? ''
      if (description === message.split('\n')[0]) return
      return yield* new JjWriteNotVerified({
        message: `after \`jj describe -r ${revision}\`, its description is ${description === '' ? 'empty' : `"${description}"`}, not "${message.split('\n')[0]}"`,
        hint: 'A failed snapshot (a busy .git/index.lock) leaves the description unset. Retry once the lock is gone; never describe over a stale tree.',
        observed: description,
      })
    }),
  })

/** Every commit needs a Conventional Commit title: `wip`, an empty description or prose refuses the land. */
const assertDescriptions = Effect.fn('assert descriptions')(function* (found: ReadonlyArray<Commit>) {
  const bad = found.filter(commit => commit.description === 'wip' || !conventionalTitle.test(commit.description))
  if (bad.length === 0) return
  yield* Effect.fail(
    new StepRefused({
      step: 'description',
      code: exitCodes.badDescription,
      message: `${bad.length} commit(s) in the stack have no Conventional Commit title.`,
      hint: 'Describe each one (`jj describe -m "type(scope): what" -r <commit>`), then land again.',
      detail: bad.map(commit => `${commit.changeId} ${commit.description === '' ? '(no description)' : commit.description}`).join('\n'),
    }),
  )
})

/** A commit another workspace holds as `@` is rebuilt in place by `jj restore`; refuse instead of moving its work. */
const assertNotHeldByOtherWorkspaces = Effect.fn('assert not held by other workspaces')(function* (
  context: Context,
  found: ReadonlyArray<Commit>,
  ownWorkspace: string,
) {
  const holders = yield* read(context, ['workspace', 'list', '-T', `name ++ "${fieldSeparator}" ++ target.change_id().shortest(12) ++ "\\n"`])
  const held = new Map(
    holders
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => {
        const [name = '', changeId = ''] = line.split(fieldSeparator)
        return [changeId, name] as const
      }),
  )
  const clashes = found.flatMap(commit => {
    const name = held.get(commit.changeId)
    return name === undefined || name === ownWorkspace ? [] : [`${commit.changeId} is the working copy of workspace \`${name}\``]
  })
  if (clashes.length === 0) return
  yield* Effect.fail(
    new StepRefused({
      step: 'workspaces',
      code: exitCodes.rebase,
      message: `The stack is checked out in another workspace; rewriting it would move that session's work.`,
      hint: 'Ask the owner to describe and commit, then land its workspace, or land from a workspace whose commits nothing else holds.',
      detail: clashes.join('\n'),
    }),
  )
})

/** `roots(main@origin..tip)`: where the stack stops being main's history. */
const rootsOf = (context: Context, tipChangeId: string) => commits(context, `roots(${trunk}..${tipChangeId})`)

/**
 * Rebase the stack onto `destination` (main@origin) and prove it: the destination must be an ancestor of the tip, and a
 * stack that was not already there must have a new commit id. A rebase that did not happen fails the land.
 */
const rebaseStack = Effect.fn('rebase stack')(function* (
  context: Context,
  input: {
    readonly tip: string
    readonly destination?: string | undefined
    readonly ancestor?: string | undefined
  },
) {
  const destination = input.destination ?? trunk
  const ancestor = input.ancestor ?? trunk
  const roots = yield* rootsOf(context, input.tip)
  const before = yield* commits(context, `${ancestor} & ::${input.tip}`)
  const beforeTip = yield* commitIdOf(context, input.tip)
  const source = roots[0]?.changeId
  if (source === undefined) {
    if (before.length > 0) return
    return yield* Effect.fail(
      new StepRefused({
        step: 'rebase',
        code: exitCodes.rebase,
        message: `The stack above ${trunk} is empty and ${ancestor} is not its base: nothing to rebase.`,
        hint: `Check \`jj log -r '${trunk}..${input.tip}'\`: the workspace base may be stale.`,
      }),
    )
  }
  yield* write({
    context,
    step: `rebase ${source} onto ${destination}`,
    args: ['rebase', '-s', source, '-d', destination],
    verify: Effect.gen(function* () {
      const onDestination = yield* commits(context, `${destination} & ::${input.tip}`)
      if (onDestination.length === 0) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj rebase -s ${source} -d ${destination}\`, ${input.tip} does not sit on ${destination}`,
          hint: `Read \`jj log -r '${destination}::${input.tip}'\` and rebase again; the stack was not moved.`,
          observed: `${destination} is not an ancestor of ${input.tip}`,
        })
      }
      const onAncestor = yield* commits(context, `${ancestor} & ::${input.tip}`)
      if (onAncestor.length === 0) {
        return yield* new JjWriteNotVerified({
          message: `after the rebase, ${input.tip} is not on ${ancestor}`,
          hint: `The stack may have landed on another line. Read \`jj log -r '${trunk}..${input.tip}'\` before landing again.`,
          observed: `${ancestor} is not an ancestor of ${input.tip}`,
        })
      }
      if (before.length === 0) {
        const afterTip = yield* commitIdOf(context, input.tip)
        if (afterTip === beforeTip) {
          return yield* new JjWriteNotVerified({
            message: `\`jj rebase\` exited 0 but ${input.tip} kept commit id ${beforeTip}: the rebase did not happen`,
            hint: 'Read `jj log -r <tip>` and `jj log -r main@origin`: an empty roots() revset points at a stale base.',
            observed: `tip commit id ${beforeTip} before and after the rebase`,
          })
        }
      }
    }),
  })
})

/** `jj resolve --list -r <rev>`: the conflicted paths of one commit. An expected "no conflicts" is empty, nothing else is. */
const resolveList = Effect.fn('list resolve')(function* (context: Context, revision: string) {
  const result = yield* jjRun(context, [...globalArgs, '--ignore-working-copy', 'resolve', '--list', '-r', revision])
  if (result.code === 0) {
    return result.stdout
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => line.split(/\s{2,}/u)[0] ?? '')
      .filter(path => path.length > 0)
  }
  // jj reports "No conflicts found at this revision" with a non-zero exit: that is the empty answer, not a failure.
  if (/No conflicts found at this revision/iu.test(`${result.stderr}${result.stdout}`)) return []
  return yield* new JjCommandFailed({
    message: `\`jj resolve --list -r ${revision}\` exited ${result.code}: ${(result.stderr || result.stdout).trim()}`,
    hint: `Read the conflict list by hand: \`jj resolve --list -r ${revision}\` in ${repositoryOf(context)}.`,
    command: `jj resolve --list -r ${revision}`,
    code: result.code,
    stderr: result.stderr,
  })
})

const conflictedCommits = Effect.fn('conflicted commits')(function* (context: Context, revset: string) {
  const found = yield* commits(context, `conflicts() & (${revset})`)
  return yield* Effect.forEach(
    found,
    commit =>
      Effect.map(resolveList(context, commit.changeId), paths => ({
        changeId: commit.changeId,
        description: commit.description,
        paths,
      })),
    { concurrency: 4 },
  )
})

/**
 * Restore every generated path from `main@origin` in every commit of the stack: generated files never come from a merge,
 * so a stack cannot carry a hand-edited one and cannot conflict on one. Returns the files it restored.
 */
const restoreGenerated = Effect.fn('generated restore')(function* (context: Context, found: ReadonlyArray<Commit>) {
  const restored: Array<string> = []
  for (const commit of found) {
    const conflicts = yield* conflictedCommits(context, commit.changeId)
    const generated = (conflicts[0]?.paths ?? []).filter(GeneratedPaths.isGeneratedPath)
    if (generated.length === 0) continue
    yield* write({
      context,
      step: `restore generated files in ${commit.changeId}`,
      args: ['restore', '--from', trunk, '--to', commit.changeId, ...generated],
      verify: Effect.gen(function* () {
        const left = yield* resolveList(context, commit.changeId)
        const stillGenerated = left.filter(GeneratedPaths.isGeneratedPath)
        if (stillGenerated.length > 0) {
          return yield* new JjWriteNotVerified({
            message: `after restoring them from ${trunk}, ${commit.changeId} still conflicts on generated files`,
            hint: 'Regenerate instead of resolving by hand: `node --run regen -- --only <path>`, then land again.',
            observed: stillGenerated.join(', '),
          })
        }
      }),
    })
    restored.push(...generated.filter(path => !restored.includes(path)))
  }

  return restored
})

/** Refuse with the file list when a real (non-generated) conflict remains anywhere in the stack. */
const assertNoConflicts = Effect.fn('assert no conflicts')(function* (context: Context, tipChangeId: string) {
  const conflicts = yield* conflictedCommits(context, `${trunk}..${tipChangeId}`)
  if (conflicts.length === 0) return
  const paths = [...new Set(conflicts.flatMap(commit => commit.paths))]
  const detail = conflicts.map(commit => `${commit.changeId} ${commit.description}: ${commit.paths.join(', ')}`).join('\n')
  yield* Effect.fail(
    new StepRefused({
      step: 'conflicts',
      code: exitCodes.conflicts,
      message: `${conflicts.length} commit(s) in the stack conflict outside generated files: ${paths.join(', ')}`,
      hint: 'Resolve them by editing the file or `jj squash` the resolution into the commit the conflict belongs to; never hand-edit a generated file.',
      detail,
    }),
  )
})

/** `jj new <tip>`, verified: the working copy is an empty child of the tip, and its checkout really happened. */
const checkoutTip = Effect.fn('checkout tip')(function* (context: Context, tipChangeId: string) {
  const tipCommit = yield* commitIdOf(context, tipChangeId)
  yield* write({
    context,
    step: `check out ${tipChangeId}`,
    args: ['new', tipChangeId],
    verify: Effect.gen(function* () {
      const parent = yield* commitIdOf(context, '@-')
      const empty = yield* workingCopyDiff(context)
      if (parent !== tipCommit) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj new ${tipChangeId}\`, @- is ${parent}, not ${tipCommit}`,
          hint: 'A failed checkout leaves the old tree on disk: run `jj st` and `jj new <tip>` again, never describe over it.',
          observed: `@- = ${parent}`,
        })
      }
      if (empty.length > 0) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj new ${tipChangeId}\`, the checkout carries uncommitted changes (${empty.join(', ')})`,
          hint: 'The checkout failed and left the old tree in place. Restore the workspace (`jj restore`) and land again.',
          observed: empty.join(', '),
        })
      }
    }),
  })
})

// Preserve file names exactly, including whitespace and both sides of a rename.
const workingCopyPathsTemplate =
  '"[" ++ self.diff().files().map(|file| json(file.path()) ++ if(file.status() == "renamed", "," ++ json(file.source().path()), "")).join(",") ++ "]"'
const workingCopyPaths = Schema.fromJsonString(Schema.Array(Schema.String))

const workingCopyDiff = Effect.fn('working copy diff')(function* (context: Context) {
  const output = yield* read(context, ['log', '--no-graph', '-r', '@', '-T', workingCopyPathsTemplate], { snapshot: true })
  return yield* Schema.decodeUnknownEffect(workingCopyPaths)(output).pipe(
    Effect.mapError(
      error =>
        new JjWriteNotVerified({
          message: 'jj did not report a valid working-copy diff.',
          hint: 'Run `jj diff -r @` in the land workspace and verify the checkout before retrying.',
          observed: error.message,
        }),
    ),
  )
})

/** Fold the regenerated working copy into the tip: one commit per change, no separate `chore: regenerate`. */
const foldRegeneratedOutput = Effect.fn('fold regenerated output')(function* (context: Context, tipChangeId: string) {
  const changed = yield* workingCopyDiff(context)
  const unexpected = changed.filter(file => !GeneratedPaths.isRegeneratedPath(file))
  if (unexpected.length > 0) {
    return yield* new StepRefused({
      step: 'regen',
      code: exitCodes.gates,
      message: 'Regeneration changed paths it does not own; nothing was folded into the tip.',
      hint: 'Inspect `jj diff -r @` and fix the generator or move the intended source change to the agent stack before retrying.',
      detail: unexpected.map(file => JSON.stringify(file)).join('\n'),
    })
  }
  if (changed.length === 0) {
    yield* write({
      context,
      step: 'abandon the empty regeneration commit',
      args: ['abandon', '@'],
      verify: Effect.gen(function* () {
        // Abandoning the working-copy commit makes jj start a fresh empty @ on its parent, the tip.
        const parent = yield* changeIdOf(context, '@-')
        if (parent !== tipChangeId) {
          return yield* new JjWriteNotVerified({
            message: `after \`jj abandon @\`, @ sits on ${parent}, not ${tipChangeId}`,
            hint: 'The working copy did not return to the tip; check `jj st` in the land workspace.',
            observed: `@- = ${parent}`,
          })
        }
      }),
    })
    return []
  }
  const beforeTip = yield* commitIdOf(context, tipChangeId)
  yield* write({
    context,
    step: `fold ${changed.length} regenerated file(s) into ${tipChangeId}`,
    args: ['squash', '--into', tipChangeId, '--use-destination-message'],
    verify: Effect.gen(function* () {
      const left = yield* workingCopyDiff(context)
      if (left.length > 0) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj squash --into ${tipChangeId}\`, @ still holds ${left.length} change(s)`,
          hint: 'Read `jj diff -r @` in the land workspace; the squash did not empty the working copy.',
          observed: left.join(', '),
        })
      }
      const afterTip = yield* commitIdOf(context, tipChangeId)
      if (afterTip === beforeTip) {
        return yield* new JjWriteNotVerified({
          message: `\`jj squash --into ${tipChangeId}\` exited 0 but the tip kept commit id ${beforeTip}`,
          hint: 'The regeneration was not folded into the tip; squash again and check `jj log -r <tip>`.',
          observed: `tip commit id ${beforeTip} before and after the squash`,
        })
      }
    }),
  })

  return changed
})

const setBookmark = Effect.fn('bookmark set')(function* (context: Context, name: string, revision: string) {
  const target = yield* commitIdOf(context, revision)
  yield* write({
    context,
    step: `point bookmark ${name} at ${revision}`,
    args: ['bookmark', 'set', name, '-r', revision],
    verify: Effect.gen(function* () {
      const bookmark = yield* commitIdOf(context, name)
      if (bookmark !== target) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj bookmark set ${name} -r ${revision}\`, ${name} is ${bookmark || 'absent'}, not ${target}`,
          hint: `Read \`jj bookmark list\` in ${repositoryOf(context)}; the bookmark was not moved.`,
          observed: `${name} = ${bookmark}`,
        })
      }
    }),
  })
})

/** Push the bookmark; a rejected push is not a success, so the caller verifies what the remote now holds. */
const pushBookmark = (context: Context, name: string) =>
  Effect.flatMap(jjRun(context, ['git', 'push', '--bookmark', name]), result => Effect.succeed({ code: result.code, stderr: result.stderr }))

/**
 * Verify a push: a fresh fetch must show `main@origin` at the tip, and `git ls-remote` must agree. Any mismatch is
 * `PUSH_MISMATCH` with both ids.
 */
const verifyPushed = Effect.fn('pushed verify')(function* (context: Context, input: { readonly tip: string; readonly remote?: string | undefined }) {
  const remote = input.remote ?? 'origin'
  yield* fetchMain(context)
  const local = yield* mainAtOrigin(context)
  const published = yield* gitRemoteMain(context, remote)
  const tip = yield* commitIdOf(context, input.tip)
  if (local === tip && published === tip) return
  yield* Effect.fail(
    new StepRefused({
      step: 'push',
      code: exitCodes.push,
      message: `PUSH_MISMATCH: the tip is ${tip}, main@origin is ${local || 'absent'}, ${remote}/main is ${published || 'absent'}`,
      hint: 'Nobody else landed first: fetch, rebase the stack again and land. If the remote moved, land the new main first.',
      detail: `tip=${tip} main@origin=${local} ls-remote=${published}`,
    }),
  )
})

export interface Prepared {
  readonly tip: Commit
  readonly stack: ReadonlyArray<Commit>
  readonly restored: ReadonlyArray<string>
}

/**
 * Fetch, resolve the tip, refuse a bad stack, rebase onto main@origin, and resolve generated-only conflicts by taking
 * main's copy in every commit. Leaves the working copy alone: the caller checks the tip out.
 */
const prepareStack = Effect.fn('stack prepare')(function* (context: Context, workspace: string) {
  yield* assertWorkspace(context, workspace)
  yield* fetchMain(context)
  const tip = yield* tipOf(context, workspace)
  const before = yield* stackOf(context, tip.changeId)
  if (before.length === 0) {
    return yield* new StepRefused({
      step: 'tip',
      code: exitCodes.noTip,
      message: `Nothing to land: \`${workspace}@\` holds no commit above ${trunk}.`,
      hint: 'Describe and commit the workspace work first, then land it; a land with an empty stack would push main unchanged.',
    })
  }
  yield* assertNoDivergence(context, before)
  yield* assertDescriptions(before)
  yield* assertNotHeldByOtherWorkspaces(context, before, workspace)
  yield* rebaseStack(context, { tip: tip.changeId })
  const stack = yield* stackOf(context, tip.changeId)
  yield* assertDescriptions(stack)
  const restored = yield* restoreGenerated(context, stack)
  yield* assertNoConflicts(context, tip.changeId)
  yield* assertNoDivergence(context, stack)

  return { tip, stack: yield* stackOf(context, tip.changeId), restored }
})

const changedPaths = (context: Context, revset: string) =>
  Effect.map(read(context, ['diff', '-r', revset, '--name-only']), output =>
    output
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0),
  )

/** What a base that moved during the gates did to the stack, and which paths it touched meanwhile. */
export interface BaseMove {
  readonly moved: boolean
  /** The commit `main@origin` names now. */
  readonly base: string
  /** The paths the commits that landed meanwhile touched: only they decide which gate results still hold. */
  readonly changed: ReadonlyArray<string>
  /** Generated files taken from the new base instead of merged, as `prepareStack` does at the start. */
  readonly restored: ReadonlyArray<string>
}

/**
 * Re-read the base after the gates: fetch again, and when `main@origin` moved, rebase the stack onto the new tip and
 * take the new base's copy of every generated file it conflicts on — the same rule the start of the land applies, so a
 * hand-merged generated file can never reach the tip. Nothing is regenerated here: the caller reruns the regeneration
 * only when the touched paths invalidate it.
 */
const refetchBase = Effect.fn('refetch base')(function* (context: Context, input: { readonly tip: string; readonly since: string }) {
  yield* fetchMain(context)
  const base = yield* mainAtOrigin(context)
  if (base === input.since) return { moved: false, base, changed: [], restored: [] } satisfies BaseMove
  const changed = yield* changedPaths(context, `${input.since}..${base}`)
  yield* rebaseStack(context, { tip: input.tip })
  const stack = yield* stackOf(context, input.tip)
  const restored = yield* restoreGenerated(context, stack)
  yield* assertNoConflicts(context, input.tip)
  yield* assertNoDivergence(context, stack)

  return { moved: true, base, changed, restored } satisfies BaseMove
})

interface WorkspaceEntry {
  readonly name: string
  readonly root: string
}

const workspaces = (context: Context) =>
  Effect.map(read(context, ['workspace', 'list', '-T', `name ++ "${fieldSeparator}" ++ root ++ "\\n"`]), output =>
    output
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => {
        const [name = '', root = ''] = line.split(fieldSeparator)
        return { name, root } satisfies WorkspaceEntry
      }),
  )

/** Forget a workspace jj no longer needs to list; verified by reading the list back. */
const forgetWorkspace = (context: Context, name: string) =>
  write({
    context,
    step: `forget workspace ${name}`,
    args: ['workspace', 'forget', name],
    verify: Effect.gen(function* () {
      const listed = yield* workspaces(context)
      if (listed.some(entry => entry.name === name)) {
        return yield* new JjWriteNotVerified({
          message: `after \`jj workspace forget ${name}\`, the workspace is still listed`,
          hint: 'Read `jj workspace list` by hand; do not delete the folder while jj still claims it.',
          observed: `${name} still listed`,
        })
      }
    }),
  })

/** One JSON line per pipeline step, so a lead reads a land from its output alone. */
const report = (step: string, ok: boolean, millis: number, detail: string) => Console.log(JSON.stringify({ step, ok, ms: millis, detail }))

/** Anything a land can fail with, with the exit code the process should carry. */
const exitCodeOf = (error: unknown): number => {
  if (error instanceof StepRefused) return error.code
  return exitCodes.jj
}

/**
 * The repository's shared `.jj` directory. A secondary workspace's `.jj/repo` is a pointer file whose target is relative
 * to that `.jj` directory, so the land lock lands in one place per repository, not one per workspace.
 */
const sharedJjDirectory = Effect.fn('shared jj directory')(function* (context: Context) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const notAWorkspace = new StepRefused({
    step: 'setup',
    code: exitCodes.usage,
    message: `${context.cwd} is not a jj workspace (no readable .jj/repo).`,
    hint: 'Run `node --run land -- <workspace>` from a workspace of this repository.',
  })
  const pointer = path.join(context.cwd, '.jj', 'repo')
  const info = yield* fs.stat(pointer).pipe(Effect.catchTag('PlatformError', () => Effect.fail(notAWorkspace)))
  if (info.type === 'Directory') return path.join(context.cwd, '.jj')
  const target = yield* fs.readFileString(pointer).pipe(Effect.catchTag('PlatformError', () => Effect.fail(notAWorkspace)))

  return path.dirname(path.resolve(context.cwd, '.jj', target.trim()))
})

/**
 * The workspace root this context runs in, read from jj itself (`jj workspace root`) and not from the shell's idea of a
 * directory. Every later call is pinned to it with `-R`, so the land can only ever act on the repository it resolved.
 */
const repositoryRoot = (context: Context) =>
  Effect.flatMap(spawn({ command: 'jj', args: [...globalArgs, 'workspace', 'root'], cwd: context.cwd, env: context.env }), result =>
    result.code === 0 && result.stdout.trim() !== ''
      ? Effect.succeed(result.stdout.trim())
      : Effect.fail(
          new StepRefused({
            step: 'setup',
            code: exitCodes.usage,
            message: `\`jj workspace root\` in ${context.cwd} printed no workspace root (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`,
            hint: 'Run the land tool from inside a jj workspace of the repository it should land.',
          }),
        ),
  )

/**
 * The workspace named on the command line must be a workspace **of this repository**, at the folder the agent tooling
 * creates (`<repo-parent>/agent-<name>`). A name that belongs to another checkout, or a folder that is not the one jj
 * lists for that workspace, refuses the land before any write: nothing else may be rewritten or deleted.
 */
/**
 * The folder an agent workspace lives in, beside the repository: `agent:workspace <name>` names the workspace
 * `agent-<name>` and the lead's older tooling names it `<name>`; both put it at `agent-<name>`.
 */
const agentFolder = (workspace: string): string => (workspace.startsWith('agent-') ? workspace : `agent-${workspace}`)

const assertWorkspace = Effect.fn('assert workspace')(function* (context: Context, workspace: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repository = repositoryOf(context)
  const listed = yield* workspaces(context)
  const holder = listed.find(entry => entry.name === workspace)
  if (holder === undefined) {
    return yield* new StepRefused({
      step: 'workspace',
      code: exitCodes.usage,
      message: `Workspace \`${workspace}\` is not a workspace of ${repository}.`,
      hint: `Run \`jj -R ${repository} workspace list\` and land the name it shows; the tool refuses to land a workspace of another repository.`,
      detail: listed.map(entry => `${entry.name} ${entry.root}`).join('\n'),
    })
  }
  // Compare canonical paths: a temp root is /var/folders on macOS while jj reports /private/var/folders.
  const real = (directory: string) => fs.realPath(directory).pipe(Effect.catchTag('PlatformError', () => Effect.succeed(directory)))
  const expected = path.join(path.dirname(repository), agentFolder(workspace))
  const [actual, wanted] = [path.resolve(yield* real(holder.root)), path.resolve(yield* real(expected))]
  if (actual !== wanted) {
    return yield* new StepRefused({
      step: 'workspace',
      code: exitCodes.usage,
      message: `Workspace \`${workspace}\` lives at ${holder.root}, not ${expected}.`,
      hint: `Land the workspace the agent tooling created under ${path.dirname(repository)}; this tool refuses to rewrite or delete a folder it did not create.`,
    })
  }
})

/** Every jj read and every stage of the pipeline, in one namespace: `land` has one import for all of it. */
export const Land = {
  commits,
  commitIdOf,
  changeIdOf,
  gitRemoteMain,
  mainAtOrigin,
  fetchMain,
  tipOf,
  stackOf,
  assertNoDivergence,
  describe,
  assertDescriptions,
  assertNotHeldByOtherWorkspaces,
  rootsOf,
  rebaseStack,
  resolveList,
  conflictedCommits,
  restoreGenerated,
  assertNoConflicts,
  checkoutTip,
  workingCopyDiff,
  foldRegeneratedOutput,
  setBookmark,
  pushBookmark,
  verifyPushed,
  agentFolder,
  assertWorkspace,
  prepareStack,
  repositoryRoot,
  sharedJjDirectory,
  changedPaths,
  refetchBase,
  workspaces,
  forgetWorkspace,
  report,
  exitCodeOf,
} as const
