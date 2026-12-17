import { Argument, CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from 'effect/cli'
import { Cause, Config, ConfigProvider, Effect, FileSystem, Layer, Logger, Option, Path, Ref, References, Stdio, Terminal } from 'effect'
import { CliVersion } from '@notrecode/cli-plugin'
import { Host } from '@notrecode/host'
import { type AliasTable, type CommandAlias, commandAliases, type AliasConfig } from './command-aliases.ts'
import { type CommandEntry, commandEntry, commandGroups, commandTable, describeCommand, visibleCommands } from './command-table.ts'
import { contributedRoots } from './contributed-index.ts'
import { contributedIndex } from './contributed.gen.ts'
import { type ContributedParsers, contributedTree } from './contributed.ts'
import { type Generated, generatedCommands } from './exposed/commands.ts'
import { generatedFor, leadingSettings, needsCurrent } from './exposed/load.ts'
import { helpTiers } from './help-tiers.ts'
import { cliLogger } from './log-line.ts'
import { isKnownCommand, mistypedCommand } from './obvious-command.ts'
import { type OffPlugin, offPluginFailure } from './off-plugin.ts'
import { cliErrors, type CliFailure, type ErrorCode, errorCodes } from './errors.ts'
import { rawTerminal } from './raw-terminal.ts'
import { remoteFlags, targetOf } from './remote-flags.ts'
import type { CliRequirements } from './runtime.ts'
import { SharedRuntime } from './shared-runtime.ts'
import { Output } from './output.ts'
import { CliSettings, leadingOptions, type SettingsEnvironment, settingsFromArgs } from './settings.ts'
import { version, versionLabel } from './version.ts'

/**
 * Every command imports its implementation on demand, so a command never pays for the others' modules.
 * The runtime already renders an expected failure; this only makes the handler's error type explicit for `Command`.
 */
const runServerCommands = (use: (module: typeof import('./shared-server/commands.ts')) => Effect.Effect<void, CliFailure, CliRequirements>) =>
  run(() => import('./shared-server/commands.ts'), use)

const run = <Module>(
  load: () => Promise<Module>,
  use: (module: Module) => Effect.Effect<unknown, unknown, CliRequirements>,
): Effect.Effect<void, CliFailure, CliRequirements> => Effect.asVoid(Effect.flatMap(Effect.promise(load), use)).pipe(Effect.mapError(cliErrors.renderError))

/**
 * Description from the command table, so `--help`, `notre guide commands` and completion read one source; and the
 * one-letter alias the table declares for this word, so the parser's own help prints `threads, t` and a command that has
 * a shorthand says so in its own help (`Shorthand: notre t l`).
 */
/**
 * The table the command tree is being built with: `makeCli` sets the one `runCli` read from this installation's
 * `cli.aliases` for the duration of its (synchronous) build, so a repointed letter reaches the parser's own help and a
 * removed one stops parsing there too. A tree built outside `runCli` (the tests) keeps the declared table.
 */
let building: AliasTable = commandAliases.declaredOnly

/**
 * The contributed rows' static syntax for the tree being built, set by `makeCli` the way `building` holds its letters: a
 * hand-written group merges the verbs a plugin contributes under its own path (`notre plugins discover`), and that merge
 * reads this. A whole-tree build (root help, a test) carries none of it: those rows appear as skeletons.
 */
let buildingParsers: ContributedParsers = new Map()

const described =
  (path: string) =>
  <Name extends string, Input, ContextInput, E, R>(command: Command.Command<Name, Input, ContextInput, E, R>) => {
    const alias = building.of(path)
    const summary = describeCommand(path)
    const named = alias === undefined ? command : Command.withAlias(command, alias)
    return named.pipe(Command.withDescription(summary), Command.withShortDescription(commandEntry(path)?.summary ?? summary))
  }

/** Mirrors the memory contract literals; the operation schemas stay the source of truth. */
const operationKinds = ['query', 'mutation', 'stream', 'subscription'] as const
const shells = ['bash', 'zsh', 'fish'] as const

/** Global settings, accepted before or after any command. Their values are read from argv before parsing (`settings.ts`). */
const jsonSetting = GlobalFlag.Setting('json')({
  flag: Flag.Boolean('json').pipe(
    Flag.withDefault(false),
    Flag.withDescription('Results as JSON on stdout (the bare operation output; JSONL for streams); failures as a JSON envelope on stderr.'),
  ),
})
const quietSetting = GlobalFlag.Setting('quiet')({
  flag: Flag.Boolean('quiet').pipe(Flag.withAlias('q'), Flag.withDefault(false), Flag.withDescription('No human success output; JSON and errors unchanged.')),
})
const noColorSetting = GlobalFlag.Setting('no-color')({
  flag: Flag.Boolean('no-color').pipe(Flag.withDefault(false), Flag.withDescription('No ANSI styling (also NO_COLOR or TERM=dumb).')),
})
const verboseSetting = GlobalFlag.Setting('verbose')({
  flag: Flag.Boolean('verbose').pipe(
    Flag.withDefault(false),
    Flag.withDescription("Also show the run's own trace on stderr ([run activity …], queued/running); a normal turn shows only its answer."),
  ),
})

const safeSetting = GlobalFlag.Setting('safe')({
  flag: Flag.Boolean('safe').pipe(
    Flag.withDefault(false),
    Flag.withDescription('Recovery boot: core plugins only, no user profile, no project config, no plugin files (same as NOTRECODE_SAFE=1).'),
  ),
})

/** JSON input for an operation: the positional argument, `--input`, or `-` for stdin. Absent means `{}`. */
const operationInput = {
  operation: Argument.String('operation').pipe(Argument.withDescription('Operation id, e.g. threads.list (`notre ops list`).')),
  input: Argument.optional(Argument.String('input')).pipe(Argument.withDescription('JSON input, or - to read it from stdin. Defaults to {}.')),
  inputFlag: Flag.optional(Flag.String('input')).pipe(Flag.withDescription('JSON input (same as the argument); - reads stdin.')),
}

const inputOf = (config: { readonly input: Option.Option<string>; readonly inputFlag: Option.Option<string> }) =>
  Option.getOrElse(
    Option.orElse(config.inputFlag, () => config.input),
    () => '{}',
  )

/** `ops run` takes the two remote flags too: the operation it names exists on the server as well. */
const opsRun = Command.make('run', { ...operationInput, ...remoteFlags }, config =>
  run(
    () => import('./commands/ops.ts'),
    module => module.ops.run({ operation: config.operation, input: inputOf(config), target: targetOf(config) }),
  ),
).pipe(described('ops run'))

/** `ops watch` takes the two remote flags too: the stream then rides the server's WebSocket transport. */
const opsWatch = Command.make('watch', { ...operationInput, ...remoteFlags }, config =>
  run(
    () => import('./commands/ops.ts'),
    module => module.ops.watch({ operation: config.operation, input: inputOf(config), target: targetOf(config) }),
  ),
).pipe(described('ops watch'))

/** `ops explain` also takes the two remote flags: the plan it shows can be the running server's. */
const opsExplain = Command.make('explain', { ...operationInput, ...remoteFlags }, config =>
  run(
    () => import('./commands/ops.ts'),
    module => module.ops.explain({ operation: config.operation, input: inputOf(config), target: targetOf(config) }),
  ),
).pipe(described('ops explain'))

const kindFlag = Flag.optional(Flag.Literals('kind', operationKinds)).pipe(Flag.withDescription('query | mutation | stream | subscription.'))

const ops = Command.make('ops', { kind: kindFlag }, config =>
  run(
    () => import('./commands/ops.ts'),
    module => module.ops.list({ kind: Option.getOrUndefined(config.kind) }),
  ),
).pipe(
  described('ops'),
  Command.withAlias('op'),
  Command.withSubcommands([
    Command.make('list', { kind: kindFlag }, config =>
      run(
        () => import('./commands/ops.ts'),
        module => module.ops.list({ kind: Option.getOrUndefined(config.kind) }),
      ),
    ).pipe(described('ops list')),
    Command.make('describe', { operation: operationInput.operation }, config =>
      run(
        () => import('./commands/ops.ts'),
        module => module.ops.describe(config.operation),
      ),
    ).pipe(described('ops describe')),
    opsRun,
    opsWatch,
    opsExplain,
    Command.make(
      'exposed',
      {
        refresh: Flag.Boolean('refresh').pipe(
          Flag.withDefault(false),
          Flag.withDescription('Boot the runtime and rewrite the manifest now (it is rebuilt on its own when a config, trust or plugin file changes).'),
        ),
      },
      config =>
        run(
          () => import('./exposed/report.ts'),
          module => module.exposedReport({ refresh: config.refresh }),
        ),
    ).pipe(described('ops exposed')),
  ]),
)

const agentFlag = Flag.optional(Flag.String('agent')).pipe(Flag.withDescription('Agent id (default: the configured default agent).'))
const modelFlag = Flag.optional(Flag.String('model')).pipe(
  Flag.withDescription('Model id, e.g. anthropic/claude-sonnet-4-5 (`notre models list` shows the ids).'),
)

const serveInstall = Command.make(
  'install',
  {
    now: Flag.Boolean('now').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Enable and start the unit now (`systemctl --user enable --now`, or `launchctl bootstrap`).'),
    ),
    remove: Flag.Boolean('remove').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Disable and delete the unit, then stop the process supervisor it left running (`notre processes shutdown --yes`).'),
    ),
    dir: Flag.optional(Flag.String('dir')).pipe(
      Flag.withDescription('Write (or with --remove, delete) the unit here instead of the user service directory; never touches systemctl or launchctl.'),
    ),
    host: Flag.optional(Flag.String('host')).pipe(Flag.withDescription('Address the unit serves instead of server.host from config.')),
    port: Flag.optional(Flag.Int('port')).pipe(Flag.withDescription('Port the unit serves instead of server.port from config.')),
    project: Flag.optional(Flag.String('project')).pipe(
      Flag.withDescription("Directory the server treats as its project instead of the installation home (the unit's WorkingDirectory and NOTRECODE_PROJECT)."),
    ),
    profile: Flag.optional(Flag.String('profile')).pipe(
      Flag.withDescription(
        "User profile the unit starts on (`--profile <name>` in its ExecStart) instead of the installation's own choice; refused when nothing declares that name. `notre profile list` shows them.",
      ),
    ),
  },
  config =>
    run(
      () => import('./commands/serve-install.ts'),
      module =>
        module.installServe({
          now: config.now,
          remove: config.remove,
          directory: Option.getOrUndefined(config.dir),
          host: Option.getOrUndefined(config.host),
          port: Option.getOrUndefined(config.port),
          project: Option.getOrUndefined(config.project),
          profile: Option.getOrUndefined(config.profile),
        }),
    ),
).pipe(described('serve install'))

const serve = Command.make(
  'serve',
  {
    port: Flag.optional(Flag.Int('port')).pipe(Flag.withDescription('Port to bind instead of server.port from config.')),
    host: Flag.optional(Flag.String('host')).pipe(
      Flag.withDescription(
        'Address to bind instead of server.host. Loopback or a tailnet address with no server.tokens mints the owner token; anything else refuses.',
      ),
    ),
    restart: Flag.Boolean('restart').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'Replace the `notre serve` this home runs even when it is this build (a wedged server): a new one boots, takes the port over, and the old one finishes its turns and exits.',
      ),
    ),
    successor: Flag.Boolean('successor').pipe(
      Flag.withDefault(false),
      Flag.withHidden,
      Flag.withDescription('Internal: the server a takeover starts, which takes the port over in this process.'),
    ),
    hot: Flag.optional(Flag.Boolean('hot')).pipe(
      Flag.withDescription(
        'Default on from a source checkout: reload a built-in plugin in this server when its source is saved, keeping every connection and run. An edit that fails keeps the version serving and shows in notre health list. --no-hot turns it off.',
      ),
    ),
    profile: Flag.optional(Flag.String('profile')).pipe(
      Flag.withDescription(
        'User profile the server boots with (`--profile <name>`), as the installed unit passes it; refused when nothing declares that name. `notre --profile <name> serve` works too.',
      ),
    ),
    open: Flag.Boolean('open').pipe(Flag.withDefault(false), Flag.withDescription('Open the one-use login link in the default browser once it is printed.')),
  },
  config =>
    run(
      () => import('./commands/serve.ts'),
      module =>
        module.runServe({
          port: Option.getOrUndefined(config.port),
          host: Option.getOrUndefined(config.host),
          restart: config.restart,
          successor: config.successor,
          open: config.open,
          hot: Option.getOrUndefined(config.hot),
          profile: Option.getOrUndefined(config.profile),
        }),
    ),
).pipe(described('serve'), Command.withSubcommands([serveInstall]))

/**
 * The shared terminal server's hidden entry point: one daemon per home, build and secret set, spawned on demand by the
 * first terminal (`apps/cli/src/shared-server/daemon.ts`). Its status/stop/reload commands are user-facing and land with
 * the attach chunk; `notre server run` itself is not something a person types.
 */
const serverRun = Command.make('run', {}, () =>
  run(
    () => import('./shared-server/daemon.ts'),
    module => module.runServer(),
  ),
).pipe(described('server run'))

/** The confirmation `--now` needs: the shared server's turns are interrupted, so it never happens unasked. */
const serverYesFlag = Flag.Boolean('yes').pipe(Flag.withDefault(false), Flag.withDescription('Answer the confirmation `--now` asks.'))
const serverNowFlag = Flag.Boolean('now').pipe(
  Flag.withDefault(false),
  Flag.withDescription('Interrupt the turns it runs: SIGTERM, then SIGKILL ten seconds later. Asks first; `--yes` answers.'),
)
const serverProjectArgument = Argument.optional(Argument.String('project')).pipe(Argument.withDescription("A project path (default: this shell's project)."))

const serverStatus = Command.make('status', {}, () => runServerCommands(module => module.serverCommands.status())).pipe(described('server status'))

const serverStop = Command.make('stop', { now: serverNowFlag, yes: serverYesFlag }, config =>
  runServerCommands(module => module.serverCommands.stop({ now: config.now, yes: config.yes })),
).pipe(described('server stop'))

const serverRestart = Command.make('restart', {}, () => runServerCommands(module => module.serverCommands.restart())).pipe(described('server restart'))

const serverReload = Command.make('reload', { project: serverProjectArgument, now: serverNowFlag, yes: serverYesFlag }, config =>
  runServerCommands(module => module.serverCommands.reload({ path: Option.getOrUndefined(config.project), now: config.now, yes: config.yes })),
).pipe(described('server reload'))

const serverUnload = Command.make('unload', { project: serverProjectArgument }, config =>
  runServerCommands(module => module.serverCommands.unload({ path: Option.getOrUndefined(config.project) ?? '.' })),
).pipe(described('server unload'))

/**
 * The `server` group: its own subcommands, then the generated reads under it (`notre server clients`,
 * `notre server history`). Without the generated half, `notre server history` was a suggestion the parser refused, since the
 * activity timeline names it as the way into server sessions.
 */
const server = (generated: Generated) =>
  Command.make('server').pipe(
    described('server'),
    generatedCommands.withGenerated(generated, 'server', [serverRun, serverStatus, serverStop, serverRestart, serverReload, serverUnload]),
  )

const pluginsModule = () => import('./commands/plugin-history.ts')

/**
 * The `plugins` group: the two verbs that call the plugin host (`revert`, `forget`) are the CLI's, and every other one
 * — `list`, `install`, `enable`, … — is the plugin manager's contribution, merged here beside them.
 */
const plugins = (generated: Generated) =>
  Command.make('plugins').pipe(
    described('plugins'),
    generatedCommands.withGenerated(
      generated,
      'plugins',
      [
        Command.make(
          'revert',
          {
            id: Argument.String('id').pipe(Argument.withDescription('History entry id from `notre plugins history`, as it prints it (`#4`) or bare (`4`).')),
            restoreFiles: Flag.Boolean('restore-files').pipe(
              Flag.withDefault(false),
              Flag.withDescription('Overwrite the plugin files on disk with that version (needed after a restart).'),
            ),
            ...remoteFlags,
          },
          config => run(pluginsModule, module => module.runPluginsRevert({ id: config.id, restoreFiles: config.restoreFiles, target: targetOf(config) })),
        ).pipe(described('plugins revert')),
        Command.make('forget', { ...remoteFlags }, config => run(pluginsModule, module => module.runPluginsForget(targetOf(config)))).pipe(
          described('plugins forget'),
        ),
      ],
      contributedTree.children({ path: 'plugins', generated, parsers: buildingParsers }),
    ),
  )

const setup = Command.make(
  'setup',
  {
    yes: Flag.Boolean('yes').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run every pending step with its defaults, without asking; steps that read other tools' data or widen access are left."),
    ),
    skip: Flag.String('skip').pipe(Flag.atLeast(0), Flag.withDescription('Skip a step (`<plugin>/<id>`, repeatable); `notre setup --json` lists them.')),
    unskip: Flag.String('unskip').pipe(Flag.atLeast(0), Flag.withDescription('Offer a skipped step again (`<plugin>/<id>`, repeatable).')),
    web: Flag.Boolean('web').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Open the web UI's setup page (<server>/?setup) with a one-use login link; starts `notre serve` when this home runs none."),
    ),
    port: Flag.optional(Flag.Int('port')).pipe(Flag.withDescription('With --web, when it starts `notre serve`: the port to bind (default server.port).')),
  },
  config =>
    config.web
      ? run(
          () => import('./commands/setup-web.ts'),
          module => module.setupWeb({ port: Option.getOrUndefined(config.port) }),
        )
      : run(
          () => import('./commands/setup.ts'),
          module => module.setup({ yes: config.yes, skip: config.skip, unskip: config.unskip }),
        ),
).pipe(described('setup'))

const yesTrustFlag = Flag.Boolean('yes').pipe(Flag.withDefault(false), Flag.withDescription('Trust without asking (scripts, CI).'))

const trust = (generated: Generated) =>
  Command.make('trust', { yes: yesTrustFlag, ...remoteFlags }, config =>
    run(
      () => import('./commands/trust.ts'),
      module => module.trust.grant(targetOf(config), { yes: config.yes }),
    ),
  ).pipe(described('trust'), generatedCommands.withGenerated(generated, 'trust', []))

const repeated = (name: string, description: string) => Flag.String(name).pipe(Flag.atLeast(0), Flag.withDescription(description))

const logs = Command.make(
  'logs',
  {
    lines: Flag.optional(Flag.Int('lines')).pipe(Flag.withDescription('Lines from the end (default 200).')),
    follow: Flag.Boolean('follow').pipe(
      Flag.withAlias('f'),
      Flag.withDefault(false),
      Flag.withDescription('Keep printing what the log appends until the server stops.'),
    ),
    level: Flag.optional(Flag.String('level')).pipe(Flag.withDescription('Minimum level: warn drops info, error keeps only errors.')),
  },
  config =>
    run(
      () => import('./commands/logs.ts'),
      module =>
        module.logsCommand.logs({
          lines: Option.getOrUndefined(config.lines),
          follow: config.follow,
          level: Option.getOrUndefined(config.level),
        }),
    ),
).pipe(described('logs'))

const toolsSelection = {
  operations: repeated('operations', 'Only these operation ids (repeatable): `notre tools --operations a --operations b`.'),
  include: repeated('include', 'Extra ids or `prefix.*` patterns to expose on top of the marked ones (repeatable).'),
  exclude: repeated('exclude', 'Ids or `prefix.*` patterns to leave out (repeatable).'),
  scope: Flag.optional(Flag.String('scope')).pipe(Flag.withDescription('`exposed` (default; what plugins marked) or `all` (every unary operation).')),
}

/** `notre tools`: the page of ids, and the `list` verb people type for it (`notre tools list` answers the same bytes). */
const toolsPage = (verb: string) =>
  Command.make(
    verb,
    {
      limit: Flag.optional(Flag.Int('limit')).pipe(Flag.withDescription('Tools per page (default 40).')),
      offset: Flag.optional(Flag.Int('offset')).pipe(Flag.withDescription('Skip this many tools: the page starts there.')),
      query: Flag.optional(Flag.String('query')).pipe(Flag.withDescription('Only ids containing this text.')),
      ...toolsSelection,
      ...remoteFlags,
    },
    config => {
      const scope = Option.getOrUndefined(config.scope)
      if (scope !== undefined && scope !== 'exposed' && scope !== 'all')
        return Effect.fail(cliErrors.failure(`--scope takes exposed or all, not ${scope}`, 'Run `notre tools --help` for its flags.', 'invalid_value'))
      return run(
        () => import('./commands/tools.ts'),
        module =>
          module.tools.list({
            limit: Option.getOrElse(() => module.tools.defaultToolsLimit)(config.limit),
            offset: Option.getOrElse(() => 0)(config.offset),
            query: Option.getOrUndefined(config.query),
            operations: config.operations,
            include: config.include,
            exclude: config.exclude,
            scope,
            target: targetOf(config),
          }),
      )
    },
  )

/**
 * The `tools` group: the page itself, its `list` verb (the word people type for it), and every generated verb exposures
 * declare under `tools.*` (`describe`, `search`, …). One `withSubcommands` call, because effect/cli keeps only the last.
 */
const toolsGroup = (generated: Generated) =>
  toolsPage('tools').pipe(generatedCommands.withGenerated(generated, 'tools', [toolsPage('list').pipe(described('tools list'))]), described('tools'))

const tool = Command.make(
  'tool',
  {
    tool: Argument.String('tool').pipe(Argument.withDescription('Exposed tool (operation id) from `notre tools`.')),
    args: Argument.variadic(Argument.String('args')).pipe(
      Argument.withDescription('key=value (string) and key:=<json> pairs from the tool schema, or one JSON object, or - for stdin.'),
    ),
    ...remoteFlags,
  },
  config =>
    run(
      () => import('./commands/tools.ts'),
      module => module.tools.call({ tool: config.tool, args: config.args, target: targetOf(config) }),
    ),
).pipe(described('tool'))

const lkgModule = () => import('./commands/lkg.ts')

const upgradeModule = () => import('./commands/upgrade.ts')

const upgrade = Command.make(
  'upgrade',
  {
    check: Flag.Boolean('check').pipe(Flag.withDefault(false), Flag.withDescription('Detect, build and preview only; change nothing.')),
    from: Flag.optional(Flag.String('from')).pipe(Flag.withDescription('A built dist directory (apps/cli/dist) instead of building the checkout.')),
    source: Flag.optional(Flag.String('source')).pipe(Flag.withDescription('The checkout to build (default: the one this notre runs from).')),
    noBinaries: Flag.Boolean('no-binaries').pipe(Flag.withDefault(false), Flag.withDescription('Skip the Bun binaries when building.')),
    run: Flag.Boolean('run').pipe(
      Flag.withDefault(false),
      Flag.withDescription("Run this install's update command (npm, pnpm, nix, binary rebuild); printed only without --yes."),
    ),
    yes: Flag.Boolean('yes').pipe(Flag.withDefault(false), Flag.withDescription('Confirm --run: execute the update command.')),
    allowUnsigned: Flag.Boolean('allow-unsigned').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Install a release whose SHA256SUMS carries no valid Ed25519 release signature. Explicit, and off by default.'),
    ),
  },
  config =>
    run(upgradeModule, module =>
      module.upgradeCommand.upgrade({
        version,
        mode: config.check ? 'check' : 'apply',
        from: config.from,
        source: config.source,
        binaries: !config.noBinaries,
        run: config.run,
        yes: config.yes,
        allowUnsigned: config.allowUnsigned,
      }),
    ),
).pipe(described('upgrade'))

const lkg = (generated: Generated) =>
  Command.make('lkg').pipe(
    described('lkg'),
    generatedCommands.withGenerated(generated, 'lkg', [
      Command.make('status', {}, () => run(lkgModule, module => module.lkg.status())).pipe(described('lkg status')),
      Command.make('list', {}, () => run(lkgModule, module => module.lkg.list())).pipe(described('lkg list')),
      Command.make(
        'promote',
        {
          from: Flag.optional(Flag.String('from')).pipe(Flag.withDescription('A built dist directory (apps/cli/dist) instead of building the checkout.')),
          source: Flag.optional(Flag.String('source')).pipe(
            Flag.withDescription('The checkout to build from and record (default: the one notre runs from, else the working directory).'),
          ),
          noBinaries: Flag.Boolean('no-binaries').pipe(Flag.withDefault(false), Flag.withDescription('Skip the Bun binaries when building.')),
          tests: repeated('test', 'Also run this vitest file from the checkout as part of the gate (repeatable).'),
        },
        config => run(lkgModule, module => module.lkg.promote({ from: config.from, source: config.source, binaries: !config.noBinaries, tests: config.tests })),
      ).pipe(described('lkg promote')),
      Command.make(
        'rollback',
        {
          id: Argument.optional(Argument.String('id')).pipe(
            Argument.withDescription('A stored build id or unique prefix (`notre lkg list`); default the previous one.'),
          ),
          force: Flag.Boolean('force').pipe(
            Flag.withDefault(false),
            Flag.withDescription('Roll back even when the data has migrations that build does not know.'),
          ),
        },
        config => run(lkgModule, module => module.lkg.rollback({ id: config.id, force: config.force })),
      ).pipe(described('lkg rollback')),
      Command.make(
        'install-shim',
        { dir: Flag.optional(Flag.String('dir')).pipe(Flag.withDescription('Directory on PATH for notre-lkg (default ~/.local/bin).')) },
        config => run(lkgModule, module => module.lkg.installShim({ dir: config.dir })),
      ).pipe(described('lkg install-shim')),
      Command.make(
        'config',
        {
          autoFallback: Flag.optional(Flag.Literals('auto-fallback', ['on', 'off'] as const)).pipe(
            Flag.withDescription('on: re-run the LKG with the same arguments when notre crashes before a command.'),
          ),
          keep: Flag.optional(Flag.Int('keep')).pipe(Flag.withDescription('Stored builds kept for rollback, the current one included (1-100, default 3).')),
          gateTests: Flag.optional(Flag.String('gate-tests')).pipe(
            Flag.withDescription('Comma-separated vitest files the gate runs from the checkout ("" clears).'),
          ),
        },
        config => run(lkgModule, module => module.lkg.configure({ autoFallback: config.autoFallback, keep: config.keep, gateTests: config.gateTests })),
      ).pipe(described('lkg config')),
    ]),
  )

const status = Command.make(
  'status',
  {
    ...remoteFlags,
    probe: Flag.Boolean('probe').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'Ask the peers this installation reaches what they run now (a couple of seconds per peer), instead of reporting cached and paired places only.',
      ),
    ),
  },
  config =>
    run(
      () => import('./commands/status.ts'),
      module => module.runStatus(targetOf(config), config.probe),
    ),
).pipe(described('status'))

const guide = Command.make(
  'guide',
  {
    chapter: Argument.optional(Argument.String('chapter')).pipe(Argument.withDescription('A chapter, or `commands` for the command table.')),
    group: Argument.optional(Argument.String('group')).pipe(Argument.withDescription('With `commands`: one command group.')),
  },
  config =>
    run(
      () => import('./commands/guide.ts'),
      module => module.runGuide({ chapter: Option.getOrUndefined(config.chapter), group: Option.getOrUndefined(config.group) }),
    ),
).pipe(described('guide'))

const completions = Command.make('completions', { shell: Argument.Literals('shell', shells).pipe(Argument.withDescription('bash | zsh | fish.')) }, config =>
  run(
    () => import('./commands/completion-scripts.ts'),
    module => module.printScript(config.shell),
  ),
).pipe(described('completions'))

const tuiColors = ['auto', 'truecolor', '256', '16', 'none'] as const

/**
 * `notre tui`, thin when a shared server may serve this project and in-process otherwise: the same fallback the REPL has.
 * Without `--url`, `runLocalTui` starts the loop at once and attaches or boots behind it; with `--url`, `runThinTui`
 * answers `false` for a plain `notre serve` and the `--url` client runs. Every other failure is a hint, never a silent
 * boot of a second runtime.
 *
 * The frame a previous session left is painted first (`@notrecode/tui/first-paint`: one file read, one paint, none of the
 * TUI's 229 KB index), so a person reads the app while the attach or the boot runs. A refused `--url`, a thin client that
 * cannot connect or a boot that fails then hands the shell its screen back before the hint prints.
 */
const tuiCommand = Effect.fn('tui command')(function* (options: {
  readonly url: string | undefined
  readonly tokenEnv: string | undefined
  readonly color: string | undefined
  readonly mouse: boolean | undefined
  readonly hot: boolean | undefined
}) {
  const argv = [
    ...(options.url === undefined ? [] : ['--url', options.url]),
    ...(options.tokenEnv === undefined ? [] : ['--token-env', options.tokenEnv]),
    ...(options.color === undefined ? [] : ['--color', options.color]),
    ...(options.mouse === undefined ? [] : [options.mouse ? '--mouse' : '--no-mouse']),
  ]
  const env = yield* Effect.flatMap(Host, host => host.env)
  const painted = yield* Effect.flatMap(
    Effect.promise(() => import('@notrecode/tui/first-paint')),
    module =>
      module.firstPaint({ argv, env }).pipe(
        Effect.provide(rawTerminal),
        Effect.map(frame => (frame === false ? false : { mouse: frame.mouse, exit: module.Paint.exit })),
      ),
  )
  // Once the loop runs it leaves the alternate screen itself; leaving it twice would move the cursor back over the hint.
  const loopOwnsScreen = yield* Ref.make(false)
  const rest = Effect.gen(function* () {
    // `--hot` serves this checkout's modules, which a shared server's connection cannot do: it runs in-process. Without
    // `--url` the loop starts before the shared server or the kernel answers (`runLocalTui`).
    const url = options.url
    const thin =
      options.hot === true
        ? false
        : yield* Effect.flatMap(
            Effect.promise(() => import('./shared-server/thin-tui.ts')),
            module =>
              url === undefined
                ? module.runLocalTui({
                    ...options,
                    onLoop: Ref.set(loopOwnsScreen, true),
                    inProcess: boot =>
                      Effect.flatMap(
                        Effect.promise(() => import('./commands/tui.ts')),
                        module => module.inProcessConnection(boot),
                      ),
                  })
                : module.runThinTui({ ...options, url }),
          ).pipe(Effect.mapError(cliErrors.renderError))
    if (thin) return
    return yield* run(
      () => import('./commands/tui.ts'),
      module => module.tui(options),
    )
  })
  if (painted === false) return yield* rest
  const exit = painted.exit({ mouse: painted.mouse })
  return yield* rest.pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (yield* Ref.get(loopOwnsScreen)) return
        const terminal = yield* Terminal.Terminal
        yield* terminal.display(exit)
      }).pipe(Effect.provide(rawTerminal), Effect.ignore),
    ),
  )
})

const tui = Command.make(
  'tui',
  {
    url: Flag.optional(Flag.String('url')).pipe(
      Flag.withDescription(
        'Drive a server started with `notre serve` instead of this installation; a server `notre servers add` paired supplies its own token.',
      ),
    ),
    tokenEnv: Flag.optional(Flag.String('token-env')).pipe(
      Flag.withDescription('The environment variable holding the server token (default NOTRECODE_TOKEN).'),
    ),
    color: Flag.optional(Flag.Literals('color', tuiColors)).pipe(Flag.withDescription('Color depth; auto reads NO_COLOR, COLORTERM and TERM.')),
    mouse: Flag.optional(Flag.Boolean('mouse')).pipe(
      Flag.withDescription('Clicks and wheel scrolling (default: the tui.mouse setting, on); --no-mouse leaves plain drag to select text.'),
    ),
    hot: Flag.optional(Flag.Boolean('hot')).pipe(
      Flag.withDescription(
        "Serve this checkout's screen modules through Vite: saving one swaps it into the running TUI and keeps its state (development only).",
      ),
    ),
  },
  config =>
    tuiCommand({
      url: Option.getOrUndefined(config.url),
      tokenEnv: Option.getOrUndefined(config.tokenEnv),
      color: Option.getOrUndefined(config.color),
      mouse: Option.getOrUndefined(config.mouse),
      hot: Option.getOrUndefined(config.hot),
    }),
).pipe(described('tui'))

/**
 * `notre -r` / `notre --resume` with no id asks for the picker. An Effect CLI flag always reads a value, so the argv rewrites
 * the bare flag to `--resume=`: the empty string is the picker request, and no thread id is ever empty.
 */
const normalizeBareResume = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const end = args.indexOf('--')
  const head = end === -1 ? args : args.slice(0, end)
  const tail = end === -1 ? [] : args.slice(end)
  return [
    ...head.map((arg, index) => {
      if (arg !== '-r' && arg !== '--resume') return arg
      const next = head[index + 1]
      return next === undefined || next.startsWith('-') ? '--resume=' : arg
    }),
    ...tail,
  ]
}

/**
 * `notre -p …` is the cli-headless plugin's `headless` command: `-p`/`--print` is dropped and the word put first, so the
 * root keeps no turn code. `--detach` stays the core shared-server door (it boots nothing here), so it is left alone.
 */
const printToHeadless = (args: ReadonlyArray<string>): ReadonlyArray<string> => {
  const end = args.indexOf('--')
  const head = end === -1 ? args : args.slice(0, end)
  if (!head.some(arg => arg === '-p' || arg === '--print') || head.includes('--detach')) return args
  return ['headless', ...args.filter((arg, index) => (end !== -1 && index >= end) || (arg !== '-p' && arg !== '--print'))]
}

/** The picker request `normalizeBareResume` leaves in the flag's value. */
const bareResume = (resume: string | undefined): boolean => resume === ''

/** The thread id a `--resume` value names: none for the picker, the whole value otherwise (a prefix resolves in threads.get). */
const resumeThreadId = (resume: string | undefined): string | undefined => (resume === undefined || resume === '' ? undefined : resume)

/**
 * `notre repl`, bare `notre` and `notre "<prompt>"`: the shared server's client when one may serve this project
 * (`cli.sharedServer`), the in-process REPL otherwise. `runThinRepl` answers `false` for `off`, no daemon under `attach`,
 * a failure to reach one, `--safe`, `--profile` and an LKG rollback; every other failure is a hint, never a silent second
 * runtime.
 */
const replCommand = Effect.fn('repl command')(function* (options: {
  readonly agent: string | undefined
  readonly model: string | undefined
  readonly thread: string | undefined
  readonly continueLast: boolean
  readonly resumePick: boolean
  readonly initialPrompt: string | undefined
}) {
  if (options.continueLast && (options.thread !== undefined || options.resumePick))
    return yield* cliErrors.failure(
      '-c and --resume both pick a thread',
      'Use one: -c for the latest thread here, --resume [<id>] for a given thread or a picker.',
      'invalid_value',
    )
  const thin = yield* Effect.flatMap(
    Effect.promise(() => import('./shared-server/thin-repl.ts')),
    module =>
      module.runThinRepl({
        repl: options,
        inProcess: Effect.flatMap(
          Effect.promise(() => import('./commands/repl.ts')),
          repl => repl.inProcessRepl,
        ).pipe(Effect.mapError(cliErrors.renderError)),
      }),
  ).pipe(Effect.mapError(cliErrors.renderError))
  if (thin) return
  return yield* run(
    () => import('./commands/repl.ts'),
    module => module.runRepl(options),
  )
})

const repl = Command.make(
  'repl',
  {
    agent: agentFlag,
    model: modelFlag,
    continueLast: Flag.Boolean('continue').pipe(
      Flag.withAlias('c'),
      Flag.withDefault(false),
      Flag.withDescription('Continue the most recent thread of this project.'),
    ),
    resume: Flag.optional(Flag.String('resume')).pipe(
      Flag.withAlias('r'),
      Flag.withDescription('Open this thread id (a unique prefix is enough); without an id, pick from this project’s recent threads.'),
    ),
  },
  config =>
    replCommand({
      agent: Option.getOrUndefined(config.agent),
      model: Option.getOrUndefined(config.model),
      thread: resumeThreadId(Option.getOrUndefined(config.resume)),
      continueLast: config.continueLast,
      resumePick: bareResume(Option.getOrUndefined(config.resume)),
      initialPrompt: undefined,
    }),
).pipe(described('repl'))

/** Bare `notre` and `notre -p`: the REPL on a terminal, one headless turn with -p, help otherwise (plan 13 decision 1). */
const root = {
  prompt: Argument.optional(Argument.String('prompt')).pipe(
    Argument.withDescription('With -p: the prompt (- or omitted: read stdin). On a terminal: the first REPL message.'),
  ),
  print: Flag.Boolean('print').pipe(Flag.withAlias('p'), Flag.withDefault(false), Flag.withDescription('Headless: run one turn and print the result.')),
  detach: Flag.Boolean('detach').pipe(
    Flag.withDefault(false),
    Flag.withDescription('With -p: submit the turn to the running shared server and exit, printing the thread id (`notre server restart` starts one).'),
  ),
  continueLast: Flag.Boolean('continue').pipe(
    Flag.withAlias('c'),
    Flag.withDefault(false),
    Flag.withDescription('Continue the most recent thread of this project.'),
  ),
  resume: Flag.optional(Flag.String('resume')).pipe(
    Flag.withAlias('r'),
    Flag.withDescription(
      'Continue this thread id (a unique prefix is enough); without an id, pick from this project’s recent threads, or continue the most recent one when there is no terminal to pick from.',
    ),
  ),
  agent: agentFlag,
  model: modelFlag,
}

const visibleNames = [...new Set(visibleCommands.map(entry => entry.path.split(' ')[0] ?? '').filter(name => name.length > 0))]

/**
 * How `cli.barePrompt` reads a word that names no command: `explicit` (the default) refuses it and names the forms that do
 * start a turn, `chat` opens the REPL with the word as its first message. One setting, one sentence: the guard and the root
 * handler both print it, so the spelling a refused command line is told to copy is the one that works in this installation.
 */
const promptForms = (text: string, bare: 'explicit' | 'chat'): string =>
  bare === 'chat'
    ? `notre -- ${text} (or quote it: notre "${text}")`
    : `notre -p "${text}" (one headless turn, prints the answer) or notre chat "${text}" (a turn on a new thread); notre repl opens a session`

/** `cli.barePrompt`, read from `<home>/config.json` without a boot: what a word that names no command means here. */
const barePromptOf = commandAliases
  .readConfig()
  .pipe(Effect.map(config => config.barePrompt))
  .pipe(Effect.orElseSucceed(() => 'explicit' as const))

/**
 * The refusal for words that name no command under `cli.barePrompt: explicit`: the commands the words are close to, then
 * the forms that do start a turn. A prompt never starts one here by itself (owner decision 2026-12-01: a guessed or
 * mistyped command used to create a thread and spend tokens), so the hint has to leave the reader two working ways out.
 */
const refuseBarePrompt = (text: string) => {
  const close = visibleNames.filter(name => name.startsWith(text.slice(0, 2)) || text.startsWith(name.slice(0, 3)))
  return cliErrors.failure(
    `unknown command "${text}"`,
    `${close.length === 0 ? '' : `Did you mean ${close.join(', ')}? `}Run \`notre --help\` for the commands. To send it as a prompt: ${promptForms(text, 'explicit')}.`,
    'unknown_command',
  )
}

/** A word that is neither a command nor a -p prompt: say what was probably meant instead of starting a turn. */
const unknownCommand = (word: string) => refuseBarePrompt(word)

/**
 * `--detach` is a one-shot flag, so both sites that meet it where it does not apply say the same thing: the root command
 * when no `-p` is given, and a subcommand that never declared it (`notre chat --detach`, which used to be answered with
 * "Did you mean --attach" — CLI dogfood 2026-12-01, 4). Only the tail names what that command does instead.
 */
const detachRefusal = (tail: string, code: ErrorCode) =>
  cliErrors.failure('--detach only applies to a one-shot prompt', `Run \`notre -p "<prompt>" --detach\`; ${tail}`, code)

/** `cli.defaultInterface` from the installation's config.json, read without booting; anything unreadable means the REPL. */
const defaultInterface = Effect.gen(function* () {
  const env = yield* Effect.flatMap(Host, host => host.env)
  const setting = yield* Effect.promise(() => import('./shared-server/setting.ts'))
  return yield* setting.readDefaultInterface({ env })
})

const rootHandler = Effect.fn('root handler')(function* (config: {
  readonly prompt: Option.Option<string>
  readonly print: boolean
  readonly detach: boolean
  readonly continueLast: boolean
  readonly resume: Option.Option<string>
  readonly agent: Option.Option<string>
  readonly model: Option.Option<string>
}) {
  const prompt = Option.getOrUndefined(config.prompt)
  if (config.continueLast && Option.isSome(config.resume))
    return yield* cliErrors.failure(
      '-c and --resume both pick a thread',
      'Use one: -c for the latest thread here, --resume [<id>] for a given thread or a picker.',
      'invalid_value',
    )
  if (config.detach && !config.print) return yield* detachRefusal('`notre` on its own opens the REPL.', 'invalid_value')
  // A `-p` without `--detach` never reaches the root: `printToHeadless` hands it to the cli-headless plugin.
  if (config.print)
    return yield* run(
      () => import('./shared-server/detach.ts'),
      module =>
        module.detachPrompt({
          prompt,
          thread: Option.getOrUndefined(config.resume),
          continueLast: config.continueLast,
          agent: Option.getOrUndefined(config.agent),
          model: Option.getOrUndefined(config.model),
        }),
    )
  const stdio = yield* Stdio.Stdio
  const interactive = (yield* stdio.stdinIsTerminal) && (yield* stdio.stdoutIsTerminal)
  // `cli.barePrompt: explicit` (the default) refuses a prompt here too, so the answer is the same whether the words came
  // before or after `--`: one refusal, one hint, on a terminal and in a pipe alike. The guard refused the plain spellings
  // before any boot; this catches what it leaves to the parser (`notre -- <prompt>`, a word after a global flag).
  if (prompt !== undefined && (yield* barePromptOf) === 'explicit') return yield* unknownCommand(prompt)
  if (!interactive) {
    if (prompt !== undefined) return yield* unknownCommand(prompt)
    // The same screen `notre --help` prints, from the same tables: a bare `notre` in a pipe is a person asking what to do.
    const generated = yield* generatedFor.args(['--help'])
    const out = yield* Output
    return yield* out.line(helpTiers.render({ generated }))
  }
  // `cli.defaultInterface: tui` opens the full-screen UI; a prompt, an agent, a model, -c or --resume keep the REPL.
  const plain = prompt === undefined && Option.isNone(config.agent) && Option.isNone(config.model) && !config.continueLast && Option.isNone(config.resume)
  if (plain && (yield* defaultInterface) === 'tui')
    return yield* tuiCommand({ url: undefined, tokenEnv: undefined, color: undefined, mouse: undefined, hot: undefined })
  return yield* replCommand({
    agent: Option.getOrUndefined(config.agent),
    model: Option.getOrUndefined(config.model),
    thread: resumeThreadId(Option.getOrUndefined(config.resume)),
    continueLast: config.continueLast,
    resumePick: bareResume(Option.getOrUndefined(config.resume)),
    initialPrompt: prompt,
  })
})

/** Every hand-written top-level command, in help order, by name: a subtree builds only the one an argv names. */
const builders = [
  ['status', (generated: Generated) => generatedCommands.attach(generated, status)],
  ['ops', (generated: Generated) => generatedCommands.attach(generated, ops)],
  ['repl', (generated: Generated) => generatedCommands.attach(generated, repl)],
  ['tui', (generated: Generated) => generatedCommands.attach(generated, tui)],
  ['guide', (generated: Generated) => generatedCommands.attach(generated, guide)],
  ['completions', (generated: Generated) => generatedCommands.attach(generated, completions)],
  ['serve', (generated: Generated) => generatedCommands.attach(generated, serve)],
  ['server', (generated: Generated) => server(generated)],
  ['plugins', (generated: Generated) => plugins(generated)],
  ['setup', (generated: Generated) => generatedCommands.attach(generated, setup)],
  ['trust', (generated: Generated) => trust(generated)],
  ['logs', () => logs],
  ['tools', (generated: Generated) => toolsGroup(generated)],
  ['tool', (generated: Generated) => generatedCommands.attach(generated, tool)],
  ['lkg', (generated: Generated) => lkg(generated)],
  ['upgrade', () => upgrade],
] as const

/** The top-level words the hand-written tree builds: a contributed row under one of them is a verb, never a second root. */
const ownRoots: ReadonlySet<string> = new Set(builders.map(([name]) => name))

const handWrittenNames: ReadonlySet<string> = new Set([...ownRoots, ...contributedRoots])

/**
 * The top-level command an argv names, after the leading boolean settings: a hand-written name (`op` is `ops`) or the
 * first word of a generated path or alias. Anything else (a prompt, a flag with a value, `__complete`, nothing) is
 * `undefined` and gets the whole tree: an unknown first word is the root's prompt, whose help lists every command.
 */
/** The `only` that matches no top-level command: `makeCli` builds the root command and its flags alone. */
const rootCommandOnly = ' '

const rootWord = (args: ReadonlyArray<string>, generated: Generated): string | undefined => {
  const word = args.find(arg => !leadingSettings.has(arg))
  if (word === undefined) return undefined
  if (word === 'op') return 'ops'
  if (handWrittenNames.has(word)) return word
  return generated.commands.some(command => command.path[0] === word || command.aliases.some(alias => alias[0] === word)) ? word : undefined
}

/**
 * The whole `notre` tree for one set of generated commands: hand-written groups merge the generated verbs under their
 * path, hand-written leaves without arguments take them as subcommands, and groups only exposure fills come last.
 * `only`: build just that top-level command (`rootWord`); its help and parse are the same as in the whole tree.
 */
const makeCli = (
  generated: Generated,
  only?: string,
  parsers?: Effect.Success<ReturnType<typeof contributedTree.parsers>>,
  coreOnly = false,
  aliases?: AliasTable,
) => {
  // The letters this invocation may type, for the build below: every factory calls `described`, which reads it. Building a
  // tree is synchronous, and every call sets it, so nothing is left behind for the next build.
  building = aliases ?? commandAliases.declaredOnly
  buildingParsers = parsers ?? new Map()
  try {
    const handWritten = builders.filter(([name]) => only === undefined || name === only).map(([, build]) => build(generated))
    const declared = coreOnly ? handWritten : [...handWritten, ...contributedTree.build(generated, only, parsers, ownRoots)]
    const onlyGenerated = only !== undefined && handWrittenNames.has(only) ? [] : generatedCommands.topLevel(generated, handWrittenNames, only)
    // `withHandler` must come before `withSubcommands`: the later combinator owns parsing, and a handler added after the
    // subcommands would be the one that always runs (effect/cli 4.1.5).
    return Command.make('notre', root, rootHandler).pipe(
      Command.withDescription(describeCommand('')),
      Command.withGlobalFlags([jsonSetting, quietSetting, noColorSetting, safeSetting, verboseSetting]),
      Command.withSubcommands(onlyGenerated.length === 0 ? declared : [...declared, { group: generatedCommands.heading, commands: onlyGenerated }]),
    )
  } finally {
    building = commandAliases.declaredOnly
    buildingParsers = new Map()
  }
}

/**
 * `make`: the tree for one set of generated commands; `handWritten`: the tree alone (tests, the table invariants), built
 * on call so importing this module builds no tree.
 */
export const cliTree = {
  make: makeCli,
  handWritten: () => makeCli(generatedCommands.none),
  core: () => makeCli(generatedCommands.none, undefined, undefined, true),
  rootWord,
}

const usageCodeOf = (tag: string): ErrorCode | undefined => {
  switch (tag) {
    case 'UnrecognizedOption':
      return 'unknown_option'
    case 'DuplicateOption':
    case 'InvalidValue':
    case 'ValidationError':
      return 'invalid_value'
    case 'MissingOption':
    case 'MissingArgument':
      return 'missing_required'
    case 'UnexpectedArgument':
      return 'unexpected_argument'
    case 'UnknownSubcommand':
      return 'unknown_command'
    default:
      return undefined
  }
}

/** The global flags a mistyped one may have meant: `--profile` is read before Effect CLI, the rest are global flags. */
const globalFlags = ['--json', '--quiet', '--verbose', '--no-color', '--help', '--version', '--safe', '--profile']

/** The flag the first unrecognized option probably meant, when Effect CLI found no local flag to suggest. */
const globalFlagSuggestion = (error: CliError.ShowHelp): string | undefined => {
  const [first] = error.errors
  if (first?._tag !== 'UnrecognizedOption' || first.suggestions.length > 0) return undefined
  return mistypedCommand({ words: [first.option], paths: globalFlags.map(flag => [flag]) })?.suggestion
}

/** effect/cli's parse errors become the same `CliFailure` every other error is: one renderer, exit 2. */
/**
 * The parser spells a missing word its own way (`Missing required argument: thread`); the generated commands say
 * `notre threads show needs <thread>`. One shape for one mistake: read the parser's word back into that spelling, so both
 * channels of the same command answer alike (QA 2026-11-28, 17).
 */
const missingSpelling = (message: string): string | undefined => {
  const argument = /^Missing required argument: (.+)$/u.exec(message)
  if (argument?.[1] !== undefined) return `<${argument[1]}>`
  const option = /^Missing required option: (.+)$/u.exec(message)
  return option?.[1] === undefined ? undefined : `--${option[1].replace(/^--/u, '')}`
}

const fromParseError = Effect.fn('from parse error')(function* (error: CliError.ShowHelp) {
  const formatter = yield* CliOutput.Formatter
  const [first] = error.errors
  const path = error.commandPath.join(' ')
  // `--detach` is the root command's one-shot flag: anywhere else it is not a mistyped flag of that command, and the
  // nearest local flag (`notre chat --attach`) does something else entirely.
  if (first?._tag === 'UnrecognizedOption' && first.option === '--detach')
    return yield* detachRefusal(`\`${path}\` runs the turn in this process.`, 'unknown_option')

  const formatted = error.errors.map(each =>
    formatter
      .formatCliError(each)
      .replace(/^\s*(?:error:\s*)?/iu, '')
      .trim(),
  )
  const spelled = formatted.map(missingSpelling)
  const message = spelled.length > 0 && spelled.every(each => each !== undefined) ? `${path} needs ${spelled.join(', ')}` : formatted.join('; ')
  const suggestion = globalFlagSuggestion(error)
  const hint = `Run \`${path} --help\` for its arguments and flags; \`notre guide commands\` lists every command.`
  return cliErrors.failure(
    message.length === 0 ? `invalid invocation of ${path}` : message,
    suggestion === undefined ? hint : `Did you mean ${suggestion}? ${hint}`,
    usageCodeOf(first?._tag ?? '') ?? 'invalid_value',
  )
})

/** Help and version go to stdout through `Output`; invalid invocations are rendered by `main` from the failure. */
const presenterFor = (out: typeof Output.Service, afterHelp?: string) =>
  CliOutput.layerPresenter({
    present: event =>
      Effect.gen(function* () {
        const formatter = yield* CliOutput.Formatter
        if (event._tag === 'Help') {
          yield* out.line(formatter.formatHelpDoc(event.helpDoc))
          if (afterHelp !== undefined) yield* out.line(afterHelp)
          return
        }
        if (event._tag === 'Version') return yield* out.line(`${event.name} ${event.version}`)
      }),
  })

export interface RunCliOptions {
  /** Defaults: not a terminal, so no color (tests). `main.ts` passes the process's real answers. */
  readonly environment?: SettingsEnvironment
}

/** The command words of one argv: after the leading settings, up to the first flag; `undefined` for an explicit prompt (`--`, `-p`). */
const typedCommandWords = (args: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  if (args.includes('--') || args.includes('-p') || args.includes('--print')) return undefined
  const start = args.findIndex(arg => !leadingSettings.has(arg))
  if (start === -1) return []
  const rest = args.slice(start)
  const end = rest.findIndex(arg => arg.startsWith('-'))
  return end === -1 ? rest : rest.slice(0, end)
}

/** The argv when it is its command path alone: no argument and no flag (`notre chat`, `notre context`). */
const bareCommand = (args: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const words = typedCommandWords(args)
  if (words === undefined || words.length === 0) return undefined
  const start = args.findIndex(arg => !leadingSettings.has(arg))
  return start !== -1 && args.length - start === words.length ? words : undefined
}

/**
 * The argv with its command words spelled out (`t l` → `threads list`), so the guard, the manifest's group choice, the
 * help and the parser all read the words the declarations name and no reader has to guess what a letter meant. Only the
 * run of words after the leading settings and before the first flag is touched: a flag's value, a `--` prompt and the
 * words `notre __complete` is asked about stay exactly as typed.
 */
const expandAliases = (args: ReadonlyArray<string>, table: AliasTable): ReadonlyArray<string> => {
  const start = args.findIndex(arg => !leadingSettings.has(arg))
  if (start === -1) return args
  const flag = args.findIndex((arg, index) => index >= start && arg.startsWith('-'))
  const stop = flag === -1 ? args.length : flag
  return [...args.slice(0, start), ...table.expand(args.slice(start, stop)), ...args.slice(stop)]
}

/** Every hand-written command path and group, so an unknown word can be compared to them before any runtime boots. */
const handWrittenPaths: ReadonlyArray<ReadonlyArray<string>> = [
  ['op'], // `ops` alias (`Command.withAlias`)
  ...visibleCommands.map(entry => entry.path.split(' ')),
  ...Object.keys(commandGroups).map(path => path.split(' ')),
].filter(path => (path[0] ?? '').length > 0)

/** Every path and alias of a generated command set, to judge a word once the exposed table is known. */
const generatedPathsOf = (generated: Generated): ReadonlyArray<ReadonlyArray<string>> =>
  generated.commands.flatMap(command => [command.path, ...command.aliases])

/** What the pre-boot guard knows about generated commands: their paths, whether the cached manifest is current, and where it came from. */
interface GeneratedCommandsKnown {
  readonly paths: ReadonlyArray<ReadonlyArray<string>>
  readonly current: boolean
  /** The list is the built-in snapshot: a default installation's commands, not this project's. */
  readonly fromSnapshot: boolean
  /** The letters the placed generated verbs derive (`threads list` → `l`), so an alias expands without a boot. */
  readonly aliases?: ReadonlyArray<CommandAlias>
}

const cachedGenerated = Effect.gen(function* () {
  const { exposedManifest } = yield* Effect.promise(() => import('./exposed/manifest.ts'))
  const { exposedPlan } = yield* Effect.promise(() => import('./exposed/plan.ts'))
  const manifest = yield* exposedManifest.inspect

  // Which plugin serves each operation, for the recovery path a failure prints: `origin` read here, because a command
  // renders its own failure where it happens and the printer cannot add it afterwards. No manifest, no claim.
  cliErrors.printWith({ owners: cliErrors.ownersOf(manifest.operations) })
  // The built-in snapshot lists a default installation's commands, so it lacks the group a project's config enables
  // (`dsh`, from `dsh-compat`). Only this project's own manifest may condemn a word: a snapshot-sourced list judges none.
  // One plan for all four: every `notre` start reads its words and letters before it parses, so deriving them once keeps
  // that read cheap.
  const declarations = exposedPlan.declarations({ operations: manifest.operations })
  return {
    paths: manifest.fromSnapshot ? [] : declarations.paths,
    // A shorthand is a spelling, not a claim about this installation's commands: the snapshot derives them too.
    aliases: declarations.aliases,
    // A configured letter may address an operation (`{"i": "inbox.list"}`): the word it answers at is read here, before
    // anything parses.
    targets: declarations.targets,
    // A letter two plugins claimed that nobody settled: `notre --help` and `notre doctor` name it with the key that fixes it.
    clashes: declarations.clashes,
    current: manifest.fresh,
    fromSnapshot: manifest.fromSnapshot,
    manifest,
  }
}).pipe(Effect.orElseSucceed(() => ({ paths: [], aliases: [], targets: {}, clashes: [], current: false, fromSnapshot: true, manifest: undefined })))

/** What this installation says about one plugin id, read from the files and this build's declarations: no boot. */
const pluginStateOf = (id: string) =>
  Effect.gen(function* () {
    const { pluginState } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
    return yield* pluginState(id)
  }).pipe(Effect.orElseSucceed(() => 'absent' as const))

/** The plugin this installation has off that declares this command line, from the declarations alone: no boot. */
const offOwnerOf = (words: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { offOwnerOf } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
    return yield* offOwnerOf(words)
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The refusal a plugin's own declaration gives for a typed line while it is off, with this installation's home filled in.
 * A declaration that names none leaves the guard's generic line (`off-plugin.ts`), so a plugin keeps its own words only
 * where it wrote them.
 */
const whenOffOf = (id: string, words: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spelled = contributedIndex.filter(
      entry =>
        entry.plugin === id && entry.whenOff !== undefined && entry.path.length <= words.length && entry.path.every((word, index) => word === words[index]),
    )
    const longest = spelled.toSorted((left, right) => right.path.length - left.path.length)[0]
    if (longest?.whenOff === undefined) return undefined
    const { locate } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
    const where = yield* locate

    return {
      message: longest.whenOff.message.replaceAll('{home}', where.home),
      hint: longest.whenOff.hint.replaceAll('{home}', where.home),
    }
  }).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The plugin a typed command line belongs to while it is off. A word that names a plugin of this installation is that
 * plugin (`notre watchtower`); otherwise it is the built-in whose declaration spells the line — `notre traces` is the tracing
 * plugin's group, `notre codemode run` codemode's `codemode.run`. Every answer comes from
 * the declarations (`./exposed/manifest.ts`), never from a group's spelling: `accounts` is `ai-accounts`.
 */
const offPluginFor = Effect.fn('off plugin for')(function* (
  words: ReadonlyArray<string>,
): Effect.fn.Return<OffPlugin | undefined, never, FileSystem.FileSystem | Path.Path> {
  const [word = ''] = words
  const named = yield* pluginStateOf(word)
  if (named === 'disabled' || named === 'builtin-off') {
    // A plugin word below which the plugin declares the whole line names that line (`notre codemode run` is codemode's
    // `codemode.run`), unless a hand-written group owns the words: `notre drop list` is the drop group's, and its own
    // refusal names the group (`refuseMistypedCommand` leaves it to that group's parser).
    const handWrittenBelow = handWrittenPaths.some(path => path.length > 1 && path[0] === word)
    const owner = words.length > 1 && !handWrittenBelow ? yield* offOwnerOf(words) : undefined
    const whenOff = yield* whenOffOf(word, words)

    return {
      id: word,
      command: `notre ${owner?.plugin === word ? words.join(' ') : word}`,
      state: named,
      ...(whenOff === undefined ? {} : { whenOff }),
    }
  }
  const owner = yield* offOwnerOf(words)
  if (owner === undefined) return undefined
  const whenOff = yield* whenOffOf(owner.plugin, words)

  return {
    id: owner.plugin,
    command: `notre ${words.join(' ')}`,
    state: owner.state,
    declared: true,
    ...(whenOff === undefined ? {} : { whenOff }),
  }
})

/**
 * A typed line the tables know. A group word alone (`notre watchtower`) is not one: the paths carry a group so a word below
 * it is not refused (`notre threads export`), yet a group runs only through its commands, or through its own command when it
 * has one (`notre threads`). With nothing left behind it — a plugin turned off — the word is judged like any other.
 */
const isKnownLine = (words: ReadonlyArray<string>, paths: ReadonlyArray<ReadonlyArray<string>>) =>
  isKnownCommand(words, paths) && !(words.length === 1 && commandEntry(words[0] ?? '') === undefined && commandGroups[words[0] ?? ''] !== undefined)

/**
 * A group the command table declares and no command serves is not a command (QA M4: `notre traces`, `notre layout`): the
 * plugin that owns the word is off in this installation, so the refusal names that plugin and the one command that turns
 * it on instead of printing the root's REPL help or offering to spend a model turn on the word. A declared word no plugin
 * claims (`layout`, a summary with nothing behind it) names the whole command list: never a dead end, never the root help.
 */
const refuseUnservedGroup = Effect.fn('refuse unserved group')(function* (options: {
  readonly args: ReadonlyArray<string>
  readonly generated: Generated
}): Effect.fn.Return<void, CliFailure, CliRequirements> {
  const words = typedCommandWords(options.args)
  const [word = ''] = words ?? []
  if (word === '') return
  if (!helpTiers.unservedGroups({ entries: commandTable, groups: commandGroups, generated: options.generated }).has(word)) return
  const owner = yield* offOwnerOf([word])
  if (owner === undefined) {
    // Nothing declares the word: a summary somebody wrote for commands no plugin here contributes.
    const state = yield* pluginStateOf(word)
    if (state !== 'disabled' && state !== 'builtin-off')
      return yield* Effect.fail(
        cliErrors.failure(
          `notre ${word} is not a command: nothing in this build serves the ${word} group`,
          `notre --help --all lists every command this build has, and notre plugins list shows which plugins are on: one that contributes the group appears there once it is enabled.`,
          'unknown_command',
        ),
      )
    const whenOff = yield* whenOffOf(word, words ?? [word])
    return yield* Effect.fail(offPluginFailure({ id: word, command: `notre ${word}`, state, ...(whenOff === undefined ? {} : { whenOff }) }))
  }
  // Declared and off: the plugin, and the command that turns it on (the same answer or refuseMistypedCommand gives).
  const whenOff = yield* whenOffOf(owner.plugin, words ?? [word])
  return yield* Effect.fail(offPluginFailure({ id: owner.plugin, command: `notre ${word}`, state: owner.state, ...(whenOff === undefined ? {} : { whenOff }) }))
})

/** Whether this installation's config names a plugin of its own, read from the config files: no boot. */
const configNamesPlugins = Effect.gen(function* () {
  const { configNamesPlugins } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
  return yield* configNamesPlugins
}).pipe(Effect.orElseSucceed(() => false))

/**
 * The command a typed line names: the longest prefix of its words the table holds, so a line with its arguments
 * (`notre drop send phone`) is the command `drop send`, whose entry says who writes it.
 */
const declaredCommand = (words: ReadonlyArray<string>): CommandEntry | undefined => {
  for (let length = words.length; length > 0; length -= 1) {
    const entry = commandEntry(words.slice(0, length).join(' '))
    if (entry !== undefined) return entry
  }
  return undefined
}

/**
 * A bare `notre` that names no command is not a prompt: `cli.barePrompt: explicit` (the default) refuses it and names the
 * forms that do start a turn, `chat` keeps the older behaviour (the word is the REPL's first message). A typo must not cost
 * a runtime boot either way. The refusal is a usage failure (exit 2), and its hint names the command that was meant.
 *
 * Before a boot the guard only knows the hand-written tree plus the cached manifest. A hand-written group merges generated
 * verbs under its path (`notre threads export`), so a word below one cannot be judged unless that manifest is current:
 * defer there and `runCli` asks again with the table its boot built. Refusing on a cold or stale cache made a real
 * generated command look like a typo (`export` → `import`).
 */
const refuseMistypedCommand = Effect.fn('refuse mistyped command')(function* <Known extends GeneratedCommandsKnown, R>(options: {
  readonly args: ReadonlyArray<string>
  /** `cli.barePrompt` of this installation: what a word that names no command means here. */
  readonly barePrompt: 'explicit' | 'chat'
  /** Read only when the words are not all hand-written, so a known command never pays for the manifest. */
  readonly generated: Effect.Effect<Known, never, R>
}): Effect.fn.Return<Known | undefined, CliFailure, R | FileSystem.FileSystem | Path.Path> {
  const words = typedCommandWords(options.args)
  if (words === undefined || words.length === 0) return
  const generated = yield* options.generated
  const asksForHelp = options.args.some(arg => arg === '--help' || arg === '-h')
  const asksForACommand = words.length > 1 || asksForHelp
  const paths = [...handWrittenPaths, ...generated.paths]
  /**
   * A command the whole table knows (`notre hello greet Ada`, a generated command) is not judged at all; the boot's table
   * is what knows it, and it is the one that answers. The commands this build hand-writes for a plugin's operations are
   * the exception (`notre drop list` is in the table whether or not the drop plugin is on, so it would otherwise boot and
   * report the operation id): those are judged below. `--help` is a question about a command, not a call, so the table
   * answers it even then, and a command a plugin contributes (`notre budgets set`) answers for its own plugin.
   */
  const entry = declaredCommand(words)
  // The interactive word alone: what opens does not depend on a plugin. Generated verbs below it (`notre tui tools`) are judged.
  if (entry?.interactive === true && words.length === 1) return generated
  const handWrittenForAPlugin = entry !== undefined && entry.plugin === undefined && !asksForHelp
  const known = isKnownLine(words, paths)
  if (known && !handWrittenForAPlugin) return generated
  const mistyped = mistypedCommand({ words, paths })
  /**
   * A root word one keystroke from a command (or a prefix of one) is a typo whether or not this process has read the
   * installation's table; a looser guess waits for it, because the word may be a command a plugin adds. A word below a
   * group waits too, unless the table is current: that is where generated verbs live (`notre threads export`).
   */
  const certainTypo = mistyped !== undefined && mistyped.certain && (mistyped.index === 0 || generated.current)
  const [word = ''] = words
  const namesAGroup = isKnownCommand([word], paths)
  // A command line this installation turned off is the command the person expected: name the plugin and the command
  // that turns it on, before the word is guessed as a typo and before the parser or the root answers in its own words.
  // A line no table declares, below a hand-written group (`notre drop lsit`), stays that group's business instead: its
  // parser knows the verbs and suggests one. A prompt takes one argv (`notre "explain this"`) and is no command path, so
  // it pays for no lookup.
  const mayBeACommand = word !== '' && !/\s/u.test(word)
  const off = mayBeACommand ? yield* offPluginFor(words) : undefined
  // A line the off plugin declares (`notre accounts list`) is its command even below a group it fills itself
  // (`notre accounts provision …`); a word only its group's name points at (`notre budgets lsit`) is the parser's typo.
  const parserJudgesBelow = !known && off?.declared !== true && handWrittenPaths.some(path => path.length > 1 && path[0] === word)
  if (off !== undefined && !parserJudgesBelow) return yield* Effect.fail(offPluginFailure(off))
  if (certainTypo) {
    const asPrompt = `${words.join(' ')}`
    return yield* Effect.fail(
      cliErrors.failure(
        `unknown command "${mistyped.word}"`,
        `Did you mean notre ${mistyped.suggestion}? To send it as a prompt anyway: ${promptForms(asPrompt, options.barePrompt)}. Run notre --help for every command.`,
        'unknown_command',
      ),
    )
  }
  // A word that names no command is a prompt only when the whole command line is that one word (`notre "explain this"`,
  // `notre hi`), and only while this installation still opts into it: under `cli.barePrompt: explicit` — the default —
  // the word is no more a command than a mistyped one, so it is refused here with the forms that do start a turn. That
  // judgment needs the current table for the same reason as the refusal below: the snapshot a cold home starts from
  // lists no generated verb, so `notre context` (a generated command) would look like a prompt. A second word, or
  // `--help`, asks for a command that does not exist in either mode.
  // Only the root word is judged here: once it names a command, the words after it are that command's arguments
  // (`notre context <threadId>`, `notre mode <thread> plan`), never command words the table has to list. A group's own
  // verbs (`notre threads list`) are the parser's business for the same reason: the table lists the operations a
  // command calls, not every subcommand a group builds.
  if (options.barePrompt === 'explicit' && generated.current && !asksForACommand && !namesAGroup && word !== '')
    return yield* Effect.fail(refuseBarePrompt(word))
  if (!generated.current || !asksForACommand || namesAGroup) return generated
  // A word the installation's config names as an installed plugin whose commands are missing from a current table: say
  // which plugin and how to get it back, instead of the generic line about plugins a first-run reader has no plugin in.
  const plugin = yield* pluginStateOf(word)
  if (plugin === 'enabled')
    return yield* Effect.fail(
      cliErrors.failure(
        `the ${word} plugin is installed, but its commands are not loaded`,
        `notre plugins history says what its file did; fix that file, or reinstall it with notre plugins update ${word}.`,
        'unknown_command',
      ),
    )
  // A snapshot-sourced list speaks for a default installation only, and this one names plugins of its own in its config:
  // the word may be a command they add once they load (`dsh`, from `dsh-compat`), so the snapshot's silence proves
  // nothing here and the parser answers instead of a refusal.
  if (generated.fromSnapshot) {
    const named = yield* configNamesPlugins
    if (named) return generated
  }
  const asPrompt = `${words.join(' ')}`
  return yield* Effect.fail(
    cliErrors.failure(
      `unknown command "${word}"`,
      `To send it as a prompt: ${promptForms(asPrompt, options.barePrompt)}. Run notre --help for every command; a plugin's own commands appear once its plugin is installed and enabled (notre plugins list).`,
      'unknown_command',
    ),
  )
})

/**
 * This installation's `cli.aliases`, read before anything parses (`<home>/config.json`, one small file read, no boot).
 * A file that cannot be read never keeps a command from running: the declared aliases run, and the problem is said once
 * with the setting that fixes it.
 */
const aliasesOf = Effect.fn('aliases of')(function* (): Effect.fn.Return<AliasConfig, never, CliRequirements> {
  const config = yield* commandAliases
    .readConfig()
    .pipe(
      Effect.catch(error =>
        Effect.succeed<AliasConfig>({ configured: undefined, barePrompt: 'explicit', problem: `${error.message}; the declared aliases run instead.` }),
      ),
    )
  if (config.problem !== undefined) yield* Effect.flatMap(Output, out => out.status(`warning: ${config.problem}`))

  return config
})

/** The `notre` command line. Effect log records (plugin-load warnings, failed boot recovery) are diagnostics: stderr,
 * never results. Usage errors and help become a `CliFailure` / success here, so `main` owns every exit code.
 */
export const runCli = (argv: ReadonlyArray<string>, options: RunCliOptions = {}) => {
  const settings = settingsFromArgs(argv, options.environment ?? { stdoutIsTerminal: false, noColor: false, dumbTerminal: false })
  const leading = leadingOptions(argv)
  const safe = leading.safe
  // `notre help` is the word for the global --help flag, never a prompt: without this, a terminal opened the REPL with
  // "help" as its first message and created a thread titled after it. `notre help <group>` is the same word for
  // `<group> --help`, so the help screen's own hint works: one renderer, whichever spelling a person tries.
  const typed = printToHeadless(
    normalizeBareResume(leading.args[0] === 'help' ? (leading.args.length === 1 ? ['--help'] : [...leading.args.slice(1), '--help']) : leading.args),
  )
  const command = Effect.gen(function* () {
    const aliasConfig = yield* aliasesOf()
    // The declared aliases first: they are plain data, so `notre t l` is `notre threads list` before the guard, the manifest's
    // group choice or the parser reads a word. A generated verb's own letter arrives with the cached manifest, which is a
    // file read, not a boot.
    const bare = bareCommand(typed)
    const knownBare = bare?.length === 1 && visibleCommands.some(entry => entry.path === bare[0])
    // No command word (bare `notre`, `notre -c`) or an interactive one (`notre tui --color none`): nothing the manifest holds
    // changes what opens, and the flags after the word are that command's own.
    const typedWords = typedCommandWords(typed)
    const opensInteractive =
      typedWords !== undefined &&
      ((typedWords.length === 0 && typed.every(arg => arg.startsWith('-'))) ||
        (typedWords.length === 1 && visibleCommands.some(entry => entry.interactive === true && entry.path === typedWords[0])))
    const skipsManifest = knownBare || opensInteractive
    const cached = skipsManifest
      ? { paths: [], aliases: [], targets: {}, clashes: [], current: false, fromSnapshot: true, manifest: undefined }
      : yield* cachedGenerated
    const known = expandAliases(
      typed,
      commandAliases.build({ derived: cached.aliases ?? [], paths: cached.paths, targets: cached.targets, config: aliasConfig }),
    )
    yield* refuseMistypedCommand({ args: known, barePrompt: aliasConfig.barePrompt, generated: Effect.succeed(cached) })
    const generated = yield* generatedFor.args(known, cached.manifest)
    // The boot that wrote a stale manifest keeps its runtime for this command (`SharedRuntime`): one boot, not two.
    const rest = Effect.gen(function* () {
      // A boot may have made a table the cache did not have; expand again so its words and their letters parse either way.
      const invocation = commandAliases.table({ generated, config: aliasConfig })
      const args = expandAliases(typed, invocation)
      // What this installation's configuration could not apply, said once, with the command that fixes it: a shortcut is a
      // person's setting, so a bad one warns and the command runs rather than stopping the CLI.
      for (const refused of invocation.refused)
        yield* Effect.flatMap(Output, out =>
          out.status(
            `warning: the alias "${refused.key}" is ignored: ${refused.reason}. Fix it with \`notre config unset cli.aliases\`, or set the table again without it: \`notre config set cli.aliases '{"s":"status"}'\`.`,
          ),
        )
      // The cache was cold or stale above; the boot (when it happened) built the current table, so judge the words again.
      // An argv that booted nothing (`--help`) still reads the built-in snapshot, which is no project's own table. Its paths
      // grade a typo (`goals lis` → `goals list`) but its silence cannot condemn a word, and the parser builds its tree from
      // that same snapshot: so a word the snapshot plans is answered by that tree instead of refused, and one it does not
      // plan is refused as before. Refusing the planned ones made every generated group's help fail in a directory no
      // command had run in yet: `notre goals --help` answered `unknown command "goals"` with exit 2 while `notre --help` named
      // the group (QA 2026-11-29, 29 groups).
      const fromSnapshot = cached.manifest?.fromSnapshot === true && !needsCurrent(args)
      const plannedRoots = new Set(generated.commands.map(command => command.path[0] ?? ''))
      const root = typedCommandWords(args)?.[0]
      const snapshotServes = root !== undefined && plannedRoots.has(root)
      yield* refuseMistypedCommand({
        args,
        barePrompt: aliasConfig.barePrompt,
        generated: Effect.succeed({ paths: generatedPathsOf(generated), current: !fromSnapshot || !snapshotServes, fromSnapshot }),
      })
      // A group whose plugin is off has no command behind it: say so (and how to turn the plugin on) before the parser reads
      // the word as a prompt or prints the root help. The table this process holds decides, so a served group never reaches
      // this refusal.
      yield* refuseUnservedGroup({ args, generated })
      const words = typedCommandWords(args)
      const paths = [...handWrittenPaths, ...generatedPathsOf(generated)]
      const unknownBelowACommand = words !== undefined && words.length > 1 && isKnownCommand([words[0] ?? ''], paths) && !isKnownCommand(words, paths)
      const runArgs = unknownBelowACommand ? args.filter(arg => arg !== '--help' && arg !== '-h') : args
      // Every argument a flag (bare `notre`, `notre -c`): build the root command and its flags alone, not the 30 ms whole tree.
      // A flag's value may be a command word's place (`notre --verbose threads list`), so any bare word keeps the whole tree.
      const noCommandWord =
        args.length > 0 ? args.every(arg => arg.startsWith('-')) && !args.some(arg => arg === '--help' || arg === '-h' || arg === '--version') : true
      const only = noCommandWord ? rootCommandOnly : rootWord(args, generated)
      // `notre --help` prints the everyday commands and names the groups; a group's own help is that group's. Nothing here
      // boots: the generated plan is the cached manifest.
      const request = helpTiers.request(runArgs)
      if (request?.kind === 'everyday')
        return yield* Effect.flatMap(Output, out => out.line(helpTiers.render({ generated, aliases: invocation, clashes: cached.clashes })))
      // `--all` is the parser's own root document (its flags, its `--json` shape and one line per top-level word) and this
      // tier: the paths below a group, and the groups a plugin here has off, each with the command that turns it on. The
      // declarations name who owns a gated word, so this reads files and boots nothing.
      const all =
        request?.kind === 'all'
          ? helpTiers.all({
              entries: commandTable,
              generated,
              gated: yield* Effect.forEach([...helpTiers.unservedGroups({ entries: commandTable, groups: commandGroups, generated })].sort(), word =>
                Effect.map(offOwnerOf([word]), owner => ({ word, plugin: owner?.plugin })),
              ),
            })
          : undefined
      if (args[0] === '__complete') {
        const words = args[1] === '--' ? args.slice(2) : args.slice(1)
        const parsers = yield* contributedTree.parsers(words[0])
        const command = makeCli(generated, undefined, parsers, false, invocation)
        const module = yield* Effect.promise(() => import('./commands/completions.ts'))
        // The letters this installation configured are offered beside the declared ones: both parse, so both complete.
        return yield* module.completions.printCandidates({
          command,
          words,
          generated,
          letters: path => invocation.children(path.join(' ')).flatMap(child => (child.alias === undefined ? [] : [child.alias])),
        })
      }
      const parsers = yield* contributedTree.parsers(only)
      const command = makeCli(generated, only, parsers, false, invocation)
      const out = yield* Output
      const formatter = CliOutput.defaultFormatter({ colors: settings.color })
      // A bare command whose required argument is missing prints its help first (golden rule 11): the reader sees what to
      // pass, then the usage failure. `--help` on the same tree is the one renderer for that help.
      const printHelp = (path: ReadonlyArray<string>) => Command.runWith(command, { version: versionLabel })([...path, '--help']).pipe(Effect.ignore)
      return yield* Command.runWith(command, { version: versionLabel })(runArgs).pipe(
        Effect.catchIf(CliError.isCliError, error => {
          if (error._tag !== 'ShowHelp') return Effect.fail(cliErrors.failure(error.message, 'Run `notre --help`.', 'invalid_value'))
          if (error.errors.length === 0) return Effect.void
          // A parse error is a `missing_required` failure like the handlers' own, so the one branch below prints its help.
          return Effect.flatMap(fromParseError(error), Effect.fail)
        }),
        // Generated handlers report missing input themselves (`notre context needs <thread-id>`): same help, same exit code.
        // A missing argument the parser caught arrives here as the same failure, so the help is printed in one place only.
        Effect.catchIf(
          (error): error is CliFailure => error._tag === 'CliFailure' && error.code === 'missing_required',
          error => {
            const bare = bareCommand(args)
            if (bare === undefined) return Effect.fail(error)
            const usage = `notre ${bare.join(' ')}`
            // A group with a `list` verb runs it when called bare, so `notre handoff` reports `notre handoff list needs …`.
            const missingArgument = error.message.startsWith(`${usage} needs `) || error.message.startsWith(`${usage} list needs `)
            return missingArgument ? Effect.ignore(printHelp(bare)).pipe(Effect.andThen(Effect.fail(error))) : Effect.fail(error)
          },
        ),
        Effect.provide(
          Layer.mergeAll(presenterFor(out, all), CliOutput.layer(formatter), CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] })),
        ),
        Effect.provideService(CliOutput.Formatter, formatter),
      )
    })
    return yield* generated.runtime === undefined ? rest : Effect.provideService(rest, SharedRuntime, generated.runtime)
  }).pipe(
    Effect.provideService(Logger.LogToStderr, true),
    // A WARN a plugin or the boot logs reaches a person as one CLI line, its stack only under --verbose (`log-line.ts`).
    Effect.provideService(Logger.CurrentLoggers, new Set([cliLogger({ verbose: settings.verbose }), Logger.tracerLogger])),
    Effect.provideService(CliSettings, settings),
    // The build's own version, for a contributed command that names a release asset (`notre assist`'s one-liner).
    Effect.provideService(CliVersion, version),
  )
  const profile = leading.profile
  return Effect.gen(function* () {
    if (profile === '')
      return yield* Effect.fail(
        cliErrors.failure('--profile needs a name', 'Run `notre profiles list` to see them: `notre --profile <name> <command>`.', 'invalid_value'),
      )
    const current = yield* ConfigProvider.ConfigProvider
    const fromEnv: Record<string, string> = {}
    if (profile !== undefined) fromEnv['NOTRECODE_PROFILE'] = profile
    if (safe) fromEnv['NOTRECODE_SAFE'] = '1'
    const injected = Object.keys(fromEnv).length === 0 ? current : ConfigProvider.orElse(ConfigProvider.fromEnv({ env: fromEnv }), current)
    // `NOTRECODE_SAFE` may already be in the environment (a shell, a test's provider): read it through the same provider
    // the runtime does, so `--safe` and the variable mean the same boot.
    const envSafe = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_SAFE')), () => '')
    if (safe || envSafe !== '') {
      const out = yield* Output
      yield* out.status(
        'safe mode: core plugins only, no profile or project plugins (no profile settings, no project config, no plugin files). Drop --safe or unset NOTRECODE_SAFE to boot normally.',
      )
    }
    return yield* command.pipe(
      // The runtime a boot handed this command closes when the command ends: the fork lives in this scope.
      Effect.scoped,
      Effect.provideService(ConfigProvider.ConfigProvider, injected),
      // Diagnostics stay diagnostics, and normal CLI output never shows INFO records (boot progress, plugin chatter):
      // a WARN carries the recovery command when a person must act.
      Effect.provideService(References.MinimumLogLevel, 'Warn'),
    )
  })
}

/**
 * Runs the CLI and returns the process exit code: 0, or the failure's code after rendering it on stderr — the JSON
 * envelope with `--json` (and headless json/stream-json), `error:`/`hint:` lines otherwise. stdout never holds an error.
 */
export const runMain = Effect.fn('main run')(function* (
  args: ReadonlyArray<string>,
  options: RunCliOptions = {},
): Effect.fn.Return<number, never, CliRequirements> {
  const settings = settingsFromArgs(args, options.environment ?? { stdoutIsTerminal: false, noColor: false, dumbTerminal: false })
  // `--verbose` is read once, here, and before the command runs: a command renders its own failure where it happens
  // (`cliErrors.renderError`), so the renderer has to know the flag the printer holds.
  cliErrors.armInvocation({ verbose: settings.verbose })
  const out = yield* Output
  const exit = yield* Effect.exit(runCli(args, options))
  if (exit._tag === 'Success') return 0
  const failure = Cause.findErrorOption(exit.cause).pipe(Option.map(cliErrors.renderError))
  if (Option.isNone(failure)) {
    if (Cause.hasInterruptsOnly(exit.cause)) return errorCodes.cancelled
    yield* out.status(`error: ${Cause.pretty(exit.cause)}`)
    return 1
  }
  const error = failure.value
  if (settings.json) yield* out.status(JSON.stringify(cliErrors.envelope(error)))
  else yield* out.status(`error: ${error.message}\nhint: ${error.hint}`)

  return cliErrors.exitCodeOf(error)
})
