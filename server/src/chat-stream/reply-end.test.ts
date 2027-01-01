import { expect, test } from "bun:test"

import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { INITIAL_CHAT_STREAM_STATE, mapChatStreamInput } from "./adapter.ts"
import type { UiMessageChunk } from "./chunks.ts"

type Stop = Extract<AgentEvent, { type: "turn_completed" }>["stopReason"]
type Notice = Extract<AgentEvent, { type: "notice" }>["notice"]

/** The chunks after `turn_completed`: the notice, then the finish. */
function tail(outcome: "completed" | "truncated", stopReason: Stop, notice: Notice) {
  const usage = { inputTokens: 1, outputTokens: 1 }
  const list: AgentEvent[] = [
    { type: "turn_started", turn: 1 },
    { type: "turn_completed", turn: 1, stopReason, usage },
    { type: "notice", notice },
    { type: "run_finished", outcome },
  ]
  let state = INITIAL_CHAT_STREAM_STATE
  const chunks: UiMessageChunk[] = []
  for (const event of list) {
    const step = mapChatStreamInput(state, { kind: "event", event })
    state = step.state
    chunks.push(...step.chunks)
  }
  return chunks.slice(-2)
}

test("an incomplete reply: the notice, then finish `length`", () => {
  const notice = {
    kind: "reply_incomplete",
    severity: "warn",
    reason: "pause_turn",
    detail: null,
  } as const
  expect(tail("truncated", "pause_turn", notice)).toEqual([
    { type: "data-notice", data: notice },
    { type: "finish", finishReason: "length" },
  ])
})

test("an unknown stop reason: the notice, then the same finish as before", () => {
  for (const [stopReason, finishReason] of [
    ["error", "error"],
    [null, "other"],
  ] as const) {
    const notice = { kind: "stop_reason_unknown", severity: "warn", stopReason } as const
    expect(tail("completed", stopReason, notice)).toEqual([
      { type: "data-notice", data: notice },
      { type: "finish", finishReason },
    ])
  }
})
