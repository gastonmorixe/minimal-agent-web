/**
 * The `prompt.inject` listener of the web backend (spec 60, D3).
 *
 * The sub-agents supervisor emits `prompt.inject` with the id of the lead
 * session when a worker posts a blocker. The web server hosts many sessions
 * on one plugin loader, so the listener starts a turn only in the session
 * that the payload names. A busy session keeps one pending wake and runs it
 * after its turn ends.
 *
 * The stub provider calls a slow plugin tool first, so a turn stays busy for
 * a short time, then answers with text.
 *
 * @module backend/runtime-backend.inject.test
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { SessionEntry } from "@minimal-agent/core"
import { type BootedHost, bootHost } from "@minimal-agent/core/host-kit/host-boot"

import { RuntimeBackend } from "./runtime-backend.ts"
import {
  type StubProviderHome,
  stubBootOptions,
  writeStubProviderHome,
} from "./stub-provider.fixture.ts"

const savedHome = process.env.MINIMAL_AGENT_HOME
const SLOW = "SlowProbe"
const SLOW_MS = 400

let stub: StubProviderHome
let host: BootedHost
let backend: RuntimeBackend

/** A plugin tool that waits {@link SLOW_MS}, so a turn stays busy. */
function writeSlowPlugin(home: string): void {
  const dir = join(home, "plugins", "slow-probe")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      id: "slow-probe",
      name: "slow-probe",
      version: "0.1.0",
      description: "test probe",
      headless: {
        tools: [
          {
            id: "slow",
            trigger: {
              type: "tool",
              tool: {
                name: SLOW,
                description: "slow",
                input_schema: { type: "object", properties: {} },
                explicitName: true,
              },
            },
            handler: { type: "module", path: "./h.ts", export: "default" },
            interactive: false,
          },
        ],
      },
    }),
  )
  writeFileSync(
    join(dir, "h.ts"),
    `export default async function handler() {
  await new Promise((r) => setTimeout(r, ${SLOW_MS}))
  return { kind: "tool_result", content: "ok" }
}
`,
  )
}

beforeAll(async () => {
  stub = writeStubProviderHome("injw", { toolName: SLOW })
  writeSlowPlugin(stub.home)
  host = await bootHost(stubBootOptions(stub))
  backend = new RuntimeBackend({ host, retryCeilingMs: 5 })
})

afterAll(() => {
  backend.close()
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(stub.root, { recursive: true, force: true })
})

/** Every log entry of a session right now. */
function entries(id: string): SessionEntry[] {
  const out: SessionEntry[] = []
  backend.subscribe(id, (entry) => out.push(entry), { fromSeq: 0 })()
  return out
}

/** The `user_message` texts and the `run_finished` count of a session. */
function runs(id: string): { inputs: string[]; finished: number } {
  const inputs: string[] = []
  let finished = 0
  for (const entry of entries(id)) {
    if (entry.ch !== "event") continue
    if (entry.data.type === "run_finished") finished++
    if (entry.data.type === "user_message") inputs.push(entry.data.text)
  }
  return { inputs, finished }
}

/** Wait until `check` is true, or fail after `ms`. */
async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout")
    await Bun.sleep(20)
  }
}

/** Wait until the session is idle and its core run is done. */
async function settled(id: string): Promise<void> {
  await until(() => {
    const r = runs(id)
    return r.finished > 0 && r.finished === r.inputs.length
  })
  await Bun.sleep(SLOW_MS + 300)
}

function emit(payload: unknown): void {
  host.loader.bus().emit("prompt.inject", payload)
}

describe("web backend: prompt.inject wakes the named session", () => {
  test("an idle session starts one turn with the text", async () => {
    const s = await backend.createSession({ model: stub.modelId, providerId: "injw" })
    emit({ sessionId: s.id, text: "WAKE-1", source: "subagents:blocker" })
    await until(() => runs(s.id).finished === 1)
    expect(runs(s.id).inputs).toEqual(["WAKE-1"])
    await settled(s.id)
    expect(runs(s.id)).toEqual({ inputs: ["WAKE-1"], finished: 1 })
  })

  test("a busy session runs one turn with the latest text after its turn ends", async () => {
    const s = await backend.createSession({ model: stub.modelId, providerId: "injw" })
    const handle = await backend.startTurn(s.id, { text: "user turn" })
    emit({ sessionId: s.id, text: "WAKE-A", source: "subagent:A3" })
    emit({ sessionId: s.id, text: "WAKE-B", source: "subagents:mailbox" })
    for await (const _ of handle.events) {
      // Read the user turn to its end.
    }
    await until(() => runs(s.id).finished === 2)
    await settled(s.id)
    expect(runs(s.id)).toEqual({ inputs: ["user turn", "WAKE-B"], finished: 2 })
  })

  test("an unknown id, no id, blank text, or a non sub-agent source starts no turn", async () => {
    const s = await backend.createSession({ model: stub.modelId, providerId: "injw" })
    emit({ sessionId: "no-such-session", text: "WAKE-X", source: "subagents:mailbox" })
    emit({ text: "WAKE-Y" })
    emit({ sessionId: s.id, text: "   ", source: "subagents:mailbox" })
    // Not a sub-agent wake: a peer message or a timer starts no web turn.
    emit({ sessionId: s.id, text: "PEER-1", source: "intercom" })
    emit({ sessionId: s.id, text: "PEER-2" })
    emit(undefined)
    await Bun.sleep(300)
    expect(runs(s.id)).toEqual({ inputs: [], finished: 0 })
  })

  test("close removes the listener", async () => {
    const before = host.loader.bus().listenerCount("prompt.inject")
    const own = new RuntimeBackend({ host, retryCeilingMs: 5 })
    expect(host.loader.bus().listenerCount("prompt.inject")).toBe(before + 1)
    const s = await own.createSession({ model: stub.modelId, providerId: "injw" })
    own.close()
    expect(host.loader.bus().listenerCount("prompt.inject")).toBe(before)
    expect(() =>
      emit({ sessionId: s.id, text: "WAKE-Z", source: "subagents:mailbox" }),
    ).not.toThrow()
    await Bun.sleep(300)
    let count = 0
    try {
      own.subscribe(s.id, () => count++, { fromSeq: 0 })()
    } catch {
      // A closed backend may refuse a subscribe: then there is no run either.
    }
    expect(count).toBe(0)
  })
})
