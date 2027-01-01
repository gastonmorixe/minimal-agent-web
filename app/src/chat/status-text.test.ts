import { expect, it } from "bun:test"

import { statusText } from "./status-text.ts"

const WAIT = {
  phase: "retrying",
  attempt: 3,
  nextDelayMs: 2500,
  cause: "stream_closed_without_terminal",
}

it("a retry of an empty reply says so, and any other retry shows the cause code", () => {
  expect(statusText({ ...WAIT, detail: "empty_reply" })).toBe(
    "Retrying in 2.5s, attempt 4 (the server sent an empty reply)",
  )
  for (const other of [WAIT, { ...WAIT, detail: "a_new_detail" }]) {
    expect(statusText(other)).toBe("Retrying in 2.5s, attempt 4 (stream_closed_without_terminal)")
  }
})
