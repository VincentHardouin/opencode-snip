import { execFile } from "node:child_process"
import { win32 } from "node:path"
import { Plugin } from "@opencode/plugin"

// OpenCode's `cmd` shell escapes double quotes before handing a command to
// cmd.exe, so a quoted launcher path arrives as \"C:\...\snip.exe\" and fails
// with "is not recognized". Quoting is only needed when the path contains
// whitespace or a cmd metacharacter, so drop it otherwise. PowerShell also needs
// the quotes gone, as it won't run a quoted path without `&`. Every other shell
// keeps them: bash and zsh drop the backslashes of an unquoted path. Only
// launchers at the start of a command segment are rewritten: argument text must
// stay untouched.
const UNQUOTING_SHELLS = new Set(["cmd", "powershell", "pwsh"])
const QUOTED_LAUNCHER = /(^|&&|\|\||[|;])(\s*)"([^"\r\n]*snip[^"\\/\r\n]*)"(?=\s+run --\s)/gi
const NEEDS_QUOTES = /[\s&|<>^()%!]/

export function unquoteLauncher(command: string, shell: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || !UNQUOTING_SHELLS.has(win32.parse(shell).name.toLowerCase())) return command
  return command.replace(QUOTED_LAUNCHER, (match, separator: string, space: string, launcher: string) =>
    NEEDS_QUOTES.test(launcher) ? match : `${separator}${space}${launcher}`,
  )
}

// Delegates to `snip hook` (Claude Code PreToolUse format) so the rewrite rules
// stay in snip: only filtered commands are wrapped, pipes/redirects/heredocs and
// command substitutions are left raw. Any failure leaves the command untouched.
export function rewrite(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile("snip", ["hook"], { timeout: 2000, windowsHide: true }, (error, stdout) => {
      if (error || !stdout.trim()) return resolve(undefined)
      try {
        const rewritten = JSON.parse(stdout).hookSpecificOutput?.updatedInput?.command
        resolve(typeof rewritten === "string" ? rewritten : undefined)
      } catch {
        resolve(undefined)
      }
    })
    child.stdin?.on("error", () => {})
    child.stdin?.end(JSON.stringify({ tool_name: "Bash", tool_input: { command } }))
  })
}

export const toolExecuteBefore = async (event: { tool: string; input: unknown }) => {
  if (event.tool !== "shell") return

  const input = event.input as { command?: unknown } | undefined
  const command = input?.command
  if (!command || typeof command !== "string") return

  const rewritten = await rewrite(command)
  if (rewritten) event.input = { ...input, command: rewritten }
}

// The shell is only known once OpenCode is about to spawn the command.
export const shellCreateBefore = (event: { command: string; shell: string }) => {
  event.command = unquoteLauncher(event.command, event.shell)
}

export const SnipPlugin = Plugin.define({
  id: "opencode-snip",
  async setup(ctx) {
    // Probes `snip hook` rather than the binary alone: a snip without the hook
    // subcommand would otherwise leave every command unfiltered silently.
    if (!(await rewrite("git status"))) {
      console.warn("[snip] snip hook unavailable (binary missing or too old) — plugin disabled")
      return
    }
    const registrations = [
      await ctx.tool.hook("execute.before", toolExecuteBefore),
      await ctx.shell.hook("create.before", shellCreateBefore),
    ]
    return async () => {
      for (const registration of registrations) await registration.dispose()
    }
  },
})

export default SnipPlugin
