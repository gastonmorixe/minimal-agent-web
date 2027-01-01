import { expect, test } from "bun:test"

import type { EventData, SessionEntry } from "@/api/types.ts"

import { buildTrace } from "./trace-model.ts"

test("a notice after turn_completed is on the last round of the run", () => {
  const list: EventData[] = [
    { type: "user_message", text: "go" },
    { type: "turn_started", turn: 1 },
    { type: "turn_completed", turn: 1, stopReason: null },
    { type: "notice", notice: { kind: "stop_reason_unknown", severity: "warn" } },
    { type: "run_finished", outcome: "completed" },
  ]
  const entries = list.map(
    (data, seq): SessionEntry => ({ v: 1, seq, ts: seq, sessionId: "s", ch: "event", data }),
  )
  expect(buildTrace(entries).runs[0]?.rounds.map((r) => r.notices)).toEqual([
    ["stop_reason_unknown"],
  ])
})
