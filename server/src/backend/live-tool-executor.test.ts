/**
 * The tool executor of a session gets the model AND the provider of the live
 * target. Two providers can register one model id with different image limits.
 */

import { describe, expect, test } from "bun:test"

import { FileTrackingStore } from "@minimal-agent/core/host-kit/file-tracking-store"
import type { ToolExecutor } from "@minimal-agent/core/sdk/ports"

import { LiveToolExecutor } from "./live-tool-executor.ts"

type Host = ConstructorParameters<typeof LiveToolExecutor>[0]

describe("LiveToolExecutor", () => {
  test("one executor for each provider and model, and each call goes to the live one", async () => {
    const made: string[] = []
    const ran: string[] = []
    const store = new FileTrackingStore({ sid: "live" })
    const host: Host = {
      toolExecutorFor: (modelId, options) => {
        const name = `${options?.providerId}/${modelId}`
        made.push(name)
        // Each executor of the session gets the one Read record of the session.
        expect(options?.fileTrackingStore).toBe(store)
        const execute: ToolExecutor["execute"] = () => {
          ran.push(name)
          return Promise.resolve({ content: "", isError: false })
        }
        return { execute }
      },
    }
    const tools = new LiveToolExecutor(host, { model: "same", providerId: "a" }, store)
    const run = () => tools.execute({ type: "tool_use", id: "t", name: "Shot", input: {} })
    expect(made).toEqual(["a/same"])
    await run()
    tools.target = { model: "same", providerId: "b" }
    await run()
    tools.target = { model: "same", providerId: "a" }
    await run()
    expect(ran).toEqual(["a/same", "b/same", "a/same"])
    expect(made).toEqual(["a/same", "b/same"])
  })
})
