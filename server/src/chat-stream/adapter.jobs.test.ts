/**
 * The adapter and the background job events (background promotion design 7.7,
 * 11.1, phase 1b): each new core event, the exhaustive `never` check, and a
 * run with no background event, which must not change.
 */

import { describe, expect, test } from "bun:test"

import {
  type AgentEvent,
  ALL_EVENT_KINDS,
  type JobDeliveredItem,
  type ToolCallPromotedEvent,
} from "@minimal-agent/core/sdk/events"

import {
  type ChatStreamInput,
  type ChatStreamState,
  INITIAL_CHAT_STREAM_STATE,
  mapChatStreamInput,
  TOOL_TEXT_CAP,
} from "./adapter.ts"
import type { UiMessageChunk } from "./chunks.ts"
import { GOLDEN_RUNS } from "./golden-runs.ts"

/** Fold inputs through the reducer. Returns every chunk and the last state. */
function fold(inputs: ChatStreamInput[]): { chunks: UiMessageChunk[]; state: ChatStreamState } {
  let state: ChatStreamState = INITIAL_CHAT_STREAM_STATE
  const chunks: UiMessageChunk[] = []
  for (const input of inputs) {
    const step = mapChatStreamInput(state, input)
    state = step.state
    chunks.push(...step.chunks)
  }
  return { chunks, state }
}

function events(...list: AgentEvent[]): ChatStreamInput[] {
  return list.map((event) => ({ kind: "event", event }))
}

const STARTED: ChatStreamInput = { kind: "run_started", messageId: "msg-1" }

const SETTLED: AgentEvent = {
  type: "job_settled",
  jobId: "j7",
  callId: "toolu_1",
  tool: "Bash",
  title: "npm test",
  status: "done",
  exitCode: 0,
  durationMs: 4200,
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

/** One sample event of every kind. The `satisfies` makes a new core kind a type error here. */
const SAMPLES = {
  turn_started: { type: "turn_started", turn: 1 },
  text_delta: { type: "text_delta", id: "1:text", text: "hi" },
  thinking_delta: { type: "thinking_delta", id: "1:think", text: "hm" },
  item_started: { type: "item_started", itemType: "text", id: "1:0" },
  item_completed: { type: "item_completed", itemType: "text", id: "1:0", text: "hi" },
  block_started: { type: "block_started", itemType: "text", id: "1:0" },
  block_stopped: { type: "block_stopped", itemType: "text", id: "1:0" },
  turn_completed: {
    type: "turn_completed",
    turn: 1,
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 1 },
  },
  tool_call: { type: "tool_call", callId: "c", toolName: "Bash", input: {}, inputSummary: "" },
  tool_output: {
    type: "tool_output",
    callId: "c",
    toolName: "Bash",
    text: "x",
    truncated: false,
    totalBytes: 1,
  },
  tool_result: { type: "tool_result", id: "c", name: "Bash", isError: false },
  ask_user: { type: "ask_user", askId: "a", code: "k", title: "t", detail: "d", options: [] },
  status: { type: "status", phase: "sending" },
  quota: { type: "quota", provider: "p" },
  user_message: { type: "user_message", text: "hi" },
  retry_boundary: { type: "retry-boundary", id: "1:text", attempt: 1 },
  notice: {
    type: "notice",
    notice: { kind: "max_tokens_continuing", severity: "warn", attempt: 1, cap: 5 },
  },
  error: { type: "error", message: "boom" },
  run_finished: { type: "run_finished", outcome: "completed" },
  tool_call_promoted: {
    type: "tool_call_promoted",
    id: "c",
    tool: "Bash",
    jobId: "j1",
    trigger: "model",
  },
  job_settled: SETTLED,
  job_pending: { type: "job_pending", jobIds: ["j1"] },
  job_delivered: { type: "job_delivered", items: [ITEM] },
  job_hold: { type: "job_hold", held: 2 },
  job_wait: { type: "job_wait", running: ["j1"], waitedMs: 60_000, ts: 1 },
} satisfies Record<string, AgentEvent>

describe("tool_call_promoted", () => {
  const PROMOTED: ToolCallPromotedEvent = {
    type: "tool_call_promoted",
    id: "toolu_1",
    tool: "Bash",
    jobId: "j7",
    trigger: "user",
  }

  test("adds one data-background part with the call id, after the tool part", () => {
    const { chunks } = fold([
      STARTED,
      ...events(
        { type: "turn_started", turn: 1 },
        { type: "item_completed", itemType: "tool_use", id: "toolu_1", text: "Bash" },
        PROMOTED,
        {
          type: "tool_result",
          id: "toolu_1",
          name: "Bash",
          isError: false,
          annotations: [{ kind: "promoted", attrs: { jobId: "j7", trigger: "user" } }],
        },
      ),
    ])
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "start",
      "start-step",
      "tool-input-available",
      "data-background",
      "tool-output-available",
    ])
    expect(chunks[3]).toEqual({
      type: "data-background",
      id: "toolu_1",
      data: { toolCallId: "toolu_1", tool: "Bash", jobId: "j7", trigger: "user" },
    })
  })

  test("the handle tool_result still closes the tool part", () => {
    const { chunks } = fold([
      STARTED,
      ...events(
        { type: "turn_started", turn: 1 },
        { type: "item_completed", itemType: "tool_use", id: "toolu_1", text: "Bash" },
        PROMOTED,
        { type: "tool_result", id: "toolu_1", name: "Bash", isError: false, outputSummary: "j7" },
      ),
    ])
    expect(chunks.at(-1)).toMatchObject({
      type: "tool-output-available",
      toolCallId: "toolu_1",
      output: { isError: false, summary: "j7" },
    })
  })

  test("opens the tool part itself when no event named the call before", () => {
    const { chunks, state } = fold([STARTED, ...events(PROMOTED)])
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "start",
      "start-step",
      "tool-input-available",
      "data-background",
    ])
    expect(state.tools).toEqual({ toolu_1: "Bash" })
  })

  test("carries the trigger of the promote", () => {
    for (const trigger of ["user", "policy", "model"] as const) {
      const { chunks } = fold([STARTED, ...events({ ...PROMOTED, trigger })])
      expect(chunks.at(-1)).toMatchObject({ type: "data-background", data: { trigger } })
    }
  })
})

describe("job_delivered", () => {
  test("adds one data-job part per item, in delivery order, with the item unchanged", () => {
    const second: JobDeliveredItem = { ...ITEM, jobId: "j8", status: "failed", fitted: true }
    const { chunks } = fold([STARTED, ...events({ type: "job_delivered", items: [ITEM, second] })])
    expect(chunks).toEqual([
      { type: "start", messageId: "msg-1" },
      { type: "data-job", id: "job:j7", data: ITEM },
      { type: "data-job", id: "job:j8", data: second },
    ])
  })

  test("a run that starts with the delivery opens its step at the first turn", () => {
    const { chunks } = fold([
      STARTED,
      ...events(
        { type: "job_delivered", items: [ITEM] },
        { type: "turn_started", turn: 1 },
        { type: "text_delta", id: "1:text", text: "ok" },
      ),
    ])
    expect(chunks.map((chunk) => chunk.type)).toEqual([
      "start",
      "data-job",
      "start-step",
      "text-start",
      "text-delta",
    ])
  })

  test("an empty item list adds nothing", () => {
    const { chunks } = fold([STARTED, ...events({ type: "job_delivered", items: [] })])
    expect(chunks).toEqual([{ type: "start", messageId: "msg-1" }])
  })

  test("cuts a text over the cap and says so, and leaves a short text alone", () => {
    const long = { ...ITEM, text: "x".repeat(TOOL_TEXT_CAP + 5) }
    const { chunks } = fold([STARTED, ...events({ type: "job_delivered", items: [long, ITEM] })])
    const [, cut, whole] = chunks
    expect(cut).toMatchObject({ type: "data-job", data: { jobId: "j7", textTruncated: true } })
    expect(cut?.type === "data-job" && cut.data.text.length).toBe(TOOL_TEXT_CAP)
    expect(whole).toEqual({ type: "data-job", id: "job:j7", data: ITEM })
    expect(whole?.type === "data-job" && "textTruncated" in whole.data).toBe(false)
  })

  test("keeps a missing callId and exitCode missing", () => {
    const { callId: _callId, exitCode: _exitCode, ...bare } = ITEM
    const { chunks } = fold([STARTED, ...events({ type: "job_delivered", items: [bare] })])
    expect(chunks[1]).toEqual({ type: "data-job", id: "job:j7", data: bare })
  })
})

describe("events with no place in a message", () => {
  const NO_CHUNKS: AgentEvent[] = [
    SETTLED,
    { type: "job_pending", jobIds: ["j7", "j8"] },
    { type: "job_hold", held: 3 },
    { type: "job_wait", running: ["j7"], waitedMs: 60_000, ts: 1_700_000_000_000 },
  ]

  for (const event of NO_CHUNKS) {
    test(`${event.type} makes no part and keeps the state, inside a run`, () => {
      const before = fold([STARTED, ...events({ type: "turn_started", turn: 1 })]).state
      const step = mapChatStreamInput(before, { kind: "event", event })
      expect(step.chunks).toEqual([])
      expect(step.state).toEqual(before)
    })

    test(`${event.type} outside a run only opens the message`, () => {
      const step = mapChatStreamInput(INITIAL_CHAT_STREAM_STATE, { kind: "event", event })
      expect(step.chunks).toEqual([{ type: "start" }])
      expect(step.state.stepOpen).toBe(false)
      expect(step.state.finished).toBe(false)
    })
  }
})

describe("the exhaustive check", () => {
  test("a sample exists for every kind that core emits", () => {
    const sampled = new Set<string>(Object.values(SAMPLES).map((event) => event.type))
    expect([...sampled].sort()).toEqual([...new Set<string>(ALL_EVENT_KINDS)].sort())
  })

  test("every kind maps without a throw, and the state stays whole", () => {
    for (const event of Object.values(SAMPLES) as AgentEvent[]) {
      const step = mapChatStreamInput(INITIAL_CHAT_STREAM_STATE, { kind: "event", event })
      expect(step.state.started).toBe(true)
      expect(step.chunks[0]?.type).toBe("start")
    }
  })

  test("an unknown kind at runtime maps to nothing, so a live stream goes on", () => {
    // Parsed JSON, as a newer core would send it.
    const future: AgentEvent = JSON.parse('{"type":"job_future_kind","jobId":"j1"}')
    const before = fold([STARTED, ...events({ type: "turn_started", turn: 1 })]).state
    const step = mapChatStreamInput(before, { kind: "event", event: future })
    expect(step.chunks).toEqual([])
    expect(step.state).toEqual(before)
  })
})

describe("a run with no background event", () => {
  const BACKGROUND_KINDS = new Set<string>([
    "tool_call_promoted",
    "job_settled",
    "job_pending",
    "job_delivered",
    "job_hold",
    "job_wait",
  ])
  const PLAIN_RUNS = GOLDEN_RUNS.filter(
    (golden) =>
      !golden.inputs.some(
        (input) => input.kind === "event" && BACKGROUND_KINDS.has(input.event.type),
      ),
  )

  test("the goldens without a job event are the older goldens", () => {
    expect(PLAIN_RUNS.map((golden) => golden.name)).toEqual(
      expect.arrayContaining(["text-turn", "tool-turn", "tool-error-turn", "ask-turn"]),
    )
  })

  for (const golden of PLAIN_RUNS) {
    test(`${golden.name} gets the same parts when idle job events surround its events`, () => {
      const noise: ChatStreamInput[] = events(
        SETTLED,
        { type: "job_pending", jobIds: ["j1"] },
        { type: "job_hold", held: 1 },
        { type: "job_wait", running: ["j1"], waitedMs: 1, ts: 1 },
      )
      const plain = fold(golden.inputs).chunks
      const [first, ...rest] = golden.inputs
      const noisy = fold(first === undefined ? [] : [first, ...noise, ...rest, ...noise]).chunks
      expect(noisy).toEqual(plain)
    })
  }

  test("a run with a promote and a delivery ends with one finish", () => {
    for (const name of ["promote-turn", "job-delivery-turn"]) {
      const golden = GOLDEN_RUNS.find((candidate) => candidate.name === name)
      const { chunks } = fold(golden?.inputs ?? [])
      expect(chunks.filter((chunk) => chunk.type === "finish")).toHaveLength(1)
      expect(chunks.at(-1)?.type).toBe("finish")
    }
  })
})
