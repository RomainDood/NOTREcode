/**
 * Whether this `notre serve` reloads built-in plugins and the web UI on save. Default on from a source checkout (the only
 * place whose sources can be watched); `--hot` and `--no-hot` override the default, and a bundle defaults to off.
 */
export const hotEnabled = (options: { readonly flag: boolean | undefined; readonly source: boolean }): boolean => options.flag ?? options.source

/** The flag a successor gets: explicit either way, so a `--no-hot` server never turns hot on across a takeover. */
export const successorHotFlags = (hot: boolean): ReadonlyArray<'--hot' | '--no-hot'> => [hot ? '--hot' : '--no-hot']
