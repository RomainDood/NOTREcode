import { FederationEvents, KeyIdentities, loadInstallationIdentity, LocalInstallation, makeFederationApp } from '@notrecode/federation'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { raiseNotice } from '@notrecode/kernel/notices'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { PairingFailure, pairingOffer } from '@notrecode/pairing/contracts'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Clock, Duration, Effect, Option, PubSub, Queue, Ref, Schema, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { type CarrierPath, type DirectReach, RelayCarriers } from './carrier.ts'
import { relayCryptoLayer } from './channel.ts'
import { type HeadStarts, pairDevice } from './client.ts'
import { RelayPeerApp, type RelayOptions } from './config.ts'
import {
  type Device,
  devicesConfirm,
  devicesList,
  devicesPair,
  devicesRevoke,
  devicesSelf,
  devicesTrust,
  operations,
  type RelayEvent,
  RelayFailure,
  relayPair,
  type RelayStatus,
  relayServe,
  relayStatus,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { installationAddress, listenDirect, runRelayHost } from './host.ts'
import { deviceExposure } from './device-exposure.ts'
import { PairingLinks } from './link.ts'
import { relayPairingMethods } from './pairing-methods.ts'
import { type PeerApp, PeerUrls } from './peer.ts'
import { defaultPortalPacing } from './pace.ts'
import { terminalQr } from './qr.ts'
import { deviceRefusal, makeDeviceStore, migrations } from './store.ts'
import { devicesSettingsSection } from './ui-metadata.ts'

export interface RelayPluginOptions extends RelayOptions {
  /**
   * Expands exposure entries (`@default`, `@admin`) into operation ids over the loaded operations, each of which declares
   * its audiences; the runtime passes its `exposureOf`. A device's `@tools` expansion drops what `@admin` expands to, the
   * same rule the transport's own `grantOf` applies.
   */
  readonly expandExposure?:
    | ((options: { readonly expose: ReadonlyArray<string>; readonly operations: ReadonlyArray<AnyOperation> }) => ReadonlyArray<string>)
    | undefined
  /** How often a parked `code` joiner re-reads its request for the owner's decision, made in this or another process. */
  readonly requestDecisionCheck?: Duration.Input | undefined
  /** How often `pairing.watch` re-reads its offer. Default 1 s. */
  readonly pairingCheck?: Duration.Input | undefined
  /** How long LAN direct, iroh and the relay wait behind a join's race start. Default 0, 250 ms and 1.5 s. */
  readonly headStarts?: HeadStarts | undefined
}

/** How many device paths `relay.status` keeps: the recent ones a person checks, not a history. */
const devicePathsKept = 32

/** How long a self-revoking device keeps its session so the answer is delivered; reconnects are refused from the start. */
const selfRevokeGrace = Duration.millis(200)

/**
 * A typed match code: case, spaces and the dash do not matter, nor I/L for 1 or O for 0, because Crockford base32 never
 * spells those. What matters is the eight characters both screens showed.
 */
const codeKey = (code: string) =>
  code
    .replace(/[^0-9A-Za-z]/g, '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')

const codesMatch = (shown: string, typed: string) => codeKey(shown) === codeKey(typed)

const exposures = exposeTools({
  name: 'relay',
  entries: [
    { _tag: 'Tool', operation: devicesList.id },
    { _tag: 'Tool', operation: relayStatus.id },
    { _tag: 'Tool', operation: devicesPair.id },
    { _tag: 'Tool', operation: devicesConfirm.id },
    { _tag: 'Tool', operation: devicesSelf.id },
    { _tag: 'Tool', operation: devicesTrust.id, destructive: true },
    { _tag: 'Tool', operation: relayPair.id },
    { _tag: 'Tool', operation: devicesRevoke.id, destructive: true },
  ],
})

const notConfigured = (key: 'url' | 'appUrl') =>
  new RelayFailure({
    message: `relay.${key} is not set`,
    hint:
      key === 'url'
        ? 'Set plugins.builtin.relay.config.url to the relay WebSocket URL (notre config set relay.url wss://relay.example.com).'
        : 'Set plugins.builtin.relay.config.appUrl to the web app a phone opens (notre config set relay.appUrl https://app.example.com/).',
  })

/** The base of a peer pairing link: `relay.pair` reads its fragment; no page opens it. */
const peerLinkBase = 'notre-relay-pair:'

/**
 * The fields the pairing ceiling reads from either door onto a grant: `devices.pair` carries them at the top of its
 * input, `pairing.offer` under `grant`, and both mean the same thing. A guard sees the call's input as data, so it is
 * decoded here once, at that boundary.
 */
const PairingAsk = Schema.Struct({
  expose: Schema.optionalKey(Schema.Array(Schema.String)),
  approve: Schema.optionalKey(Schema.Boolean),
  peer: Schema.optionalKey(Schema.Boolean),
  deviceTtlSeconds: Schema.optionalKey(Schema.Number),
  grant: Schema.optionalKey(
    Schema.Struct({
      expose: Schema.optionalKey(Schema.Array(Schema.String)),
      approve: Schema.optionalKey(Schema.Boolean),
      deviceTtlSeconds: Schema.optionalKey(Schema.Number),
    }),
  ),
})

const decodeAsk = Schema.decodeUnknownOption(PairingAsk)

/**
 * What a pairing call asks this installation to grant the device it pairs: its exposure entries (an empty list is the
 * installation's default), its approval capability, its lifetime (absent: it never expires) and whether the link is for
 * another installation. `None` when the input does not decode, which the ceiling refuses rather than reading as no ask.
 */
const decodePairingAsk = (input: unknown) =>
  Option.map(decodeAsk(input), ask => ({
    expose: ask.grant?.expose ?? ask.expose ?? [],
    approve: ask.grant?.approve ?? ask.approve ?? false,
    deviceTtlSeconds: ask.grant?.deviceTtlSeconds ?? ask.deviceTtlSeconds,
    peer: ask.peer ?? false,
  }))

/**
 * Phone access through an end-to-end encrypted relay, keyed by the installation's did:key (the same key federation
 * uses). Setup needs `SqlClient`; `relay.serve` (the server profile runs it) also needs a global `WebSocket`.
 */
export const relayPlugin = (options: RelayPluginOptions = {}) =>
  definePlugin({
    id: 'relay',
    version: '0.1.0',
    operations: [...operations],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'relay', migrations })
      const store = makeDeviceStore(sql)
      const identity = yield* loadInstallationIdentity.pipe(Effect.provide(relayCryptoLayer))
      const address = yield* installationAddress(identity).pipe(Effect.provide(relayCryptoLayer))
      // Revocations are rare and each open session filters its own id; a slow reader only loses older ids, which the periodic check still catches.
      const revoked = yield* PubSub.sliding<string>(256)
      const sessions = yield* Ref.make(0)
      const connection = yield* Ref.make<RelayStatus['connection']>(null)
      /** How the current connection's records travel; both sides show it. `null` while no connection is held. */
      const connectionPath = yield* Ref.make<RelayStatus['path']>(null)
      /** The direct reaches the serving process listens on now; a `code` offer lists them so a joiner can race them. */
      const directReaches = yield* Ref.make<ReadonlyArray<DirectReach>>([])
      const devicePaths = yield* Ref.make<ReadonlyArray<{ readonly deviceId: string; readonly path: CarrierPath }>>([])
      const recordPath = (device: Device, path: CarrierPath) =>
        Ref.update(devicePaths, all => [{ deviceId: device.id, path }, ...all.filter(each => each.deviceId !== device.id)].slice(0, devicePathsKept))
      /** Carrier plugins (`carrier-iroh`) register here; absent in a kernel that composes the relay alone, which then serves the relay path only. */
      const carriers = yield* Effect.serviceOption(RelayCarriers)
      const currentCarriers = Option.match(carriers, { onNone: () => Effect.succeed([]), onSome: registry => registry.current })
      const expandOver = (expose: ReadonlyArray<string>, over: ReadonlyArray<AnyOperation>) =>
        options.expandExposure === undefined ? expose : options.expandExposure({ expose, operations: over })
      /**
       * The operations of the current generation, whose declared audiences the groups expand to. `[]` until `relay.serve`
       * reads them: a device's group grants nothing before, never more.
       */
      let loaded: ReadonlyArray<AnyOperation> = []
      const expand = (entries: ReadonlyArray<string>) => expandOver(entries, loaded)
      /**
       * The operations `tools.list` offers in the current generation, for a device whose pairing asked for `@tools`. `[]`
       * until `relay.serve` resolves them: a device asking for tools it cannot be given yet is refused those calls, never
       * waved through.
       */
      let tools: ReadonlySet<string> = new Set()
      /** What `@admin` stands for is what `@tools` may never add to a pairing that did not name that group itself. */
      const deviceGrant = (entries: ReadonlyArray<string>) => deviceExposure({ entries, expand, tools, admin: new Set(expand(['@admin'])) })
      const exposureOf = (device: Device) => deviceGrant(device.expose)
      /**
       * The refusal a device earns when its own pairing call asks for more than its row holds. Minting a link is how the
       * owner lets a device in, so a device may pass on what it was given and nothing else: without this, one paired
       * `@admin` without `--approve` mints a link carrying `approve` and answers through it the approvals this
       * installation refuses it, and one holding `@default` mints `@admin` or `shell.run` and opens the door wider.
       */
      const widening = (device: Device, decoded: ReturnType<typeof decodePairingAsk>, now: number): Verdict | undefined => {
        if (Option.isNone(decoded))
          return Verdict.deny('this pairing request could not be read: only the owner pairs it, with `notre devices pair` on the installation')
        const ask = decoded.value
        if (ask.peer) return Verdict.deny('only the owner pairs another installation: run `notre devices pair --peer` on the installation')
        // An empty list is the installation's default, which is what the paired device will actually be granted.
        const asked = ask.expose.length === 0 ? ['@default'] : ask.expose
        const held = exposureOf(device)
        const wider = asked.filter(entry => ![...deviceGrant([entry])].every(id => held.has(id)))
        if (wider.length > 0)
          return Verdict.deny(
            `this device holds nothing of ${wider.join(', ')}: only the owner widens a grant, with \`notre devices pair --expose ${wider.join(',')}\` on the installation`,
          )
        if (ask.approve && !device.approve)
          return Verdict.deny(
            'this device may not pass on the approval capability it does not hold: only the owner widens a grant: run `notre devices pair --approve` on the installation',
          )
        // A device that expires passes on no more than the lifetime it has left: no lifetime at all means never expiring.
        if (device.expiresAt !== null && (ask.deviceTtlSeconds === undefined || now + ask.deviceTtlSeconds * 1_000 > device.expiresAt))
          return Verdict.deny(
            `this device expires at ${new Date(device.expiresAt).toISOString()} and may not pair a device that outlives it: ask for a shorter lifetime, or the owner runs \`notre devices pair --expires <lifetime>\` on the installation`,
          )
        return undefined
      }
      /**
       * The operations a paired device can reach: the exposure groups `devices.pair` offers, expanded by the runtime
       * (`exposureOf`), plus this plugin's own operations (a device reaches `devices.self`, and a stale one must be refused
       * wherever it calls). The guard below is installed only on these and on the operations that decide a parked gate, so
       * an unrelated operation keeps compiling to its bare implementation instead of paying a row read per call
       * (architecture rule 7). An operation granted by literal id (an assist scope's `fs.*`, `shell.*`) is outside this
       * selection: the relay host's `Authenticate.recheck` re-reads the device row before every call on its session, so a
       * device revoked or expired by any process is refused on its next call wherever this guard is absent.
       */
      const own = new Set(operations.map(operation => operation.id))
      const reachableByDevice = (operation: AnyOperation) =>
        own.has(operation.id) || expandOver(['@default', '@ui', '@admin'], [operation]).includes(operation.id)
      const withCrypto = Effect.provide(relayCryptoLayer)
      /**
       * Every call from a paired device to a device-reachable operation re-reads its row. That enforces the pairing's
       * lifetime as well as the transport's own check, and it keeps an approval an owner-granted capability: deciding a
       * parked gate (a run approval, a review, a hook, a composition, a plan, a capability) would answer the device's own
       * request. The operations that decide one declare `approval: true`, so the guard names the family, not one id. A
       * rejection stays allowed: refusing a call grants nothing.
       */
      const devicePolicy = contributeEach({
        // The two doors onto a pairing grant keep the guard whether or not the runtime's groups reached the device: a device
        // that never held `@admin` must still not widen its own grant.
        select: operation => operation.approval === true || operation.id === devicesPair.id || operation.id === pairingOffer.id || reachableByDevice(operation),
        build: operation => ({
          phase: 'admit',
          name: 'paired-device',
          guard: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant.id
              // Only a paired device runs as a did:key; a local caller, an agent or a federation peer never matches a row.
              if (!caller.startsWith('did:key:')) return Verdict.allow
              // A guard that cannot read its row must not wave the call through: fail closed with a recovery hint.
              const lookup = yield* Effect.result(store.byDid(caller))
              if (lookup._tag === 'Failure') return Verdict.deny(`${lookup.failure.message}; ask the owner to check notre devices list`)
              const device = lookup.success
              if (device === undefined) return Verdict.allow
              const now = yield* Clock.currentTimeMillis

              const refusal = deviceRefusal(device, now)
              if (refusal === 'revoked') return Verdict.deny('this device was revoked; pair it again with notre pair')
              if (refusal === 'expired')
                return Verdict.deny("this device's access expired; the owner pairs it again with notre pair (--expires sets the lifetime)")
              if (refusal === 'unconfirmed')
                return Verdict.deny(
                  `this device is waiting for its owner to confirm match code ${device.sas ?? '(not shown)'}: on the installation run \`notre devices confirm ${device.id} --code ${device.sas ?? 'XXXX-XXXX'}\``,
                )
              // The owner's own device acts with the owner's standing: it may approve, widen a grant and pair another device,
              // because the owner at the installation could do the same. Its owner-only calls are still the transport's to admit.
              if (device.owner) return Verdict.allow
              if (operation.id === devicesPair.id || operation.id === pairingOffer.id) {
                const refusal = widening(device, decodePairingAsk(input), now)
                if (refusal !== undefined) return refusal
              }
              if (operation.approval !== true || device.approve) return Verdict.allow
              return Verdict.deny(
                'this device may not approve or accept a decision: only the owner grants that, with notre pair --approve; until then a person on the installation decides it (notre runs approve <run>, or the review card)',
              )
            }),
        }),
      })
      // With federation in this kernel's services, paired installations reach its peer app over `http` channels.
      const federation = Option.all({
        local: yield* Effect.serviceOption(LocalInstallation),
        events: yield* Effect.serviceOption(FederationEvents),
        identities: yield* Effect.serviceOption(KeyIdentities),
      })
      const hosted = yield* Effect.serviceOption(RelayPeerApp)
      const peerApp: Effect.Effect<Option.Option<PeerApp>, never, Kernel> = Effect.flatMap(Effect.service(Kernel), kernel =>
        Option.match(federation, {
          onSome: services =>
            Effect.succeed(
              Option.some<PeerApp>(
                makeFederationApp({ kernel, identities: services.identities, installation: services.local.identity, events: services.events }),
              ),
            ),
          onNone: () => Option.match(hosted, { onNone: () => Effect.succeed(Option.none()), onSome: service => service.app(kernel) }),
        }),
      )

      const pair = (input: {
        readonly expose?: ReadonlyArray<string> | undefined
        readonly ttlSeconds?: number | undefined
        readonly deviceTtlSeconds?: number | undefined
        readonly approve?: boolean | undefined
        readonly confirm?: boolean | undefined
        readonly peer?: boolean | undefined
      }) =>
        Effect.gen(function* () {
          if (options.url === undefined) return yield* notConfigured('url')
          const peer = input.peer === true
          const appUrl = peer ? peerLinkBase : options.appUrl
          if (appUrl === undefined) return yield* notConfigured('appUrl')
          const expose = input.expose ?? (peer ? [] : ['@default'])
          const ttlSeconds = input.ttlSeconds ?? options.pairingTtlSeconds ?? 600
          // Peer pairings are another installation joining the federation: their device row is this installation's own
          // key, so neither a lifetime nor an approval grant applies.
          const deviceTtl = peer ? undefined : input.deviceTtlSeconds
          const approve = peer ? false : input.approve === true
          // Peer pairings hand federation channels to another installation; holding one on a code only the terminal shows
          // would strand it. A device that will act for a person is the case confirmation is for.
          const confirm = peer ? false : input.confirm === true
          const pending = yield* store
            .createPairing({ expose, ttlMs: ttlSeconds * 1_000, deviceTtlMs: deviceTtl === undefined ? null : deviceTtl * 1_000, approve, confirm })
            .pipe(withCrypto)

          const link = PairingLinks.format(appUrl, {
            relay: options.url,
            rendezvous: address.rendezvous,
            installation: identity.did,
            pairing: pending.id,
            secret: pending.secret,
          })
          return {
            id: pending.id,
            link,
            qr: terminalQr(link),
            expiresAt: pending.expiresAt,
            relay: options.url,
            rendezvous: address.rendezvous,
            installation: identity.did,
            expose,
            deviceExpiresAt: pending.deviceExpiresAt,
            approve: pending.approve,
            confirm: pending.confirm,
          }
        })

      const pairPeer = (input: { readonly link: string; readonly name?: string | undefined }) =>
        Effect.gen(function* () {
          const link = PairingLinks.parse(input.link)
          if (Option.isNone(link))
            return yield* new RelayFailure({
              message: 'this is not a relay pairing link',
              hint: 'Run notre devices pair --peer on the other installation and pass the whole link it prints.',
            })
          const paired = yield* pairDevice({ link: link.value, name: input.name ?? `installation ${identity.did.slice(-8)}`, device: identity }).pipe(
            withCrypto,
            Effect.provide(Socket.layerWebSocketConstructorGlobal),
            Effect.mapError(
              error =>
                new RelayFailure({
                  message: `pairing through ${link.value.relay} failed: ${error.message}`,
                  hint:
                    error._tag === 'ChannelError'
                      ? error.hint
                      : 'Check that the relay in the link is reachable from here, then mint a fresh link with notre devices pair --peer on the other installation.',
                }),
            ),
          )

          return {
            installation: paired.installation,
            url: PeerUrls.format({ relay: link.value.relay, rendezvous: link.value.rendezvous, installation: paired.installation }),
            deviceId: paired.deviceId,
          }
        })

      const serve = () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const relay = options.url
            // On with no URL is a plugin waiting for setup, not a failed connection: nothing to dial, one line to fix it.
            if (relay === undefined)
              return Stream.drain(
                Stream.fromEffect(
                  raiseNotice({
                    id: 'relay:needs-url',
                    line: 'relay needs setup: it is on but has no relay URL, so nothing connects. Set one with `notre config set relay.url wss://<relay host>`',
                  }),
                ),
              )
            // Connection changes only; a consumer that falls behind needs the latest ones, not the history.
            const events = yield* Queue.sliding<RelayEvent>(64)
            const emit = (event: RelayEvent) =>
              Effect.andThen(
                Ref.set(connection, event._tag === 'Connected' ? 'connected' : event._tag === 'Connecting' ? 'connecting' : 'reconnecting'),
                Effect.andThen(
                  event._tag === 'Connected'
                    ? Ref.set(connectionPath, event.path)
                    : event._tag === 'Disconnected'
                      ? Ref.set(connectionPath, null)
                      : Effect.void,
                  Effect.andThen(
                    Queue.offer(events, event),
                    // A device that waits for its owner is announced where the owner is: this installation's own terminal
                    // (`notre serve`), with the code to compare against the phone. Nothing is stored for it but a digit string.
                    event._tag === 'Paired'
                      ? Effect.logInfo('relay device paired: compare this match code with the phone, then confirm the device', {
                          device: event.deviceId,
                          name: event.name,
                          code: event.sas,
                          path: event.path.via,
                        })
                      : Effect.void,
                  ),
                ),
              )
            // What `@tools` stands for, resolved once per generation: a device granted `@tools` gets the current tool set.
            const ToolIds = Schema.Struct({ operations: Schema.Array(Schema.String) })
            const kernel = yield* Kernel
            const resolveTools = kernel.invokeEncoded('tools.ids', { channel: 'tools' }).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ToolIds)),
              Effect.map(list => new Set(list.operations)),
              Effect.tap(ids => Effect.sync(() => (tools = ids))),
              Effect.catchCause(cause =>
                Effect.logDebug('the relay could not list the exposed tools; a device granted @tools calls none until the next generation', cause),
              ),
            )
            const resolveOperations = Effect.map(kernel.operations, current => {
              loaded = current
            })
            yield* resolveOperations
            yield* resolveTools
            yield* kernel.generations.pipe(
              Stream.drop(1),
              Stream.runForEach(() => Effect.andThen(resolveOperations, resolveTools)),
              Effect.forkScoped,
            )
            const hostOptions = {
              relay,
              identity,
              store,
              exposureOf,
              revoked,
              sessions,
              rekeyEvery: options.rekeyEvery,
              linkRecordsPerSecond: options.linkRecordsPerSecond,
              linkBurst: options.linkBurst,
              portalPacing: {
                recordsPerSecond: options.portalRecordsPerSecond ?? defaultPortalPacing.recordsPerSecond,
                burst: options.portalBurst ?? defaultPortalPacing.burst,
              },
              revocationCheck: Duration.seconds(options.revocationCheckSeconds ?? 30),
              requestDecisionCheck: options.requestDecisionCheck,
              peerApp: yield* peerApp,
              paired: (device: Device, path: CarrierPath) =>
                Effect.andThen(
                  recordPath(device, path),
                  device.confirmedAt === null && device.sas !== null
                    ? emit({ _tag: 'Paired', deviceId: device.id, name: device.name, sas: device.sas, path })
                    : Effect.void,
                ),
              connected: recordPath,
            }
            // Beside the relay, while this stream runs: each registered carrier listens and serves its peers the same way.
            const reaches = yield* listenDirect({ ...hostOptions, kernel, rendezvous: address.rendezvous, carriers: yield* currentCarriers }).pipe(
              Effect.provide(relayCryptoLayer),
            )
            yield* Ref.set(directReaches, reaches)
            yield* Effect.addFinalizer(() => Ref.set(directReaches, []))
            yield* runRelayHost(hostOptions, emit).pipe(
              Effect.provide(relayCryptoLayer),
              Effect.provide(Socket.layerWebSocketConstructorGlobal),
              Effect.ensuring(Ref.set(connection, null)),
              Effect.forkScoped,
            )

            return Stream.fromQueue(events)
          }),
        )

      return [
        whenLoaded(exposeTools({ name: 'relay-catalog', defaults: true, entries: catalogRows })),
        contribute(devicesPair).impl({ name: 'sqlite', strength: 'default', run: pair }),
        contribute(devicesList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Effect.map(store.list(input.includeRevoked ?? false), devices => ({ devices })),
        }),
        contribute(devicesConfirm).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const device = yield* store.byId(input.id)
              if (device === undefined)
                return yield* new RelayFailure({
                  message: `no device ${input.id}`,
                  hint: 'List the devices waiting for their code with notre devices list, then pass one of their ids.',
                })
              if (device.revokedAt !== null)
                return yield* new RelayFailure({
                  message: `device ${input.id} was revoked`,
                  hint: 'Pair it again with notre pair --confirm and compare the new code.',
                })
              // The code is derived from that device's handshake and never sent to it twice, so comparing it here proves the
              // two screens saw one handshake: a code that differs means someone sat between them.
              if (device.sas !== null && codesMatch(device.sas, input.code)) {
                yield* store.confirm(device.id)
                return (yield* store.byId(device.id)) ?? device
              }
              return yield* new RelayFailure({
                message:
                  device.confirmedAt === null
                    ? `the code does not match for ${device.name} (${device.id})`
                    : `${device.name} (${device.id}) is already confirmed`,
                hint:
                  device.confirmedAt === null
                    ? 'Compare the code on the phone with the one `notre devices list` printed; if they differ, someone may be between the two: revoke this device (notre devices revoke) and pair again with a fresh link.'
                    : 'Nothing to do: that device reaches this installation already. List the devices with notre devices list.',
              })
            }),
        }),
        contribute(devicesRevoke).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const before = yield* store.byId(input.id)
              if (before === undefined)
                return yield* new RelayFailure({
                  message: `no device ${input.id}`,
                  hint: 'List paired devices with notre devices list and pass one of their ids.',
                })
              yield* store.revoke(input.id)
              yield* PubSub.publish(revoked, input.id)
              const after = yield* store.byId(input.id)

              return after ?? before
            }),
        }),
        contribute(devicesTrust).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const before = yield* store.byId(input.id)
              if (before === undefined)
                return yield* new RelayFailure({
                  message: `no device ${input.id}`,
                  hint: 'List paired devices with notre devices list and pass one of their ids.',
                })
              if (before.revokedAt !== null)
                return yield* new RelayFailure({
                  message: `device ${input.id} was revoked`,
                  hint: 'Pair it again with notre pair, confirm its match code, then name it as yours.',
                })
              // A device's calls run as its did: the device making this call can never name itself, whichever standing it has.
              const caller = (yield* CurrentInvocation).participant.id
              if (before.did === caller)
                return yield* new RelayFailure({
                  message: 'a device cannot name itself the owner’s own',
                  hint: 'On the installation, run `notre devices trust <id> --as-owner` (or use Settings › Devices) after confirming it is your device.',
                })
              // Naming a device the owner's own is the consent that admits it: the match-code check is the anti-splice step,
              // so a device still waiting for it is refused instead of trusted unseen.
              if (input.owner && before.confirmedAt === null)
                return yield* new RelayFailure({
                  message: `${before.name} (${before.id}) is still waiting for its match code`,
                  hint: `Compare the code on the phone with the one notre devices list prints, confirm it with \`notre devices confirm ${before.id} --code ${before.sas ?? 'XXXX-XXXX'}\`, then name it as yours.`,
                })
              yield* store.setOwner({ id: before.id, owner: input.owner, by: caller })
              const after = yield* store.byId(before.id)
              yield* Effect.logInfo(input.owner ? 'relay device named as the owner’s own' : 'relay device owner standing withdrawn', {
                device: before.id,
                by: caller,
              })

              return after ?? before
            }),
        }),
        contribute(devicesSelf).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // A device's calls run as its did (the relay host authenticates its token to it).
              const caller = (yield* CurrentInvocation).participant.id
              const device = yield* store.byDid(caller)
              if (device === undefined || device.revokedAt !== null || deviceRefusal(device, yield* Clock.currentTimeMillis) === 'expired')
                return yield* new RelayFailure({
                  message: `${caller} is not a paired device`,
                  hint: 'Call devices.self from a phone paired with notre pair; on this installation use notre devices list.',
                })
              if (input.revoke !== true) return device
              yield* store.revoke(device.id)
              // The calling session is the one that closes: give this answer a moment to reach the device first.
              yield* Effect.forkDetach(Effect.andThen(Effect.sleep(selfRevokeGrace), PubSub.publish(revoked, device.id)))

              return (yield* store.byId(device.id)) ?? device
            }),
        }),
        contribute(relayStatus).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const counts = yield* store.counts
              const status: RelayStatus = {
                relay: options.url ?? null,
                rendezvous: address.rendezvous,
                installation: identity.did,
                peerUrl: options.url === undefined ? null : PeerUrls.format({ relay: options.url, rendezvous: address.rendezvous, installation: identity.did }),
                connection: yield* Ref.get(connection),
                path: yield* Ref.get(connectionPath),
                direct: yield* Ref.get(directReaches),
                devicePaths: yield* Ref.get(devicePaths),
                sessions: yield* Ref.get(sessions),
                devices: counts.devices,
                pendingPairings: counts.pairings,
                callerOwner: yield* callerRootedAtOwner,
              }

              return status
            }),
        }),
        contribute(relayServe).impl({ name: 'host', strength: 'default', run: serve }),
        contribute(relayPair).impl({ name: 'channel', strength: 'default', run: pairPeer }),
        devicePolicy,
        // The pairing protocol's methods are this plugin's: `link` is `devices.pair` over the pairing contract, `code` is
        // the door protocol. Contributed here so installing the relay is what gives an installation a way to pair; each
        // one is `whenLoaded`, so a kernel that runs the relay without the pairing contract (a unit test of the relay
        // alone) still loads instead of failing on operations nobody registered.
        ...relayPairingMethods({
          url: options.url,
          appUrl: options.appUrl,
          identity,
          rendezvous: address.rendezvous,
          store,
          directReaches: Ref.get(directReaches),
          carriers: currentCarriers,
          headStarts: options.headStarts,
          mintLink: input => pair(input).pipe(Effect.mapError(error => new PairingFailure({ message: error.message, hint: error.hint }))),
          check: options.pairingCheck ?? Duration.seconds(1),
        }).map(whenLoaded),
        whenLoaded(exposures),
        contributeUi({ plugin: 'relay', entries: [devicesSettingsSection] }),
      ]
    }),
  })
