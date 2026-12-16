import { css } from '@notrecode/design/css'

/**
 * The six identity tones a plugin or a view wears: `tint` is the subtle wash and its glyph ink, `solid` the filled
 * plate Discover's glyph tile uses. Discover already paints its cards from these tokens; the launcher and the rail menus
 * reuse them so one plugin's view and card carry one stable colour (the same hash of the plugin id).
 */
const viewTones = [
  { tint: css.class({ backgroundColor: 'agent-1-subtle', color: 'agent-1' }), solid: css.class({ backgroundColor: 'agent-1', color: 'fg-inverse' }) },
  { tint: css.class({ backgroundColor: 'agent-2-subtle', color: 'agent-2' }), solid: css.class({ backgroundColor: 'agent-2', color: 'fg-inverse' }) },
  { tint: css.class({ backgroundColor: 'agent-3-subtle', color: 'agent-3' }), solid: css.class({ backgroundColor: 'agent-3', color: 'fg-inverse' }) },
  { tint: css.class({ backgroundColor: 'agent-4-subtle', color: 'agent-4' }), solid: css.class({ backgroundColor: 'agent-4', color: 'fg-inverse' }) },
  { tint: css.class({ backgroundColor: 'agent-5-subtle', color: 'agent-5' }), solid: css.class({ backgroundColor: 'agent-5', color: 'fg-inverse' }) },
  { tint: css.class({ backgroundColor: 'agent-6-subtle', color: 'agent-6' }), solid: css.class({ backgroundColor: 'agent-6', color: 'fg-inverse' }) },
] as const

/** A stable hash of the plugin or view id: one id keeps one colour on every surface. */
const viewToneIndex = (id: string): number => [...id].reduce((hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) % 9_973, 7) % viewTones.length

/** The tone a plugin id (or a view's fallback id) wears. */
export const viewToneOf = (id: string) => viewTones[viewToneIndex(id)] ?? viewTones[0]

/** The tone class of a view: its plugin's when it has one, so it matches the plugin's Discover card. */
export const viewToneClassOf = (view: { readonly id: string; readonly plugin?: string | null | undefined }): string => viewToneOf(view.plugin ?? view.id).tint
