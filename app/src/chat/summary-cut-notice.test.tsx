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

const cut = { kind: "summary_input_cut", severity: "warn" }

test("a summary with no place for all messages says how many are missing", () => {
  const html = render({ ...cut, omittedMessages: 7, missingChars: 1234, transcriptSaved: true })
  expect(html).toContain("no longer sees 7 older messages and 1234 characters from the middle of")
  expect(html).toContain("keeps the full transcript in its session file")
})

test("one message, and no session file", () => {
  const html = render({ ...cut, omittedMessages: 1, missingChars: 0, transcriptSaved: false })
  expect(html).toContain("no longer sees 1 older message.")
  expect(html).toContain("the older messages are not saved")
})
