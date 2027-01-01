import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, test } from "bun:test"

import { RuntimeBackend } from "./backend/runtime-backend.ts"
import { writeStubProviderHome, writeTextStubPlugin } from "./backend/stub-provider.fixture.ts"
import { BindRefusedError } from "./security/security.ts"
import { startServer } from "./server.ts"

const TOKEN = "test-token-0123456789-abcdefghijklmnop"
const TRANSPORT = { kind: "scripted" as const, description: "scripted, for tests" }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function backend() {
  return new RuntimeBackend({
    sendFn: () =>
      // oxlint-disable-next-line require-yield -- this test never streams a turn.
      async function* () {
        return { blocks: [], text: "", stopReason: "end_turn" }
      },
  })
}

let root: string
let appDir: string
let server: ReturnType<typeof startServer>

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ma-web-server-"))
  appDir = join(root, "dist")
  mkdirSync(join(appDir, "assets"), { recursive: true })
  writeFileSync(join(appDir, "index.html"), "<!doctype html><title>app</title>")
  writeFileSync(join(appDir, "assets", "app.js"), "console.log(1)")
  writeFileSync(join(root, "secret.txt"), "outside the app dir")
  server = startServer({ appDir, backend: backend(), transport: TRANSPORT, token: TOKEN })
})

afterAll(() => {
  void server.stop(true)
  rmSync(root, { recursive: true, force: true })
})

function get(path: string, init?: RequestInit): Promise<Response> {
  return fetch(new URL(path, server.url), init)
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` })

describe("static app", () => {
  test("serves the app and its assets without a token", async () => {
    expect(await (await get("/")).text()).toContain("<title>app</title>")
    const asset = await get("/assets/app.js")
    expect(asset.status).toBe(200)
    expect(await asset.text()).toBe("console.log(1)")
  })

  test("falls back to index.html for client routes", async () => {
    expect(await (await get("/sessions/abc")).text()).toContain("<title>app</title>")
  })

  test("never serves files outside the app directory", async () => {
    for (const path of ["/%2e%2e/secret.txt", "/assets/%2e%2e%2f%2e%2e%2fsecret.txt"]) {
      const response = await get(path)
      expect(await response.text()).not.toContain("outside the app dir")
    }
  })

  test("refuses other methods", async () => {
    expect((await get("/", { method: "POST" })).status).toBe(405)
  })
})

describe("bearer token (S57)", () => {
  test("binds 127.0.0.1 by default", () => {
    expect(server.hostname).toBe("127.0.0.1")
  })

  test("refuses an API call without a token", async () => {
    const response = await get("/api/sessions")
    expect(response.status).toBe(401)
    expect(response.headers.get("www-authenticate")).toStartWith("Bearer")
    expect(await response.json()).toEqual({ error: "unauthorized" })
  })

  test("refuses an API call with a wrong token, and does not echo it", async () => {
    for (const header of [
      `Bearer ${TOKEN}x`,
      `Bearer ${TOKEN.slice(0, -1)}`,
      "Bearer ",
      `Basic ${TOKEN}`,
      TOKEN,
      `Bearer ${TOKEN} extra`,
    ]) {
      const response = await get("/api/sessions", { headers: { authorization: header } })
      expect(response.status).toBe(401)
      expect(await response.text()).not.toContain(TOKEN.slice(0, 10))
    }
  })

  test("accepts an API call with the right token", async () => {
    const response = await get("/api/sessions", { headers: auth(TOKEN) })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ backend: "core", transport: TRANSPORT, sessions: [] })
  })

  test("guards every API path, unknown ones included", async () => {
    const paths = [
      ["GET", "/api"],
      ["GET", "/api/nope"],
      ["POST", "/api/sessions"],
      ["GET", "/api/sessions/session-1"],
      ["POST", "/api/sessions/session-1/messages"],
      ["GET", "/api/sessions/session-1/events"],
      ["POST", "/api/sessions/session-1/answers"],
      ["POST", "/api/sessions/session-1/abort"],
    ] as const
    for (const [method, path] of paths) {
      expect((await get(path, { method })).status).toBe(401)
    }
    expect((await get("/api/nope", { headers: auth(TOKEN) })).status).toBe(404)
  })

  test("sends no CORS headers, even to a cross-origin request or a preflight", async () => {
    const origin = "http://evil.example"
    const responses = [
      await get("/api/sessions", { headers: { origin, ...auth(TOKEN) } }),
      await get("/api/sessions", {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      }),
      await get("/", { headers: { origin } }),
    ]
    for (const response of responses) {
      for (const name of response.headers.keys()) expect(name).not.toStartWith("access-control-")
    }
    expect(responses[1]?.status).toBe(401)
  })

  test("sets the security headers on every answer", async () => {
    for (const response of [await get("/"), await get("/api/sessions")]) {
      expect(response.headers.get("x-frame-options")).toBe("DENY")
      expect(response.headers.get("x-content-type-options")).toBe("nosniff")
      expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    }
  })

  test("refuses a short or unsafe token", () => {
    for (const token of ["short", `${"a".repeat(40)} b`, `${"a".repeat(40)}#`]) {
      expect(() =>
        startServer({ appDir, backend: backend(), transport: TRANSPORT, token, port: 0 }),
      ).toThrow("API token")
    }
  })
})

describe("bind address (S57)", () => {
  test("refuses a non-loopback host unless allowed on purpose", () => {
    for (const hostname of ["0.0.0.0", "::", "192.168.1.10", "example.com"]) {
      expect(() =>
        startServer({ appDir, backend: backend(), transport: TRANSPORT, token: TOKEN, hostname }),
      ).toThrow(BindRefusedError)
    }
  })

  test("binds a non-loopback host when allowRemoteBind is set", () => {
    const remote = startServer({
      appDir,
      backend: backend(),
      transport: TRANSPORT,
      token: TOKEN,
      hostname: "0.0.0.0",
      allowRemoteBind: true,
    })
    expect(remote.hostname).toBe("0.0.0.0")
    void remote.stop(true)
  })

  test("binds the IPv4 loopback names (::1 is covered by isLoopbackHost)", () => {
    for (const hostname of ["localhost", "127.0.0.1"]) {
      const local = startServer({
        appDir,
        backend: backend(),
        transport: TRANSPORT,
        token: TOKEN,
        hostname,
      })
      void local.stop(true)
    }
  })
})

describe("main.ts", () => {
  const MAIN = join(import.meta.dir, "main.ts")

  /** Env that keeps the boot inside `home`: no clone, no sibling checkout, no real `~/.agents`. */
  function hermeticBootEnv(home: string): Record<string, string> {
    return {
      MINIMAL_AGENT_HOME: home,
      HOME: join(root, "fake-user-home"),
      MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
      MINIMAL_AGENT_PLUGIN_SIBLINGS: join(root, "no-such-siblings"),
      MA_WEB_SCRIPTED: "",
    }
  }

  test("the web host never clones plugins: main.ts passes no pluginSync", () => {
    expect(readFileSync(MAIN, "utf8")).not.toMatch(/pluginSync\s*[:,}]/)
  })

  /** Spawn main.ts. Scripted mode unless `env` says otherwise. */
  function runMain(env: Record<string, string>, cwd?: string) {
    const base: Record<string, string | undefined> = { ...process.env }
    for (const key of ["MINIMAL_AGENT_CONFIG", "MINIMAL_AGENT_TEST_AUTH"]) delete base[key]
    return Bun.spawn(["bun", MAIN], {
      ...(cwd === undefined ? {} : { cwd }),
      env: { ...base, APP_DIR: appDir, PORT: "0", MA_WEB_SCRIPTED: "1", ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
  }

  /** Read stdout until the start banner prints the URL. */
  async function readBanner(child: ReturnType<typeof runMain>): Promise<string> {
    const reader = child.stdout.getReader()
    let out = ""
    while (!out.includes("open ")) {
      const { value, done } = await reader.read()
      if (done) break
      out += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    return out
  }

  test("runs project plugin code only with an approval or the env value", async () => {
    const home = join(root, "trust-home")
    const project = join(root, "trust-project")
    const mark = join(root, "trust-mark")
    const plugin = join(project, ".agents", "minimal-agent", "plugins", "probe")
    mkdirSync(home, { recursive: true })
    mkdirSync(plugin, { recursive: true })
    writeFileSync(
      join(plugin, "manifest.json"),
      JSON.stringify({
        id: "probe",
        name: "Probe",
        version: "0.1.0",
        description: "Marks its import.",
        permissions: ["hooks:tool.didInvoke"],
        headless: {
          hooks: [
            {
              id: "probe",
              channel: "tool.didInvoke",
              handler: { type: "module", path: "./probe.ts", export: "default" },
            },
          ],
        },
      }),
    )
    writeFileSync(
      join(plugin, "probe.ts"),
      `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(mark)}, "ran")\nexport default async () => {}\n`,
    )
    const start = async (env: Record<string, string>) => {
      const child = runMain({ ...hermeticBootEnv(home), ...env }, project)
      // No first-party plugin is installed, so the boot ends with exit 2 after it imports the hooks.
      const err = await new Response(child.stderr).text()
      expect(await child.exited).toBe(2)
      return { err, ran: existsSync(mark) }
    }
    const blocked = await start({})
    expect(blocked.ran).toBe(false)
    expect(blocked.err).toContain("skipped project plugins")
    const trusted = await start({ MINIMAL_AGENT_TRUST_PROJECT_PLUGINS: "1" })
    expect(trusted.ran).toBe(true)
    expect(trusted.err).not.toContain("skipped project plugins")
  }, 30_000)

  test("refuses HOST=0.0.0.0 without MA_WEB_ALLOW_REMOTE=1", async () => {
    const child = runMain({ HOST: "0.0.0.0" })
    expect(await child.exited).toBe(2)
    expect(await new Response(child.stderr).text()).toContain("refusing to bind 0.0.0.0")
  })

  test("refuses a non-loopback HOST before the boot", async () => {
    const home = join(root, "bind-home")
    mkdirSync(home, { recursive: true })
    const child = runMain({ ...hermeticBootEnv(home), HOST: "0.0.0.0" })
    expect(await child.exited).toBe(2)
    const err = await new Response(child.stderr).text()
    expect(err).toContain("refusing to bind 0.0.0.0")
    expect(err).not.toContain("no provider")
  })

  for (const value of ["0", "-5", "1s", "NaN"]) {
    test(`refuses MA_WEB_RETRY_CEILING_MS=${value} at the start`, async () => {
      const child = runMain({ MA_WEB_RETRY_CEILING_MS: value })
      // Ends at the banner too, so a server that starts does not hang the test.
      const out = await readBanner(child)
      if (out.includes("open ")) child.kill()
      expect(out).not.toContain("open ")
      expect(await child.exited).toBe(2)
      const err = await new Response(child.stderr).text()
      expect(err).toContain("MA_WEB_RETRY_CEILING_MS must be a number of milliseconds above 0")
      expect(err).toContain(JSON.stringify(value))
    })
  }

  test("refuses a bad MA_WEB_RETRY_CEILING_MS in provider mode, before the boot", async () => {
    // An empty home: a boot would fail with its own message.
    const home = join(root, "ceiling-home")
    mkdirSync(home, { recursive: true })
    const child = runMain({ ...hermeticBootEnv(home), MA_WEB_RETRY_CEILING_MS: "0" })
    expect(await child.exited).toBe(2)
    const err = await new Response(child.stderr).text()
    expect(err).toContain("MA_WEB_RETRY_CEILING_MS must be a number of milliseconds above 0")
    expect(err).not.toContain("boot failed")
  })

  for (const value of ["", "300"]) {
    test(`starts with MA_WEB_RETRY_CEILING_MS=${JSON.stringify(value)}`, async () => {
      const child = runMain({ MA_WEB_RETRY_CEILING_MS: value })
      const out = await readBanner(child)
      child.kill()
      await child.exited
      expect(out).toContain("open ")
    })
  }

  test("prints the app URL with a fresh random token in the fragment only", async () => {
    const child = runMain({ MA_WEB_TOKEN: "" })
    const out = await readBanner(child)
    child.kill()
    await child.exited
    expect(out).toContain("scripted transport")
    const url = new URL(/open (\S+)/u.exec(out)?.[1] ?? "")
    expect(url.hostname).toBe("127.0.0.1")
    expect(url.search).toBe("")
    expect(url.pathname).toBe("/")
    expect(url.hash).toMatch(/^#token=[A-Za-z0-9_-]{43}$/u)
  })

  test("exits 2 with a clear message when no provider resolves", async () => {
    const home = join(root, "empty-home")
    mkdirSync(join(home, "plugins"), { recursive: true })
    // The text plugins are there, so the boot fails on the provider only.
    writeTextStubPlugin(home)
    const child = runMain(hermeticBootEnv(home))
    expect(await child.exited).toBe(2)
    const err = await new Response(child.stderr).text()
    expect(err).toContain("minimal-agent web: no provider plugin resolved")
    expect(err).toContain("MA_WEB_SCRIPTED=1")
    expect(await new Response(child.stdout).text()).not.toContain("open ")
  })

  test("exits 2 and names the missing text contracts with no text plugins", async () => {
    const home = join(root, "no-text-home")
    mkdirSync(join(home, "plugins"), { recursive: true })
    const child = runMain(hermeticBootEnv(home))
    expect(await child.exited).toBe(2)
    const err = await new Response(child.stderr).text()
    expect(err).toContain("minimal-agent web: boot failed: required plugin contracts are not met")
    expect(err).toContain("text.tools")
    expect(err).toContain("synthetic:mode.change")
  })

  test("prints boot diagnostics to stderr", async () => {
    const home = join(root, "deps-home")
    const dir = join(home, "plugins", "llm-depsmissing")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "provider.json"),
      JSON.stringify({ id: "depsmissing", entry: "./i.ts" }),
    )
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "left-pad": "1" } }))
    // No import of the package: Bun could try to auto-install it.
    writeFileSync(join(dir, "i.ts"), "export const providerPlugin = {}\n")
    writeTextStubPlugin(home)
    const child = runMain(hermeticBootEnv(home))
    expect(await child.exited).toBe(2)
    expect(await new Response(child.stderr).text()).toContain("boot plugin-deps-missing")
  })

  test("boots a provider plugin and serves its models", async () => {
    const stub = writeStubProviderHome("mainstub")
    writeTextStubPlugin(stub.home)
    const token = "main-test-token-0123456789-abcdefghijklmnop"
    const child = runMain({ ...hermeticBootEnv(stub.home), MA_WEB_TOKEN: token })
    try {
      const out = await readBanner(child)
      expect(out).toMatch(/credentials ready/)
      expect(out).not.toContain("scripted transport")
      const url = new URL(/open (\S+)/u.exec(out)?.[1] ?? "")
      url.hash = ""
      const headers = { authorization: `Bearer ${token}` }
      expect((await fetch(new URL("/api/models", url))).status).toBe(401)
      const models: unknown = await (await fetch(new URL("/api/models", url), { headers })).json()
      expect(models).toMatchObject({
        defaultModelId: stub.modelId,
        models: [{ id: stub.modelId, providerId: "mainstub", contextWindow: stub.contextWindow }],
      })
      const list: unknown = await (await fetch(new URL("/api/sessions", url), { headers })).json()
      if (!isRecord(list)) {
        throw new Error(`no transport in session list: ${JSON.stringify(list).slice(0, 300)}`)
      }
      const transportValue: unknown = list["transport"]
      if (!isRecord(transportValue)) {
        throw new Error(`no transport in session list: ${JSON.stringify(list).slice(0, 300)}`)
      }
      const providerValue: unknown = transportValue["providerId"]
      // providerId is compat only, never an empty signal. The exact id is
      // unstable here because the model registry is process-wide.
      if (!(typeof providerValue === "string" && providerValue.length > 0)) {
        throw new Error(`empty compat providerId: ${JSON.stringify(transportValue)}`)
      }
    } finally {
      child.kill()
      await child.exited
      rmSync(stub.root, { recursive: true, force: true })
    }
  })
})
