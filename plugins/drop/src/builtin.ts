import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { DropOptions } from './settings.ts'

/**
 * The `drop` built-in entry, as data. It lives in the package it loads rather than in the runtime's list: the runtime
 * imports the `./builtin` module of every package the distribution ships (`distribution-entries.ts`), so a build that
 * leaves `@notrecode/drop` out starts without this entry instead of naming a module it does not contain.
 *
 * The entry is a declaration, not a `BuiltinPlugin`: the runtime builds the registry entry from it with its own
 * `builtin()` helper. That is what keeps this module free of a runtime import — the runtime imports it.
 */
export const dropBuiltin = {
  id: 'drop',
  description: 'Send one text, file or sealed secret to a paired device or a participant in a thread.',
  enabledByDefault: false,
  config: DropOptions,
  manifest: { tags: ['remote'] as const, area: 'general' as const, name: 'Drop', requires: { plugins: ['members'] }, capabilities: { operations: ['drop.*'] } },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async (config: DropOptions) => {
    const { makeDropPlugin } = await import('./plugin.ts')
    const { dropAccept, dropAudit, dropDecline, dropKeysGet, dropKeysRegister, dropList, dropOpen, dropRevoke, dropSend, dropTargets, dropWatch } =
      await import('./contracts.ts')
    const plugin = makeDropPlugin(config)
    const exposure = whenLoaded(
      exposeTools({
        name: 'drop',
        entries: [
          ...[dropAccept, dropAudit, dropKeysGet, dropKeysRegister, dropList, dropOpen, dropRevoke, dropSend].map(operation => ({
            _tag: 'Tool' as const,
            operation: operation.id,
          })),
          { _tag: 'Tool', operation: dropDecline.id, destructive: true },
          { _tag: 'Tool', operation: dropTargets.id, cli: { positional: ['query'] } },
          {
            _tag: 'Resource',
            uri: 'notrecode://drop/inbox',
            name: 'Drop inbox',
            description: 'Metadata of the caller’s inbound drops and a live stream of arrivals.',
            read: dropList.id,
            readInput: { box: 'inbox' },
            watch: dropWatch.id,
          },
          {
            _tag: 'Internal',
            operation: 'drop.channel.deliver',
            reason: 'channel seam: drop.send hands one authorized drop to the plugin that delivers its channel (Taildrop, for one)',
          },
          {
            _tag: 'Internal',
            operation: 'drop.peer.deliver',
            reason: 'inbound federation seam: the peer allowlist admits it for another installation’s signed hand-over; never a tool of its own',
          },
          {
            _tag: 'Internal',
            operation: 'drop.outbox.drain',
            reason: 'drop delivery seam: this installation’s outbox retries queued peer drops on its own schedule',
          },
        ],
      }),
    )
    return [definePlugin({ ...plugin, setup: plugin.setup.pipe(Effect.map(contributions => [...contributions, exposure])) })]
  },
}
