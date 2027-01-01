/**
 * The Read record of a web session: `Edit` and `Write` refuse a file that THIS
 * session did not read, or that changed after its Read, as in the CLI.
 *
 * Each test runs real turns: the real `RuntimeBackend`, session core, host
 * tool executor and tools, on temp files. Only the model is a fake: a `sendFn`
 * that asks for the tool calls of the test. No network call. The text stub
 * plugin gives each refusal its kind as the text, for example
 * `stub tool_text.Write.not_read`.
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import type { OpenSessionOptions, Session, SessionEntry } from "@minimal-agent/core"
import type { FileTrackingStore } from "@minimal-agent/core/host-kit/file-tracking-store"
import { type BootedHost, bootHost } from "@minimal-agent/core/host-kit/host-boot"

import { RuntimeBackend, type RuntimeBackendOptions } from "./runtime-backend.ts"
import {
  type StubProviderHome,
  stubBootOptions,
  writeStubProviderHome,
  writeTextStubPlugin,
} from "./stub-provider.fixture.ts"

const savedHome = process.env.MINIMAL_AGENT_HOME
let stub: StubProviderHome
let host: BootedHost

/** A second provider with the same model ids as the stub provider. */
const TWIN = "readrec-twin"

/** Copy the stub provider plugin and give the copy the id {@link TWIN}. */
function writeTwinProvider(): void {
  const plugins = join(stub.home, "plugins")
  const twin = join(plugins, `llm-${TWIN}`)
  cpSync(join(plugins, `llm-${stub.providerId}`), twin, { recursive: true })
  for (const name of ["provider.json", "index.ts"]) {
    const text = readFileSync(join(twin, name), "utf8")
    writeFileSync(join(twin, name), text.replaceAll(`"${stub.providerId}"`, `"${TWIN}"`))
  }
}

beforeAll(async () => {
  stub = writeStubProviderHome("readrec", { targetModels: true })
  writeTwinProvider()
  writeTextStubPlugin(stub.home)
  host = await bootHost(stubBootOptions(stub))
})

afterAll(() => {
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(stub.root, { recursive: true, force: true })
})

/** One finished tool call: `"ok"`, or the text of its error. */
type Outcome = string

/** One tool call that the model asks for. */
interface Call {
  name: string
  input: Record<string, unknown>
  /** Runs in the turn, just before the model asks for this call. */
  before?: () => Promise<unknown>
}

/** A backend whose model asks for the tool calls that a test gives. */
function scriptedBackend(options: RuntimeBackendOptions = {}) {
  const backend = new RuntimeBackend({ host, retryCeilingMs: 5, ...options })
  /** The calls that the model of each session still asks for. */
  const pending = new Map<string, Call[]>()
  const sendFnOf = (id: string): NonNullable<OpenSessionOptions["sendFn"]> =>
    async function* () {
      const call = pending.get(id)?.shift()
      if (call !== undefined) {
        const { name, input, before } = call
        await before?.()
        return {
          blocks: [{ type: "tool_use", id: crypto.randomUUID(), name, input }],
          text: "",
          stopReason: "tool_use",
        }
      }
      yield "done"
      return { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
    }
  const runtime: unknown = Reflect.get(backend, "runtime")
  if (typeof runtime !== "object" || runtime === null) throw new Error("no backend runtime")
  const original: unknown = Reflect.get(runtime, "openSession")
  if (typeof original !== "function") throw new Error("no openSession")
  Reflect.set(runtime, "openSession", (open: OpenSessionOptions) =>
    Reflect.apply(original, runtime, [{ ...open, sendFn: sendFnOf(open.id ?? "") }]),
  )

  /** Run one turn of session `id` with these tool calls, one after the other. */
  const turn = async (id: string, calls: Call[]): Promise<Outcome[]> => {
    pending.set(id, [...calls])
    const outcomes: Outcome[] = []
    for await (const event of (await backend.startTurn(id, { text: "go" })).events) {
      if (event.type === "tool_result")
        outcomes.push(event.isError ? (event.outputSummary ?? "error") : "ok")
    }
    return outcomes
  }
  /** Run one turn of session `id` with one tool call. */
  const run = async (
    id: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<Outcome> => {
    const [outcome] = await turn(id, [{ name, input }])
    if (outcome === undefined) throw new Error(`no result of ${name}`)
    return outcome
  }
  return {
    backend,
    turn,
    open: async () => (await backend.createSession({ model: stub.modelId })).id,
    read: (id: string, file: string) => run(id, "Read", { file_path: file }),
    write: (id: string, file: string, content: string) =>
      run(id, "Write", { file_path: file, content }),
    edit: (id: string, file: string, from: string, to: string) =>
      run(id, "Edit", { file_path: file, old_string: from, new_string: to }),
  }
}

/** A new folder under the stub root with one file. */
function fixture(content = "one\n") {
  const dir = mkdtempSync(join(stub.root, "work-"))
  const file = join(dir, "a.txt")
  writeFileSync(file, content)
  return { dir, file, text: () => readFileSync(file, "utf8") }
}

/** The stub host, and the Read record of each executor that it makes. */
function watchedHost() {
  const stores: (FileTrackingStore | undefined)[] = []
  const watched: BootedHost = {
    ...host,
    toolExecutorFor: (modelId, options) => {
      stores.push(options?.fileTrackingStore)
      return host.toolExecutorFor(modelId, options)
    },
  }
  return { host: watched, stores }
}

/** The message of the error of `work`, or `"no error"`. */
const errorOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "no error",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  )

/** Each file and folder under `dir`, sorted. */
const tree = (dir: string) => readdirSync(dir, { recursive: true }).map(String).sort()

const NOT_READ = {
  Edit: "stub tool_text.Edit.not_read",
  Write: "stub tool_text.Write.not_read",
}
const STALE = { Edit: "stub tool_text.Edit.stale", Write: "stub tool_text.Write.stale" }

describe("a web session must read a file before it changes it", () => {
  // Do not skip this test or remove a case. It fails when the installed core does
  // not use the record: with a `persistDir`, that core gives no other error.
  test.each([
    ["no persistDir", false],
    ["a persistDir", true],
  ])(
    "%s: Write on an existing file with no Read is refused, and works after a Read",
    async (_name, persist) => {
      const { dir, file, text } = fixture()
      const web = scriptedBackend(persist ? { persistDir: join(dir, "web-sessions") } : {})
      try {
        const id = await web.open()
        expect(await web.write(id, file, "two\n")).toBe(NOT_READ.Write)
        expect(text()).toBe("one\n")
        expect(await web.read(id, file)).toBe("ok")
        expect(await web.write(id, file, "two\n")).toBe("ok")
        expect(text()).toBe("two\n")
        // The session knows its own write: a second one needs no new Read.
        expect(await web.write(id, file, "three\n")).toBe("ok")
        expect(text()).toBe("three\n")
      } finally {
        web.backend.close()
      }
    },
  )

  test("Edit with no Read is refused, and works after a Read", async () => {
    const web = scriptedBackend()
    try {
      const { file, text } = fixture()
      const id = await web.open()
      expect(await web.edit(id, file, "one", "two")).toBe(NOT_READ.Edit)
      expect(text()).toBe("one\n")
      expect(await web.read(id, file)).toBe("ok")
      expect(await web.edit(id, file, "one", "two")).toBe("ok")
      expect(text()).toBe("two\n")
    } finally {
      web.backend.close()
    }
  })

  test("Write of a new file needs no Read", async () => {
    const web = scriptedBackend()
    try {
      const file = join(fixture().dir, "new.txt")
      expect(await web.write(await web.open(), file, "new\n")).toBe("ok")
      expect(readFileSync(file, "utf8")).toBe("new\n")
    } finally {
      web.backend.close()
    }
  })

  test("a file that is deleted after its Read: Write works after a Read that fails", async () => {
    const web = scriptedBackend()
    try {
      const { file, text } = fixture()
      const id = await web.open()
      expect(await web.read(id, file)).toBe("ok")
      rmSync(file)
      expect(await web.write(id, file, "two\n")).toBe(STALE.Write)
      expect(existsSync(file)).toBe(false)
      expect(await web.read(id, file)).not.toBe("ok")
      expect(await web.write(id, file, "two\n")).toBe("ok")
      expect(text()).toBe("two\n")
    } finally {
      web.backend.close()
    }
  })

  test("the Read record stays after a provider change with the same model id", async () => {
    const watched = watchedHost()
    const web = scriptedBackend({ host: watched.host })
    try {
      const { file, text } = fixture()
      const unread = fixture()
      const model = stub.modelId
      const { id } = await web.backend.createSession({ model, providerId: stub.providerId })
      expect(await web.read(id, file)).toBe("ok")
      const after = await web.backend.setTarget(id, { providerId: TWIN, model })
      expect(after).toMatchObject({ providerId: TWIN, model })
      expect(await web.write(id, file, "two\n")).toBe("ok")
      expect(text()).toBe("two\n")
      expect(await web.write(id, unread.file, "x\n")).toBe(NOT_READ.Write)
      // Two executors, one for each provider, with one record.
      expect(watched.stores).toHaveLength(2)
      expect(watched.stores[0]).toBeDefined()
      expect(watched.stores[1]).toBe(watched.stores[0])
    } finally {
      web.backend.close()
    }
  })

  test("the Read record stays after a model change, there and back", async () => {
    const made: string[] = []
    const spyHost: BootedHost = {
      ...host,
      toolExecutorFor: (modelId, options) => {
        made.push(modelId)
        return host.toolExecutorFor(modelId, options)
      },
    }
    const web = scriptedBackend({ host: spyHost })
    try {
      const { file, text } = fixture()
      const unread = fixture()
      const id = await web.open()
      expect(await web.read(id, file)).toBe("ok")
      await web.backend.setTarget(id, { model: stub.plainModelId })
      expect(await web.write(id, file, "two\n")).toBe("ok")
      expect(text()).toBe("two\n")
      // The new model has its own executor, and the rule applies there too.
      expect(made).toEqual([stub.modelId, stub.plainModelId])
      expect(await web.write(id, unread.file, "x\n")).toBe(NOT_READ.Write)
      await web.backend.setTarget(id, { model: stub.modelId })
      expect(await web.edit(id, file, "two", "three")).toBe("ok")
      expect(text()).toBe("three\n")
    } finally {
      web.backend.close()
    }
  })
})

describe("the Read record in a turn", () => {
  test("a model change while the turn runs keeps the record", async () => {
    const watched = watchedHost()
    const web = scriptedBackend({ host: watched.host })
    try {
      const { file, text } = fixture()
      const unread = fixture()
      const id = await web.open()
      const statuses: (string | undefined)[] = []
      const change = async () => {
        statuses.push((await web.backend.getSession(id))?.status)
        await web.backend.setTarget(id, { model: stub.plainModelId })
      }
      const outcomes = await web.turn(id, [
        { name: "Read", input: { file_path: file } },
        { name: "Write", input: { file_path: file, content: "two\n" }, before: change },
        { name: "Write", input: { file_path: unread.file, content: "x\n" } },
      ])
      expect(outcomes).toEqual(["ok", "ok", NOT_READ.Write])
      expect(statuses).toEqual(["running"])
      expect(text()).toBe("two\n")
      expect(unread.text()).toBe("one\n")
      // The new model has its own executor, with the same record.
      expect(watched.stores).toHaveLength(2)
      expect(watched.stores[1]).toBe(watched.stores[0])
    } finally {
      web.backend.close()
    }
  })

  test("FilesStats reports the files of this session only", async () => {
    // The event log has only a summary of a result, so keep the full text here.
    const reports: string[] = []
    const recording: BootedHost = {
      ...host,
      toolExecutorFor: (modelId, options) => {
        const real = host.toolExecutorFor(modelId, options)
        return {
          execute: async (...args) => {
            const result = await real.execute(...args)
            if (args[0].name === "FilesStats") reports.push(JSON.stringify(result.content))
            return result
          },
        }
      },
    }
    const web = scriptedBackend({ host: recording })
    const stats: Call = { name: "FilesStats", input: {} }
    try {
      const { file } = fixture()
      const reader = await web.open()
      const other = await web.open()
      expect(await web.read(reader, file)).toBe("ok")
      expect(await web.turn(reader, [stats])).toEqual(["ok"])
      expect(await web.turn(other, [stats])).toEqual(["ok"])
      expect(reports).toHaveLength(2)
      expect(reports[0]).toContain(file)
      expect(reports[0]).toContain("present=1")
      expect(reports[1]).not.toContain(file)
      expect(reports[1]).toContain("present=0")
    } finally {
      web.backend.close()
    }
  })
})

describe("two sessions of one host", () => {
  test("the lock of a Write has the id of its web session", async () => {
    const lockIds = new Map<string, Set<unknown>>()
    const looking: BootedHost = {
      ...host,
      toolExecutorFor: (modelId, options) => {
        const store = options?.fileTrackingStore
        if (store !== undefined) {
          // The tool uses the record while it holds the lock, so look at the lock then.
          const track = store.trackObserved.bind(store)
          store.trackObserved = (path, observation) => {
            const lock = `${path}.locked`
            if (existsSync(lock)) {
              const holder: unknown = JSON.parse(readFileSync(lock, "utf8"))
              const ids = lockIds.get(store.sid) ?? new Set()
              lockIds.set(store.sid, ids.add(Reflect.get(Object(holder), "sessionId")))
            }
            return track(path, observation)
          }
        }
        return host.toolExecutorFor(modelId, options)
      },
    }
    const web = scriptedBackend({ host: looking })
    try {
      const { dir } = fixture()
      const one = await web.open()
      const two = await web.open()
      expect(await web.write(one, join(dir, "one.txt"), "1\n")).toBe("ok")
      expect(await web.write(two, join(dir, "two.txt"), "2\n")).toBe("ok")
      expect(lockIds).toEqual(
        new Map([
          [one, new Set([one])],
          [two, new Set([two])],
        ]),
      )
    } finally {
      web.backend.close()
    }
  })

  test("two Writes of one new file at the same time: one works, the other is refused", async () => {
    const bothHere = Promise.withResolvers<void>()
    let writes = 0
    const together: BootedHost = {
      ...host,
      toolExecutorFor: (modelId, options) => {
        const real = host.toolExecutorFor(modelId, options)
        return {
          execute: async (...args) => {
            // Each Write waits here until the other one comes.
            if (++writes === 2) bothHere.resolve()
            await bothHere.promise
            return real.execute(...args)
          },
        }
      },
    }
    const web = scriptedBackend({ host: together })
    try {
      const file = join(fixture().dir, "new.txt")
      const contents = ["1", "2"].map((digit) => `${digit.repeat(500_000)}\n`)
      const ids = [await web.open(), await web.open()]
      const outcomes = await Promise.all(ids.map((id, i) => web.write(id, file, contents[i] ?? "")))
      expect([...outcomes].sort()).toEqual(["ok", NOT_READ.Write].sort())
      // Not `toBe` on the text: a failure would print all of it.
      expect(readFileSync(file, "utf8") === contents[outcomes.indexOf("ok")]).toBe(true)
      expect(readdirSync(join(file, "..")).sort()).toEqual(["a.txt", "new.txt"])
    } finally {
      web.backend.close()
    }
  })

  test("a Read in session 1 gives no permission in session 2", async () => {
    const web = scriptedBackend()
    try {
      const { file, text } = fixture()
      const one = await web.open()
      const two = await web.open()
      expect(await web.read(one, file)).toBe("ok")
      expect(await web.write(two, file, "two\n")).toBe(NOT_READ.Write)
      expect(await web.edit(two, file, "one", "two")).toBe(NOT_READ.Edit)
      expect(text()).toBe("one\n")
      expect(await web.write(one, file, "two\n")).toBe("ok")
    } finally {
      web.backend.close()
    }
  })

  test("a change by the other session is stale, and a new Read permits the change", async () => {
    const web = scriptedBackend()
    try {
      const { file, text } = fixture()
      const one = await web.open()
      const two = await web.open()
      expect(await web.read(one, file)).toBe("ok")
      expect(await web.read(two, file)).toBe("ok")
      expect(await web.write(two, file, "from two\n")).toBe("ok")
      expect(await web.write(one, file, "from one\n")).toBe(STALE.Write)
      expect(await web.edit(one, file, "one", "x")).toBe(STALE.Edit)
      expect(text()).toBe("from two\n")
      expect(await web.read(one, file)).toBe("ok")
      expect(await web.write(one, file, "from one\n")).toBe("ok")
      expect(text()).toBe("from one\n")
    } finally {
      web.backend.close()
    }
  })

  test("a change by a different process is stale, and a new Read permits the change", async () => {
    const web = scriptedBackend()
    try {
      const { file, text } = fixture()
      const id = await web.open()
      expect(await web.read(id, file)).toBe("ok")
      const peer = Bun.spawnSync(["/bin/sh", "-c", 'printf "peer\\n" > "$1"', "sh", file])
      expect(peer.exitCode).toBe(0)
      expect(await web.edit(id, file, "one", "two")).toBe(STALE.Edit)
      expect(await web.write(id, file, "two\n")).toBe(STALE.Write)
      expect(text()).toBe("peer\n")
      expect(await web.read(id, file)).toBe("ok")
      expect(await web.edit(id, file, "peer", "two")).toBe("ok")
      expect(text()).toBe("two\n")
    } finally {
      web.backend.close()
    }
  })
})

describe("the Read record on the disk", () => {
  test("with no persistDir there is no new file or folder", async () => {
    const watched = watchedHost()
    const web = scriptedBackend({ host: watched.host })
    try {
      const { file } = fixture()
      const before = tree(stub.root)
      const cwdBefore = readdirSync(process.cwd()).sort()
      const id = await web.open()
      expect(await web.write(id, file, "two\n")).toBe(NOT_READ.Write)
      expect(await web.read(id, file)).toBe("ok")
      expect(await web.write(id, file, "two\n")).toBe("ok")
      expect(tree(stub.root)).toEqual(before)
      expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore)
      expect(watched.stores.map((store) => store?.path)).toEqual([""])
      // The default sessions folder is in the synthetic home.
      expect(process.env.MINIMAL_AGENT_HOME).toBe(stub.home)
      expect(existsSync(join(stub.home, "sessions", `${id}.files.jsonl`))).toBe(false)
    } finally {
      web.backend.close()
    }
  })

  test("with persistDir the record is a sidecar that the session list and the event log ignore", async () => {
    const { dir, file } = fixture()
    const persistDir = join(dir, "web-sessions")
    mkdirSync(persistDir)
    const web = scriptedBackend({ persistDir })
    try {
      const id = await web.open()
      expect(await web.read(id, file)).toBe("ok")
      const records = readFileSync(join(persistDir, `${id}.files.jsonl`), "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line): unknown => JSON.parse(line))
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ path: file })

      expect((await web.backend.listSessions()).map((s) => s.id)).toEqual([id])
      const log: string[] = []
      web.backend.subscribe(id, (entry) => log.push(JSON.stringify(entry)), { fromSeq: 0 })()
      expect(log.length).toBeGreaterThan(0)
      // `recordedAt` is a key of the record only.
      expect(log.join("\n")).not.toContain("recordedAt")
      const durable = readFileSync(join(persistDir, `${id}.events.jsonl`), "utf8")
      expect(durable).not.toContain("recordedAt")
    } finally {
      web.backend.close()
    }
    // A new server on the same folder starts with no session.
    const next = new RuntimeBackend({ host, persistDir })
    try {
      expect(await next.listSessions()).toEqual([])
    } finally {
      next.close()
    }
  })

  test("a session that is refused leaves no record", async () => {
    const persistDir = join(fixture().dir, "web-sessions")
    mkdirSync(persistDir)
    const noAuth: BootedHost = {
      ...host,
      resolveAuth: () => Promise.reject(new Error("no credentials")),
    }
    for (const [on, model] of [
      [host, "no-such-model"],
      [noAuth, stub.modelId],
    ] as const) {
      const backend = new RuntimeBackend({ host: on, persistDir })
      try {
        const failed = await backend.createSession({ model }).then(
          () => false,
          () => true,
        )
        expect(failed).toBe(true)
      } finally {
        backend.close()
      }
    }
    expect(readdirSync(persistDir)).toEqual([])
  })

  test("a session whose open fails leaves no record, and the first error stays", async () => {
    const persistDir = join(fixture().dir, "web-sessions")
    mkdirSync(persistDir)
    const other = join(persistDir, "other.files.jsonl")
    writeFileSync(other, "")
    const watched = watchedHost()
    const backend = new RuntimeBackend({ host: watched.host, persistDir })
    backend.close()
    expect(await errorOf(backend.createSession({ model: stub.modelId }))).toBe("runtime is closed")
    expect(watched.stores[0]?.path).toStartWith(persistDir)
    expect(tree(persistDir).filter((name) => name.endsWith(".files.jsonl"))).toEqual([
      "other.files.jsonl",
    ])
  })

  test("a host that cannot make the tool executor leaves no record, and its error stays", async () => {
    const persistDir = join(fixture().dir, "web-sessions")
    let existed = false
    const broken: BootedHost = {
      ...host,
      toolExecutorFor: (_modelId, options) => {
        existed = existsSync(options?.fileTrackingStore?.path ?? "")
        throw new Error("no tool executor")
      },
    }
    const backend = new RuntimeBackend({ host: broken, persistDir })
    try {
      expect(await errorOf(backend.createSession({ model: stub.modelId }))).toBe("no tool executor")
      expect(existed).toBe(true)
      expect(readdirSync(persistDir)).toEqual([])
    } finally {
      backend.close()
    }
  })

  test.each(["setEffort", "onTargetChange"] as const)(
    "a throw of %s after the open leaves no record and no open session",
    async (step) => {
      const persistDir = join(fixture().dir, "web-sessions")
      const { backend } = scriptedBackend({ persistDir })
      const runtime: unknown = Reflect.get(backend, "runtime")
      if (typeof runtime !== "object" || runtime === null) throw new Error("no backend runtime")
      const open: unknown = Reflect.get(runtime, "openSession")
      if (typeof open !== "function") throw new Error("no openSession")
      const opened: Session[] = []
      Reflect.set(runtime, "openSession", (options: OpenSessionOptions) => {
        const session: Session = Reflect.apply(open, runtime, [options])
        session.agentCore()[step] = () => {
          throw new Error(`no ${step}`)
        }
        opened.push(session)
        return session
      })
      try {
        const work = backend.createSession({ model: stub.plainModelId, effort: "low" })
        expect(await errorOf(work)).toBe(`no ${step}`)
        expect(opened).toHaveLength(1)
        const id = opened[0]?.id
        expect(existsSync(join(persistDir, `${id}.files.jsonl`))).toBe(false)
        // The files of the core session stay.
        expect(existsSync(join(persistDir, `${id}.jsonl`))).toBe(true)
        expect(() => opened[0]?.run("go")).toThrow(/is closed/)
        expect(await backend.listSessions()).toEqual([])
      } finally {
        backend.close()
      }
    },
  )

  test("the first error stays when the record of a failed open cannot be removed", async () => {
    const persistDir = join(fixture().dir, "web-sessions")
    let record = ""
    const blocked: BootedHost = {
      ...host,
      toolExecutorFor: (modelId, options) => {
        // A folder in the place of the file: the remove fails.
        record = options?.fileTrackingStore?.path ?? ""
        rmSync(record)
        mkdirSync(record)
        return host.toolExecutorFor(modelId, options)
      },
    }
    const backend = new RuntimeBackend({ host: blocked, persistDir })
    backend.close()
    expect(await errorOf(backend.createSession({ model: stub.modelId }))).toBe("runtime is closed")
    expect(existsSync(record)).toBe(true)
  })

  // File modes do not stop root.
  test.skipIf(process.getuid?.() === 0)(
    "a record that cannot be read gives one warning",
    async () => {
      const { dir, file, text } = fixture()
      const persistDir = join(dir, "web-sessions")
      mkdirSync(persistDir)
      const watched = watchedHost()
      const umask = process.umask()
      const unreadable: BootedHost = {
        ...watched.host,
        // The backend makes the record between these two calls, here with no permissions.
        resolveAuth: async (...args) => {
          const auth = await host.resolveAuth(...args)
          process.umask(0o777)
          return auth
        },
        toolExecutorFor: (...args) => {
          process.umask(umask)
          return watched.host.toolExecutorFor(...args)
        },
      }
      const web = scriptedBackend({ host: unreadable, persistDir })
      try {
        const id = await web.open()
        const record = join(persistDir, `${id}.files.jsonl`)
        expect(watched.stores[0]?.openError?.code).toBe("EACCES")
        // The rule stays: each change needs a Read. The record is in memory.
        expect(await web.write(id, file, "two\n")).toBe(NOT_READ.Write)
        expect(await web.read(id, file)).toBe("ok")
        expect(await web.write(id, file, "two\n")).toBe("ok")
        expect(text()).toBe("two\n")
        const log: SessionEntry[] = []
        web.backend.subscribe(id, (entry) => log.push(entry), { fromSeq: 0 })()
        const warnings = log.flatMap((entry) =>
          entry.ch === "diag" && entry.data.code?.startsWith("file-tracking.") ? [entry.data] : [],
        )
        expect(warnings).toHaveLength(1)
        expect(warnings[0]?.code).toBe("file-tracking.open-failed")
        expect(warnings[0]?.message).toContain(record)
        expect(warnings[0]?.message).toContain("EACCES")
      } finally {
        process.umask(umask)
        web.backend.close()
      }
    },
  )

  test("scripted mode has no tools, so it has no record", async () => {
    const persistDir = join(fixture().dir, "web-sessions")
    mkdirSync(persistDir)
    const scripted = new RuntimeBackend({ persistDir, retryCeilingMs: 5 })
    try {
      const { id } = await scripted.createSession({})
      expect(existsSync(join(persistDir, `${id}.jsonl`))).toBe(true)
      expect(existsSync(join(persistDir, `${id}.files.jsonl`))).toBe(false)
    } finally {
      scripted.close()
    }
  })
})
