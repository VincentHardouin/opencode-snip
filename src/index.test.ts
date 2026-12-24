import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { SnipPlugin, rewrite, shellCreateBefore, toolExecuteBefore, unquoteLauncher } from "./index"

// Same probe as the plugin startup: an old snip without `hook` skips these tests.
const hasSnipHook = (await rewrite("git status")) !== undefined

// snip quotes its launcher path; the tool hook leaves it that way.
const SNIP_LAUNCHER = /"[^"\r\n]*snip(?:\.exe)?"/
const SNIP_RUN = new RegExp(`^${SNIP_LAUNCHER.source} run -- `)

describe("toolExecuteBefore", () => {
  async function run(command: string, tool = "shell") {
    const event: { tool: string; input: unknown } = { tool, input: { command } }
    await toolExecuteBefore(event)
    return (event.input as { command: string }).command
  }

  it("should not modify non-shell tool calls", async () => {
    expect(await run("git status", "read")).toBe("git status")
  })

  describe.skipIf(!hasSnipHook)("with snip", () => {
    it("should wrap a command snip has a filter for", async () => {
      const command = await run("git status")
      expect(command).toMatch(SNIP_RUN)
      expect(command).toMatch(/ run -- git status$/)
    })

    it("should keep env var prefixes before snip", async () => {
      expect(await run("CGO_ENABLED=0 go test ./...")).toMatch(
        new RegExp(`^CGO_ENABLED=0 ${SNIP_LAUNCHER.source} run -- go test \\.\\/\\.\\.\\.$`),
      )
    })

    it("should wrap each segment of a compound command", async () => {
      expect(await run("git status && git log -5")).toMatch(
        new RegExp(` run -- git status && ${SNIP_LAUNCHER.source} run -- git log -5$`),
      )
    })

    it("should not double wrap an already wrapped command", async () => {
      const wrapped = await run("git status")
      expect(await run(wrapped)).toBe(wrapped)
    })

    it.each([
      ["shell builtin", "cd /tmp"],
      ["command without filter", "echo hello"],
      ["head feeding a pipe", "git log | head"],
      ["head feeding a redirect", "go test ./... > out.txt"],
      ["command substitution", "git log $(git rev-parse HEAD)"],
      ["heredoc", "cat <<EOF\ngit status\nEOF"],
    ])("should leave %s untouched", async (_, command) => {
      expect(await run(command)).toBe(command)
    })
  })

  describe("when snip is not reachable", () => {
    const path = process.env.PATH

    beforeEach(() => {
      process.env.PATH = ""
      vi.spyOn(console, "warn").mockImplementation(() => {})
    })

    afterEach(() => {
      process.env.PATH = path
      vi.restoreAllMocks()
    })

    it("should leave the command untouched", async () => {
      expect(await run("git status")).toBe("git status")
    })

    it("should disable the plugin", async () => {
      const hook = vi.fn()
      await SnipPlugin.setup({ tool: { hook } } as unknown as Parameters<typeof SnipPlugin.setup>[0])
      expect(hook).not.toHaveBeenCalled()
    })
  })
})

describe("unquoteLauncher", () => {
  it("should unquote a launcher path without whitespace on Windows", () => {
    expect(unquoteLauncher('"C:\\tools\\snip.exe" run -- git status', "cmd.exe", "win32")).toBe(
      "C:\\tools\\snip.exe run -- git status",
    )
  })

  it("should keep the quotes when the path contains whitespace", () => {
    const command = '"C:\\Program Files\\snip.exe" run -- git status'
    expect(unquoteLauncher(command, "cmd.exe", "win32")).toBe(command)
  })

  it("should keep the quotes when the path contains cmd metacharacters", () => {
    const command = '"C:\\tools&more\\snip.exe" run -- git status'
    expect(unquoteLauncher(command, "cmd.exe", "win32")).toBe(command)
  })

  it("should unquote every segment of a compound command", () => {
    const command = '"/usr/local/bin/snip" run -- git status && "/usr/local/bin/snip" run -- git log'
    expect(unquoteLauncher(command, "cmd.exe", "win32")).toBe(
      "/usr/local/bin/snip run -- git status && /usr/local/bin/snip run -- git log",
    )
  })

  it("should leave argument text untouched", () => {
    const command = `git log --grep='"release" run -- tests'`
    expect(unquoteLauncher(command, "cmd.exe", "win32")).toBe(command)
  })

  it.each([
    ["pwsh.exe", `Write-Output 'example; "C:\\tools\\snip.exe" run -- git status'`],
    ["powershell.exe", `Write-Output "example | 'x'; " 'a && "C:\\tools\\snip.exe" run -- git status'`],
    ["cmd.exe", `echo "example && "C:\\tools\\snip.exe" run -- git status`.concat('"')],
    ["pwsh.exe", 'echo "a `"b; "C:\\tools\\snip.exe" run -- git status"'],
    ["pwsh.exe", `echo a#'b; "C:\\tools\\snip.exe" run -- git status'`],
  ])("should leave separators inside quoted arguments alone for %s", (shell, command) => {
    expect(unquoteLauncher(command, shell, "win32")).toBe(command)
  })

  it.each([
    ["pwsh.exe", `echo 'a;b'; `],
    ["pwsh.exe", 'echo "a`""; '],
    ["cmd.exe", "echo don't && "],
  ])("should still unquote after quoted text for %s", (shell, prefix) => {
    expect(unquoteLauncher(`${prefix}"C:\\tools\\snip.exe" run -- git status`, shell, "win32")).toBe(
      `${prefix}C:\\tools\\snip.exe run -- git status`,
    )
  })

  it("should not take an apostrophe in a PowerShell comment for a quote", () => {
    const command = `# don't\ngit status; "C:\\tools\\snip.exe" run -- git log --format='%h'`
    expect(unquoteLauncher(command, "pwsh.exe", "win32")).toBe(
      `# don't\ngit status; C:\\tools\\snip.exe run -- git log --format='%h'`,
    )
  })

  it("should not take the end of a PowerShell block comment for a line comment", () => {
    const command = '<# note #>; "C:\\tools\\snip.exe" run -- git status'
    expect(unquoteLauncher(command, "pwsh.exe", "win32")).toBe("<# note #>; C:\\tools\\snip.exe run -- git status")
  })

  it("should not rewrite anything outside Windows", () => {
    const command = '"/home/me/tools(1)/snip" run -- git status'
    expect(unquoteLauncher(command, "cmd.exe", "linux")).toBe(command)
  })

  it.each([
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:/Program Files/Git/usr/bin/zsh.exe",
    "/usr/bin/sh",
  ])("should keep the quotes for %s", (shell) => {
    const command = '"C:\\Users\\me\\go\\bin\\snip.exe" run -- git status'
    expect(unquoteLauncher(command, shell, "win32")).toBe(command)
  })

  it.each([
    "C:\\Windows\\system32\\CMD.EXE",
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  ])("should unquote for %s", (shell) => {
    expect(unquoteLauncher('"C:\\tools\\snip.exe" run -- git status', shell, "win32")).toBe(
      "C:\\tools\\snip.exe run -- git status",
    )
  })

  it("should unquote a versioned snip binary", () => {
    expect(unquoteLauncher('"C:\\tools\\snip-0.27.0.exe" run -- git status', "cmd.exe", "win32")).toBe(
      "C:\\tools\\snip-0.27.0.exe run -- git status",
    )
  })

  it("should leave another program's quoted launcher untouched", () => {
    const command = '"C:\\tools\\uv.exe" run -- pytest'
    expect(unquoteLauncher(command, "cmd.exe", "win32")).toBe(command)
  })

  it("should leave commands that are not snip wrappers untouched", () => {
    expect(unquoteLauncher('echo "hello world"', "cmd.exe", "win32")).toBe('echo "hello world"')
  })
})

describe("shellCreateBefore", () => {
  const platform = process.platform

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "win32" })
  })

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform })
  })

  it.each([
    ["bash.exe", '"C:\\tools\\snip.exe" run -- git status'],
    ["cmd.exe", "C:\\tools\\snip.exe run -- git status"],
  ])("should rewrite the command for %s", (shell, expected) => {
    const event = { command: '"C:\\tools\\snip.exe" run -- git status', shell }
    shellCreateBefore(event)
    expect(event.command).toBe(expected)
  })
})
