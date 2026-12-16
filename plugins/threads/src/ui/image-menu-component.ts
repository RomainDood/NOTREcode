import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'

/**
 * An image's right-click menu (DSH's, owner round 12, r12-img2): Copy image, Download and, when the server is this
 * machine and the image is a stored file, Show in Finder. Opened at the pointer over a sent thumbnail, an image a message
 * names or the gallery's image; each entry is a page command (`page.thread.image.copy|download|reveal`), so the menu
 * only reports which one was picked. Loaded with the first right click.
 */

export const ImageAction = Schema.Literals(['copy', 'download', 'reveal'])
export type ImageAction = typeof ImageAction.Type

const ImageMenuProps = Schema.Struct({ uri: Schema.String, x: Schema.Number, y: Schema.Number, revealable: Schema.Boolean })

const ImageMenuMessage = UiSchema.TaggedEnum({ Picked: { action: ImageAction }, Closed: {} })

const ImageMenuEvents = UiSchema.TaggedEnum({ Picked: { action: ImageAction }, Closed: {} })

/** Lucide's folder-open (ISC), for Show in Finder: here rather than in `icons.ts`, so the entry chunk does not carry it. */
const folderMask = css.class({
  display: 'inline-flex',
  flex: 'none',
  width: '16px',
  height: '16px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
  maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2'/%3E%3C/svg%3E")`,
})

const styles = {
  // DSH's small card: as wide as its longest entry, not the 240 px of a chip's list.
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '184px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  glyph: css.class({ display: 'inline-flex', flex: 'none', color: 'fg-muted' }),
  // The modal gallery's menu: a press anywhere else closes it, as outside a menu.
  layer: css.class({ position: 'fixed', inset: 0, zIndex: 1 }),
  placed: css.class({ position: 'fixed', zIndex: 2 }),
  inlineEntry: css.class({
    border: 0,
    backgroundColor: 'transparent',
    font: 'inherit',
    textAlign: 'left',
    width: '100%',
    _hover: { backgroundColor: 'bg-hover' },
  }),
}

/** "Show in Finder" on a Mac, the folder elsewhere: the server is this machine, so the browser's platform names it. */
const revealLabel = globalThis.navigator?.platform.startsWith('Mac') === true ? 'Show in Finder' : 'Show in folder'

const entriesOf = (revealable: boolean): ReadonlyArray<{ readonly value: ImageAction; readonly label: string; readonly icon: string }> => [
  { value: 'copy', label: 'Copy image', icon: iconMasks.copy },
  { value: 'download', label: 'Download', icon: iconMasks.download },
  ...(revealable ? [{ value: 'reveal' as const, label: revealLabel, icon: folderMask }] : []),
]

const ImageMenuDef = Html.component({ name: 'ImageMenu', props: ImageMenuProps, model: Schema.Null, message: ImageMenuMessage, events: ImageMenuEvents })

export const ImageMenu = ImageMenuDef.make({
  init: () => null,
  update: {
    Picked: ($, { action }) => $.emit(ImageMenuEvents.Picked({ action })),
    Closed: $ => $.emit(ImageMenuEvents.Closed()),
  },
  view: h => {
    const props = h.props
    const entries = entriesOf(props.revealable)
    const decode = Schema.decodeUnknownOption(ImageAction)
    return Menu(h, {
      key: 'image-menu',
      props: {
        open: true,
        items: entries.map(entry => ({ value: entry.value, label: entry.label })),
        anchor: { x: props.x, y: props.y, width: 0, height: 0 },
        side: 'bottom',
        align: 'start',
      },
      onEmit: {
        Picked: ({ value }) => {
          const action = decode(value)
          return action._tag === 'Some' ? ImageMenuMessage.Picked({ action: action.value }) : undefined
        },
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => ImageMenuMessage.Closed(),
      },
      view: menu =>
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(styles.popup))
            .attr('data-image-menu', props.uri)
            .attr('aria-label', 'Image actions')
            .children(
              ...entries.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(headerChip.entry)
                  .attr('data-image-action', entry.value)
                  .children(h.span.class(styles.glyph).attr('aria-hidden', 'true').children(h.span.class(entry.icon)), entry.label),
              ),
            ),
        ),
    })
  },
})

/**
 * The same menu inside the modal gallery: the kit's menu is a popover that is never placed inside a modal dialog, so the
 * gallery draws this one in its dialog, at the pointer and kept inside the window, with a layer that closes it on a press
 * elsewhere (Escape closes it through the gallery). Its entries are buttons, reached with Tab.
 */
export const inlineImageMenu = <M>(
  h: Html.H<M>,
  options: {
    readonly uri: string
    readonly x: number
    readonly y: number
    readonly revealable: boolean
    readonly pick: (action: ImageAction) => M
    readonly close: M
  },
) => {
  const entries = entriesOf(options.revealable)
  const width = 184
  const height = entries.length * 32 + 10
  const left = Math.max(8, Math.min(options.x, globalThis.innerWidth - width - 8))
  const top = Math.max(8, Math.min(options.y, globalThis.innerHeight - height - 8))
  return h.div.children(
    h.div
      .class(styles.layer)
      .attr('aria-hidden', 'true')
      .on('click', options.close)
      .on('contextmenu', () => options.close, { preventDefault: true }),
    h.div
      .class(styles.placed)
      .attr('style', `left:${left}px;top:${top}px`)
      .children(
        h.div
          .class(styles.popup)
          .attr('role', 'menu')
          .attr('data-image-menu', options.uri)
          .attr('aria-label', 'Image actions')
          .children(
            ...entries.map((entry, index) =>
              h.button
                .attr('type', 'button')
                .attr('role', 'menuitem')
                .attr('autofocus', index === 0 ? '' : undefined)
                .class(headerChip.entry, styles.inlineEntry)
                .attr('data-image-action', entry.value)
                .on('click', options.pick(entry.value))
                .children(h.span.class(styles.glyph).attr('aria-hidden', 'true').children(h.span.class(entry.icon)), entry.label),
            ),
          ),
      ),
  )
}
