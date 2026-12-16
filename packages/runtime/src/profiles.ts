import {
  type ActivePlugins,
  type ConfigApplied,
  ConfigStore,
  type ConfigStoreShape,
  FederationMount,
  type JsonObject,
  LiveConfig,
  type LiveConfigShape,
  type PendingRestart,
  PluginApplyFailed,
  PluginControl,
  type PluginControlShape,
  RuntimeConfig,
  type TrustChange,
  type TrustInfo,
  type TrustReport,
  TrustStore,
  WebAppMount,
} from '@notrecode/runtime-contracts/services'
import { type EventBusSettings, layerFromSettings } from '@notrecode/events-bus'
import { BootTrace } from '@notrecode/kernel/boot-trace'
import { layer as kernelLayer } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type ObserverFailureHandler } from '@notrecode/kernel/plan'
import { type Plugin } from '@notrecode/kernel/plugin'
import { sqlDecisionRing } from '@notrecode/observability/decisions-sql'
import { reportHealth } from '@notrecode/observability/health'
import { sqlUsageStore } from '@notrecode/observability/usage-store-sql'
import { makeRelayCarriers, RelayCarriers } from '@notrecode/relay/carrier'
import { makeRelayPortals, RelayPortals } from '@notrecode/relay/config'
import { RelayPeerApp } from '@notrecode/relay/config'
import { FederationPeerClient } from '@notrecode/federation/services'
// Contracts only: the runs plugin itself (and XState) loads with its built-in, not with every module that boots a runtime.
import { type RecoveryReport, runsRecover } from '@notrecode/runs/contracts'
import { openStorage, type StorageDriver } from '@notrecode/storage'
import { sqliteDriver } from '@notrecode/storage-sqlite'
import { sqlIdempotencyStore } from '@notrecode/storage-sqlite/idempotency-store'
import type { PluginHost, PluginHostOptions, PluginSource } from '@notrecode/plugin-host'
import { makeConnectionRegistry, type RunningServer } from '@notrecode/transport'
import { ServerConnections } from '@notrecode/server-clients/contracts'
import { settingsFrom } from '@notrecode/server-clients/settings'
import {
  Cause,
  Clock,
  Config,
  Context,
  type Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  PubSub,
  Redacted,
  Ref,
  Scope,
  Semaphore,
  Schema,
  Stream,
} from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { type BuiltinPlugin, distributionBuiltins, resolveBuiltins, type RuntimeServices } from './builtins.ts'
import { lastEntryPerId } from './surfaces.ts'
import type { ResolvedProfile } from './user-profiles.ts'
import {
  type InstallationDocument,
  type InvalidConfig,
  ConfigLayers,
  loadInstallation,
  type NotrecodeConfig,
  type PluginLoad,
  type ProfileConfig,
  RuntimeLocations,
  RuntimeProfile,
  runtimePaths,
} from './config.ts'
import { ConfigStores } from './config-store.ts'
import { notificationInstallationLayer } from './notification-installation.ts'
import { makeFederationMount } from './federation-mount.ts'
import { HostLifetime, RuntimeDefaults, RuntimeServerAddress } from '@notrecode/runtime-contracts/services'
import { makeWebAppMount } from './web-mount.ts'
import { LiveConfigRules, type LiveState } from './live-config.ts'
import { withLocalParticipant } from './participant.ts'
import { preparePluginApiSource } from './plugin-api.ts'
import { type BuiltinProbation, makeBuiltinProbation } from './builtin-probation.ts'
import { pluginsDisable } from './plugin-switch-contracts.ts'
import { type Profile, type RuntimeInfo, runtimePlugin } from './runtime-plugin.ts'
import { layerEnvSecrets, Secrets, secretsUsed } from './secrets.ts'
import { backendSecretsLookup } from '@notrecode/runtime-contracts/secret-backends'
import type { ServeRestarted, ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'
import type { ServerControl, ServerHandoff } from './server.ts'
import type { MountedRoute } from '@notrecode/transport/http-mount'
import { makeProjectTrust } from './trust.ts'
import { approvalIssuers, contributionArrangers, coreScopeModel } from './vocabulary.ts'
import { bootRecovery, recoveryConcurrency } from './boot-recovery.ts'
import { applyStagedRestore } from './backup-staged.ts'
import { PluginSources } from './plugin-index.ts'

/**
 * A detached observer that failed shows in `health.list` instead of only in a log. A failure while observing
 * `health.report` itself is only logged, so a broken health observer cannot report itself forever.
 */
const reportObserverFailure: ObserverFailureHandler = failure =>
  failure.operationId === 'health.report'
    ? Effect.logWarning(`observer ${failure.contribution} on health.report failed`, failure.cause)
    : reportHealth({
        source: `observer:${failure.contribution}`,
        problem: `the observer ${failure.contribution} on ${failure.operationId} failed; the call it watched was not affected`,
        hint: `Check or disable the plugin ${failure.pluginId} (notre plugins disable ${failure.pluginId}); notre ops explain ${failure.operationId} lists its observers.`,
        cause: failure.cause,
      })

const trustInfoOf = (report: TrustReport): TrustInfo => ({
  project: report.project,
  status: report.status,
  source: report.source,
  fingerprint: report.fingerprint,
  hint: report.hint,
})

/** The plugin sources a project contributes: `.notrecode/plugins` plus the directories its config declares, when they exist. */
const projectSourcesOf = (report: TrustReport): ReadonlyArray<PluginSource> =>
  report.loads.directories.filter(directory => directory.exists).map(directory => ({ name: directory.name, directory: directory.directory }))

export interface ProfileOptions {
  /** The project directory whose `.notrecode/` is read. Default: the current directory. `null`: no project. */
  readonly project?: string | null
  /**
   * The built-in list, from the distribution's entries (`distributionBuiltins`). Default: those entries. Return more to
   * add a built-in, list an id again to replace its entry, or filter one out.
   */
  readonly builtins?: (distribution: ReadonlyArray<BuiltinPlugin>) => ReadonlyArray<BuiltinPlugin>
  /** Plugins an entry point adds to the base set (an app's run kinds, a test's fixtures). They never hot-reload. */
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  /**
   * Boot only these of the enabled built-ins (and what they require): the CLI's one-shot query names the entries its
   * operation's plan needs. Omitted: every enabled built-in.
   */
  readonly onlyBuiltins?: ReadonlyArray<string>
  /** A capability-scoped one-shot query leaves stranded runs for a complete generation. Defaults to true. */
  readonly recoverRuns?: boolean
  /** How long each core read may take while a built-in switched on live is on probation. Default fifteen seconds. */
  readonly probationHealthBudget?: Duration.Input
  /** Overrides `plugins.load`: a one-shot CLI command passes `off`, so the plugin host is never imported. */
  readonly pluginLoad?: PluginLoad
  /**
   * Overrides `server.host` / `server.port` for this process (the server profile and `notre serve --port` use it);
   * `handoff` takes a taken port over from the server holding it (`notre serve --restart`).
   */
  readonly server?: {
    readonly host?: string
    readonly port?: number | undefined
    readonly handoff?: ServerHandoff | undefined
    /** `serve.restart` in this process: the `notre serve` command starts its successor (`apps/cli/src/serve-handoff.ts`). */
    readonly restart?: Effect.Effect<ServeRestarted, ServeRestartFailed> | undefined
    /** Emits when a successor `restart` started died and this server serves on (`--hot` watches core saves again). */
    readonly servingAgain?: Stream.Stream<void> | undefined
  }
  /**
   * Storage drivers this profile adds beside `sqlite` (`@notrecode/storage-sqlite`), selected by `storage.driver`: an
   * in-memory driver in a test, a second engine in a distribution.
   */
  readonly storageDrivers?: ReadonlyArray<StorageDriver>
  /**
   * Where configuration documents live. Default: the files under the home and the project (`ConfigStores.file`). A
   * SQLite or Durable Object store boots and live-reloads the runtime the same way.
   */
  readonly configStore?: Layer.Layer<ConfigStore, unknown, FileSystem.FileSystem | Path.Path>
  /**
   * Apply configuration edits as they happen (`ConfigStore.changes`). Default: on for the server profile and whenever
   * plugin files are watched (`plugins.load: watch`), off for one-shot commands. `config.set` applies either way.
   */
  readonly watchConfig?: boolean
  /**
   * The default for `HostLifetime.submitOnly` when the process provides no opinion: a host that builds these options
   * directly (an embedded kernel in a script) says here that it lives for one call. The CLI provides the service instead,
   * because one CLI process composes several boots.
   */
  readonly submitOnly?: boolean
  /**
   * The live-event backend when the installation's `events.backend` is unset. Default `sqlite` for a file-backed home
   * (the `notre` CLI, the web dev server, the SDK's `connectLocal`), so every process on the home sees each other's
   * changes live. A `:memory:` database always stays in-process: no other process can read it.
   */
  readonly eventsBackend?: 'in-process' | 'sqlite'
  /**
   * Reload a built-in plugin in this process when its source in this checkout is saved (`notre serve --hot`,
   * `hot-plugins.ts`). Off by default; a bundle has no sources and ignores it.
   */
  readonly hot?: boolean
}

/** The bus settings a runtime starts with: the installation's, else the profile's default, never SQLite for `:memory:`. */
const eventSettings = (config: NotrecodeConfig, fallback: 'in-process' | 'sqlite'): EventBusSettings => {
  const configured = config.events?.backend ?? fallback
  const backend = configured === 'sqlite' && config.sqlite.endsWith(':memory:') ? 'in-process' : configured
  return { ...config.events, backend }
}

export interface RuntimeShape {
  readonly profile: Profile
  /** The configuration at boot. `LiveConfig.current` is the one the current generation runs with. */
  readonly config: NotrecodeConfig
  readonly info: Effect.Effect<RuntimeInfo>
  /** Waits for boot recovery, when enabled and the runs plugin is present. Workers never recover. */
  readonly recovery: Effect.Effect<Option.Option<RecoveryReport>, unknown>
  /** The address at boot (server profile). `address` follows a rebind after `server.host` / `server.port` change. */
  readonly server: Option.Option<RunningServer>
  readonly address: Effect.Effect<Option.Option<RunningServer>>
  /**
   * Closes the server profile's listener (`ServerControl.release`); the kernel keeps running to finish its runs, and the
   * trigger supervisor, the chat listener and the relay connection keep running until `stopBackground`. Nothing elsewhere.
   */
  readonly release: Effect.Effect<void>
  /**
   * Stops the trigger supervisor, the chat listener and the relay connection: a server whose successor passed its
   * probation hands them over, so nothing fires or answers twice. Until then they stay here, and a rollback keeps them.
   */
  readonly stopBackground: Effect.Effect<void>
  /**
   * Starts the trigger supervisor, the chat listener and the relay connection once. A server that took its port over
   * (`server.handoff`) boots without them and starts them when the server it replaced handed them over; every other
   * server starts them at boot. Calling it again does nothing.
   */
  readonly startBackground: Effect.Effect<void>
  /** Binds the released address again (`ServerControl.rebind`): a takeover whose successor died gives the port back. */
  readonly rebind: Effect.Effect<Option.Option<RunningServer>, unknown>
}

export class Runtime extends Context.Service<Runtime, RuntimeShape>()('notrecode/runtime/Runtime') {}

const serverModule = Effect.promise(() => import('./server.ts'))

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** A profile's resolved settings as the JSON document `config.resolve` reads a path from. */
const profileJson = (config: ProfileConfig): JsonObject => Option.getOrElse(decodeJsonRecord(config), () => ({}))

/**
 * Gives a plugin's setup the configuration of the generation it is built for, so a rebuilt built-in reads the new
 * `RuntimeConfig` (the kernel captured the boot one), and the host's lifetime, its locations and its server address.
 * Getters keep plugins whose operations change at run time working.
 */
const withRuntimeServices = <R>(options: {
  readonly plugin: Plugin<R>
  readonly config: Effect.Effect<NotrecodeConfig>
  readonly profile: Effect.Effect<ResolvedProfile | null>
  readonly lifetime: { readonly submitOnly?: boolean; readonly recoverRuns?: boolean }
}): Plugin<R> => ({
  get id() {
    return options.plugin.id
  },
  get version() {
    return options.plugin.version
  },
  get operations() {
    return options.plugin.operations ?? []
  },
  setup: Effect.gen(function* () {
    const config = yield* options.config
    const profile = yield* options.profile
    return yield* options.plugin.setup.pipe(
      Effect.provideService(RuntimeConfig, config),
      Effect.provideService(RuntimeProfile, profile),
      Effect.provideService(RuntimeLocations, { home: config.home, dataDir: config.dataDir, project: config.project }),
      Effect.provideService(RuntimeServerAddress, { host: config.server.host, port: config.server.port }),
      Effect.provideService(HostLifetime, options.lifetime),
      Effect.provideService(RuntimeDefaults, { participant: config.participant, approvalMode: config.approvals.mode }),
    )
  }),
})

const applyFailed = (error: InvalidConfig | { readonly _tag: string; readonly message: string }) =>
  error._tag === 'InvalidConfig' && 'hint' in error && typeof error.hint === 'string'
    ? new PluginApplyFailed({ message: error.message, hint: error.hint })
    : new PluginApplyFailed({
        message: `the configuration could not be read: ${error.message}`,
        hint: 'Check NOTRECODE_HOME and the configuration store, then apply again.',
      })

/** The file store over this home, with thread documents under the configured data directory. */
const defaultConfigStore = Effect.fn('default config store')(function* (paths: { readonly home: string; readonly project: string | null }) {
  const path = yield* Path.Path
  const bootstrap = yield* ConfigStores.file({ home: paths.home })
  const installation = yield* loadInstallation({ home: paths.home, store: bootstrap })
  const dataDir = path.resolve(paths.home, installation.value.dataDir ?? 'data')
  return yield* ConfigStores.file({ home: paths.home, dataDir, watchProject: paths.project })
})

/** The composition root behind `local`, `server` and `worker`. */
export const runtimeLayer = (profile: Profile, options: ProfileOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const started = yield* Clock.currentTimeMillis
      const paths = yield* runtimePaths({ project: options.project })
      const store: ConfigStoreShape =
        options.configStore === undefined ? yield* defaultConfigStore(paths) : Context.get(yield* Layer.build(options.configStore), ConfigStore)
      const installation = yield* loadInstallation({ home: paths.home, store })
      /** `notre --safe` / `NOTRECODE_SAFE=1`: no profile and no project config, and no plugin files; the recovery boot. */
      const safe = Option.getOrElse(yield* Config.option(Config.String('NOTRECODE_SAFE')), () => '') !== ''
      // Trust is decided before the project document is read: an untrusted repository cannot even make boot fail through it.
      const trust = yield* makeProjectTrust({
        home: paths.home,
        policy: { default: installation.value.trust?.default ?? 'ask', reaskOnChange: installation.value.trust?.reaskOnChange ?? true },
      }).pipe(Effect.provide(Digest.layerWebCrypto))
      const bootTrust = paths.project === null ? null : yield* trust.status(paths.project)
      const includeProject = bootTrust === null || bootTrust.status === 'trusted'
      const layers = yield* BootTrace.phase('config decode', ConfigLayers.load({ project: options.project, installation, includeProject, store, safe }))
      const loaded = layers.config
      // Project sources are installation sources plus what a (trusted) project contributes; the plugin host gates the latter.
      const installationConfig = (yield* ConfigLayers.load({ project: null, installation, store, safe })).config
      const projectSources = bootTrust === null ? [] : projectSourcesOf(bootTrust)
      const candidates = PluginSources.candidates({ merged: loaded, installation: installationConfig, projectSources })
      const trustedNow = bootTrust === null || bootTrust.status === 'trusted'
      const activeSources = trustedNow ? candidates : installationConfig.plugins.sources
      // A worker serves what its coordinator pins; it never picks up plugin files on its own. Safe mode loads none.
      const load: PluginLoad = profile === 'worker' || safe ? 'off' : (options.pluginLoad ?? loaded.plugins.load)
      const withOverrides = (file: NotrecodeConfig, sources: NotrecodeConfig['plugins']['sources']): NotrecodeConfig => ({
        ...file,
        project: paths.project,
        server: {
          ...file.server,
          ...(options.server?.host === undefined ? {} : { host: options.server.host }),
          ...(options.server?.port === undefined ? {} : { port: options.server.port }),
        },
        plugins: { ...file.plugins, load, sources: load === 'off' ? [] : sources },
      })
      const config = withOverrides(loaded, activeSources)
      const lifetime = {
        submitOnly: (yield* HostLifetime).submitOnly ?? options.submitOnly ?? false,
        recoverRuns: options.recoverRuns !== false && profile !== 'worker',
      }
      // One entry per id: a host that lists the distribution's entries and then its own for an id replaces that entry.
      const distribution = yield* BootTrace.phase('distribution entries', distributionBuiltins({ home: paths.home }))
      const catalog = lastEntryPerId(options.builtins === undefined ? distribution : options.builtins(distribution))
      // A boot that loads plugin files composes every enabled built-in, whatever narrowing a one-shot query asked for
      // (`onlyBuiltins`): a plugin file may target any built-in's operations — the guide's `exposeTools` targets mcp's
      // `tools.exposed` — so a narrowed base rejects the whole file with `contributions target unknown operation`.
      const narrowing = load === 'off' && options.onlyBuiltins !== undefined ? { only: options.onlyBuiltins } : {}
      const builtins = yield* BootTrace.phase('plugin resolution', resolveBuiltins({ builtins: catalog, config, profile, ...narrowing }))
      // What the enabled entries serve to clients beyond `server.expose` (`BuiltinPlugin.exposes`: fleet's worker calls).
      const exposedBy = (ids: ReadonlyArray<string>) => {
        const enabled = new Set(ids)

        return catalog.filter(entry => enabled.has(entry.id)).flatMap(entry => entry.exposes ?? [])
      }
      const federationMount = yield* makeFederationMount
      const webAppMount = yield* makeWebAppMount
      yield* fs.makeDirectory(config.dataDir, { recursive: true })
      // A restore into this home's open database staged it; it replaces the old file before SQLite opens.
      yield* applyStagedRestore(config.sqlite)
      const info = yield* Ref.make<RuntimeInfo>({
        profile,
        home: config.home,
        project: config.project,
        participant: config.participant,
        sqlite: config.sqlite,
        plugins: { load, sources: load === 'off' ? [] : activeSources, builtin: builtins.ids },
        approvals: config.approvals.mode,
        trust: bootTrust === null ? null : trustInfoOf(bootTrust),
        bootMillis: null,
        server: null,
        pendingRestart: [],
      })

      // What the current generation runs with. Setups read it through `withRuntimeServices` (the configuration and the
      // resolved profile); `config.resolve` and the live services (secrets, server, trust) read it per call.
      const bootState: LiveState & { readonly file: NotrecodeConfig } = {
        config,
        file: loaded,
        installation: installation.raw,
        project: layers.project?.raw ?? null,
        profile: layers.profile === null ? null : profileJson(layers.profile.config),
      }
      const live = yield* Ref.make(bootState)
      const currentConfig = Effect.map(Ref.get(live), state => state.config)
      // The resolved user profile, for what a plugin cannot read from the merged configuration (the accounts it declares).
      const profileRef = yield* Ref.make<ResolvedProfile | null>(layers.profile)
      const currentProfile = Effect.flatMap(Ref.get(profileRef), resolved => Effect.succeed(resolved))
      const servicesOf = <R>(plugin: Plugin<R>) => withRuntimeServices({ plugin, config: currentConfig, profile: currentProfile, lifetime })
      // audit-justified unbounded-queue: one event per applied config change, at human speed
      const appliedHub = yield* PubSub.unbounded<ConfigApplied>()
      const applyRef = yield* Ref.make<Option.Option<(force: boolean) => Effect.Effect<ConfigApplied, PluginApplyFailed>>>(Option.none())
      const notBooted = new PluginApplyFailed({ message: 'the runtime is still booting', hint: 'Retry once the runtime is up.' })
      const liveConfig: LiveConfigShape = {
        current: currentConfig,
        apply: applyOptions =>
          Effect.flatMap(Ref.get(applyRef), bound =>
            Option.match(bound, { onNone: () => Effect.fail(notBooted), onSome: run => run(applyOptions?.force ?? false) }),
          ),
        resolve: LiveConfigRules.resolver({ catalog, state: Ref.get(live), store }),
        applied: Stream.fromPubSub(appliedHub),
      }

      const ownPlugin = runtimePlugin(info, paths.project, options.server?.restart)
      const extraPlugins = (options.plugins ?? []).map(servicesOf)
      const baseOf = (resolved: ReadonlyArray<Plugin<RuntimeServices>>): ReadonlyArray<Plugin<RuntimeServices>> => [
        ownPlugin,
        ...resolved.map(servicesOf),
        ...extraPlugins,
      ]
      const base = baseOf(builtins.plugins)

      // Trust state the plugin host gates on, and the report the running info shows. Both change only through `trust.*`
      // or a changed trust policy.
      const trustReport = yield* Ref.make<Option.Option<TrustReport>>(Option.fromNullishOr(bootTrust))
      const projectDirectories = yield* Ref.make<ReadonlySet<string>>(new Set(projectSources.map(source => source.directory)))
      const hostRef = yield* Ref.make<Option.Option<PluginHost>>(Option.none())
      const canonicalProject = bootTrust === null ? null : bootTrust.project

      // The plugin manager's view of this composition root; `apply` is bound once the kernel (and host) exist.
      const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
      const ownIds = () => [ownPlugin.id, ...extraPlugins.map(plugin => plugin.id)]
      const activeRef = yield* Ref.make<Omit<ActivePlugins, 'reverted'>>({
        builtin: builtins.ids,
        members: builtins.members,
        definitions: builtins.definitions,
        installed: load === 'off' ? [] : PluginSources.installedIds(activeSources),
        base: ownIds(),
        hosting: load !== 'off',
      })
      const installedSettings = yield* Ref.make(config.plugins.installed)
      const kernelRef = yield* Ref.make<Option.Option<KernelShape>>(Option.none())
      const probationRef = yield* Ref.make<Option.Option<BuiltinProbation>>(Option.none())
      const projectTrusted = Effect.map(Ref.get(trustReport), report => Option.match(report, { onNone: () => true, onSome: each => each.status === 'trusted' }))
      const readDocuments = (preloaded?: InstallationDocument) =>
        Effect.gen(function* () {
          const trusted = yield* projectTrusted
          const freshInstallation = preloaded ?? (yield* loadInstallation({ home: paths.home, store }))
          const fresh = yield* ConfigLayers.load({
            project: options.project,
            installation: freshInstallation,
            includeProject: trusted && !safe,
            store,
            safe,
          })
          const freshInstallationOnly = (yield* ConfigLayers.load({ project: null, installation: freshInstallation, store, safe })).config

          return { fresh, freshInstallation, freshInstallationOnly }
        }).pipe(Effect.provideContext(platform), Effect.mapError(applyFailed))
      const pluginControl: PluginControlShape = {
        catalog,
        home: paths.home,
        project: paths.project,
        files: {
          installation: store.location({ scope: 'installation' }),
          project: paths.project === null ? null : store.location({ scope: 'project', project: paths.project }),
        },
        projectTrusted,
        read: Effect.map(readDocuments(), each => ({ ...each.fresh.config, project: paths.project })),
        active: Effect.gen(function* () {
          const active = yield* Ref.get(activeRef)
          const probation = yield* Ref.get(probationRef)

          return { ...active, reverted: Option.isSome(probation) ? yield* probation.value.reverted : {} }
        }),
        settingsOf: id => Effect.map(Ref.get(installedSettings), settings => settings[id]?.config),
        prepareSource: directory => Effect.asVoid(preparePluginApiSource(directory)),
        operations: Effect.flatMap(Ref.get(kernelRef), kernel => Option.match(kernel, { onNone: () => Effect.succeed([]), onSome: shape => shape.operations })),
        apply: Effect.flatMap(liveConfig.apply({ force: true }), () =>
          Effect.flatMap(Ref.get(kernelRef), kernel => Option.match(kernel, { onNone: () => Effect.fail(notBooted), onSome: shape => shape.generation })),
        ),
      }

      // Storage is provided to the kernel layer, so one connection lives exactly as long as the runtime.
      const storage = BootTrace.layer(
        'DB open/migrate',
        yield* openStorage({ drivers: [sqliteDriver, ...(options.storageDrivers ?? [])], filename: config.sqlite, settings: config.storage }),
      )
      // One connection registry per serving process: the transport reports sessions and their in-flight calls to it and
      // the server-clients plugin reads and persists them. A profile that serves nothing pays no tracking.
      const connections =
        profile === 'server' && config.plugins.builtin['server-clients']?.enabled !== false
          ? yield* makeConnectionRegistry({ httpIdleMillis: settingsFrom(config).httpIdleMillis })
          : undefined
      const services = Layer.mergeAll(
        Layer.succeed(RuntimeConfig, config),
        ...(connections === undefined ? [] : [Layer.succeed(ServerConnections, connections)]),
        Layer.succeed(TrustStore, trust),
        layerEnvSecrets({
          mapping: Effect.map(currentConfig, each => each.secrets),
          homeSecrets: `${paths.home}/secrets`,
          lookup: backendSecretsLookup({ kernel: Ref.get(kernelRef), mapping: Effect.map(currentConfig, each => each.secrets) }),
          // A caller never waits on, nor fails because of, the last-used time: without the secrets plugin it is not kept.
          onResolved: alias =>
            Effect.flatMap(Ref.get(kernelRef), kernel =>
              Option.match(kernel, { onNone: () => Effect.void, onSome: shape => Effect.ignore(shape.invoke(secretsUsed, { alias })) }),
            ),
        }),
        // Persisted, so `decisions.recent` (and `notre decisions`) also lists what another process recorded.
        sqlDecisionRing(),
        sqlUsageStore,
        // An idempotency key answered before a restart still answers the first result instead of running the write again.
        sqlIdempotencyStore,
        Layer.succeed(FederationMount, federationMount),
        // Federation's peer calls to a `relays://` host go through its relay, signed in as this installation (VT8); others
        // stay plain HTTP. Imported only when the federation built-in sets up, so a default boot never evaluates the relay.
        Layer.succeed(FederationPeerClient, options =>
          Effect.flatMap(
            Effect.promise(() => import('@notrecode/relay/peer')),
            relay => relay.makeRelayHttpClient({ underlying: options.client, identity: options.identity }),
          ),
        ),
        // Empty until the `web-app` built-in registers its page and session resolver; the server profile reads both.
        Layer.succeed(WebAppMount, webAppMount),
        // Paired installations reach the same peer app through the relay (`relay.pair`); empty until federation registers it.
        Layer.succeed(RelayPeerApp, {
          app: kernel =>
            Effect.map(
              Ref.get(federationMount),
              Option.map(make => make(kernel)),
            ),
        }),
        // Empty until a carrier plugin (carrier-iroh) registers in its setup; the relay reads it per serve and join.
        Layer.effect(RelayCarriers, makeRelayCarriers),
        // Empty until the portals built-in registers its server in its setup; the relay asks it per portal channel.
        Layer.effect(RelayPortals, makeRelayPortals),
        Layer.succeed(PluginControl, pluginControl),
        Layer.succeed(ConfigStore, store),
        Layer.succeed(LiveConfig, liveConfig),
        // The notification kinds this build's producers declare, the channels installed now, and the mention writers.
        notificationInstallationLayer(currentConfig),
        // Built once per runtime, so watchers keep their feeds across generations; `events.backend: sqlite` reaches
        // every process on this home (a CLI sees what `notre serve` publishes).
        layerFromSettings(eventSettings(config, options.eventsBackend ?? 'sqlite')),
      ).pipe(Layer.provideMerge(storage))
      // With plugin loading on, the host composes `base`, its own plugin and the plugin files as soon as boot starts.
      // Composing `base` here as well ran every built-in's setup twice per boot (60 setups, both generations).
      const kernel = kernelLayer(load === 'off' ? base : [ownPlugin], {
        planCacheCapacity: config.planCacheCapacity,
        scopes: coreScopeModel,
        approvalIssuers,
        arrangers: contributionArrangers,
        onObserverFailure: reportObserverFailure,
      }).pipe(Layer.provideMerge(services))

      const boot = Effect.gen(function* () {
        const shape = yield* Kernel
        yield* Ref.set(kernelRef, Option.some(shape))
        const probation = yield* makeBuiltinProbation({
          kernel: shape,
          probation: config.plugins.probation,
          healthBudget: options.probationHealthBudget,
          disable: id => shape.invoke(pluginsDisable, { id }),
        })
        yield* Ref.set(probationRef, Option.some(probation))
        if (load !== 'off') {
          const { makePluginHost } = yield* Effect.promise(() => import('@notrecode/plugin-host'))
          const sourceTrust = (source: PluginSource) =>
            Effect.gen(function* () {
              const directories = yield* Ref.get(projectDirectories)

              if (!directories.has(source.directory)) return true
              return Option.exists(yield* Ref.get(trustReport), report => report.status === 'trusted')
            })
          const secrets = yield* Secrets
          // Plugins written in other languages (stdio, WASM, Lua): their files hold data only, this loader runs them confined.
          const { makeLanguageHost } = yield* Effect.promise(() => import('@notrecode/language-host'))
          const languages = yield* makeLanguageHost({ allowUnenforced: config.plugins.isolationNetwork.allowUnenforced })
          const hostOptions: PluginHostOptions = {
            kernel: shape,
            base,
            sources: candidates,
            sourceTrust,
            historyDirectory: config.plugins.historyDirectory,
            historyLimit: config.plugins.historyLimit,
            imports: config.plugins.imports,
            // Isolated plugins reach secrets and their own config only through the host, which checks their grant first.
            isolation: {
              resolveSecret: ref => Effect.map(secrets.resolve(ref), Redacted.value),
              settingsOf: id => Effect.map(Ref.get(installedSettings), settings => settings[id]?.config),
              network: config.plugins.isolationNetwork,
            },
            loaders: [languages.loader],
            // A dropped-in plugin file imports @notrecode/kernel, effect and the rest: the shims written per source make
            // those resolve to this process's copies instead of a package the installation does not have on disk.
            prepareSource: preparePluginApiSource,
          }
          const probation = config.plugins.probation
          const host = yield* makePluginHost(
            probation === null
              ? hostOptions
              : { ...hostOptions, probation: { window: `${probation.windowSeconds} seconds`, maxDefects: probation.maxDefects } },
          ).pipe(Effect.provide(Digest.layerWebCrypto))
          yield* Ref.set(hostRef, Option.some(host))
          const bootstrap = (yield* shape.generation).id
          const outcome = yield* host.reload
          // The host kept the bootstrap generation (no generation with its plugin could be built): serve `base` as a boot
          // without the host does, so a base that cannot compose fails the boot instead of leaving only runtime.info.
          if ((yield* shape.generation).id === bootstrap) yield* shape.reload(base)
          if (outcome._tag === 'Kept')
            yield* Effect.logWarning(`plugin files were not loaded: ${outcome.reason}. Fix the plugin file, or inspect plugins.history and use plugins.revert.`)
          if (load === 'watch') yield* Effect.forkScoped(host.watch)
        }
        /** Applies a grant or revoke in this process: the project sources load or drop without a restart. */
        const applyTrust = (change: TrustChange, options: { readonly reapply: boolean }) =>
          Effect.gen(function* () {
            if (canonicalProject === null || change.report.project !== canonicalProject) return
            const nextProjectSources = projectSourcesOf(change.report)
            yield* Ref.set(trustReport, Option.some(change.report))
            yield* Ref.set(projectDirectories, new Set(nextProjectSources.map(source => source.directory)))
            const hosting = yield* Ref.get(hostRef)
            if (Option.isSome(hosting)) {
              const installationSources = (yield* readDocuments().pipe(Effect.option)).pipe(
                Option.match({ onNone: () => installationConfig.plugins.sources, onSome: each => each.freshInstallationOnly.plugins.sources }),
              )
              yield* hosting.value.setSources(PluginSources.dedupe([...installationSources, ...nextProjectSources]))
              const outcome = yield* hosting.value.refreshSources
              if (outcome._tag === 'Kept')
                yield* Effect.logWarning(
                  `project trust changed, but its plugins were not loaded: ${outcome.reason}. Fix the plugin file, then grant trust again.`,
                )
            }
            const sources = Option.isSome(hosting) ? yield* hosting.value.sources : activeSources
            yield* Ref.update(info, current => ({
              ...current,
              trust: trustInfoOf(change.report),
              plugins: { ...current.plugins, sources: load === 'off' ? [] : sources },
            }))
            // The project's own config (its profiles, approvals, settings) only counts once trusted, so re-apply it now:
            // a human just confirmed those files, and the profiles list and every client reload on the new generation.
            // Skipped from inside a config apply (the policy path below): that apply already holds the apply semaphore.
            if (options.reapply)
              yield* liveConfig
                .apply({ force: true })
                .pipe(Effect.catch(error => Effect.logWarning(`project trust changed, but its config was not re-applied: ${error.message}`)))
          })
        yield* trust.setReaction(change => applyTrust(change, { reapply: true }))

        const federationRoutes = Effect.map(Ref.get(federationMount), factory =>
          Option.toArray(Option.map(factory, (make): MountedRoute => ({ prefix: '/federation/', app: make(shape) }))),
        )
        const serverRef = yield* Ref.make<Option.Option<ServerControl>>(Option.none())

        /**
         * Turns the configuration documents into what runs: trust policy re-evaluated, built-ins re-resolved, installed
         * sources re-listed, one make-before-break swap, then the server re-keyed or rebound.
         * `restart` keys keep their running value and are listed in `runtime.info.pendingRestart`.
         */
        const applyLock = yield* Semaphore.make(1)
        const applyConfig = (force: boolean) =>
          Effect.gen(function* () {
            const previous = yield* Ref.get(live)
            const freshInstallation = yield* loadInstallation({ home: paths.home, store }).pipe(Effect.provideContext(platform), Effect.mapError(applyFailed))
            const policy = { default: freshInstallation.value.trust?.default ?? 'ask', reaskOnChange: freshInstallation.value.trust?.reaskOnChange ?? true }
            const policyChanged = !sameJson(policy, { default: previous.config.trust.default, reaskOnChange: previous.config.trust.reaskOnChange })
            yield* trust.setPolicy(policy)
            // Only a changed policy re-decides trust here; a grant or revoke already applies through `trust.*`.
            if (policyChanged && paths.project !== null && canonicalProject !== null) {
              const before = Option.getOrNull(yield* Ref.get(trustReport))
              const report = yield* Effect.option(trust.status(paths.project))
              if (Option.isSome(report) && report.value.status !== before?.status)
                yield* applyTrust({ report: report.value, previous: before?.status ?? null }, { reapply: false })
            }
            const read = yield* readDocuments(freshInstallation)
            const nextProject: JsonObject | null = read.fresh.project?.raw ?? null
            const nextProfile = read.fresh.profile === null ? null : profileJson(read.fresh.profile.config)
            const unchanged =
              sameJson(previous.installation, freshInstallation.raw) && sameJson(previous.project, nextProject) && sameJson(previous.profile, nextProfile)
            if (unchanged && !force) return { generation: null, changed: [], pendingRestart: (yield* Ref.get(info)).pendingRestart } satisfies ConfigApplied
            const held = LiveConfigRules.holdRestartKeys({ running: previous.config, previous: bootState.file, next: read.fresh.config })
            const report = Option.getOrNull(yield* Ref.get(trustReport))
            const nextCandidates = PluginSources.candidates({
              merged: read.fresh.config,
              installation: read.freshInstallationOnly,
              projectSources: report === null ? [] : projectSourcesOf(report),
            })
            const next = withOverrides(held.config, nextCandidates)
            const changed = [
              ...LiveConfigRules.changedRuntimeKeys(previous.file, read.fresh.config),
              ...LiveConfigRules.changedBuiltins(previous.file, read.fresh.config).map(id => `plugins.builtin.${id}`),
            ]
            const resolved = yield* resolveBuiltins({ builtins: catalog, config: next, profile, ...narrowing }).pipe(Effect.mapError(applyFailed))
            // A built-in switched on by this apply is on probation from its first setup: metered, then health-checked.
            const servingBuiltins = new Set((yield* Ref.get(activeRef)).builtin)
            const turnedOn = resolved.ids.filter(id => !servingBuiltins.has(id))
            yield* probation.watch(turnedOn)
            const ownerOf = new Map(Object.entries(resolved.members).flatMap(([id, members]) => members.map(member => [member, id] as const)))
            const metered = yield* Effect.forEach(resolved.plugins, plugin => {
              const owner = ownerOf.get(plugin.id)
              return owner === undefined ? Effect.succeed(plugin) : probation.instrument(owner, plugin)
            })
            const nextBase = baseOf(metered)
            const hosting = yield* Ref.get(hostRef)
            // Setups of the next generation read what is active (the manager marks MCP tools only when mcp loads) and the
            // next configuration (`withRuntimeServices`); a rejected generation restores all three.
            const previousActive = yield* Ref.getAndUpdate(activeRef, current => ({
              ...current,
              builtin: resolved.ids,
              members: resolved.members,
              definitions: resolved.definitions,
              base: ownIds(),
            }))
            const previousSettings = yield* Ref.getAndSet(installedSettings, next.plugins.installed)
            yield* Ref.set(live, { config: next, file: read.fresh.config, installation: freshInstallation.raw, project: nextProject, profile: nextProfile })
            yield* Ref.set(profileRef, read.fresh.profile)
            const pendingRestart: ReadonlyArray<PendingRestart> = held.held
            // Published with the swap, so a client that sees the new generation reads the new info.
            const previousInfo = yield* Ref.getAndUpdate(info, current => ({
              ...current,
              approvals: next.approvals.mode,
              plugins: { ...current.plugins, builtin: resolved.ids },
              pendingRestart,
            }))
            const previousMount = yield* Ref.getAndSet(federationMount, Option.none())
            // The page and the session resolver belong to a generation: cleared here, so a built-in switched off stops serving
            // instead of leaving the last generation's route mounted, and re-registered by the next generation's setup.
            const previousWebApp = yield* Ref.getAndSet(webAppMount.app, Option.none())
            const previousWebCredentials = yield* Ref.getAndSet(webAppMount.credentials, Option.none())
            const settle = <A, E>(swap: Effect.Effect<A, E>) =>
              swap.pipe(
                Effect.onError(() =>
                  Effect.all([
                    Ref.set(activeRef, previousActive),
                    Ref.set(installedSettings, previousSettings),
                    Ref.set(live, previous),
                    Ref.set(info, previousInfo),
                    Ref.set(federationMount, previousMount),
                    Ref.set(webAppMount.app, previousWebApp),
                    Ref.set(webAppMount.credentials, previousWebCredentials),
                  ]),
                ),
              )
            if (Option.isSome(hosting)) {
              yield* settle(
                Effect.flatMap(hosting.value.reconfigure({ base: nextBase, sources: nextCandidates }), outcome =>
                  outcome._tag === 'Kept'
                    ? Effect.fail(
                        new PluginApplyFailed({
                          message: `the new plugin set was not loaded: ${outcome.reason}`,
                          hint: 'The previous plugins keep serving; fix the reported plugin or config, then apply again.',
                        }),
                      )
                    : Effect.void,
                ),
              )
            } else {
              yield* settle(shape.reload(nextBase, { strict: true })).pipe(
                Effect.mapError(
                  error =>
                    new PluginApplyFailed({
                      message: `the new plugin set was rejected: ${error.errors.map(each => each.message).join('; ')}`,
                      hint: 'The previous plugins keep serving; fix the reported plugin or config, then apply again.',
                    }),
                ),
              )
            }
            const sources = Option.isSome(hosting) ? yield* hosting.value.sources : []
            yield* Ref.update(activeRef, current => ({ ...current, installed: PluginSources.installedIds(sources) }))
            const serving = yield* Ref.get(serverRef)
            const address = Option.isSome(serving)
              ? Option.some(
                  (yield* serving.value
                    .update({
                      config: next,
                      extraExpose: exposedBy(resolved.ids),
                      mounts: yield* federationRoutes,
                      web: webAppMount,
                    })
                    .pipe(
                      Effect.mapError(
                        error =>
                          new PluginApplyFailed({
                            message: `the plugins applied, but the server kept its previous settings: ${error instanceof Error ? error.message : String(error)}`,
                            hint: 'Fix server.tokens (each secret must be set) or free server.port, then save the config again.',
                          }),
                      ),
                    )).address,
                )
              : Option.none()
            yield* Ref.update(info, current => ({
              ...current,
              plugins: { ...current.plugins, sources },
              server: Option.isSome(address) ? address.value : current.server,
            }))
            if (pendingRestart.length > 0)
              yield* Effect.logWarning(
                `config saved, but ${pendingRestart.map(each => `${each.key} (${each.reason})`).join('; ')} applies after a restart. ${pendingRestart[0]?.hint ?? ''}`,
              )
            yield* probation.start(turnedOn)
            const generation = yield* shape.generation
            const applied: ConfigApplied = { generation: generation.id, changed, pendingRestart }
            yield* PubSub.publish(appliedHub, applied)

            return applied
          }).pipe(Effect.withSpan('config apply', { attributes: { force } }))
        yield* Ref.set(
          applyRef,
          Option.some((force: boolean) => applyLock.withPermit(applyConfig(force))),
        )

        // After the first plugin load: runs pinned on hot plugins resume on the same plan identity. A profile that keeps
        // running also comes back to a run another process still leases, once the deadline that lease reported passes.
        const operations = yield* shape.operations
        const recover = lifetime.recoverRuns && operations.some(operation => operation.id === runsRecover.id)
        const recovery = recover
          ? yield* bootRecovery({
              recover: shape
                .invoke(runsRecover, { concurrency: recoveryConcurrency })
                .pipe(Effect.tapCause(cause => Effect.logWarning('boot recovery of runs failed; call runs.recover again or inspect runs.list', cause))),
            })
          : undefined
        // The trigger supervisor, the chat listener and the relay connection belong to the server that holds the address
        // past its probation: a draining server stops them only once its successor proved itself (`stopBackground`), and a
        // successor starts them only then (`startBackground`), so nothing fires or answers twice and a rollback loses none.
        const background = yield* Scope.fork(yield* Effect.scope)
        if (profile === 'server') {
          const module = yield* serverModule
          const control = yield* module.startServer({
            config,
            kernel: shape,
            connections,
            extraExpose: exposedBy(builtins.ids),
            mounts: yield* federationRoutes,
            web: webAppMount,
            handoff: options.server?.handoff,
          })
          yield* Ref.set(serverRef, Option.some(control))
        }
        const backgroundStarted = yield* Ref.make(false)
        const startBackground = Effect.gen(function* () {
          if (profile !== 'server' || (yield* Ref.getAndSet(backgroundStarted, true))) return
          // Every declared `serves` stream (`relay.serve`, `chatBridge.serve`, `triggers.run`) that some plugin registered
          // runs while this server serves, whether the declaring built-in or a plugin replacing it provides it; `when`
          // reads the entry's own config.
          const streams = catalog
            .flatMap(entry => (entry.serves ?? []).filter(serve => serve.when === undefined || serve.when(config.plugins.builtin[entry.id]?.config ?? {})))
            .filter(serve => operations.some(operation => operation.id === serve.operation))
          yield* Effect.forEach(
            streams,
            serve =>
              Effect.forkIn(
                shape.streamEncoded(serve.operation, {}).pipe(
                  Stream.runDrain,
                  Effect.catchCause(cause => Effect.logWarning(serve.hint, cause)),
                ),
                background,
              ),
            { discard: true },
          )
        })
        if (options.server?.handoff === undefined) yield* startBackground
        const watchConfig = options.watchConfig ?? (profile === 'server' || load === 'watch')
        if (watchConfig && profile !== 'worker')
          yield* Effect.gen(function* () {
            yield* Effect.forkScoped(
              store.changes.pipe(
                Stream.filter(target => target.scope !== 'thread'),
                Stream.debounce('50 millis'),
                Stream.runForEach(() =>
                  liveConfig.apply().pipe(
                    Effect.catch(error => Effect.logWarning(`a config edit was not applied: ${error.message}. ${error.hint}`)),
                    withLocalParticipant({ participant: config.participant, project: config.project }),
                  ),
                ),
              ),
              // Subscribed before boot returns: a write right after boot (a SQLite store never yields) is not missed.
              { startImmediately: true },
            )
            // Reading `changes` is what installs the store's watchers: boot ends only once they buffer their events, so
            // a config saved right after boot (the edit a person is most likely to make) cannot be missed.
            yield* store.armed
            // `armed` also completes when a watcher failed (boot must not hang), so what could not be watched is reported
            // here: a live-reload that silently stopped is a health problem with a way out, never a quiet store.
            yield* Effect.forEach(
              yield* store.unwatched,
              entry =>
                Effect.gen(function* () {
                  const problem = `config edits under ${entry.directory} are not watched: ${entry.reason}`
                  yield* Effect.logWarning(`${problem}. ${entry.recovery}`)
                  yield* reportHealth({
                    source: 'config-store',
                    problem,
                    hint: `Fix what the watcher reports, then restart notrecode. Until then, ${entry.recovery}.`,
                    error: entry.reason,
                  })
                }),
              { discard: true },
            )
          })
        // `notre serve --hot`: a built-in's source saved in this checkout reloads here, through the same strict apply.
        if (options.hot === true && profile !== 'worker') {
          const { watchHotBuiltins } = yield* Effect.promise(() => import('./hot-plugins.ts'))
          const path = yield* Path.Path
          const restartForHot = options.server?.restart
          // Awaited: the watchers are live before the server answers, so no save made after that is missed.
          yield* watchHotBuiltins({
            apply: liveConfig.apply({ force: true }).pipe(withLocalParticipant({ participant: config.participant, project: config.project })),
            cacheDir: path.join(paths.home, 'cache', 'hot'),
            report: line => Effect.logWarning(line),
            reportHealth,
            // A core edit runs the takeover `notre serve --restart` runs: make-before-break, rolled back if the successor dies.
            onCoreEdit:
              restartForHot === undefined
                ? undefined
                : () => Effect.map(restartForHot, started => `handed over to pid ${started.nextPid}; this one finishes its runs and exits`),
            servingAgain: options.server?.servingAgain,
          }).pipe(Effect.catchCause(cause => Effect.logWarning('hot: built-in plugin sources are not watched; restart notre serve --hot', cause)))
        }
        // `trust.json` is per home, not per runtime: another process (`notre trust` in a shell, another runtime) may
        // grant or revoke while this one keeps running. `trust.*` reactions only fire in the process that called them,
        // so watch the file and send a changed verdict through the same `applyTrust` path.
        const trustProject = paths.project
        if (watchConfig && trustProject !== null && canonicalProject !== null) {
          const path = yield* Path.Path
          const trustFile = path.join(paths.home, 'trust.json')
          const unreadableReport = (previous: TrustReport | null, reason: string): TrustReport => ({
            project: canonicalProject,
            status: 'untrusted',
            source: 'none',
            fingerprint: previous?.fingerprint ?? '',
            trustedFingerprint: null,
            reaskOnChange: previous?.reaskOnChange ?? true,
            loads: { config: null, files: [], large: [], plugins: [], directories: [], hooks: [] },
            hint: `${trustFile} is unreadable (${reason}), so this project is not trusted. Fix or remove ${trustFile}, then grant trust again.`,
          })
          yield* Effect.forkScoped(
            fs.watch(paths.home).pipe(
              Stream.filter(event => path.basename(event.path) === 'trust.json'),
              Stream.debounce('50 millis'),
              Stream.catchTag('PlatformError', error =>
                Stream.drain(
                  Stream.fromEffect(
                    Effect.logWarning(
                      `stopped watching ${trustFile} for trust changes from other processes (${error.message}); a change applies at the next restart`,
                    ),
                  ),
                ),
              ),
              Stream.runForEach(() =>
                Effect.gen(function* () {
                  const previous = Option.getOrNull(yield* Ref.get(trustReport))
                  const report = yield* trust.status(trustProject).pipe(
                    Effect.catchCause(cause => {
                      const reason = Option.match(Cause.findErrorOption(cause), { onNone: () => Cause.pretty(cause), onSome: error => error.reason })
                      return Effect.logWarning(
                        `could not read ${trustFile} (${reason}); this project is not trusted until the store is fixed. Fix or remove ${trustFile}, then grant trust again.`,
                      ).pipe(Effect.as(unreadableReport(previous, reason)))
                    }),
                  )
                  if (report.status === previous?.status) return
                  yield* applyTrust({ report, previous: previous?.status ?? null }, { reapply: true })
                }).pipe(
                  Effect.catchCause(cause =>
                    Effect.logWarning(
                      `a trust change from another process was not applied (${Cause.pretty(cause)}). Grant or revoke again, or restart the runtime.`,
                    ),
                  ),
                ),
              ),
            ),
            { startImmediately: true },
          )
        }
        const serving = yield* Ref.get(serverRef)
        const address = Option.isSome(serving) ? Effect.map(serving.value.address, Option.some) : Effect.succeedNone
        const bootAddress = yield* address
        const bootMillis = (yield* Clock.currentTimeMillis) - started
        yield* Ref.update(info, current => ({ ...current, bootMillis, server: Option.getOrNull(bootAddress) }))

        const runtime: RuntimeShape = {
          profile,
          config,
          info: Ref.get(info),
          recovery: recovery === undefined ? Effect.succeedNone : Effect.map(recovery.first, Option.some),
          server: bootAddress,
          address,
          release: Option.isSome(serving) ? serving.value.release : Effect.void,
          stopBackground: Scope.close(background, Exit.void),
          startBackground,
          rebind: Option.isSome(serving) ? Effect.map(serving.value.rebind, Option.some) : Effect.succeedNone,
        }
        return runtime
      }).pipe(Effect.withSpan('runtime boot', { attributes: { profile } }))

      // Boot work (`runs.recover`, the first plugin load, the server) runs as the configured identity, so a recovery's
      // provenance is the installation's participant rather than the kernel's `local` default.
      const booted = boot.pipe(withLocalParticipant({ participant: config.participant, project: config.project }))
      return Layer.effect(Runtime, booted).pipe(Layer.provideMerge(kernel))
    }),
  )
