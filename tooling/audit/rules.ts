import { type CallExpression, type Class, type Expression, type ObjectExpression, parseSync, Visitor } from 'oxc-parser'

/**
 * Mechanical checks for the PRINCIPLES.md / AGENTS.md rules that a syntax tree can decide. Each finding names the rule,
 * the evidence (`path:line`) and the fix; a heuristic says so in its message and never reports an error.
 */

const severities = ['error', 'warn', 'info'] as const
type Severity = (typeof severities)[number]

export interface Finding {
  readonly rule: string
  readonly severity: Severity
  readonly path: string
  readonly line: number
  readonly message: string
  readonly fix: string
  /** The PRINCIPLES.md section or AGENTS.md rule it enforces. */
  readonly principle: string
}

export interface SourceFile {
  /** Repository-relative path. */
  readonly path: string
  readonly text: string
}

export interface DefinedOperation {
  readonly id: string
  readonly constName: string | undefined
  readonly kind: string | undefined
  readonly path: string
  readonly line: number
}

interface FileReport {
  readonly findings: ReadonlyArray<Finding>
  readonly operations: ReadonlyArray<DefinedOperation>
  /** Identifiers named inside `exposeTools(...)` calls, and string literals in exposure lists. */
  readonly exposedNames: ReadonlyArray<string>
  /** `{ _tag: 'Tool' | 'Internal' | 'View', operation }` objects: the operation as a literal id or as `<const>.id`. */
  readonly exposureEntries: ReadonlyArray<ExposureEntry>
}

interface ExposureEntry {
  readonly tag: 'Tool' | 'Internal' | 'View'
  readonly id: string | undefined
  readonly constName: string | undefined
}

const destructiveVerbs = /^(remove|delete|purge|drop|reset|wipe|destroy|clear|prune|uninstall|revert|discard|forget)/i
const optInField = /\b(confirm|force|allow[A-Z]\w*|yes)\b\s*:/
const consent = /runs? only when/i
const secretShapes: ReadonlyArray<RegExp> = [
  /\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
]
const nodeProcessMembers = new Set([
  'env',
  'argv',
  'execPath',
  'execArgv',
  'platform',
  'arch',
  'version',
  'versions',
  'cwd',
  'chdir',
  'exit',
  'ppid',
  'on',
  'once',
  'off',
  'nextTick',
  'hrtime',
  'memoryUsage',
  'uptime',
  'umask',
  'title',
])
const ioMarkers = /\b(ChildProcess|HttpClient|NodeSocket|Socket\.make|fetch\()/
const spanMarkers = /\b(withSpan|Effect\.fn\(|Stream\.withSpan)/
const unboundedQueue = /\b(Queue|PubSub|Mailbox|TxQueue)\.unbounded\b/g
const unboundedConcurrency = /concurrency:\s*['"]unbounded['"]/g
const recoveryWords =
  /\b(check|run|set|retry|use|add|remove|try|see|install|configure|pass|call|load|provide|start|restart|wait|raise|lower|free|ask|enable|disable|update|reinstall|open|fix)\b/i

const lineStarts = (text: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1)
  return starts
}

const lineAt = (starts: ReadonlyArray<number>, offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

const calleeName = (call: CallExpression): string | undefined => {
  if (call.callee.type === 'Identifier') return call.callee.name
  if (call.callee.type === 'MemberExpression' && !call.callee.computed && call.callee.property.type === 'Identifier') return call.callee.property.name
  return undefined
}

const propertyValue = (object: ObjectExpression, name: string): Expression | undefined => {
  for (const property of object.properties) {
    if (property.type !== 'Property' || property.computed) continue
    const key = property.key.type === 'Identifier' ? property.key.name : property.key.type === 'Literal' ? String(property.key.value) : undefined
    if (key === name) return property.value
  }
  return undefined
}

const propertyNames = (object: ObjectExpression): ReadonlyArray<string> =>
  object.properties.flatMap(property => {
    if (property.type !== 'Property' || property.computed) return []
    if (property.key.type === 'Identifier') return [property.key.name]
    if (property.key.type === 'Literal') return [String(property.key.value)]
    return []
  })

/** A string the parser can see: a literal, a template over known constants, or a `+` chain of those. */
const staticText = (expression: Expression | undefined, constants: ReadonlyMap<string, string>): string | undefined => {
  if (expression === undefined) return undefined
  if (expression.type === 'Literal' && typeof expression.value === 'string') return expression.value
  if (expression.type === 'Identifier') return constants.get(expression.name)
  if (expression.type === 'TemplateLiteral') {
    let text = ''
    for (const [index, quasi] of expression.quasis.entries()) {
      text += quasi.value.cooked ?? quasi.value.raw
      const inner = expression.expressions[index]
      if (inner !== undefined) text += staticText(inner, constants) ?? '${…}'
    }
    return text
  }
  if (expression.type === 'BinaryExpression' && expression.operator === '+') {
    const left = staticText(expression.left, constants)
    const right = staticText(expression.right, constants)
    return left === undefined || right === undefined ? undefined : left + right
  }
  return undefined
}

const isTaggedErrorClass = (node: Class): { readonly name: string; readonly fields: ObjectExpression | undefined } | undefined => {
  const superClass = node.superClass
  if (superClass?.type !== 'CallExpression' || superClass.callee.type !== 'CallExpression') return undefined
  const inner = superClass.callee
  if (inner.callee.type !== 'MemberExpression' || inner.callee.computed || inner.callee.property.type !== 'Identifier') return undefined
  if (!inner.callee.property.name.startsWith('TaggedError')) return undefined
  const fields = superClass.arguments[1]
  return { name: node.id?.name ?? '<anonymous>', fields: fields?.type === 'ObjectExpression' ? fields : undefined }
}

const isTestPath = (path: string): boolean => /(^|\/)(test|tests|bench|fixtures)\//.test(path) || /\.(test|bench)\.ts$/.test(path)

/** Analyzes one TypeScript file. Pure: the same text gives the same report. */
const analyzeFile = (file: SourceFile): FileReport => {
  const findings: Array<Finding> = []
  const operations: Array<DefinedOperation> = []
  const exposedNames: Array<string> = []
  const exposureEntries: Array<ExposureEntry> = []
  const starts = lineStarts(file.text)
  const at = (offset: number) => lineAt(starts, offset)
  const add = (finding: Omit<Finding, 'path'>) => findings.push({ ...finding, path: file.path })
  const test = isTestPath(file.path)
  const parsed = parseSync(file.path, file.text, { lang: file.path.endsWith('x') ? 'tsx' : 'ts' })
  const constants = new Map<string, string>()
  const operationConsts = new Map<number, string>()

  const justified = (line: number) => /oxlint-disable-next-line[^\n]*--/.test(file.text.slice(starts[line - 2] ?? 0, starts[line - 1] ?? 0))
  /** `// audit-justified <rule>: <reason>` on the line above a heuristic hit turns it into an `info` finding that keeps the reason. */
  const justification = (line: number, rule: string): string | undefined => {
    const match = /audit-justified ([a-z-]+): (\S.*)/.exec(file.text.slice(starts[line - 2] ?? 0, starts[line - 1] ?? 0))
    return match?.[1] === rule ? match[2]?.trim() : undefined
  }

  const nodeImport = (source: string, offset: number) => {
    if (!source.startsWith('node:')) return
    const line = at(offset)
    const allowed = justified(line)
    add({
      rule: 'node-import',
      severity: allowed ? 'info' : 'error',
      line,
      message: allowed ? `imports ${source} at a justified adapter (disable comment with a reason)` : `imports ${source}`,
      fix: 'use the Effect platform service (FileSystem, Path, ChildProcess, HttpServer, effect/crypto) provided at the entry point',
      principle: 'AGENTS Effect 5 / golden rule 6 (runs anywhere)',
    })
  }

  const checkErrorClass = (node: Class) => {
    const tagged = isTaggedErrorClass(node)
    if (tagged === undefined || test) return
    if (tagged.fields !== undefined && propertyNames(tagged.fields).includes('hint')) return
    const line = at(node.start)
    const reason = justification(line, 'error-hint')
    add({
      rule: 'error-hint',
      severity: reason === undefined ? 'warn' : 'info',
      line,
      message: reason === undefined ? `${tagged.name} has no \`hint\` field` : `${tagged.name} has no \`hint\` field (justified: ${reason})`,
      fix: 'add `hint: Schema.String` naming what to change or do next (or justify: a wire envelope that wraps a hinted error)',
      principle: 'Engineering 4 / AGENTS writing plugins 4',
    })
  }

  new Visitor({
    ObjectExpression(node) {
      const tag = staticText(propertyValue(node, '_tag'), constants)
      if (tag !== 'Tool' && tag !== 'Internal' && tag !== 'View') return
      const operation = propertyValue(node, 'operation')
      if (operation === undefined) return
      const id = staticText(operation, constants)
      let constName: string | undefined
      if (operation.type === 'Identifier') constName = operation.name
      else if (
        operation.type === 'MemberExpression' &&
        !operation.computed &&
        operation.object.type === 'Identifier' &&
        operation.property.type === 'Identifier' &&
        operation.property.name === 'id'
      )
        constName = operation.object.name
      exposureEntries.push({ tag, id, constName })
      if (tag === 'Tool' && !test) {
        const omit = propertyValue(node, 'omit')
        for (const item of omit?.type === 'ArrayExpression' ? omit.elements : []) {
          if (item === null || item.type !== 'ObjectExpression') continue
          const channel = staticText(propertyValue(item, 'channel'), constants)
          const reason = staticText(propertyValue(item, 'reason'), constants)
          if (channel !== 'cli' && channel !== 'mcp' && channel !== 'palette' && channel !== 'tools')
            add({
              rule: 'omit-channel',
              severity: 'error',
              line: at(item.start),
              message: `${id ?? constName ?? 'a tool'} omits an unknown channel: ${channel ?? '(dynamic)'}`,
              fix: 'name one of cli, mcp, palette or tools',
              principle: 'Golden rule 3 (every channel)',
            })
          if (reason === undefined || reason.trim().length < 8)
            add({
              rule: 'omit-reason',
              severity: 'error',
              line: at(item.start),
              message: `${id ?? constName ?? 'a tool'} omits the ${channel ?? '?'} channel without a reason`,
              fix: 'say why this channel does not offer the tool, in words a reader can act on',
              principle: 'Golden rule 3 (every channel): each omitted channel is a recorded decision',
            })
        }
      }
      if ((tag !== 'Internal' && tag !== 'View') || test) return
      const reason = staticText(propertyValue(node, 'reason'), constants)
      if (reason !== undefined && reason.trim().length >= 12) return
      add({
        rule: 'internal-reason',
        severity: 'error',
        line: at(node.start),
        message: `${id ?? constName ?? 'an operation'} is marked internal without a reason`,
        fix: 'say why it is not offered as a tool: a seam another operation drives, a boot step, an agent-only tool, a subscription',
        principle: 'Golden rule 3 (every channel): each unexposed operation is a recorded decision',
      })
    },
    VariableDeclarator(node) {
      if (node.id.type !== 'Identifier' || node.init === null) return
      const text = staticText(node.init, constants)
      if (text !== undefined) constants.set(node.id.name, text)
      if (node.init.type === 'CallExpression' && calleeName(node.init) === 'defineOperation') operationConsts.set(node.init.start, node.id.name)
    },
    ImportDeclaration(node) {
      nodeImport(node.source.value, node.start)
    },
    ExportNamedDeclaration(node) {
      if (node.source !== null) nodeImport(node.source.value, node.start)
    },
    ExportAllDeclaration(node) {
      nodeImport(node.source.value, node.start)
    },
    ImportExpression(node) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') nodeImport(node.source.value, node.start)
    },
    CallExpression(node) {
      const name = calleeName(node)
      if (name === 'exposeTools')
        exposedNames.push(...[...file.text.slice(node.start, node.end).matchAll(/\b([A-Za-z_$][\w$]*)\b/g)].map(match => match[1] ?? ''))
      if (name !== 'defineOperation') return
      const spec = node.arguments[0]
      if (spec?.type !== 'ObjectExpression') return
      const id = staticText(propertyValue(spec, 'id'), constants) ?? '<dynamic>'
      const kind = staticText(propertyValue(spec, 'kind'), constants)
      const description = staticText(propertyValue(spec, 'description'), constants)
      const line = at(node.start)
      operations.push({ id, constName: operationConsts.get(node.start), kind, path: file.path, line })
      // A spec built at runtime (a generic helper, a generated catalog) cannot be judged from syntax.
      if (test || id === '<dynamic>') return
      if (description === undefined || description.trim().length < 20)
        add({
          rule: 'op-description',
          severity: 'error',
          line,
          message: `operation ${id} has ${description === undefined ? 'no static description' : 'a description under 20 characters'}`,
          fix: 'write a description an agent can act on: what it does, inputs that matter, what it returns',
          principle: 'Architecture 6 (discoverable) / golden rule 3',
        })
      if (kind === 'mutation' && description !== undefined && !consent.test(description))
        add({
          rule: 'write-consent',
          severity: 'error',
          line,
          message: `mutation ${id} does not say it runs only when the user asked`,
          fix: 'end the description with "Runs only when the user asked."',
          principle: 'AGENTS writing plugins 2',
        })
      const verb = id.split('.').at(-1) ?? ''
      const input = propertyValue(spec, 'input')
      const inputText = input === undefined ? '' : file.text.slice(input.start, input.end)
      if (kind === 'mutation' && destructiveVerbs.test(verb) && !optInField.test(inputText))
        add({
          rule: 'destructive-confirm',
          severity: 'warn',
          line,
          message: `${id} reads as destructive but its input has no explicit opt-in field (heuristic: verb "${verb}")`,
          fix: 'add `confirm: Schema.Literal(true)` (no default), or document why the operation is reversible',
          principle: 'Execution 4 (irreversible actions need opt-in) / AGENTS writing plugins 2',
        })
    },
    NewExpression(node) {
      if (test || node.callee.type !== 'Identifier' || node.callee.name !== 'Error') return
      const message = node.arguments[0]
      const text = message === undefined || message.type === 'SpreadElement' ? undefined : staticText(message, constants)
      if (text !== undefined && !recoveryWords.test(text))
        add({
          rule: 'dead-end-error',
          severity: 'warn',
          line: at(node.start),
          message: `new Error("${text.slice(0, 60)}") gives no recovery path (heuristic)`,
          fix: 'use a Schema.TaggedError with a `hint`, or say what to change or do next',
          principle: 'Engineering 4 (every error says how to recover)',
        })
    },
    ClassDeclaration: checkErrorClass,
    ClassExpression: checkErrorClass,
    MemberExpression(node) {
      const viaGlobalThis =
        node.object.type === 'MemberExpression' &&
        !node.object.computed &&
        node.object.object.type === 'Identifier' &&
        node.object.object.name === 'globalThis' &&
        node.object.property.type === 'Identifier' &&
        node.object.property.name === 'process'
      if (test || node.computed || !(viaGlobalThis || (node.object.type === 'Identifier' && node.object.name === 'process'))) return
      // A child-process handle named `process` also has `pid`, `kill`, `stdout`, `exitCode`: only Node-global members count.
      if (node.property.type !== 'Identifier' || !nodeProcessMembers.has(node.property.name)) return
      add({
        rule: 'process-global',
        severity: 'warn',
        line: at(node.start),
        message: `uses the Node \`process\` global (process.${node.property.name})`,
        fix: 'read configuration through Config / a service provided at the entry point, so the code runs on workerd and the browser',
        principle: 'Golden rule 6 (runs anywhere) / Distribution 6',
      })
    },
    Literal(node) {
      if (typeof node.value !== 'string' || test) return
      const value = node.value
      if (secretShapes.some(shape => shape.test(value)))
        add({
          rule: 'secret-literal',
          severity: 'error',
          line: at(node.start),
          message: 'a string literal has a credential shape',
          fix: 'store a `secret:ALIAS` reference and resolve it server-side',
          principle: 'Security 5 (credentials are references)',
        })
    },
  }).visit(parsed.program)

  if (!test) {
    for (const match of file.text.matchAll(unboundedQueue)) {
      const line = at(match.index)
      const reason = justification(line, 'unbounded-queue')
      add({
        rule: 'unbounded-queue',
        severity: reason === undefined ? 'warn' : 'info',
        line,
        message: reason === undefined ? `${match[0]} has no capacity` : `${match[0]} has no capacity (justified: ${reason})`,
        fix: 'use a bounded/sliding/dropping variant with a documented capacity, or justify why producers are bounded',
        principle: 'Performance 7 (bound everything)',
      })
    }
    for (const match of file.text.matchAll(unboundedConcurrency))
      add({
        rule: 'unbounded-concurrency',
        severity: 'info',
        line: at(match.index),
        message: "concurrency: 'unbounded' (fine when the input list is bounded by construction)",
        fix: 'use a numeric limit unless the list size is bounded where it is built',
        principle: 'Performance 7 (bound everything)',
      })
    if (ioMarkers.test(file.text) && !spanMarkers.test(file.text))
      add({
        rule: 'io-span',
        severity: 'warn',
        line: 1,
        message: 'spawns, fetches or opens a socket with no span in this file (heuristic)',
        fix: 'wrap each unit of work in Effect.withSpan("<subject> <verb>") with ids and counts only',
        principle: 'AGENTS writing plugins 3 / Security 3 (observable by default)',
      })
  }
  return { findings, operations, exposedNames, exposureEntries }
}

export interface PackageShape {
  /** Repository-relative package directory. */
  readonly root: string
  readonly hasReadme: boolean
  readonly testFiles: number
}

const packageFindings = (shape: PackageShape): ReadonlyArray<Finding> => [
  ...(shape.hasReadme
    ? []
    : [
        {
          rule: 'missing-readme',
          severity: 'error' as const,
          path: shape.root,
          line: 0,
          message: 'no README.md',
          fix: 'add a README: operations table, configuration, provenance, what is not built, how to test',
          principle: 'Golden rule 9 (proof per feature) / Architecture 6',
        },
      ]),
  ...(shape.testFiles > 0
    ? []
    : [
        {
          rule: 'missing-tests',
          severity: 'error' as const,
          path: shape.root,
          line: 0,
          message: 'no test/*.test.ts',
          fix: 'add @effect/vitest tests against the real implementation (positive, negative, restart)',
          principle: 'Engineering 5 / golden rule 9',
        },
      ]),
]

/**
 * Operations defined in the audited files that no exposure entry classifies: neither a `Tool` (offered on every channel)
 * nor an `Internal` with its reason. Informational, so a new operation does not break the build, but `pnpm run audit
 * plugins packages apps` stays at zero of them.
 */
const exposureFindings = (input: {
  readonly operations: ReadonlyArray<DefinedOperation>
  readonly exposedIds: ReadonlySet<string>
  readonly exposedNames: ReadonlySet<string>
}): ReadonlyArray<Finding> =>
  input.operations
    .filter(operation => !isTestPath(operation.path) && operation.id !== '<dynamic>')
    .filter(operation => !input.exposedIds.has(operation.id) && (operation.constName === undefined || !input.exposedNames.has(operation.constName)))
    .map(operation => ({
      rule: 'unexposed-operation',
      severity: 'info' as const,
      path: operation.path,
      line: operation.line,
      message: `${operation.id} is unclassified: no { _tag: 'Tool' }, { _tag: 'View', reason } or { _tag: 'Internal', reason } exposure entry names it`,
      fix: "mark it with exposeTools (a tool, MCP, CLI and palette from one declaration), or as { _tag: 'Internal', operation, reason }",
      principle: 'Golden rule 3 (every channel) / Architecture 12',
    }))

const severityRank = { error: 0, warn: 1, info: 2 } satisfies Record<Severity, number>

const sortFindings = (findings: ReadonlyArray<Finding>): ReadonlyArray<Finding> =>
  [...findings].sort(
    (left, right) =>
      severityRank[left.severity] - severityRank[right.severity] ||
      left.rule.localeCompare(right.rule) ||
      left.path.localeCompare(right.path) ||
      left.line - right.line,
  )

const markdownTable = (findings: ReadonlyArray<Finding>): string => {
  const escape = (text: string) => text.replaceAll('|', '\\|')
  const rows = findings.map(
    (finding, index) =>
      `| ${index + 1} | ${finding.rule} | ${finding.severity} | \`${finding.path}${finding.line > 0 ? `:${finding.line}` : ''}\` | ${escape(finding.message)} | ${escape(finding.fix)} |`,
  )
  return ['| # | Rule | Status | Evidence | Finding | Fix |', '| --- | --- | --- | --- | --- | --- |', ...rows].join('\n')
}

/** The audit's pure core, grouped so the entry point and the self-test share one surface. */
export class Audit {
  static readonly analyzeFile = analyzeFile
  static readonly packageFindings = packageFindings
  static readonly exposureFindings = exposureFindings
  static readonly sortFindings = sortFindings
  static readonly markdownTable = markdownTable
  static readonly isTestPath = isTestPath
}
