/**
 * The chat and the background job parts (background promotion design 11.1,
 * phase 1b): a `data-background` part and a `data-job` part decode and render
 * with no error. Phase 1b adds no UI for them. The `Backgrounded` label and
 * the job line are phase 6, so today they render as nothing.
 */

import { describe, expect, test } from "bun:test"

import { renderToString } from "react-dom/server"
import type { ChatMessage, HistoryMessage } from "@/api/types.ts"
import { TooltipProvider } from "@/components/ui/tooltip"

import { decodeHistory } from "./history.ts"
import { AssistantParts } from "./message-parts.tsx"

const handlers = { onAnswer: () => {} }

function render(message: ChatMessage): string {
  return renderToString(
    <TooltipProvider>
      <AssistantParts message={message} streaming={false} handlers={handlers} />
    </TooltipProvider>,
  )
}

const BACKGROUND = { toolCallId: "c1", tool: "Bash", jobId: "j7", trigger: "user" } as const
const JOB = {
  jobId: "j7",
  callId: "c1",
  tool: "Bash",
  title: "npm test",
  status: "done",
  exitCode: 0,
  durationMs: 4200,
  text: "<job-result id=j7>ok</job-result>",
  fitted: false,
}

const MESSAGE: ChatMessage = {
  id: "m",
  role: "assistant",
  parts: [
    { type: "data-job", id: "job:j7", data: JOB },
    { type: "text", text: "It passed.", state: "done" },
    { type: "data-background", id: "c1", data: BACKGROUND },
  ],
}

describe("job parts in the chat", () => {
  test("an assistant message with them renders its text and nothing else for them", () => {
    const html = render(MESSAGE)
    expect(html).toContain("It passed.")
    expect(html).not.toContain("j7")
    expect(html).not.toContain("job-result")
  })

  test("a promoted tool part keeps its normal line, and the background part adds none", () => {
    const html = render({
      id: "m",
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "Bash",
          toolCallId: "c1",
          state: "output-available",
          input: { command: "npm test" },
          output: { isError: false, summary: "Moved to the background as job j7." },
        },
        { type: "data-background", id: "c1", data: BACKGROUND },
      ],
    })
    expect(html.match(/data-testid="tool"/gu)).toHaveLength(1)
    expect(html).toContain("Ran")
    expect(html).not.toContain("Failed to run")
  })
})

describe("decodeHistory with job parts", () => {
  test("decodes the chunks of a delivery run, in order, with no error", async () => {
    const history: HistoryMessage[] = [
      {
        id: "msg-9",
        role: "assistant",
        running: false,
        chunks: [
          { type: "start", messageId: "msg-9" },
          { type: "data-job", id: "job:j7", data: JOB },
          { type: "start-step" },
          { type: "text-start", id: "1:text" },
          { type: "text-delta", id: "1:text", delta: "It passed." },
          { type: "text-end", id: "1:text" },
          { type: "finish-step" },
          { type: "finish" },
        ],
      },
    ]
    const [decoded] = await decodeHistory(history)
    expect(decoded?.errors).toEqual([])
    expect(decoded?.running).toBe(false)
    expect(decoded?.message.parts.map((part) => part.type)).toEqual([
      "data-job",
      "step-start",
      "text",
    ])
    expect(decoded?.message.parts[0]).toEqual({ type: "data-job", id: "job:j7", data: JOB })
  })

  test("decodes a promote run: the tool part, then data-background with the call id", async () => {
    const history: HistoryMessage[] = [
      {
        id: "msg-1",
        role: "assistant",
        running: false,
        chunks: [
          { type: "start", messageId: "msg-1" },
          { type: "start-step" },
          {
            type: "tool-input-available",
            toolCallId: "c1",
            toolName: "Bash",
            input: { command: "npm test" },
            dynamic: true,
          },
          { type: "data-background", id: "c1", data: BACKGROUND },
          {
            type: "tool-output-available",
            toolCallId: "c1",
            output: { isError: false, summary: "Moved to the background as job j7." },
            dynamic: true,
          },
          { type: "finish-step" },
          { type: "finish" },
        ],
      },
    ]
    const [decoded] = await decodeHistory(history)
    expect(decoded?.errors).toEqual([])
    expect(decoded?.message.parts).toMatchObject([
      { type: "step-start" },
      { type: "dynamic-tool", toolCallId: "c1", state: "output-available" },
      { type: "data-background", id: "c1", data: { jobId: "j7", trigger: "user" } },
    ])
  })
})
