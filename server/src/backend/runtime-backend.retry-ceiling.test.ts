/**
 * The retry backoff ceiling of {@link RuntimeBackend} in its two modes.
 *
 * The low ceiling (300 ms) keeps the scripted "retry" demo interactive. A real
 * session must not have it: a 429 with no `Retry-After` would then send again
 * after a random 0 to 300 ms, without end. So provider mode gives core no
 * ceiling, and core uses its own default.
 *
 * The tests read the options that the backend gives to core's `openSession`.
 * The last block runs turns with a fixed random: one on a fake clock, and one
 * that is stopped during its wait. No network call, no long wait.
 *
 * @module backend/runtime-backend.retry-ceiling.test
 */

import { rmSync } from "node:fs"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { OpenSessionOptions } from "@minimal-agent/core"
import { type BootedHost, bootHost } from "@minimal-agent/core/host-kit/host-boot"

import { RuntimeBackend, type RuntimeBackendOptions } from "./runtime-backend.ts"
import {
  type StubProviderHome,
  stubBootOptions,
  writeStubProviderHome,
} from "./stub-provider.fixture.ts"
import type { ScriptedTransport } from "./transport/scripted-transport.ts"

const savedHome = process.env.MINIMAL_AGENT_HOME
let stub: StubProviderHome
let host: BootedHost

beforeAll(async () => {
  stub = writeStubProviderHome("ceilstub")
  host = await bootHost(stubBootOptions(stub))
})

afterAll(() => {
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(stub.root, { recursive: true, force: true })
})

/**
 * Record the options of each `openSession` call of `backend`. `change` can
 * replace the options before core gets them.
 */
function spyOpen(
  backend: RuntimeBackend,
  change: (options: OpenSessionOptions) => OpenSessionOptions = (options) => options,
): OpenSessionOptions[] {
  const opened: OpenSessionOptions[] = []
  const runtime: unknown = Reflect.get(backend, "runtime")
  if (typeof runtime !== "object" || runtime === null) throw new Error("no backend runtime")
  const original: unknown = Reflect.get(runtime, "openSession")
  if (typeof original !== "function") throw new Error("no openSession")
  Reflect.set(runtime, "openSession", (options: OpenSessionOptions) => {
    opened.push(options)
    return Reflect.apply(original, runtime, [change(options)])
  })
  return opened
}

/** The ceiling that a new session of a backend with `options` gives to core. */
async function ceilingOf(options: RuntimeBackendOptions): Promise<number | undefined> {
  const backend = new RuntimeBackend(options)
  try {
    const opened = spyOpen(backend)
    await backend.createSession(options.host === undefined ? {} : { model: stub.modelId })
    expect(opened).toHaveLength(1)
    return opened[0]?.retry?.ceilingMs
  } finally {
    backend.close()
  }
}

describe("RuntimeBackend retry ceiling", () => {
  test("provider mode with no setting gives core no ceiling", async () => {
    expect(await ceilingOf({ host })).toBeUndefined()
  })

  test("scripted mode with no setting has 300 ms", async () => {
    expect(await ceilingOf({})).toBe(300)
  })

  test("an explicit value wins in both modes", async () => {
    expect(await ceilingOf({ host, retryCeilingMs: 1234 })).toBe(1234)
    expect(await ceilingOf({ retryCeilingMs: 1234 })).toBe(1234)
  })
})

describe("a 429 with no Retry-After in provider mode", () => {
  test("is not sent again in the first second", async () => {
    // The fake clock moves only when core sleeps on it.
    let now = 1_000_000
    const sentAt: number[] = []
    const sendFn: ScriptedTransport = async function* () {
      sentAt.push(now)
      if (sentAt.length === 1) {
        throw Object.assign(new Error("429"), {
          errorClass: "transient",
          streamErrorType: "rate_limit_error",
        })
      }
      yield "ok"
      return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
    }
    const backend = new RuntimeBackend({ host })
    try {
      spyOpen(backend, (options) => ({
        ...options,
        sendFn,
        retry: {
          ...options.retry,
          random: () => 0.5,
          clock: {
            now: () => now,
            sleep: (ms) => {
              now += ms
              return Promise.resolve()
            },
          },
        },
      }))
      const { id } = await backend.createSession({ model: stub.modelId })
      const types: string[] = []
      for await (const event of (await backend.startTurn(id, { text: "go" })).events) {
        types.push(event.type)
      }
      expect(types.at(-1)).toBe("run_finished")
      expect(sentAt).toHaveLength(2)
      expect((sentAt[1] ?? 0) - (sentAt[0] ?? 0)).toBeGreaterThan(1_000)
    } finally {
      backend.close()
    }
  })

  test("a stop ends the wait at once and sends no new request", async () => {
    let sent = 0
    // oxlint-disable-next-line require-yield -- each attempt fails before any text.
    const sendFn: ScriptedTransport = async function* () {
      sent++
      throw Object.assign(new Error("429"), {
        errorClass: "transient",
        streamErrorType: "rate_limit_error",
      })
    }
    const backend = new RuntimeBackend({ host })
    try {
      // The real clock, so the stop must end a real timer of 15 s.
      spyOpen(backend, (options) => ({
        ...options,
        sendFn,
        retry: { ...options.retry, random: () => 0.5 },
      }))
      const { id } = await backend.createSession({ model: stub.modelId })
      const waits: number[] = []
      const outcomes: string[] = []
      let stoppedAt = 0
      for await (const event of (await backend.startTurn(id, { text: "go" })).events) {
        if (event.type === "status" && event.phase === "retrying") {
          waits.push(event.nextDelayMs ?? 0)
          // Let the core start its timer, then stop.
          await Bun.sleep(20)
          stoppedAt = Date.now()
          expect(backend.abort(id)).toBe(true)
        }
        if (event.type === "run_finished") outcomes.push(event.outcome)
      }
      expect(Date.now() - stoppedAt).toBeLessThan(1_000)
      expect(waits).toEqual([15_000])
      expect(outcomes).toEqual(["aborted"])
      await Bun.sleep(20)
      expect(sent).toBe(1)
      expect((await backend.getSession(id))?.status).toBe("idle")
    } finally {
      backend.close()
    }
  }, 5_000)
})
