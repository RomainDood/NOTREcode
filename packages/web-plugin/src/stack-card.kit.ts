import { phoneTargets, truncate } from './design.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { stackCard, stackIcons, stackReadable, stackRow, stackText, textShimmer } from './stack-card.ts'

export const stackCardKit: KitEntry = {
  id: 'stack-card',
  title: 'Stack card',
  group: 'Feedback',
  source: "import { stackCard, stackRow, stackIcons, stackText } from '@notrecode/web-plugin/stack-card'",
  covers: ['@notrecode/web-plugin/stack-card'],
  description:
    "DSH's stack above the composer: a thin bordered card per live row — the fold, the word that says what it is and shimmers, a mono line cut to one line, its duration, an open link — unfolding into an output tail and a foot of actions.",
  keywords: ['working', 'process', 'progress', 'running', 'composer'],
  usage: 'h.div.class(classes(stackCard, stackRow.card)).children(h.div.class(stackRow.line).children(…))',
  examples: [
    {
      id: 'folded',
      label: 'Folded: one line, running',
      states: ['loading'],
      code: "h.div.class(`${stackCard} ${stackRow.card}`).children(h.div.class(stackRow.line).children(h.span.class(stackRow.word).children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')), h.span.class(`${stackRow.detail} ${stackText}`).children(command), h.span.class(stackRow.duration).children('12s')))",
      render: (h, act) =>
        h.div
          .class(kitLayout.stack)
          .children(
            h.div
              .class(`${stackCard} ${stackRow.card}`)
              .children(
                h.div
                  .class(`${stackRow.line} ${phoneTargets}`)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('aria-expanded', 'false')
                      .attr('aria-label', 'Show the output')
                      .class(stackRow.toggle)
                      .on('click', act('Pressed Fold'))
                      .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
                    h.span.class(stackRow.word).attr('role', 'status').children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
                    h.span
                      .class(`${stackRow.detail} ${stackText}`)
                      .attrs(stackReadable('pnpm exec vitest run plugins/ui-kit/test/coverage.test.ts'))
                      .children('pnpm exec vitest run plugins/ui-kit/test/coverage.test.ts'),
                    h.span.class(stackRow.duration).children('12s'),
                  ),
              ),
          ),
    },
    {
      id: 'open',
      label: 'Open: output tail and foot',
      states: ['open'],
      code: 'h.div.class(stackRow.body).children(h.pre.class(stackRow.tail).children(output), h.div.class(stackRow.foot).children(…))',
      render: (h, act) =>
        h.div
          .class(kitLayout.stack)
          .children(
            h.div
              .class(`${stackCard} ${stackRow.card}`)
              .children(
                h.div
                  .class(`${stackRow.line} ${phoneTargets}`)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('aria-expanded', 'true')
                      .attr('aria-label', 'Fold')
                      .class(stackRow.toggle)
                      .on('click', act('Pressed Fold'))
                      .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
                    h.span.class(stackRow.word).attr('role', 'status').children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
                    h.span.class(`${stackRow.title} ${truncate}`).children('Review the kit coverage'),
                    h.span.class(stackRow.duration).children('1m 04s'),
                  ),
                h.div
                  .class(`${stackRow.body} ${phoneTargets}`)
                  .children(
                    h.pre.class(stackRow.tail).children('✓ entry and example ids are unique\n✓ every shared component has a kit entry'),
                    h.div
                      .class(stackRow.foot)
                      .children(
                        h.span.class(stackRow.footStart).children('Started by this thread'),
                        h.button.attr('type', 'button').class(stackRow.action).on('click', act('Pressed Stop')).children('Stop'),
                      ),
                  ),
              ),
          ),
    },
  ],
}
