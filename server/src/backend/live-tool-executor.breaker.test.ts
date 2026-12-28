/**
 * The limits on repeated failed tool calls, through the real session wiring:
 * `providerParts` (with the real `LiveToolExecutor`), the real `AgentCore`,
 * and the real tool adapter of core. The transport is a fake that counts the
 * requests. No network call.
 */

import { rmSync } from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { createRuntime, type SessionOptions } from "@minimal-agent/core"
import { ToolFeedbackTracker } from "@minimal-agent/core/host-kit/feedback-tracker"
import { type BootedHost, bootHost } from "@minimal-agent/core/host-kit/host-boot"
import { ToolExecutorAdapter } from "@minimal-agent/core/host-kit/tool-executor-adapter"
import type { ToolExecutor } from "@minimal-agent/core/sdk/ports"

import type { LiveToolExecutor } from "./live-tool-executor.ts"
import { providerParts } from "./runtime-backend.ts"
import {
  type StubProviderHome,
  stubBootOptions,
  writeStubProviderHome,
} from "./stub-provider.fixture.ts"

const savedHome = process.env.MINIMAL_AGENT_HOME
/** The fake model stops by itself after this many requests, so a missing limit ends the test too. */
const CEILING = 20
let stub: StubProviderHome
let host: BootedHost

beforeAll(async () => {
  stub = writeStubProviderHome("lvbreak")
  host = await bootHost(stubBootOptions(stub))
})

afterAll(() => {
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(stub.root, { recursive: true, force: true })
})

/** One tool call of the fake model. `fault`: its arguments were not a JSON object. */
interface Call {
  name?: string
  input?: Record<string, unknown>
  fault?: boolean
}

const BAD: Call = { input: { id: "bad" } }
const GOOD: Call = { input: { id: "good" } }

/** The call or calls of request `n` (from 1), or `null` for a final text. */
type Script = (n: number, tools: LiveToolExecutor) => Call | readonly Call[] | null

/** The plugin tool `Probe` fails for an `id` that starts with "bad". It records each run. */
function probeAdapter(ran: unknown[], model: string): ToolExecutorAdapter {
  const loader: BootedHost["loader"] = Object.create(host.loader)
  loader.hasTool = (name) => name === "Probe"
  loader.dispatch = (trigger) => {
    const input = "input" in trigger ? trigger.input : undefined
    ran.push(input)
    const bad = JSON.stringify(input).includes('"bad')
    return Promise.resolve({
      kind: "tool_result",
      content: bad ? "no such id" : "ok",
      is_error: bad,
    })
  }
  return new ToolExecutorAdapter({
    loader,
    modeManager: null,
    blobStore: null,
    blobSkipTools: new Set(),
    feedbackTracker: new ToolFeedbackTracker(),
    model,
  })
}

/** A host with the `Probe` tool. `wrap` can replace the adapter of a model. */
function probeHost(
  ran: unknown[],
  wrap: (adapter: ToolExecutorAdapter, model: string) => ToolExecutor = (adapter) => adapter,
): BootedHost {
  return { ...host, toolExecutorFor: (model) => wrap(probeAdapter(ran, model), model) }
}

/**
 * Open one session of `on`. `turn` runs one turn with a script. Pass one
 * `runtime` to more sessions to share it, as `RuntimeBackend` does.
 */
async function open(on: BootedHost, runtime = createRuntime()) {
  const { open: options, tools } = await providerParts(on, stub.modelId)
  if (tools === undefined) throw new Error("no tools")
  let script: Script = () => null
  let requests = 0
  const sendFn: NonNullable<SessionOptions["sendFn"]> = async function* () {
    requests++
    const reply = requests > CEILING ? null : script(requests, tools)
    if (reply === null) {
      yield "done"
      return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    }
    const calls = [reply].flat()
    const ids = calls.map(() => crypto.randomUUID())
    const faults = ids.filter((_, i) => calls[i]?.fault)
    return {
      blocks: calls.map(({ name = "Probe", input = {} }, i) => ({
        type: "tool_use" as const,
        id: ids[i] ?? "",
        name,
        input,
      })),
      text: "",
      stopReason: "tool_use",
      ...(faults.length > 0
        ? { toolInputFaults: faults.map((id) => ({ id, got: "invalid JSON" as const })) }
        : {}),
    }
  }
  const session = runtime.openSession({
    id: crypto.randomUUID(),
    ...options,
    pluginScope: { version: "test" },
    sendFn,
  })
  const turn = async (next: Script) => {
    script = next
    requests = 0
    const run = session.run("go")
    const codes: unknown[] = []
    for await (const entry of run) {
      if (entry.ch === "event" && entry.data.type === "error") codes.push(entry.data.code)
    }
    return { requests, outcome: (await run.result).outcome, codes }
  }
  return { turn, tools, close: () => runtime.close() }
}

const STOPPED = { outcome: "failed" as const, codes: ["repeated_tool_error"] }
const COMPLETED = { outcome: "completed" as const, codes: [] }

/** Play `calls` in order, then the final text. */
const play =
  (...calls: Call[]): Script =>
  (n) =>
    calls[n - 1] ?? null

describe("LiveToolExecutor keeps the limits of the core tool adapter", () => {
  test("four equal failures stop the turn: no fifth request", async () => {
    const ran: unknown[] = []
    const s = await open(probeHost(ran))
    expect(await s.turn(() => BAD)).toEqual({ requests: 4, ...STOPPED })
    expect(ran).toHaveLength(4)
    s.close()
  })

  test("the executor of a real boot stops too", async () => {
    const s = await open(host)
    const missing = { name: "Read", input: { file_path: join(stub.root, "no-such-file") } }
    expect(await s.turn(() => missing)).toEqual({ requests: 4, ...STOPPED })
    s.close()
  })

  test("equal failures with a success after each one stop at 8 failures", async () => {
    const s = await open(probeHost([]))
    expect(await s.turn((n) => (n % 2 === 1 ? BAD : GOOD))).toEqual({ requests: 15, ...STOPPED })
    s.close()
  })

  for (const [name, bad] of [
    ["broken", { fault: true }],
    ["failed", BAD],
  ] as const) {
    test(`a ${name} call and a good call in each reply stop at 8 failures, in both orders`, async () => {
      for (const reply of [
        [bad, GOOD],
        [GOOD, bad],
      ]) {
        const s = await open(probeHost([]))
        expect(await s.turn(() => reply)).toEqual({ requests: 8, ...STOPPED })
        // The next prompt starts with no counts.
        expect(await s.turn((n) => (n < 8 ? reply : null))).toEqual({ requests: 8, ...COMPLETED })
        s.close()
      }
    })
  }

  test("a call with broken arguments runs no tool, and the fourth one stops the turn", async () => {
    const ran: unknown[] = []
    const s = await open(probeHost(ran))
    expect(await s.turn(() => ({ fault: true }))).toEqual({ requests: 4, ...STOPPED })
    expect(ran).toEqual([])
    s.close()
  })

  test("different calls do not stop the turn", async () => {
    const s = await open(probeHost([]))
    const calls = [1, 2, 3, 4, 5, 6].map((n) => ({ input: { id: `bad${n}` } }))
    expect(await s.turn(play(...calls))).toEqual({ requests: 7, ...COMPLETED })
    s.close()
  })

  test("a success between the failures does not stop the turn", async () => {
    const s = await open(probeHost([]))
    const calls = play(BAD, BAD, BAD, GOOD, BAD, BAD, BAD)
    expect(await s.turn(calls)).toEqual({ requests: 8, ...COMPLETED })
    s.close()
  })

  test("an adapter with no breaker works, and never gets a call with broken arguments", async () => {
    const got: string[] = []
    const execute: ToolExecutor["execute"] = (use) => {
      got.push(use.id)
      return Promise.resolve({ content: "no", isError: true })
    }
    const s = await open(probeHost([], () => ({ execute })))
    expect(await s.turn(play(BAD, BAD, BAD, BAD, BAD))).toEqual({ requests: 6, ...COMPLETED })
    expect(got).toHaveLength(5)
    expect(await s.turn(play({ fault: true }))).toEqual({ requests: 2, ...COMPLETED })
    expect(got).toHaveLength(5)
    s.close()
  })
})

describe("the breaker and a change of the target", () => {
  const A = { model: "model-a" }
  const B = { model: "model-b" }

  test("the new adapter counts from zero, and has a limit too", async () => {
    const s = await open(probeHost([]))
    s.tools.target = A
    const result = await s.turn((n, tools) => {
      if (n === 4) tools.target = B
      return BAD
    })
    // 3 failures on A, then 4 on B.
    expect(result).toEqual({ requests: 7, ...STOPPED })
    s.close()
  })

  test("a target that changes on each request does not remove the limit", async () => {
    const s = await open(probeHost([]))
    const result = await s.turn((n, tools) => {
      tools.target = n % 2 === 1 ? A : B
      return BAD
    })
    // The fourth failure on A is request 7.
    expect(result).toEqual({ requests: 7, ...STOPPED })
    s.close()
  })

  test("a change after the fourth failure, before the core reads the trip, still stops", async () => {
    let failures = 0
    let live: LiveToolExecutor | undefined
    const s = await open(
      probeHost([], (adapter, model) => ({
        refusesFaultyInput: true,
        repeatBreaker: adapter.repeatBreaker,
        execute: async (...args: Parameters<ToolExecutor["execute"]>) => {
          const result = await adapter.execute(...args)
          if (model === A.model && ++failures === 4 && live) live.target = B
          return result
        },
      })),
    )
    live = s.tools
    s.tools.target = A
    expect(await s.turn(() => BAD)).toEqual({ requests: 4, ...STOPPED })
    s.close()
  })

  test("failures of an earlier turn on an adapter that is live again do not count", async () => {
    const s = await open(probeHost([]))
    s.tools.target = A
    expect(await s.turn(play(BAD, BAD, BAD))).toEqual({ requests: 4, ...COMPLETED })
    s.tools.target = B
    const result = await s.turn((n, tools) => {
      tools.target = A
      return n <= 3 ? BAD : null
    })
    expect(result).toEqual({ requests: 4, ...COMPLETED })
    s.close()
  })
})

describe("two sessions of one host in one runtime", () => {
  test("do not share the count of equal failures in a row", async () => {
    const runtime = createRuntime()
    const one = await open(host, runtime)
    const two = await open(host, runtime)
    const missing = { name: "Read", input: { file_path: join(stub.root, "no-such-file") } }
    const thrice = play(missing, missing, missing)
    // The turns overlap: together 6 equal failures.
    const [first, second] = await Promise.all([one.turn(thrice), two.turn(thrice)])
    expect(first).toEqual({ requests: 4, ...COMPLETED })
    expect(second).toEqual({ requests: 4, ...COMPLETED })
    // A stop of one session leaves the other one free.
    expect(await one.turn(() => missing)).toEqual({ requests: 4, ...STOPPED })
    expect(await two.turn(thrice)).toEqual({ requests: 4, ...COMPLETED })
    runtime.close()
  })

  test("do not share the run limit", async () => {
    const runtime = createRuntime()
    const on = probeHost([])
    const one = await open(on, runtime)
    const two = await open(on, runtime)
    const seven: Script = (n) => (n < 8 ? [BAD, GOOD] : null)
    // The turns overlap: 8 failures in one session, 7 in the other one.
    const [first, second] = await Promise.all([one.turn(() => [BAD, GOOD]), two.turn(seven)])
    expect(first).toEqual({ requests: 8, ...STOPPED })
    expect(second).toEqual({ requests: 8, ...COMPLETED })
    expect(await one.turn(seven)).toEqual({ requests: 8, ...COMPLETED })
    runtime.close()
  })
})
