import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Schema } from 'effect'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'

/**
 * The history list beside Back and Forward as drawn (DSH's GUI history dropdown): one row per place this page showed,
 * newest first, the one on screen marked. A pick goes back there (`history-menu.ts` turns the press into the page's own
 * navigation). A chunk of its own, loaded with the first press on the chevron, so ui-kit's Menu stays out of the entry.
 */

const HistoryProps = Schema.Struct({
  /** The element the list hangs from: the chevron beside the arrows. */
  anchor: Schema.String,
  /** The places walked, newest first: `value` is the address bar entry a row goes back to. */
  items: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
  /** The entry the page shows now, marked `aria-current`; `''` for none. */
  here: Schema.String,
})

const HistoryEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {} })
export type HistoryEvent = typeof HistoryEvents.Type
const HistoryMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {} })

const styles = {
  // The status bar's items menu: hidden until the kit has measured its anchor, so it never flashes at the page's corner.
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
    // The place on screen: a quiet marker at its left, as a browser's own history menu marks the current page.
    '&[aria-current="true"]': { color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  mark: css.class({ width: '14px', height: '14px', '[aria-current="false"] > &': { visibility: 'hidden' } }),
  label: css.class({ flex: 1, minWidth: 0 }),
}

import type { MenuParts } from '@notrecode/web-plugin/menu'

const HistoryMenuDef = Html.component({
  name: 'HistoryMenu',
  props: HistoryProps,
  model: Schema.Null,
  message: HistoryMessage,
  events: HistoryEvents,
})

export const HistoryMenuView = HistoryMenuDef.make({
  init: () => null,
  update: {
    Picked: ($, { value }) => $.emit(HistoryEvents.Picked({ value })),
    Closed: $ => $.emit(HistoryEvents.Closed()),
  },
  view: h => {
    const props = h.props
    return Menu(h, {
      key: 'history-menu',
      props: {
        open: true,
        id: 'history-menu-popup',
        triggerId: props.anchor,
        anchor: props.anchor,
        items: props.items.map(item => ({ value: item.value, label: item.label })),
        side: 'bottom',
        align: 'start',
      },
      onEmit: {
        Picked: ({ value }) => HistoryMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => HistoryMessage.Closed(),
      },
      view: (menu: MenuParts) =>
        menu.positioner(h.div.class(styles.positioner)).children(
          menu
            .popup(h.div.class(styles.popup))
            .attr('aria-label', 'Recent places')
            .attr('data-history-menu', '')
            .children(
              h.div.class(styles.heading).attr('aria-hidden', 'true').children('Recent places'),
              ...props.items.map(item =>
                menu
                  .item({ element: h.div, value: item.value })
                  .class(styles.entry)
                  .attr('role', 'menuitem')
                  .attr('aria-current', String(item.value === props.here))
                  .attr('data-history-menu-item', '')
                  .children(
                    h.span.class(classes(iconMasks.check, styles.mark)).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.label, truncate)).children(item.label),
                  ),
              ),
            ),
        ),
    })
  },
})
