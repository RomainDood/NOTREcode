/**
 * What the disk operations offer each channel, as data: the exposure entries the runtime built-in turns into a
 * contribution when the mcp built-in is active, so this package never imports mcp or the CLI.
 */

import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * `notre disk`: the volume in one line, each thread by what reclaiming it would free, then the shared stores. `notre disk preview
 * --id <store>` is the receipt; `notre disk reclaim --id <store> --expected-free-bytes <n> --yes` acts on it. Removing a
 * workspace is the Leftovers panel's job, and Storage links to it.
 */
export const diskExposureEntries = [
  {
    _tag: 'Tool',
    operation: 'disk.usage',
    title: 'Disk usage',
    readOnly: true,
    cli: { path: ['disk'] as const },
    render: {
      _tag: 'Text',
      lines: [
        '[[volume   {volume.availableBytes|bytes} free of {volume.totalBytes|bytes} · warn below {volume.floorBytes|bytes}]]',
        '[[scan     {scan.state} · {scan.files} files · {scan.elapsedMs|fixed:0} ms · {scan.accuracy}]]',
        {
          each: 'threads',
          lines: ['[[{title|pad:40}{uniqueBytes|bytes|pad:10}{sharedBytes|bytes|pad:10}{state|pad:9}{blocked}]]'],
          empty: 'no thread workspace is recorded here',
        },
        { each: 'stores', lines: ['[[{label|pad:20}{sizeBytes|bytes|pad:10}{reclaimableBytes|bytes|pad:10}{hint}]]', ''] },
        { each: 'unattributed', lines: ['[[{label|pad:20}{sizeBytes|bytes|pad:10}{hint}]]'] },
        { each: 'scan.errors', lines: ['{path}: {reason}'] },
        'next: notre disk preview --id <thread>',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'disk.scan',
    title: 'Scan disk usage',
    readOnly: false,
    cli: { path: ['disk', 'scan'] as const },
    render: { _tag: 'Text', lines: ['the walk started ({state}); `notre disk` shows the new numbers when it finishes'] },
  },
  {
    _tag: 'Tool',
    operation: 'disk.preview',
    title: 'Disk reclaim preview',
    readOnly: true,
    cli: { path: ['disk', 'preview'] as const },
    render: {
      _tag: 'Text',
      lines: [
        '[[{kind}: {items.length} store(s), frees {expectedFreeBytes|bytes}]]',
        { each: 'items', lines: ['  {label|pad:40}{sizeBytes|bytes|pad:10}{rebuild}'] },
        { each: 'skipped', lines: ['  skipped {label}: {detail} — {action}'] },
        '[[stays shared: {staysSharedBytes|bytes} · {stale}]]',
        'next: notre disk reclaim --id <store> --expected-free-bytes {expectedFreeBytes} --yes',
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'disk.reclaim',
    title: 'Reclaim disk space',
    readOnly: false,
    destructive: true,
    cli: { path: ['disk', 'reclaim'] as const },
    render: {
      _tag: 'Text',
      lines: [
        '[[freed {freedBytes|bytes} of {promisedBytes|bytes} promised]]',
        { each: 'removed', lines: ['  removed {label} ({bytes|bytes})'] },
        { each: 'failed', lines: ['  failed {label}: {reason} — {hint}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'disk.headroom',
    title: 'Disk headroom',
    readOnly: true,
    cli: { path: ['disk', 'headroom'] as const },
    render: {
      _tag: 'Text',
      lines: ['[[fits: {fits} · {availableBytes|bytes} free · floor {floorBytes|bytes} · {reclaimableIdleBytes|bytes} reclaimable]]', '{suggestion}'],
    },
  },
  {
    _tag: 'Tool',
    operation: 'disk.rootAssign',
    title: 'Measure another folder',
    readOnly: false,
    cli: { path: ['disk', 'roots', 'add'] as const },
    render: { _tag: 'Text', lines: ['added {root.label} ({root.path}); the next walk measures it'] },
  },
  { _tag: 'Internal', operation: 'disk.roots', reason: 'seam: the plugins that own a root contribute it; an agent asks `disk.usage` instead' },
  {
    _tag: 'Internal',
    operation: 'disk.liveness',
    reason: 'seam: leftovers and the disk preview ask whether a measured folder is in use by a process or a recent write',
  },
  { _tag: 'Internal', operation: 'disk.sizes', reason: 'seam: leftovers reads the bytes the last disk walk measured, with its age' },
] satisfies ReadonlyArray<Exposure>
