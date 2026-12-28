/**
 * `RuntimeBackend.abort` while a tool runs aborts the turn signal that core
 * gives to the provider (`RunContext.turnSignal`). The HTTP abort route calls
 * the same method.
 *
 * @module backend/runtime-backend.turn-signal.test
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, expect, test } from "bun:test"

import { resolveProvider } from "@minimal-agent/core/host/model-registry"
import { type BootedHost, bootHost } from "@minimal-agent/core/host-kit/host-boot"

import { RuntimeBackend } from "./runtime-backend.ts"
import {
  type StubProviderHome,
  stubBootOptions,
  writeStubProviderHome,
} from "./stub-provider.fixture.ts"

const savedHome = process.env.MINIMAL_AGENT_HOME
let stub: StubProviderHome
let host: BootedHost
let backend: RuntimeBackend

/** A plugin tool that writes `started`, then waits until `release` is there. */
function writeWaitPlugin(root: string, home: string): void {
  const dir = join(home, "plugins", "wait-probe")
  mkdirSync(dir, { recursive: true })
  const tool = {
    name: "WaitProbe",
    description: "waits",
    input_schema: { type: "object", properties: {} },
    explicitName: true,
  }
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      id: "wait-probe",
      name: "wait-probe",
      version: "0.1.0",
      description: "test probe",
      headless: {
        tools: [
          {
            id: "wait",
            trigger: { type: "tool", tool },
            handler: { type: "module", path: "./h.ts", export: "default" },
            interactive: false,
          },
        ],
      },
    }),
  )
  writeFileSync(
    join(dir, "h.ts"),
    `import { existsSync, writeFileSync } from "node:fs"
export default async function handler() {
  writeFileSync(${JSON.stringify(join(root, "started"))}, "")
  while (!existsSync(${JSON.stringify(join(root, "release"))})) await Bun.sleep(5)
  return { kind: "tool_result", content: "ok" }
}
`,
  )
}

beforeAll(async () => {
  stub = writeStubProviderHome("tsig", { toolName: "WaitProbe" })
  writeWaitPlugin(stub.root, stub.home)
  host = await bootHost(stubBootOptions(stub))
  backend = new RuntimeBackend({ host, retryCeilingMs: 5 })
})

afterAll(() => {
  backend.close()
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(stub.root, { recursive: true, force: true })
})

test("an abort while a tool runs aborts the turn signal, not the attempt signal", async () => {
  const signals: { turn: AbortSignal | undefined; attempt: AbortSignal | undefined }[] = []
  const adapter = resolveProvider(stub.providerId)
  const run = adapter.run.bind(adapter)
  adapter.run = (req, model, ctx) => {
    signals.push({ turn: ctx.turnSignal, attempt: req.signal })
    return run(req, model, ctx)
  }
  const read = () => signals.map((s) => [s.turn?.aborted, s.attempt?.aborted])

  const session = await backend.createSession({ model: stub.modelId, providerId: stub.providerId })
  const handle = await backend.startTurn(session.id, { text: "go" })
  while (!existsSync(join(stub.root, "started"))) await Bun.sleep(5)
  const running = read()
  expect(backend.abort(session.id, "stop")).toBe(true)
  const after = read()
  writeFileSync(join(stub.root, "release"), "")
  for await (const _ of handle.events) {
    // wait for the end
  }
  expect(running).toEqual([[false, false]])
  expect(after).toEqual([[true, false]])
  expect(signals).toHaveLength(1)
})
