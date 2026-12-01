/**
 * The event log and the background job events (background promotion design
 * 7.7 and 11.1, phase 1b): `GET /api/sessions/:id/events` carries every job
 * event unchanged, in seq order, with `id: seq`, and `GET /api/sessions/:id`
 * (the history) keeps an idle job event out of the chat messages.
 *
 * Core emits these events only when a background provider is loaded, and
 * scripted mode has none. So the backend here is a small fake `SessionBackend`
 * with one session and a fixed log. The routes, the SSE writer and the history
 * fold are the real ones.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { SessionEntry, SessionEntryListener, SubscribeOptions } from "@minimal-agent/core"
import type { AgentEvent, JobDeliveredItem } from "@minimal-agent/core/sdk/events"

import {
  BackendError,
  type SessionBackend,
  type SessionSummary,
  type TurnHandle,
} from "../backend/backend.ts"
import type { HistoryMessage } from "../backend/history.ts"
import { startServer } from "../server.ts"

const TOKEN = "jobs-test-token-0123456789abcdefghijklmnop"
const HEADERS = { authorization: `Bearer ${TOKEN}` }
const SESSION_ID = "job-session"
const TRANSPORT = { kind: "scripted" as const, description: "fake, for tests" }

const SUMMARY: SessionSummary = {
  id: SESSION_ID,
  title: "Untitled",
  model: "fake",
  cwd: "/",
  mode: "default",
  contextWindow: 1000,
  createdAt: 0,
  updatedAt: 0,
  status: "idle",
  runs: 0,
}

/** A backend with one session whose log is a fixed list of entries. */
class FixedLogBackend implements SessionBackend {
  readonly kind = "core" as const
  readonly transport = TRANSPORT
  log: SessionEntry[] = []

  models() {
    return { models: [], credentials: [], defaultModelId: "" }
  }

  getSession(id: string): Promise<SessionSummary | undefined> {
    return Promise.resolve(id === SESSION_ID ? SUMMARY : undefined)
  }

  subscribe(id: string, listener: SessionEntryListener, options: SubscribeOptions = {}) {
    if (id !== SESSION_ID) throw new BackendError("not_found", `no session ${id}`)
    for (const entry of this.log) if (entry.seq >= (options.fromSeq ?? 0)) listener(entry)
    return () => {}
  }

  createSession(): Promise<SessionSummary> {
    return Promise.resolve(SUMMARY)
  }

  listSessions(): Promise<SessionSummary[]> {
    return Promise.resolve([SUMMARY])
  }

  startTurn(): Promise<TurnHandle> {
    return Promise.reject(new BackendError("busy", "not in this test"))
  }

  answer(): void {}

  abort(): boolean {
    return false
  }

  setTarget(): Promise<SessionSummary> {
    return Promise.resolve(SUMMARY)
  }

  close(): void {}
}

const ITEM: JobDeliveredItem = {
  jobId: "j7",
  callId: "toolu_1",
  tool: "Bash",
  title: "npm test",
  status: "done",
  exitCode: 0,
  durationMs: 4200,
  text: "<job-result id=j7>12 passed</job-result>",
  fitted: false,
}

/** The job events, then a run that delivers one of them, then an idle settle. */
const EVENTS: AgentEvent[] = [
  { type: "user_message", text: "run the tests in the background" },
  { type: "turn_started", turn: 1 },
  { type: "tool_call_promoted", id: "toolu_1", tool: "Bash", jobId: "j7", trigger: "model" },
  {
    type: "tool_result",
    id: "toolu_1",
    name: "Bash",
    isError: false,
    annotations: [{ kind: "promoted", attrs: { jobId: "j7", trigger: "model" } }],
  },
  {
    type: "turn_completed",
    turn: 1,
    stopReason: "end_turn",
    usage: { inputTokens: 5, outputTokens: 2 },
  },
  { type: "run_finished", outcome: "completed" },
  // The run is over. The job settles while the session is idle.
  {
    type: "job_settled",
    jobId: "j7",
    callId: "toolu_1",
    tool: "Bash",
    title: "npm test",
    status: "done",
    exitCode: 0,
    durationMs: 4200,
  },
  { type: "job_pending", jobIds: ["j7"] },
  { type: "job_hold", held: 1 },
  { type: "job_hold", held: 0 },
  // A run with no text delivers the result.
  { type: "job_delivered", items: [ITEM] },
  { type: "turn_started", turn: 1 },
  { type: "job_wait", running: ["j9"], waitedMs: 60_000, ts: 1_700_000_060_000 },
  {
    type: "turn_completed",
    turn: 1,
    stopReason: "end_turn",
    usage: { inputTokens: 9, outputTokens: 3 },
  },
  { type: "run_finished", outcome: "completed" },
]

function isHistory(value: unknown): value is HistoryMessage[] {
  return Array.isArray(value)
}

function entriesOf(events: AgentEvent[], sessionId: string): SessionEntry[] {
  return events.map((data, seq) => ({ v: 1, seq, ts: 1000 + seq, sessionId, ch: "event", data }))
}

const id = SESSION_ID
let backend: FixedLogBackend
let server: ReturnType<typeof startServer>

beforeAll(() => {
  backend = new FixedLogBackend()
  backend.log = entriesOf(EVENTS, id)
  server = startServer({
    appDir: ".",
    backend,
    transport: TRANSPORT,
    token: TOKEN,
    keepAliveMs: 50,
  })
})

afterAll(() => {
  backend.close()
  void server.stop(true)
})

function api(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL(path, server.url), { headers: { ...HEADERS, ...headers } })
}

/** Read the event log until `count` entries came in. */
async function readEntries(
  headers: Record<string, string>,
  count: number,
): Promise<{ ids: string[]; entries: SessionEntry[] }> {
  const response = await api(`/api/sessions/${id}/events`, headers)
  expect(response.status).toBe(200)
  const body = response.body
  if (body === null) throw new Error("no body")
  const reader = body.getReader()
  const decoder = new TextDecoder()
  const ids: string[] = []
  const entries: SessionEntry[] = []
  let buffer = ""
  while (entries.length < count) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (;;) {
      const end = buffer.indexOf("\n\n")
      if (end === -1) break
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const idLine = frame.split("\n").find((line) => line.startsWith("id: "))
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "))
      if (idLine === undefined || dataLine === undefined) continue
      ids.push(idLine.slice("id: ".length))
      entries.push(JSON.parse(dataLine.slice("data: ".length)))
    }
  }
  await reader.cancel()
  return { ids, entries }
}

describe("GET /api/sessions/:id/events with job events", () => {
  test("carries every job event unchanged, with id: seq, in order", async () => {
    const { ids, entries } = await readEntries({}, EVENTS.length)
    expect(entries.map((entry) => entry.data)).toEqual(EVENTS)
    expect(ids).toEqual(EVENTS.map((_, seq) => String(seq)))
    for (const entry of entries) {
      expect(entry).toMatchObject({ v: 1, ch: "event", sessionId: id })
    }
  })

  test("a job event outside a run is an ordinary event entry", async () => {
    const { entries } = await readEntries({}, EVENTS.length)
    const types = entries.map((entry) => (entry.ch === "event" ? entry.data.type : "diag"))
    expect(types).toContain("job_settled")
    expect(types).toContain("job_pending")
    expect(types).toContain("job_hold")
    expect(types).toContain("job_wait")
    expect(types).toContain("job_delivered")
    expect(types).toContain("tool_call_promoted")
  })

  test("resumes after Last-Event-ID inside the job events", async () => {
    const settled = EVENTS.findIndex((event) => event.type === "job_settled")
    const { entries } = await readEntries(
      { "last-event-id": String(settled) },
      EVENTS.length - settled - 1,
    )
    expect(entries[0]?.seq).toBe(settled + 1)
    expect(entries[0]?.data).toEqual({ type: "job_pending", jobIds: ["j7"] })
  })
})

describe("GET /api/sessions/:id history with job events", () => {
  async function history(): Promise<HistoryMessage[]> {
    const response = await api(`/api/sessions/${id}`)
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    if (typeof body !== "object" || body === null || !("history" in body)) {
      throw new Error("no history")
    }
    if (!isHistory(body.history)) throw new Error("history is not a list")
    return body.history
  }

  test("an idle job event makes no empty assistant message", async () => {
    const messages = await history()
    // user, assistant (the promote run), assistant (the delivery run). Nothing for idle events.
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "assistant"])
    const empty = messages.filter(
      (message) => message.role === "assistant" && message.chunks.length <= 2,
    )
    expect(empty).toEqual([])
  })

  test("the promote run has its data-background part, and the delivery run its data-job part", async () => {
    const messages = await history()
    const [, promote, delivery] = messages
    if (promote?.role !== "assistant" || delivery?.role !== "assistant") {
      throw new Error("expected two assistant messages")
    }
    expect(promote.running).toBe(false)
    expect(promote.chunks.map((chunk) => chunk.type)).toContain("data-background")
    expect(delivery.running).toBe(false)
    expect(delivery.chunks.find((chunk) => chunk.type === "data-job")).toEqual({
      type: "data-job",
      id: "job:j7",
      data: ITEM,
    })
  })
})
