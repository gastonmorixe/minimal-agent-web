/**
 * The JSON the server sends, as the app reads it.
 *
 * The app does not import server or core code (AGENTS.md), so these types
 * restate the wire shapes of `server/src/api/routes.ts`,
 * `server/src/backend/history.ts`, and the session entry of spec 2.4. Event
 * kinds are additive: code that reads `SessionEntry.data` must accept kinds
 * and fields it does not know.
 *
 * @module api/types
 */

import type { UIMessage, UIMessageChunk } from "ai"

/** Which backend answers. Always `"core"`: the server runs a real `createRuntime`. */
export type BackendKind = "core"

/**
 * What `GET /api/sessions` says about the model transport. `provider`: a
 * booted provider plugin answers. `scripted`: the server runs with
 * `MA_WEB_SCRIPTED=1`, and every reply is scripted, not a real model (see
 * the web repo's AGENTS.md, "Session backend", and
 * `server/src/backend/runtime-backend.ts`).
 */
export type TransportInfo =
  | { kind: "provider"; providerId: string; description: string }
  | { kind: "scripted"; description: string }

/** One model the server booted (core's `ModelRow`, the fields the app reads). */
export interface ModelRow {
  id: string
  providerId: string
  displayName: string
  contextWindow: number
  /**
   * The reasoning effort levels of the model, in the order of the model.
   * Empty when the model has none, or when the server did not send them.
   */
  effortLevels: string[]
}

/** One credential the server can use (core credential entry, the fields the app reads). */
export interface CredentialInfo {
  providerId: string
  displayName: string
  authKind: "oauth" | "api-key"
  credentialName: string
  credentialLabel: string
  usable: boolean
}

/** `GET /api/models`. Empty `models` in scripted mode. */
export interface ModelList {
  models: ModelRow[]
  credentials: CredentialInfo[]
  /**
   * Deprecated. The app must not auto-pick a model.
   * The person picks a credential and a model for each new session.
   */
  defaultModelId: string
}

/** `POST /api/sessions` body, client side. `model` required in provider mode, omitted in scripted mode. */
export interface CreateSessionInput {
  model?: string
  providerId?: string
  credentialName?: string
  cwd?: string
  mode?: string
  /** One of the effort levels of the model. Absent: the model default. */
  effort?: string
}

/**
 * `POST /api/sessions/:id/target` body: the values to change. A stored
 * credential by name only. `effort: null` is the model default.
 */
export interface SetTargetInput {
  credentialName?: string
  providerId?: string
  model?: string
  effort?: string | null
}

/** What a session is doing now. */
export type SessionStatus = "idle" | "running" | "waiting"

/** One session. */
export interface SessionSummary {
  id: string
  title: string
  /** The live model: a target change updates it. */
  model: string
  /** The live provider. Absent in scripted mode. */
  providerId?: string
  /** The live credential name. Absent for the default credential of the provider. */
  credentialName?: string
  /** The live reasoning effort. Absent for the model default. */
  effort?: string
  cwd: string
  mode: string
  contextWindow: number
  createdAt: number
  updatedAt: number
  status: SessionStatus
  runs: number
}

/** `GET /api/sessions`. */
export interface SessionList {
  backend: BackendKind
  transport: TransportInfo
  sessions: SessionSummary[]
}

/** Token usage of one completed turn. */
export interface TurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
}

/** Payload of a `data-usage` part. */
export type UsageData =
  | { kind: "turn"; turn: number; usage: TurnUsage }
  | { kind: "quota"; provider: string; used?: number; limit?: number; resetAt?: number }

/**
 * Payload of a transient `data-status` part: core's known phases
 * (`sending`, `receiving`, `running_tool`, `retrying`, `waiting_for_quota`,
 * `waiting_for_host`), loosened to `string` so an added phase still decodes
 * (`chat/status-text.ts` falls back to showing the code itself).
 */
export interface StatusData {
  phase: string
  toolName?: string
  attempt?: number
  nextDelayMs?: number
  cause?: string
  resetAt?: number
}

/** One answer the person can pick for an ask (core's `AskUserOption`). */
export interface AskUserOption {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  destructive?: boolean
}

/**
 * Payload of a `data-ask-user` part: core's preflight ask (spec v1 S17), a
 * multiple-choice question unrelated to any specific tool call (core has no
 * tool-approval concept). There is no corresponding "answered" event, so the
 * app marks one answered itself, right when it posts the answer.
 */
export interface AskUserData {
  askId: string
  code: string
  title: string
  detail: string
  options: AskUserOption[]
}

/** Payload of a `data-notice` part: core's notice. */
export interface NoticeData {
  kind: string
  severity?: string
  message?: string
  [key: string]: unknown
}

/** Payload of a `data-background` part: the tool call of this id moved to the background. */
export interface BackgroundData {
  /** The `tool_use` id (the id of the tool part). */
  toolCallId: string
  tool: string
  /** The job that owns the call now, for example `j7`. */
  jobId: string
  trigger: "user" | "policy" | "model"
}

/**
 * How a job ended. Core's `JobEndStatus` is `done`, `failed`, `timedout`,
 * `stopped` or `lost`. It is loosened to `string` so an added status still decodes.
 */
export type JobStatus = string

/** One job result that core gave to the model (core's `JobDeliveredItem`). */
export interface JobDeliveredItem {
  jobId: string
  callId?: string
  tool: string
  title: string
  status: JobStatus
  exitCode?: number
  durationMs: number
  /** The exact text that the model got for this job. */
  text: string
  /** Core cut the result to fit the context. */
  fitted: boolean
}

/** Payload of a `data-job` part: one delivered job result. */
export interface JobData extends JobDeliveredItem {
  /** The server cut `text`. Absent when `text` is whole. */
  textTruncated?: true
}

/** The data parts of the chat stream, keyed without the `data-` prefix. */
export type ChatDataTypes = {
  usage: UsageData
  notice: NoticeData
  status: StatusData
  "ask-user": AskUserData
  background: BackgroundData
  job: JobData
}

/** A chat message as `useChat` holds it. */
export type ChatMessage = UIMessage<unknown, ChatDataTypes>

/** One part of a chat message. */
export type ChatPart = ChatMessage["parts"][number]

/** One message of `GET /api/sessions/:id` history. */
export type HistoryMessage =
  | { id: string; role: "user"; text: string }
  | {
      id: string
      role: "assistant"
      chunks: UIMessageChunk<unknown, ChatDataTypes>[]
      running: boolean
    }

/** `GET /api/sessions/:id`. */
export interface SessionDetail {
  backend: BackendKind
  transport: TransportInfo
  session: SessionSummary
  history: HistoryMessage[]
}

/** RFC 5424 severities, most severe first. */
export const SEVERITIES = [
  "emergency",
  "alert",
  "critical",
  "error",
  "warning",
  "notice",
  "info",
  "debug",
] as const

/** A severity name. Its index in {@link SEVERITIES} is the RFC 5424 number. */
export type SeverityName = (typeof SEVERITIES)[number]

/** One diagnostic (`ch: "diag"`). */
export interface DiagnosticData {
  severity: number
  facility: number
  code: string
  message: string
  data?: Record<string, string | number | boolean>
}

/** An agent event (`ch: "event"`). Only `type` is certain. */
export interface EventData {
  type: string
  [key: string]: unknown
}

/**
 * The job events of the session event log (background promotion design 7.7
 * and 11.1): the kinds that can fire with no run active, and the delivery of
 * a job result. Core logs them as `ch: "event"` entries like every other kind,
 * and the server sends them unchanged. {@link jobEvent} is the typed view.
 */
export type JobEvent =
  | {
      type: "job_settled"
      jobId: string
      callId?: string
      tool: string
      title: string
      status: JobStatus
      exitCode?: number
      durationMs: number
    }
  | { type: "job_pending"; jobIds: string[] }
  | { type: "job_delivered"; items: JobDeliveredItem[] }
  | { type: "job_hold"; held: number }
  | { type: "job_wait"; running: string[]; waitedMs: number; ts: number }

/** The `type` of every {@link JobEvent}. */
export const JOB_EVENT_TYPES: readonly JobEvent["type"][] = [
  "job_settled",
  "job_pending",
  "job_delivered",
  "job_hold",
  "job_wait",
]

/**
 * True when the event data is a job event. It checks the `type` only: the app
 * reads the fields it needs and ignores what it does not know, as for every
 * event kind.
 */
export function isJobEventData(data: EventData): data is JobEvent {
  return JOB_EVENT_TYPES.some((type) => type === data.type)
}

/** The job event of an entry, or `null` for any other entry. */
export function jobEvent(entry: SessionEntry): JobEvent | null {
  return entry.ch === "event" && isJobEventData(entry.data) ? entry.data : null
}

/** One entry of the session event log (spec 2.4). */
export type SessionEntry =
  | { v: 1; seq: number; ts: number; sessionId: string; ch: "event"; data: EventData }
  | { v: 1; seq: number; ts: number; sessionId: string; ch: "diag"; data: DiagnosticData }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** True for a well-formed entry. Unknown event kinds pass. */
export function isSessionEntry(value: unknown): value is SessionEntry {
  if (!isRecord(value) || value.v !== 1) return false
  if (typeof value.seq !== "number" || typeof value.ts !== "number") return false
  if (typeof value.sessionId !== "string" || !isRecord(value.data)) return false
  if (value.ch === "event") return typeof value.data.type === "string"
  if (value.ch === "diag") {
    return (
      typeof value.data.severity === "number" &&
      typeof value.data.code === "string" &&
      typeof value.data.message === "string"
    )
  }
  return false
}
