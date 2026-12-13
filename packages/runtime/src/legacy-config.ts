import type { JsonObject } from '@notrecode/runtime-contracts/services'
import { Record } from 'effect'

type Json = JsonObject[string]

const isObject = (value: Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `fleet.compute.<provider>` before d01f656f, and the built-in entry that holds it now. */
const computeProviders = new Map([
  ['local', 'compute-local'],
  ['ssh', 'compute-ssh'],
  ['docker', 'compute-docker'],
  ['hetzner', 'compute-hetzner'],
  ['microvm', 'compute-microvm'],
])

/** One legacy section as a built-in entry: `enabled` stays the switch, every other key becomes the entry's `config`. */
const entryOf = (section: JsonObject): JsonObject => {
  const { enabled, ...config } = section
  const switched: JsonObject = enabled === undefined ? {} : { enabled }
  return Object.keys(config).length === 0 ? switched : { ...switched, config }
}

/** `base` with `extra` filled in where `base` has no value: a key already set at the new place wins over the legacy one. */
const fillIn = (base: JsonObject, extra: JsonObject): JsonObject => ({
  ...base,
  ...Record.map(extra, (value, key) => {
    const current = base[key]
    return current === undefined ? value : isObject(current) && isObject(value) ? fillIn(current, value) : current
  }),
})

/** The built-in entries a legacy top-level `fleet` (with its `compute`) and `federation` stand for. */
const entriesOf = (document: JsonObject): ReadonlyArray<readonly [string, JsonObject]> => {
  const entries: Array<readonly [string, JsonObject]> = []
  const fleet = document['fleet']
  if (isObject(fleet)) {
    const { compute, ...rest } = fleet
    entries.push(['fleet', entryOf(rest)])
    if (isObject(compute)) {
      const { microvmCloud, ...computeRest } = compute
      const providerOf = ([key, value]: readonly [string, Json]) => (isObject(value) ? computeProviders.get(key) : undefined)
      for (const [key, value] of Object.entries(computeRest)) {
        const provider = providerOf([key, value])
        if (provider !== undefined && isObject(value)) entries.push([provider, entryOf(value)])
      }
      entries.push(['compute', entryOf(Record.filter(computeRest, (value, key) => providerOf([key, value]) === undefined))])
      if (isObject(microvmCloud)) {
        const { enabled, ...cloud } = microvmCloud
        if (enabled !== false) entries.push(['compute-microvm', { ...(enabled === true ? { enabled } : {}), config: { cloud } }])
      }
    }
  }
  const federation = document['federation']
  if (isObject(federation)) entries.push(['federation', entryOf(federation)])
  return entries
}

/**
 * An installation document written before fleet, compute and federation became built-in entries (d01f656f): their
 * top-level sections move into `plugins.builtin.<id>`, each value kept, so the server still starts on it. A value already
 * set at the new place wins. Unchanged when the document has none of them.
 */
interface Migrated {
  readonly document: JsonObject
  /** The legacy top-level keys that were moved; empty when the document had none. */
  readonly moved: ReadonlyArray<string>
}

const migrate = (document: JsonObject): Migrated => {
  const moved = ['fleet', 'federation'].filter(key => key in document)
  if (moved.length === 0) return { document, moved }
  const { fleet: _fleet, federation: _federation, ...kept } = document
  const plugins = isObject(kept['plugins']) ? kept['plugins'] : {}
  const builtin = isObject(plugins['builtin']) ? plugins['builtin'] : {}
  const next = entriesOf(document).reduce((merged: JsonObject, [id, entry]) => {
    const current = merged[id]
    return { ...merged, [id]: isObject(current) ? fillIn(current, entry) : entry }
  }, builtin)
  return { document: { ...kept, plugins: { ...plugins, builtin: next } }, moved }
}

/** Settings written before fleet, compute and federation became built-in entries, read the way they are kept now. */
export class LegacyConfig {
  static readonly migrate = migrate
}
