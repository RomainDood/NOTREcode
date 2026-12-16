import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { shellRun } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'

/**
 * Agents land through the landing queue; the local `main` bookmark is the repository's landed line, never theirs to
 * move. Another thread's workspace shares the same repository (jj bookmarks are repository-wide), so one `jj bookmark
 * set main` or `git update-ref refs/heads/main` in an agent's shell conflicts every other thread's base. The guard reads
 * the command text before `shell.run` spawns it and names the queue as the way to land.
 */

const separators = /&&|\|\||;|\||\n/u
const wrappers = new Set(['sudo', 'command', 'exec', 'env'])
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u
const programOf = (token: string): string => token.split(/[\\/]/u).at(-1) ?? token

const jjGlobalWithArgument = new Set(['-R', '--repository', '--config', '--color', '--at-op', '--at-operation'])
const jjOptionWithArgument = new Set([
  '-r',
  '--revision',
  '--to',
  '-t',
  '--from',
  '--into',
  '--name',
  '-m',
  '--message',
  '-T',
  '--template',
  '--remote',
  '--branch',
  '-b',
  '-s',
  '--source',
])
const jjBookmarkActions = new Map([
  ['set', 'set'],
  ['s', 'set'],
  ['move', 'move'],
  ['m', 'move'],
  ['create', 'create'],
  ['c', 'create'],
  ['delete', 'delete'],
  ['d', 'delete'],
  ['rename', 'rename'],
  ['forget', 'forget'],
  ['track', 'track'],
  ['untrack', 'untrack'],
])

const jjRevisionOptions = new Set(['-r', '--revision', '--to', '-t', '--from', '--into', '--source', '-s', '--branch', '-b'])

/** Whether a jj command's arguments name `main` as a revision (not as an option value of another kind). */
const jjNamesMain = (args: ReadonlyArray<string>): boolean => {
  for (let argIndex = 0; argIndex < args.length; argIndex++) {
    const arg = args[argIndex]
    if (arg === undefined) continue
    if (jjOptionWithArgument.has(arg)) {
      const value = args[argIndex + 1]
      if (jjRevisionOptions.has(arg) && (value === 'main' || value?.startsWith('main,') === true)) return true
      argIndex += 1
      continue
    }
    if (arg === 'main' || arg === '--revision=main' || arg === '--source=main' || arg === '--branch=main' || arg === '--into=main' || arg === '--to=main')
      return true
  }
  return false
}

/** Whether one jj segment moves the local `main` bookmark or pushes it. */
const jjTouchesMain = (rest: ReadonlyArray<string>): boolean => {
  let index = 0
  while (index < rest.length) {
    const token = rest[index]
    if (token === undefined) break
    if (jjGlobalWithArgument.has(token)) {
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const subcommand = rest[index]
  if (subcommand === undefined) return false
  const args = rest.slice(index + 1)
  if (subcommand === 'bookmark' || subcommand === 'b') {
    let actionAt = -1
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (jjOptionWithArgument.has(arg)) {
        argIndex += 1
        continue
      }
      if (arg.startsWith('-')) continue
      if (jjBookmarkActions.has(arg)) actionAt = argIndex
      break
    }
    if (actionAt < 0) return false
    for (let argIndex = actionAt + 1; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (jjOptionWithArgument.has(arg)) {
        argIndex += 1
        continue
      }
      if (arg.startsWith('-')) continue
      if (arg === 'main' || arg === 'refs/heads/main') return true
    }
    return false
  }
  if (subcommand === 'rebase') {
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (!['-s', '--source', '-b', '--branch', '-r', '--revision'].includes(arg)) continue
      const target = args[argIndex + 1]
      if (target === 'main' || target?.startsWith('main,') === true) return true
    }
    return false
  }
  if (subcommand === 'squash' || subcommand === 'abandon' || subcommand === 'describe' || subcommand === 'duplicate') return jjNamesMain(args)
  if (subcommand === 'git') {
    const action = args.find(arg => !arg.startsWith('-'))
    if (action !== 'push') return false
    return args.some(
      arg =>
        arg === '--all' ||
        arg === '--mirror' ||
        arg === '--bookmark=main' ||
        arg === '--branch=main' ||
        arg === '-bmain' ||
        arg === 'main' ||
        arg === 'refs/heads/main' ||
        arg === 'main:main' ||
        arg.startsWith('main:') ||
        arg.endsWith(':main') ||
        arg.endsWith(':refs/heads/main'),
    )
  }
  return false
}

const gitGlobalWithArgument = new Set(['-C', '-c', '--git-dir', '--work-tree'])

/** Whether one git segment moves or pushes `refs/heads/main`. */
const gitTouchesMain = (rest: ReadonlyArray<string>): boolean => {
  let index = 0
  while (index < rest.length) {
    const token = rest[index]
    if (token === undefined) break
    if (gitGlobalWithArgument.has(token)) {
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const subcommand = rest[index]
  if (subcommand === undefined) return false
  const args = rest.slice(index + 1)
  if (subcommand === 'update-ref') return args.some(arg => arg === 'refs/heads/main' || arg === 'main' || arg.startsWith('refs/heads/main '))
  if (subcommand === 'push')
    return args.some(
      arg =>
        arg === '--all' ||
        arg === '--mirror' ||
        arg === 'main' ||
        arg === 'refs/heads/main' ||
        arg.startsWith('main:') ||
        arg.endsWith(':main') ||
        arg.endsWith(':refs/heads/main'),
    )
  if (subcommand === 'branch') {
    if (
      args.includes('--list') ||
      args.includes('-l') ||
      args.some(
        arg =>
          arg === '--contains' ||
          arg === '--no-contains' ||
          arg === '--merged' ||
          arg === '--no-merged' ||
          arg === '--points-at' ||
          arg === '--show-current' ||
          arg.startsWith('--format') ||
          arg.startsWith('--sort'),
      )
    )
      return false
    if (!args.includes('main')) return false
    if (args.some(arg => /^-[A-Za-z]*[fFmMcCdDuU]/u.test(arg) || arg === '--force' || arg === '--move' || arg === '--copy' || arg === '--delete')) return true
    const positional = args.filter(arg => !arg.startsWith('-'))
    return positional[0] === 'main'
  }
  if (subcommand === 'checkout' || subcommand === 'switch') {
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]
      if (arg === undefined) continue
      if (arg === '-B' || arg === '-C' || arg === '--force-create') {
        if (args[argIndex + 1] === 'main') return true
      }
      if (arg === '-Bmain' || arg === '-Cmain') return true
    }
  }
  return false
}

/**
 * The command-line segment that would move or publish the local `main` bookmark, or `undefined` when none does. Split
 * like the git guard (separators, wrappers, `NAME=value`), so a `jj bookmark set main` after `cd` is still caught.
 */
export const localMainMoveOf = (command: string): string | undefined => {
  for (const raw of command.split(separators)) {
    const segment = raw.trim()
    if (segment === '') continue
    const tokens = segment.split(/\s+/u).filter(token => token !== '')
    while (tokens.length > 0) {
      const first = tokens[0]
      if (first !== undefined && (wrappers.has(first) || assignment.test(first))) tokens.shift()
      else break
    }
    const [program, ...rest] = tokens
    if (program === undefined) continue
    const name = programOf(program)
    if (name === 'jj' && jjTouchesMain(rest)) return segment.slice(0, 120)
    if (name === 'git' && gitTouchesMain(rest)) return segment.slice(0, 120)
  }
  return undefined
}

const refusal = (segment: string): string =>
  `\`${segment}\` would move or publish the local main bookmark, which is the repository's landed line: changes land through the landing queue. Leave local main alone; land this thread with \`landing.enqueue\`, or keep work on a bookmark of its own with \`jj bookmark create <name> -r @\`.`

export const localMainGuardContributions = () => [
  whenLoaded(
    contribute(shellRun).admit({
      name: 'local-main-guard',
      guard: input =>
        Effect.sync(() => {
          const segment = localMainMoveOf(input.command)
          return segment === undefined ? Verdict.allow : Verdict.deny(refusal(segment))
        }),
    }),
  ),
]
