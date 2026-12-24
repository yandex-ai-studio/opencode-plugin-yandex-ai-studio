import { describe, expect, test } from "bun:test"
import { COMMAND_GROUP, pluginCommands } from "../../src/commands.js"

describe("the commands of the plugin", () => {
  const names = (method: "yc" | "oauth" = "yc") => pluginCommands(method).map((command) => command.name)

  test("every command is in the command palette, and its id is its name for a keybind", () => {
    for (const method of ["yc", "oauth"] as const) {
      const commands = pluginCommands(method)
      // One part owns a name: OpenCode lists a name twice when both parts have it.
      expect(new Set(commands.map((command) => command.name)).size).toBe(commands.length)
      for (const command of commands) {
        expect(command.id).toBe(`yandex-ai-studio.${command.name.slice("yc-".length)}`)
        expect(command.title).toMatch(/^Yandex AI Studio: /)
        expect(command.description.length).toBeGreaterThan(0)
      }
    }
    expect(COMMAND_GROUP).toBe("Yandex AI Studio")
  })

  test("the sign-out is a command with the OAuth sign-in alone: the sign-in of yc belongs to yc", () => {
    expect(names()).toEqual(["yc-auth", "yc-debug", "yc-usage"])
    expect(names("oauth")).toEqual(["yc-auth", "yc-signout", "yc-debug", "yc-usage"])
  })

  test("the sign-in says what it does with the way the plugin signs in", () => {
    const description = (method: "yc" | "oauth") => pluginCommands(method)[0]!.description
    expect(description("yc")).toBe("Refresh the Yandex Cloud IAM token (yc iam create-token)")
    expect(description("oauth")).toBe("Sign in to Yandex AI Studio again (the browser)")
  })

  test("a window belongs to the interface part, an action to the server part", () => {
    const runs = (method: "yc" | "oauth") => pluginCommands(method).map((command) => [command.name, command.run])
    expect(runs("oauth")).toEqual([
      ["yc-auth", { kind: "action", method: "signIn" }],
      ["yc-signout", { kind: "action", method: "signOut" }],
      ["yc-debug", { kind: "window", window: "debug" }],
      ["yc-usage", { kind: "window", window: "usage" }],
    ])
    expect(runs("yc")).toEqual([
      ["yc-auth", { kind: "action", method: "signIn" }],
      ["yc-debug", { kind: "window", window: "debug" }],
      ["yc-usage", { kind: "window", window: "usage" }],
    ])
  })
})
