import { Option, Schema } from 'effect'
import type { ExternalEvent } from './events.ts'
import type { ExternalProtocolId } from './ids.ts'
import type { ExternalReasoningEffort } from './turn.ts'

/**
 * The MCP server a wrapped CLI is handed for one turn: notrecode itself, as `notre mcp serve` on stdio, so a turn on a
 * subscription route sees the same operations and configured MCP servers a native agent does (t3code's MCP gateway).
 * Each protocol writes it in its CLI's own config form.
 */
export const McpGatewayServer = Schema.Struct({
  /** The server name the CLI shows tools under (`mcp__notrecode__…` in Claude Code). */
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  /** Variables the server process needs on top of the CLI's own environment (`NOTRECODE_HOME`). */
  env: Schema.Record(Schema.String, Schema.String),
})
export type McpGatewayServer = typeof McpGatewayServer.Type

/**
 * A picture the person attached, written into the thread workspace for one attempt: `path` for a CLI that takes an image
 * file, `base64` for one that takes the bytes on its input.
 */
export interface ExternalImage {
  readonly path: string
  readonly mediaType: string
  readonly base64: string
}

/** What one turn tells a protocol when it builds the CLI's arguments. */
export interface ExternalProtocolArgs {
  readonly prompt: string
  readonly sessionId: string | null
  /**
   * The thread's approval mode lets tools run unasked (`full-access`, alias `full-auto`). Only then may a protocol pass
   * its own auto-approve flag: a headless CLI refuses a tool it would have to ask about, which is the default.
   */
  readonly fullAccess: boolean
  /** The model the runtime asks for (`ExternalRuntimeOptions.model`); the CLI's own default when null or absent. */
  readonly model?: string | null
  /** Where the CLI must write `ExternalProtocol.report.file`; null or absent when it reports nothing or cannot (a remote worker). */
  readonly exportDir?: string | null
  /**
   * The CLI runs in a directory its own trust list cannot know (a worker run directory); a CLI that ignores project
   * instructions in an untrusted folder trusts it for this run.
   */
  readonly trustWorkspace?: boolean
  /**
   * Folders a person added to NOTREcode (`projects.list`) that the CLI may reach beside the thread's own: a CLI's
   * permission scope starts at its working directory, so without these a restricted thread could not even read a sibling
   * project the person added, and an agent had to be handed every file by hand. Absent or empty on a turn that runs on
   * another machine, where these paths do not exist; a protocol whose CLI has no such flag ignores them.
   */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * notrecode's own MCP server for this turn; absent or null when the gateway is off or the turn runs on a worker, where
   * `notre mcp serve` would reach another installation. A protocol whose CLI takes no MCP config ignores it.
   */
  readonly mcpGateway?: McpGatewayServer | null
  /** The pictures the pending messages carry, for a protocol that sets `images`; absent or empty otherwise. */
  readonly images?: ReadonlyArray<ExternalImage>
  /** The reasoning effort the turn asks for; absent or null leaves the CLI's own default. */
  readonly effort?: ExternalReasoningEffort | null
  /**
   * The brief of the agent profile the turn carries (`ExternalTurnInput.instructions`), appended to the CLI's own system
   * prompt; absent or null adds nothing. A protocol whose CLI has no such option ignores it.
   */
  readonly instructions?: string | null
  /**
   * The person answers each call the CLI asks about mid-turn (`ExternalProtocol.permissionPrompt`), so the CLI runs in its
   * mode that asks: `all` asks before every change, `commands` lets file edits run unasked (`auto-edit`). Absent or null
   * when nobody can answer, and on a full-access thread.
   */
  readonly asks?: 'all' | 'commands' | null
  /**
   * The thread's mode lets file edits run unasked (`auto-edit`) while a CLI that cannot ask mid-turn still writes nothing
   * outside its workspace: the one mode this protocol hands its writable sandbox to, beside `writableDirs`. Absent or
   * false when the mode asks, and on a full-access thread.
   */
  readonly editsAllowed?: boolean
  /**
   * The CLI's stdin stays open for mid-turn asks, permission or question (a `permissionPrompt` reader is active): a CLI
   * that asks questions through its permission prompt still opens it when nobody answers permissions (`asks` null).
   */
  readonly readInput?: boolean
  /**
   * Directories outside the CLI's working directory its sandbox must still write, beside the workspace: a jj workspace
   * keeps its store in another checkout (`<workspace>/.jj/repo` points at it), and a sandboxed CLI that cannot write that
   * store cannot take the lock that commits its turn.
   */
  readonly writableDirs?: ReadonlyArray<string>
}

/** One call a CLI asks permission for on its own stdin protocol: the request to answer, and the row's call. */
interface ExternalPermissionAsk {
  readonly id: string
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
}

/** One question a CLI asks mid-turn on its permission channel (Claude Code's `AskUserQuestion`). */
export interface ExternalCliQuestion {
  readonly question: string
  readonly header?: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string; readonly preview?: string }>
  readonly multiSelect?: boolean
  readonly allowCustom: boolean
  readonly preview?: string
}

/** The questions one ask carries: a batch the CLI asks as one form. */
export interface ExternalQuestionAsk {
  readonly questions: ReadonlyArray<ExternalCliQuestion>
}

/** What the person answered one question: the choices picked and any typed words (both empty when skipped). */
export interface ExternalCliAnswer {
  readonly selected: ReadonlyArray<string>
  readonly custom: string | null
}

/**
 * A CLI that asks permission for a call mid-turn over its stdin and stdout (Claude Code's `--permission-prompt-tool
 * stdio`): its stdin stays open while the turn runs, each ask is answered on it, and it closes once the turn ended.
 */
export interface ExternalPermissionPrompt {
  /** The ask a stdout line carries, if it is one. */
  readonly request: (line: string) => Option.Option<ExternalPermissionAsk>
  /** The stdin line that answers it. */
  readonly answer: (ask: ExternalPermissionAsk, allowed: boolean) => string
  /**
   * The questions the ask carries when the CLI asks the person a question instead of permission (`AskUserQuestion`), none
   * for any other tool. A CLI without questions leaves this out.
   */
  readonly question?: (ask: ExternalPermissionAsk) => Option.Option<ExternalQuestionAsk>
  /** The stdin line that answers a question ask with the person's answers, in the ask's question order. */
  readonly answerQuestion?: (
    ask: ExternalPermissionAsk,
    answers: ReadonlyArray<{ readonly selected: ReadonlyArray<string>; readonly custom: string | null }>,
  ) => string
  /** A fresh reader for one process: true on the line after which the turn has ended and stdin may close. */
  readonly turnEnds: () => (line: string) => boolean
}

/**
 * A JSON report the CLI writes to a directory instead of its output lines, because its stream does not name the session
 * or the tokens it spent (Vibe's `export.json`). The runtime reads it after the CLI exits.
 */
export interface ExternalProtocolReport {
  /** The flag whose value is that directory. */
  readonly flag: string
  /** The report's file name inside it. */
  readonly file: string
  /** The events the report carries; a report this protocol does not use returns none. */
  readonly read: (json: Schema.Json) => ReadonlyArray<ExternalEvent>
}

/**
 * One CLI adapter: how to build its argument list, what to write to its stdin, and how to decode its output lines. The
 * runtime ships six; a team with its own CLI fills the same shape and registers it, without touching this package.
 */
export interface ExternalProtocol {
  readonly id: ExternalProtocolId
  /** The CLI to run, resolved on `PATH`; a runtime setting overrides it. */
  readonly binary: string
  /**
   * The CLI versions whose output this protocol was recorded against (the captures its tests replay), oldest to newest:
   * `harness.versions` and `notre doctor` say when the installed CLI is outside them. Absent: nothing was recorded.
   */
  readonly testedVersions?: ReadonlyArray<string>
  /** The complete argument list for one turn, including the prompt when the CLI takes it as an argument. */
  readonly args: (input: ExternalProtocolArgs) => ReadonlyArray<string>
  /** The line to write to stdin and then close, or null when the prompt goes in the arguments. */
  /** The CLI's input for one prompt; `uuid` names the message for a CLI that answers many (a warm Claude Code). */
  readonly stdin: (prompt: string, images?: ReadonlyArray<ExternalImage>, uuid?: string) => string | null
  /**
   * The CLI receives the person's pictures (`ExternalProtocolArgs.images`, or the `images` its `stdin` gets). Absent means
   * it reads text only: the prompt names each picture and the `vision.look` tool instead.
   */
  readonly images?: true
  /**
   * The CLI is a long-lived server that takes each turn as a request on its input (Codex's app-server), so the prompt is
   * in neither `args` nor `stdin` and the runtime drives the turn through that protocol's own session runner.
   */
  readonly promptOnSession?: true
  /** A model label for usage when the CLI reports none. */
  readonly defaultModel: string
  /**
   * Whether this protocol's invocation has a place for `ExternalProtocolArgs.model`. Absent means it does (every built-in
   * does); `false` names a CLI with no switch for one, so a turn that selects a model fails instead of silently running
   * another.
   */
  readonly takesModel?: boolean
  /** Decodes one stdout line. None for non-JSON and shapes this protocol does not know. */
  readonly parseLine: (line: string) => Option.Option<ReadonlyArray<ExternalEvent>>
  /** A report the CLI writes to a directory, read after it exits; absent when every event fits on its stream. */
  readonly report?: ExternalProtocolReport
  /**
   * The way out of a failure this protocol's own flags can cause, appended to the run's hint (a model alias the CLI's
   * catalog does not know, when the runtime asks for a model by default).
   */
  readonly failureHint?: string
  /**
   * The environment that keeps the CLI from loading the person's own global instruction files, for a turn whose runtime
   * sets `globalInstructions: false`. `scratch` is an empty directory the attempt owns, for a CLI whose only switch is
   * another config directory. Absent when the CLI has no such switch (Codex always reads `$CODEX_HOME/AGENTS.md`).
   */
  readonly withoutGlobalInstructions?: (scratch: string) => Readonly<Record<string, string>>
  /**
   * The environment that hands the CLI notrecode's MCP gateway, for a CLI that takes an MCP server only from its
   * environment (OpenCode's inline config). Absent when `args` carries the gateway or the CLI takes no MCP config.
   */
  readonly gatewayEnvironment?: (gateway: McpGatewayServer) => Readonly<Record<string, string>>
  /**
   * Variables every turn of this CLI starts with, under the caller's terminal and the account profile (either may set
   * one otherwise): a behaviour switch the CLI only takes from its environment.
   */
  readonly environment?: Readonly<Record<string, string>>
  /** How the CLI asks permission mid-turn on its stdin; absent when it cannot (`asks` is then never set). */
  readonly permissionPrompt?: ExternalPermissionPrompt
  /**
   * The line that reports a turn's answer (Claude Code's `result`), where a CLI can exit cleanly without printing one.
   * The process reader fails such a turn instead of completing it with nothing; absent when the CLI has no such line, or
   * has one whose absence is not a lost answer.
   */
  readonly resultLine?: (line: string) => boolean
  /** How the timeline reads the CLI's own tools (its tool names), like notrecode's tools read; undeclared ones read generically. */
  readonly toolViews?: ReadonlyArray<ExternalToolView>
  /**
   * A turn of this CLI may ask the person a question mid-turn (Codex's `request_user_input`), which parks its run on a
   * `question` wait: its runtime declares the answers that wait offers instead of Approve and Reject.
   */
  readonly asksQuestions?: true
}

/**
 * One CLI tool's row, as data (`ToolView` without its plugin and id): the label, the templates that sum up the call and
 * its answer (`{input.file_path}`), and the group a run of calls counts in (`Ran` 2 `commands`).
 */
export interface ExternalToolView {
  readonly tool: string
  readonly label: string
  /** A glyph of the page's icon set (`users`); the row's generic glyph otherwise. */
  readonly icon?: string
  readonly summary?: ReadonlyArray<string>
  readonly result?: ReadonlyArray<string>
  readonly title?: 'summary'
  readonly outcome?: 'meta'
  readonly activity?: { readonly verb: string; readonly one: string; readonly many: string; readonly counted?: false }
}

/** No protocol with this id was loaded, so an `agent.external` runtime cannot build its command line. */
export class UnknownProtocol extends Schema.TaggedError<UnknownProtocol>()('UnknownProtocol', {
  protocol: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/**
 * The protocols a boot can resolve: the ids an `agent.external` runtime may name. Explicit, never a scan: the adapter
 * that ships a CLI passes its own protocol, so a third-party provider registers here instead of editing the built-ins.
 */
export interface ProtocolRegistry {
  /** The protocol registered under `id`, or none: an `UnknownProtocol` is the caller's to raise. */
  readonly of: (id: string) => Option.Option<ExternalProtocol>
  /** Every id this registry holds, for an error that names the alternatives. */
  readonly known: () => ReadonlyArray<string>
}

export const protocolRegistry = (protocols: ReadonlyArray<ExternalProtocol>): ProtocolRegistry => {
  const byId = new Map(protocols.map(protocol => [protocol.id, protocol]))
  return {
    of: id => Option.fromNullishOr(byId.get(id)),
    known: () => [...byId.keys()],
  }
}
