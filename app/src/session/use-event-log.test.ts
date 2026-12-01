/**
 * The event log consumer and the background job events (background promotion
 * design 7.7 and 11.1, phase 1b). A job event is an ordinary `ch: "event"`
 * entry. The app must read it, and ignore it where it has no use yet, with no
 * throw. `runState` does not start a run from a job event yet: that is phase
 * 3b (design 11.1, "Client run state").
 */

import { describe, expect, test } from "bun:test"

import { isSessionEntry, JOB_EVENT_TYPES, jobEvent, type SessionEntry } from "@/api/types.ts"
import { buildTrace } from "@/trace/trace-model.ts"

import { runState } from "./use-event-log.ts"

let seq = 0

function ev(data: { type: string; [key: string]: unknown }): SessionEntry {
  return { v: 1, seq: seq++, ts: 1000 + seq, sessionId: "s", ch: "event", data }
}

const SETTLED = {
  type: "job_settled",
  jobId: "j7",
  callId: "toolu_1",
  tool: "Bash",
  title: "npm test",
  status: "done",
  exitCode: 0,
  durationMs: 4200,
}
const PENDING = { type: "job_pending", jobIds: ["j7"] }
const DELIVERED = {
  type: "job_delivered",
  items: [
    {
      jobId: "j7",
      callId: "toolu_1",
      tool: "Bash",
      title: "npm test",
      status: "done",
      exitCode: 0,
      durationMs: 4200,
      text: "<job-result id=j7>ok</job-result>",
      fitted: false,
    },
  ],
}
const HOLD = { type: "job_hold", held: 2 }
const WAIT = { type: "job_wait", running: ["j8"], waitedMs: 60_000, ts: 1_700_000_000_000 }
const PROMOTED = {
  type: "tool_call_promoted",
  id: "toolu_1",
  tool: "Bash",
  jobId: "j7",
  trigger: "user",
}

const ALL_JOB_EVENTS = [SETTLED, PENDING, DELIVERED, HOLD, WAIT]

describe("job entries in the event log", () => {
  test("every job event is a well-formed entry, as sent by /events", () => {
    for (const data of [...ALL_JOB_EVENTS, PROMOTED]) {
      const entry = ev(data)
      // The SSE data is the entry as JSON. The reader checks it with `isSessionEntry`.
      expect(isSessionEntry(JSON.parse(JSON.stringify(entry)))).toBe(true)
    }
  })

  test("a job event with extra or missing fields still passes the entry check", () => {
    expect(isSessionEntry(ev({ type: "job_settled" }))).toBe(true)
    expect(isSessionEntry(ev({ ...SETTLED, status: "a_status_from_the_future", more: 1 }))).toBe(
      true,
    )
  })

  test("jobEvent reads each job kind and no other", () => {
    expect(ALL_JOB_EVENTS.map((data) => jobEvent(ev(data))?.type)).toEqual([...JOB_EVENT_TYPES])
    expect(jobEvent(ev(DELIVERED))).toMatchObject({ items: [{ jobId: "j7", fitted: false }] })
    expect(jobEvent(ev({ type: "run_finished", outcome: "completed" }))).toBeNull()
    expect(jobEvent(ev(PROMOTED))).toBeNull()
    expect(
      jobEvent({
        v: 1,
        seq: 0,
        ts: 0,
        sessionId: "s",
        ch: "diag",
        data: { severity: 6, facility: 1, code: "x", message: "y" },
      }),
    ).toBeNull()
  })
})

describe("runState with job events", () => {
  const finished = { type: "run_finished", outcome: "completed" }

  test("job events alone start no run yet (phase 3b)", () => {
    const state = runState(ALL_JOB_EVENTS.map(ev))
    expect(state).toEqual({ active: false, lastFinishedSeq: -1, finishedRuns: 0 })
  })

  test("a job event does not end, start or count a run", () => {
    const entries = [
      ev({ type: "user_message", text: "go" }),
      ev(PROMOTED),
      ...ALL_JOB_EVENTS.map(ev),
    ]
    expect(runState(entries)).toMatchObject({ active: true, finishedRuns: 0 })
    const end = ev(finished)
    const state = runState([...entries, end, ...ALL_JOB_EVENTS.map(ev)])
    expect(state).toEqual({ active: false, lastFinishedSeq: end.seq, finishedRuns: 1 })
  })

  test("a run with no job event gives the same state as before", () => {
    const start = ev({ type: "user_message", text: "go" })
    const end = ev(finished)
    expect(runState([start, end])).toEqual({
      active: false,
      lastFinishedSeq: end.seq,
      finishedRuns: 1,
    })
  })
})

describe("the trace view with job events", () => {
  test("builds a model, and an idle job event opens no run", () => {
    expect(buildTrace(ALL_JOB_EVENTS.map(ev)).runs).toEqual([])
  })

  test("a promote and the job events do not break the run around them", () => {
    const entries = [
      ev({ type: "user_message", text: "go" }),
      ev({ type: "turn_started", turn: 1 }),
      ev({ type: "item_completed", itemType: "tool_use", id: "toolu_1", text: "Bash" }),
      ev(PROMOTED),
      ev({ type: "tool_result", id: "toolu_1", name: "Bash", isError: false, durationMs: 3 }),
      ev({
        type: "turn_completed",
        turn: 1,
        stopReason: "end_turn",
        usage: { inputTokens: 5, outputTokens: 2 },
      }),
      ev({ type: "run_finished", outcome: "completed" }),
      ...ALL_JOB_EVENTS.map(ev),
    ]
    const model = buildTrace(entries)
    expect(model.runs).toHaveLength(1)
    expect(model.runs[0]?.outcome).toBe("completed")
    expect(model.runs[0]?.rounds[0]?.tools.map((tool) => tool.state)).toEqual(["done"])
    expect(model.lastSeq).toBe(entries.at(-1)?.seq ?? -1)
  })
})
