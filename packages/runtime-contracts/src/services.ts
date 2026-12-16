import type { Participant } from '@notrecode/kernel/invocation'
import type { GenerationInfo, KernelShape } from '@notrecode/kernel/kernel-service'
import type { PluginApiShimFailed } from '@notrecode/plugin-host'
import type { Authenticated } from '@notrecode/transport'
import { Context, type Effect, type FileSystem, type Option, type Path, type Ref, Schema, type Scope, type Stream } from 'effect'
import type { HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { ApprovalMode } from './approvals.ts'
import type { ConfigResolveFailed, ResolvedSetting } from './config-resolve.ts'

/**
 * The runtime services a plugin's setup reads, without the runtime: a plugin's own `./builtin` entry is imported by the
 * runtime's generated entry table, so it cannot import `@notrecode/runtime` back. The runtime provides every one of them;
 * their implementations stay there.
 */

/**
 * The effective configuration: both files merged, defaults filled, paths absolute. These are the fields a plugin entry
 * reads; `@notrecode/runtime` widens the interface to its whole `NotrecodeConfig` (declaration merging in `config.ts`),
 * whose plugin-owned sections need Schemas this package cannot import.
 */
export interface RuntimeConfigShape {
  readonly home: string
  readonly project: string | null
  /** The identity local calls run as; server calls take their participant from the token that authenticated them. */
  readonly participant: Participant
  readonly dataDir: string
  readonly sqlite: string
  readonly approvals: { readonly mode: ApprovalMode }
}

/** The effective configuration, for plugin setups and entry points. */
export class RuntimeConfig extends Context.Service<RuntimeConfig, RuntimeConfigShape>()('notrecode/runtime/RuntimeConfig') {}

export type JsonObject = { readonly [key: string]: Schema.Json }

/**
 * One layer of configuration: the installation, a project, a thread, or a named user profile kept in the home
 * (`project: null`) or committed in a project.
 */
export type ConfigTarget =
  | { readonly scope: 'installation' }
  | { readonly scope: 'project'; readonly project: string }
  | { readonly scope: 'thread'; readonly thread: string }
  | { readonly scope: 'profile'; readonly name: string; readonly project: string | null }

/** A store could not read or write a document. `malformed`: it holds something that is not one JSON object. */
export class ConfigStoreFailure extends Schema.TaggedError<ConfigStoreFailure>()('ConfigStoreFailure', {
  location: Schema.String,
  message: Schema.String,
  hint: Schema.String,
  reason: Schema.optionalKey(Schema.Literals(['unreadable', 'malformed', 'unwritable'])),
}) {}

/**
 * Where configuration documents live (golden rule 6). The runtime boots and reloads from it, and `@notrecode/config`
 * writes through it, so a SQLite table, a Durable Object's storage or a remote KV replaces the files with no runtime
 * change. Documents are raw JSON objects: the reader validates them, so a store never needs to know a Schema.
 */
/** One directory whose watcher could not be installed: what was watched, why it failed, and what still applies a change. */
export interface ConfigUnwatched {
  readonly directory: string
  readonly reason: string
  readonly recovery: string
}

export interface ConfigStoreShape {
  readonly read: (target: ConfigTarget) => Effect.Effect<Option.Option<JsonObject>, ConfigStoreFailure>
  readonly write: (target: ConfigTarget, document: JsonObject) => Effect.Effect<void, ConfigStoreFailure>
  /** A human-readable location: the file path, or the store's key. */
  readonly location: (target: ConfigTarget) => string
  /**
   * Targets whose document may have changed: every write made through this store, plus outside edits a store can see
   * (the file store watches the installation, project, home-profile and project-profile files). The runtime re-reads and
   * applies on each element.
   */
  readonly changes: Stream.Stream<ConfigTarget>
  /**
   * Completes once this store's own watchers can buffer outside edits; `Effect.void` for a store that only reports the
   * writes made through it. The runtime reads `changes` and then waits for this, so a configuration saved right after
   * boot cannot land in a window where nothing watches: a missed edit applies at the next restart.
   */
  readonly armed: Effect.Effect<void>
  /**
   * The directories this store could not watch, with the reason and the way out. `armed` still completes — boot must not
   * hang on a watcher — so this is what keeps a failed watch from looking like a silent one: the runtime reads it after
   * `armed` and reports each entry as a health problem (the `live-config.test.ts` flake on m1, 2026-12-14).
   */
  readonly unwatched: Effect.Effect<ReadonlyArray<ConfigUnwatched>>
  /** The profile names stored in the home (`project: null`) or in a project, sorted. */
  readonly listProfiles: (where: { readonly project: string | null }) => Effect.Effect<ReadonlyArray<string>, ConfigStoreFailure>
  /** Deletes one document; a missing one is not an error. */
  readonly remove: (target: ConfigTarget) => Effect.Effect<void, ConfigStoreFailure>
}

export class ConfigStore extends Context.Service<ConfigStore, ConfigStoreShape>()('notrecode/runtime/ConfigStore') {}

export class PluginApplyFailed extends Schema.TaggedError<PluginApplyFailed>()('PluginApplyFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A changed setting the running process keeps until it restarts, with why and what to do. */
export const PendingRestart = Schema.Struct({ key: Schema.String, reason: Schema.String, hint: Schema.String })
export type PendingRestart = typeof PendingRestart.Type

/** What one apply did: the keys whose effective value changed, the generation it swapped in, what waits for a restart. */
export interface ConfigApplied {
  /** `null` when nothing that applies live changed, so no generation was built. */
  readonly generation: number | null
  readonly changed: ReadonlyArray<string>
  readonly pendingRestart: ReadonlyArray<PendingRestart>
}

export interface LiveConfigShape {
  /** The effective configuration of the current generation. */
  readonly current: Effect.Effect<RuntimeConfigShape>
  /**
   * Re-reads the configuration through the `ConfigStore` and applies what changed: one make-before-break generation
   * with the rebuilt built-ins, the server rebound or re-keyed, trust re-evaluated. A rejected generation keeps the
   * previous one serving and fails with a hint. Unchanged documents are a no-op unless `force` (the plugin manager
   * changed plugin files, not config).
   */
  readonly apply: (options?: { readonly force?: boolean }) => Effect.Effect<ConfigApplied, PluginApplyFailed>
  /** `config.resolve`: one setting for a thread (thread layer first), else as the current generation applies it. */
  readonly resolve: (input: { readonly key: string; readonly threadId?: string | undefined }) => Effect.Effect<ResolvedSetting, ConfigResolveFailed>
  /** Every apply that changed something, as it lands. */
  readonly applied: Stream.Stream<ConfigApplied>
}

export class LiveConfig extends Context.Service<LiveConfig, LiveConfigShape>()('notrecode/runtime/LiveConfig') {}

export interface ActivePlugins {
  /** Built-in ids serving now, in load order. */
  readonly builtin: ReadonlyArray<string>
  /** Built-in id → the plugin ids it loaded. */
  readonly members: Readonly<Record<string, ReadonlyArray<string>>>
  /** Built-in id → operation ids declared by its serving plugins. Only the CLI manifest needs this index. */
  readonly definitions: () => Readonly<Record<string, ReadonlyArray<string>>>
  /** Installed plugin ids whose directory is a plugin source now. */
  readonly installed: ReadonlyArray<string>
  /** Plugins the entry point and the runtime add on their own (not built-ins, not plugin files). */
  readonly base: ReadonlyArray<string>
  /** Whether this process loads plugin files at all (`plugins.load` is not `off`). */
  readonly hosting: boolean
  /** Built-in id → why its probation turned it off again and how to bring it back (`builtin-probation.ts`). */
  readonly reverted: Readonly<Record<string, string>>
}

/**
 * How the plugin manager reaches the composition root without owning it: where the config files are, the configuration
 * on disk, and `apply`, which turns the files into a new generation (make-before-break). `@notrecode/runtime` adds the
 * built-in `catalog` (declaration merging in `builtins.ts`): its entries carry the runtime's service union.
 */
export interface PluginControlShape {
  readonly home: string
  readonly project: string | null
  readonly files: { readonly installation: string; readonly project: string | null }
  /** Whether the project's `.notrecode/` may load (true without a project). */
  readonly projectTrusted: Effect.Effect<boolean>
  /** The effective configuration as the files say now (the project file only while trusted). */
  readonly read: Effect.Effect<RuntimeConfigShape, PluginApplyFailed>
  readonly active: Effect.Effect<ActivePlugins>
  /** `plugins.installed.<id>.config` as of the last boot or apply: how an installed plugin's setup reads its settings. */
  readonly settingsOf: (id: string) => Effect.Effect<Schema.Json | undefined>
  /**
   * Makes one plugin source directory able to import the public API in this process: registers the modules this runtime
   * runs and writes the `node_modules` shims beside the plugin. The host does it before a plugin file loads; anything else
   * that imports an installed entry out of band (a Schema read, a conformance check) must do the same first.
   */
  readonly prepareSource: (directory: string) => Effect.Effect<void, PluginApiShimFailed, FileSystem.FileSystem | Path.Path>
  /** Re-reads both files, resolves the built-ins and installed plugin sources, and swaps one generation. */
  readonly apply: Effect.Effect<GenerationInfo, PluginApplyFailed>
}

export class PluginControl extends Context.Service<PluginControl, PluginControlShape>()('notrecode/runtime/PluginControl') {}

const trustLevels = ['trusted', 'untrusted', 'changed'] as const
export const TrustLevel = Schema.Literals(trustLevels)
export type TrustLevel = typeof TrustLevel.Type

/** Why a project is trusted: a stored human grant, `trust.default: "trusted"`, `NOTRECODE_TRUST_ALL=1`, or nothing to load. */
const trustSources = ['store', 'default', 'environment', 'nothing-to-load', 'none'] as const
export const TrustSource = Schema.Literals(trustSources)
export type TrustSource = typeof TrustSource.Type

/** The project config file and the top-level keys it sets, so `trust.status` can say what would load. */
export const TrustConfigFile = Schema.Struct({ path: Schema.String, keys: Schema.Array(Schema.String) })
export type TrustConfigFile = typeof TrustConfigFile.Type

/** A directory that would be a plugin source once the project is trusted. */
export const TrustLoadDirectory = Schema.Struct({ name: Schema.String, directory: Schema.String, exists: Schema.Boolean })
export type TrustLoadDirectory = typeof TrustLoadDirectory.Type

/** What a trusted project would load. Paths are absolute; `.notrecode` files are relative to it. */
export const TrustLoads = Schema.Struct({
  config: Schema.NullOr(TrustConfigFile),
  files: Schema.Array(Schema.String),
  /** `.notrecode/` files above the per-file cap: fingerprinted by size, mtime and their first and last 64 KiB. */
  large: Schema.Array(Schema.String),
  plugins: Schema.Array(Schema.String),
  directories: Schema.Array(TrustLoadDirectory),
  /** Claude Code / Codex files in the project that declare hooks (`.claude/settings*.json`, `.codex/hooks.json`). */
  hooks: Schema.Array(Schema.String),
})
export type TrustLoads = typeof TrustLoads.Type

export const TrustReport = Schema.Struct({
  /** Canonical (real) path: the trust store is keyed by it. */
  project: Schema.String,
  status: TrustLevel,
  source: TrustSource,
  /** Content hash of the project config, hooks and plugin file list. */
  fingerprint: Schema.String,
  /** The fingerprint a human granted, when there is a grant for this project. */
  trustedFingerprint: Schema.NullOr(Schema.String),
  reaskOnChange: Schema.Boolean,
  loads: TrustLoads,
  /** What to do about an untrusted or changed project; `null` when nothing needs doing. */
  hint: Schema.NullOr(Schema.String),
})
export type TrustReport = typeof TrustReport.Type

/** The trust slice of `runtime.info`. */
export const TrustInfo = Schema.Struct({
  project: Schema.String,
  status: TrustLevel,
  source: TrustSource,
  fingerprint: Schema.String,
  hint: Schema.NullOr(Schema.String),
})
export type TrustInfo = typeof TrustInfo.Type

export class TrustError extends Schema.TaggedError<TrustError>()('TrustError', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** What the runtime does when a grant or a revoke lands in the process: load or unload the project sources. */
export interface TrustChange {
  readonly report: TrustReport
  readonly previous: TrustLevel | null
}

/** The installation settings that decide whether a project may load before a grant. */
export interface TrustPolicy {
  readonly default: 'ask' | 'trusted'
  readonly reaskOnChange: boolean
}

export interface TrustStoreShape {
  /** `trusted | untrusted | changed` for a project path, with what would load. Read-only. */
  readonly status: (project: string) => Effect.Effect<TrustReport, TrustError>
  /** Records a human grant pinned to the current fingerprint. */
  readonly grant: (input: { readonly project: string; readonly confirm: boolean }) => Effect.Effect<TrustReport, TrustError>
  /** Forgets the grant for a project. */
  readonly revoke: (input: { readonly project: string }) => Effect.Effect<TrustReport, TrustError>
  /** Installed once by the runtime, so a grant applies to the plugin host without a restart. */
  readonly setReaction: (reaction: (change: TrustChange) => Effect.Effect<void>) => Effect.Effect<void>
  /** Replaces `trust.default` / `trust.reaskOnChange` when the installation config changes; the next `status` uses them. */
  readonly setPolicy: (policy: TrustPolicy) => Effect.Effect<void>
}

export class TrustStore extends Context.Service<TrustStore, TrustStoreShape>()('notrecode/runtime/TrustStore') {}

/** A peer-facing HTTP app (federation) mounted beside the transport on the same server. */
export type MountedApp = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, HttpServerRequest.HttpServerRequest | Scope.Scope>

/** The session a browser token names, `None` when it is unknown, revoked or expired (the `web-auth` built-in's resolver). */
export type WebCredentials = (token: string) => Effect.Effect<Option.Option<Authenticated>>

/**
 * Builds the served page once the kernel exists: a plugin's setup runs before the kernel service does, so the built-in
 * registers a factory and the server hands it the kernel it already holds (`FederationAppFactory`'s shape).
 */
export type WebAppFactory = (kernel: KernelShape) => MountedApp

/**
 * Where the `web-app` and `web-auth` built-ins hand the served UI to the server profile: the page factory (web-app), the
 * sign-in endpoints and the resolver the transport asks after `server.tokens` misses (web-auth), and the address the
 * server actually bound (which `web.login` turns into a link origin). Provided by the runtime unconditionally (empty refs
 * cost nothing), written by the built-ins' setup, read per request; a profile without them leaves them empty.
 */
export interface WebAppMountShape {
  readonly app: Ref.Ref<Option.Option<WebAppFactory>>
  /** `POST /web/login`, `/web/request` and `/web/request/status`: the page's way to sign in. */
  readonly signIn: Ref.Ref<Option.Option<WebAppFactory>>
  readonly credentials: Ref.Ref<Option.Option<WebCredentials>>
  /** `host:port` of the bound address; `None` before the server binds, or when it bound a wildcard host. */
  readonly address: Ref.Ref<Option.Option<string>>
}

export class WebAppMount extends Context.Service<WebAppMount, WebAppMountShape>()('notrecode/runtime/WebAppMount') {}

/** Builds the peer-facing app once the kernel exists; the federation built-in registers one at boot. */
export type FederationAppFactory = (kernel: KernelShape) => MountedApp

/**
 * Where the federation built-in hands its app to the server profile. Provided by the runtime unconditionally (an empty
 * ref costs nothing), written by the built-in's setup, read when the server binds its address; a local profile leaves it
 * empty and simply holds the installation identity.
 */
export class FederationMount extends Context.Service<FederationMount, Ref.Ref<Option.Option<FederationAppFactory>>>()('notrecode/runtime/FederationMount') {}

/**
 * The address this boot's transport binds (`server.host`, `server.port`): the default a plugin publishes as the URL peers
 * reach this installation at. Read it with `Effect.serviceOption`.
 */
export class RuntimeServerAddress extends Context.Service<RuntimeServerAddress, { readonly host: string; readonly port: number }>()(
  'notrecode/runtime/RuntimeServerAddress',
) {}

/**
 * What the hosting process says about its own lifetime: a one-shot `notre` command lives for one call, so a boot inside it
 * records durably and pumps nothing (`submitOnly`); a server, daemon or embedded kernel pumps and recovers. `recoverRuns`
 * says whether this boot owns run recovery of the home: only the recovery owner resumes a run whose driver went away, so
 * another process never takes over or fails the runs of a live server. The CLI provides it around a boot; the runtime hands
 * it to every built-in's setup, which reads it instead of being swapped.
 */
export const HostLifetime = Context.Reference<{ readonly submitOnly?: boolean; readonly recoverRuns?: boolean }>('notrecode/runtime/HostLifetime', {
  defaultValue: () => ({}),
})

/**
 * The installation-wide values a plugin's setup starts from: who local calls run as and the default approval mode. Like
 * `RuntimeLocations`, it reaches a plugin without importing `@notrecode/runtime`; read it with `Effect.serviceOption`.
 */
export class RuntimeDefaults extends Context.Service<RuntimeDefaults, { readonly participant: Participant; readonly approvalMode: ApprovalMode }>()(
  'notrecode/runtime/RuntimeDefaults',
) {}
