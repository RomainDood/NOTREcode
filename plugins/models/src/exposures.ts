import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** The harness catalog’s models rows, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'models.list',
    // Its text is written once, by the models plugin's Formatter: the model rows, then each signed-in subscription that
    // answers a turn through its official CLI. The rows alone would say `no account` on a machine where Codex answers.
    render: { _tag: 'Formatter', operation: 'models.list.render' },
  },

  { _tag: 'Tool', operation: 'models.recommend' },

  {
    _tag: 'Tool',
    operation: 'models.providers',
    render: {
      _tag: 'Table',
      columns: [
        { label: 'PROVIDER', value: '{label}' },
        { label: 'MODELS', value: '{models}' },
        { label: 'AVAILABLE', value: '{available|map:true=yes,*=no}' },
      ],
      empty: 'no model provider is built in; run `notre setup` to add an account',
    },
  },

  { _tag: 'Tool', operation: 'models.limits' },

  { _tag: 'Tool', operation: 'models.catalog.refresh' },

  {
    _tag: 'Tool',
    operation: 'models.routes',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'attempts',
          lines: ['try\t{model}\t[[{account}]]{account|missing:any account}\troute {route}[[\t{left}% left]]'],
          empty: 'nothing to try: no route names a model an account here can pay for',
        },
        { each: 'skipped', lines: ['skip\t{model}\t{account}\troute {route}\t{reason}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'models.fallbacks.get',
    render: { _tag: 'Text', lines: [{ each: '', lines: ['{.}'], empty: 'no fallback chain is configured.' }] },
  },

  {
    _tag: 'Tool',
    operation: 'models.fallbacks.set',
    render: { _tag: 'Text', lines: [{ each: '', lines: ['{.}'], empty: 'no fallback chain is configured.' }] },
  },

  {
    _tag: 'Tool',
    operation: 'models.route.get',
    render: { _tag: 'Text', lines: ['{model|default:(none)}[[ · {account}]][[ · {effort}]]'] },
  },

  {
    _tag: 'Tool',
    operation: 'models.route.set',
    render: { _tag: 'Text', lines: ['{model|default:(none)}[[ · {account}]][[ · {effort}]]'] },
  },

  {
    _tag: 'Internal',
    operation: 'models.list.render',
    reason: 'render formatter: models.list names it as its Formatter so every channel prints the same lines; not a command of its own',
  },

  { _tag: 'Internal', operation: 'models.invoke', reason: 'stream that spends money per call: people reach models through chat, agents through agent.run' },

  {
    _tag: 'Internal',
    operation: 'models.readiness',
    reason: 'status words: `notre status` reads them through ui.statusItems; models.recommend is the exposed read',
  },
]
