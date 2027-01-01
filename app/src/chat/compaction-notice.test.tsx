import { expect, test } from "bun:test"

import { renderToString } from "react-dom/server"
import type { ChatMessage, NoticeData } from "@/api/types.ts"
import { TooltipProvider } from "@/components/ui/tooltip"

import { AssistantParts } from "./message-parts.tsx"

function render(data: NoticeData): string {
  const message: ChatMessage = {
    id: "m",
    role: "assistant",
    parts: [{ type: "data-notice", data }],
  }
  return renderToString(
    <TooltipProvider>
      <AssistantParts message={message} streaming={false} handlers={{ onAnswer: () => {} }} />
    </TooltipProvider>,
  )
}

test("a context cut says what stays, and if a transcript is saved", () => {
  const cut = { kind: "context_cut_no_summary", severity: "warn", keptMessages: 5 }
  const memory = render({ ...cut, transcriptSaved: false })
  expect(memory).toContain("last messages only (5)")
  expect(memory).toContain("the older messages are not saved")
  const saved = render({ ...cut, transcriptSaved: true, sessionId: "s" })
  expect(saved).toContain("keeps the full transcript in its session file")
})

test("a failed automatic compaction says that the history did not change", () => {
  const data = { kind: "compaction_failed", category: "incomplete_summary", type: "max_tokens" }
  expect(render(data)).toContain("The history did not change")
})

test("each other notice shows its kind", () => {
  expect(render({ kind: "max_tokens_capped" })).toContain("Notice: max_tokens_capped")
})
