import * as Digest from 'effect/crypto/Digest'
import { Effect, Path } from 'effect'

declare global {
  /**
   * Injected by `apps/cli/build.ts` through rolldown's `transform.define`, which replaces `globalThis.NOTRE_BUILD_ID` with a
   * literal: `<builtAtMs base36>-<8 hex>`. Left undeclared by `node apps/cli/src/main.ts`, which runs from sources.
   */
  var NOTRE_BUILD_ID: string | undefined
}

const injected = (): string | undefined => globalThis.NOTRE_BUILD_ID

/** Whether this process runs from a source checkout (its packages are `.ts` files to watch) rather than a bundle. */
export const sourceCheckout = (): boolean => injected() === undefined

/**
 * When this build was made, from its id; `undefined` for a source checkout. Slots compare it to drain an older build
 * instead of killing a turn it is running: same numbers, newer wins.
 */
export const builtAtOf = (id: string): number | undefined => {
  if (id.startsWith('source-')) return undefined
  const match = /^([\da-z]{6,10})-[\da-f]{8}$/u.exec(id)
  if (match?.[1] === undefined) return undefined
  const builtAt = Number.parseInt(match[1], 36)
  return Number.isSafeInteger(builtAt) ? builtAt : undefined
}

/**
 * How the build a home already serves compares with the one about to serve. `same` is the build itself; `newer` and
 * `older` need both ids to carry a build timestamp; `different` is any pair no timestamp orders (a source run against a
 * bundle, two checkouts, a record written before the stamp existed), which the caller may not read as `older`.
 */
export type BuildRelation = 'same' | 'newer' | 'older' | 'different'

/**
 * Two build ids, ordered when both carry their build time (`notre serve` deciding to take a home over). One source checkout
 * keeps one id across commits, so two source runs of it are the same build only at the same commit, when both are known.
 */
export const relationOf = (options: {
  readonly mine: string
  readonly theirs: string | undefined
  readonly mineCommit?: string | undefined
  readonly theirsCommit?: string | undefined
}): BuildRelation => {
  if (options.theirs === undefined) return 'different'
  if (options.mine === options.theirs) {
    if (options.mineCommit === undefined || options.theirsCommit === undefined) return 'same'
    return options.mineCommit.startsWith(options.theirsCommit) || options.theirsCommit.startsWith(options.mineCommit) ? 'same' : 'different'
  }
  const mine = builtAtOf(options.mine)
  const theirs = builtAtOf(options.theirs)
  if (mine === undefined || theirs === undefined) return 'different'
  if (theirs > mine) return 'newer'
  if (theirs < mine) return 'older'
  return 'different'
}

const encoder = new TextEncoder()

/**
 * The build half of a slot name: the injected id, else `source-<16 hex sha256(checkout root)>` so two checkouts never
 * share a slot and one checkout always does.
 */
export const buildKey = Effect.gen(function* () {
  const known = injected()
  if (known !== undefined) return known
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../../..', import.meta.url))
  const digest = yield* Digest.Digest
  const hash = yield* digest.digestHex(Digest.sha256, encoder.encode(root))

  return `source-${hash.slice(0, 16)}`
}).pipe(Effect.provide(Digest.layerWebCrypto))
