import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Schema } from 'effect'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'

/**
 * The status bar's items menu (VS Code's status bar context menu: one row per item, checked while it shows): a pick
 * takes the item off the bar or puts it back (`page.status.hide`). An item offered hidden (a host reading) is listed
 * unchecked until it is added. A chunk of its own, loaded with the first open, so ui-kit's Menu stays out of the entry.
 */

const StatusMenuProps = Schema.Struct({
  /** The element the menu hangs from: the bar's items button. */
  anchor: Schema.String,
  items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, shown: Schema.Boolean })),
})

const StatusMenuEvents = UiSchema.TaggedEnum({ Ran: { command: PaletteCommand }, Closed: {} })
const StatusMenuMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {} })

const styles = {
  // The tab menu's: hidden until the kit has measured its anchor, so it never flashes at the page's corner.
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '220px',
    maxHeight: 'min(420px, 70vh)',
    overflowY: 'auto',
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
  heading: css.class({ paddingInline: 1.25, paddingBlock: 0.5, fontSize: '3xs', fontWeight: 'medium', color: 'fg-muted' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  check: css.class({ width: '14px', height: '14px', '[data-shown="false"] > &': { visibility: 'hidden' } }),
  label: css.class({ flex: 1, minWidth: 0 }),
}

import type { MenuParts } from '@notrecode/web-plugin/menu'

const StatusMenuDef = Html.component({
  name: 'StatusMenu',
  props: StatusMenuProps,
  model: Schema.Null,
  message: StatusMenuMessage,
  events: StatusMenuEvents,
})

export const StatusMenuView = StatusMenuDef.make({
  init: () => null,
  update: {
    Picked: ($, { value }) => {
      const item = $.props.items.find(entry => entry.id === value)
      return item === undefined
        ? $.model
        : $.emit(StatusMenuEvents.Ran({ command: { id: pageCommandId('status.hide'), input: { item: item.id, hidden: item.shown } } }))
    },
    Closed: $ => $.emit(StatusMenuEvents.Closed()),
  },
  view: h => {
    const props = h.props
    return Menu(h, {
      key: 'status-menu',
      props: {
        open: true,
        id: 'status-menu',
        triggerId: props.anchor,
        anchor: props.anchor,
        items: props.items.map(item => ({ value: item.id, label: item.title })),
        side: 'top',
        align: 'end',
      },
      onEmit: {
        Picked: ({ value }) => StatusMenuMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => StatusMenuMessage.Closed(),
      },
      view: (menu: MenuParts) =>
        menu.positioner(h.div.class(styles.positioner)).children(
          menu
            .popup(h.div.class(styles.popup))
            .attr('aria-label', 'Status bar items')
            .attr('data-status-menu', '')
            .children(
              h.div.class(styles.heading).attr('aria-hidden', 'true').children('Status bar items'),
              ...props.items.map(item =>
                menu
                  .item({ element: h.div, value: item.id })
                  .class(styles.entry)
                  .attr('role', 'menuitemcheckbox')
                  .attr('aria-checked', String(item.shown))
                  .attr('data-shown', String(item.shown))
                  .attr('data-status-menu-item', item.id)
                  .children(
                    h.span.class(classes(iconMasks.check, styles.check)).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.label, truncate)).children(item.title),
                  ),
              ),
            ),
        ),
    })
  },
})
