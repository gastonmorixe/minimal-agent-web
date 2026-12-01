/**
 * History and the background job events (background promotion design 11.1,
 * finding 12 section 4): a job event that fires with no run active opens no
 * assistant message, and a run that only delivers job results opens one.
 */

import { describe, expect, test } from "bun:test"

import type { SessionEntry } from "@minimal-agent/core"
import type { AgentEvent, JobDeliveredItem } from "@minimal-agent/core/sdk/events"

import { type HistoryMessage, historyFromEntries } from "./history.ts"

function log(...events: AgentEvent[]): SessionEntry[] {
  return events.map((data, seq) => ({
    v: 1,
    seq,
    ts: 1000 + seq,
    sessionId: "s",
    ch: "event",
    data,
  }))
}

const ITEM: JobDeliveredItem = {
  jobId: "j1",
  tool: "Bash",
  title: "make",
  status: "done",
  durationMs: 10,
  text: "ok",
  fitted: false,
}

const IDLE: AgentEvent[] = [
  {
    type: "job_settled",
    jobId: "j1",
    tool: "Bash",
    title: "make",
    status: "done",
    durationMs: 10,
  },
  { type: "job_pending", jobIds: ["j1"] },
  { type: "job_hold", held: 1 },
  { type: "job_wait", running: ["j2"], waitedMs: 1, ts: 1 },
]

const FINISHED: AgentEvent[] = [
  { type: "user_message", text: "hi" },
  { type: "turn_started", turn: 1 },
  { type: "text_delta", id: "1:text", text: "yo" },
  {
    type: "turn_completed",
    turn: 1,
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 1 },
  },
  { type: "run_finished", outcome: "completed" },
]

function assistants(messages: HistoryMessage[]) {
  return messages.filter((message) => message.role === "assistant")
}

describe("historyFromEntries with job events", () => {
  test("a log of idle job events only gives no message", () => {
    expect(historyFromEntries(log(...IDLE))).toEqual([])
  })

  test("idle job events between two runs give no message of their own", () => {
    const messages = historyFromEntries(log(...FINISHED, ...IDLE, ...FINISHED))
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ])
    expect(assistants(messages).every((message) => !message.running)).toBe(true)
  })

  test("idle job events before the first run give no message", () => {
    const messages = historyFromEntries(log(...IDLE, ...FINISHED))
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"])
  })

  test("a job event inside a run stays in that run and adds no part", () => {
    const [user, ...rest] = FINISHED
    const inside = log(...(user === undefined ? [] : [user]), ...IDLE, ...rest)
    const withNoise = historyFromEntries(inside)
    const plain = historyFromEntries(log(...FINISHED))
    expect(withNoise.map((message) => message.role)).toEqual(["user", "assistant"])
    // Same parts as the run with no job event (the message id differs by seq only).
    const a = assistants(withNoise)[0]
    const b = assistants(plain)[0]
    expect(a?.chunks).toEqual(b?.chunks)
  })

  test("a run that only delivers job results opens one assistant message with data-job", () => {
    const messages = historyFromEntries(
      log(
        ...FINISHED,
        ...IDLE,
        { type: "job_delivered", items: [ITEM] },
        { type: "turn_started", turn: 1 },
        { type: "text_delta", id: "1:text", text: "it built" },
        {
          type: "turn_completed",
          turn: 1,
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
        { type: "run_finished", outcome: "completed" },
      ),
    )
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "assistant"])
    const delivery = assistants(messages)[1]
    expect(delivery?.running).toBe(false)
    expect(delivery?.chunks.map((chunk) => chunk.type)).toEqual([
      "start",
      "data-job",
      "start-step",
      "text-start",
      "text-delta",
      "text-end",
      "data-usage",
      "finish-step",
      "finish",
    ])
    // The delivery message starts at the seq of its job_delivered entry.
    expect(delivery?.id).toBe(`msg-${FINISHED.length + IDLE.length}`)
  })

  test("a delivery run that is still open is marked running", () => {
    const messages = historyFromEntries(
      log({ type: "job_delivered", items: [ITEM] }, { type: "turn_started", turn: 1 }),
    )
    expect(assistants(messages).map((message) => message.running)).toEqual([true])
  })
})
