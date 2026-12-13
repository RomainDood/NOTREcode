import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema, Stream } from 'effect'
import { css } from '@notrecode/design/css'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Attachments, type Pending } from './attachments.ts'
import { ComposerFacts, composerChannels } from './composer-facts.ts'

/**
 * The composer's files as DSH's attachment gallery (`@dshfiles/attachment-gallery`, MIT: `ComposerAttachments` and its
 * CSS): a 64 px square preview of each image, a quiet hairline edge, the × over it on hover or focus, a press opening the
 * image at full size; a file with nothing to preview keeps DSH's file card, its name over its size. The rail is the core
 * item (`core:files`) of the composer card's attachment stack and takes a line of its own under a plugin's chip.
 */

const TrayProps = Schema.Struct({
  /** The layout's panel id: the channel the thread view publishes this tab's facts on. */
  panel: Schema.String,
})

export const ComposerTrayMessage = UiSchema.TaggedEnum({
  Received: { facts: ComposerFacts },
  RemovedFile: { index: Schema.Number },
  OpenedPending: { index: Schema.Number },
})

export const ComposerTrayEvents = UiSchema.TaggedEnum({
  RemovedFile: { index: Schema.Number },
  /** A pending image's tile: the gallery opens on it (`pending:<index>`). */
  OpenedPending: { index: Schema.Number },
})

const styles = {
  // The rail takes the row's full width so it sits under the plugin chips that lead it (DSH's stack). DSH pulls the
  // thumbnails back toward the draft text by 6 px; notrecode's editor inset is 12, so -8 lands at DSH's 4 px rhythm.
  tray: css.class({ flexBasis: '100%', minWidth: 0, paddingTop: 0.75, marginBottom: '-1' }),
  // DSH's rail: 64 px items, 10 px apart, wrapping instead of scrolling, so every image stays visible and Tab reaches it.
  list: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1.25, margin: 0, padding: 0, paddingBottom: 0.5, listStyle: 'none' }),
  // DSH's FileCard for a file with no preview: 240 px, the name over its size, its × at the end.
  card: css.class({
    display: 'flex',
    alignItems: 'center',
    flex: 'none',
    gap: 1.25,
    boxSizing: 'border-box',
    width: '240px',
    maxWidth: '100%',
    height: '64px',
    paddingInline: 1.5,
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  preview: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    overflow: 'hidden',
    color: 'fg-muted',
  }),
  // DSH's image item: the 64 px square and the × that sits over its top-right corner.
  imageItem: css.class({
    position: 'relative',
    flex: 'none',
    width: '64px',
    height: '64px',
    _hover: { '& > [data-part="tray-remove"], & > [data-part="image-number"]': { opacity: 1 } },
    '&:focus-within > [data-part="image-number"]': { opacity: 1 },
  }),
  /** The number its `@Image` token names, as the gallery's strip prints it: shown under the pointer or the focus. */
  imageNumber: css.class({
    position: 'absolute',
    left: '3px',
    bottom: '3px',
    minWidth: '16px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: '2xs',
    lineHeight: 'tight',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
    pointerEvents: 'none',
    opacity: 0,
    transition: 'opacity 120ms ease-out',
    touch: { opacity: 1 },
  }),
  // DSH's thumbnail: a 64 px square, a half-pixel quiet edge, the control radius and the zoom cursor.
  thumbnail: css.class({
    display: 'block',
    width: '64px',
    height: '64px',
    padding: 0,
    overflow: 'hidden',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-hover',
    cursor: 'zoom-in',
    _focusVisible: { outlineOffset: '2px' },
  }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }),
  // DSH's ×: an 18 px disc sitting on the item's top-right corner edge, so the preview's own corner stays visible,
  // revealed on hover or focus, always on a touch screen. Light rather than DSH's ink disc: the reference shows no ×
  // at rest, and a white badge keeps the 64 px preview the loudest thing.
  imageRemove: css.class({
    position: 'absolute',
    top: '-9px',
    right: '-9px',
    zIndex: 1,
    display: 'grid',
    placeItems: 'center',
    width: '18px',
    height: '18px',
    padding: 0,
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'round',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    lineHeight: 'none',
    cursor: 'pointer',
    opacity: 0,
    _focusVisible: { opacity: 1 },
    // A 44 px tap area centred on the 18 px disc, invisible and never changing the disc's look.
    '&::after': { content: '""', position: 'absolute', left: '50%', top: '50%', width: '44px', height: '44px', transform: 'translate(-50%, -50%)' },
    touch: { opacity: 1 },
    phone: { opacity: 1 },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 0px', minWidth: 0, lineHeight: 'tight' }),
  name: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg', fontSize: 'md' }),
  meta: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  remove: css.class({
    display: 'grid',
    placeItems: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'base',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-muted', color: 'fg' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
}

const TrayModel = Schema.Struct({ facts: ComposerFacts })

const TrayDef = Html.component({ name: 'ComposerTray', props: TrayProps, model: TrayModel, message: ComposerTrayMessage, events: ComposerTrayEvents })

export const ComposerTray = TrayDef.make({
  init: $ => $.set({ facts: composerChannels.of($.props.panel).current() }),
  subscriptions: $ => [
    Subscription.make('facts', composerChannels.of($.props.panel).changes.pipe(Stream.map(facts => ComposerTrayMessage.Received({ facts })))),
  ],
  update: {
    Received: ($, { facts }) => $.evolve({ facts }),
    RemovedFile: ($, { index }) => $.emit(ComposerTrayEvents.RemovedFile({ index })),
    OpenedPending: ($, { index }) => $.emit(ComposerTrayEvents.OpenedPending({ index })),
  },
  view: (h, model) => {
    const facts = model.facts
    const id = (base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)
    const card = (file: Pending, index: number) => {
      // The image a file holds keeps the number its `@Image` token names, so a chip and its token always agree.
      const number =
        file.imageRef === undefined
          ? Attachments.isImage(file.mediaType)
            ? facts.pending.slice(0, index + 1).filter(each => Attachments.isImage(each.mediaType)).length
            : 0
          : Number(file.imageRef.slice('@Image'.length))
      const size = Attachments.sizeLabel(file.size)
      const remove = (style: string) =>
        h.button
          .attr('type', 'button')
          .class(style)
          .attr('data-part', 'tray-remove')
          .attr('aria-label', `Remove ${file.name}`)
          .on('click', ComposerTrayMessage.RemovedFile({ index }))
          .children(h.span.attr('aria-hidden', 'true').children('×'))
      if (number > 0)
        return h.li
          .key(file.imageRef ?? `${index}:${file.name}`)
          .class(styles.imageItem)
          .attr('data-part', 'pending-file')
          .attr('data-tip', `Image ${String(number)} · ${file.name} · ${size}`)
          .attr('data-image-number', String(number))
          .children(
            h.button
              .attr('type', 'button')
              .class(styles.thumbnail)
              .attr('aria-label', `Open Image ${number}, ${file.name}`)
              .on('click', ComposerTrayMessage.OpenedPending({ index }))
              .children(h.img.class(styles.image).attr('src', file.dataUrl).attr('alt', '')),
            h.span.class(styles.imageNumber).attr('data-part', 'image-number').attr('aria-hidden', 'true').children(String(number)),
            remove(styles.imageRemove),
          )
      return h.li
        .key(`${index}:${file.name}`)
        .class(styles.card)
        .attr('data-part', 'pending-file')
        .attr('data-tip', `${file.name} · ${size}`)
        .children(
          h.span.class(styles.preview).attr('aria-hidden', 'true').children(h.span.class(iconMasks.attach)),
          h.span
            .class(styles.body)
            .children(
              h.span.class(styles.name).attr('data-part', 'file-name').children(file.name),
              h.span.class(styles.meta).attr('data-part', 'file-meta').children(size),
            ),
          remove(styles.remove),
        )
    }
    if (facts.pending.length === 0) return h.div.attr('id', id('attachment-tray')).attr('hidden', '')
    return h.div
      .attr('id', id('attachment-tray'))
      .class(styles.tray)
      .children(
        h.ul
          .class(styles.list)
          .attr('aria-label', 'Attachments')
          .children(...facts.pending.map(card)),
      )
  },
})
