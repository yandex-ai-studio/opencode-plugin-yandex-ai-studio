import { describe, expect, test } from "bun:test"
import { COMMAND_GROUP, pluginCommands } from "../../src/commands.js"

describe("the commands of the plugin", () => {
  const names = () => pluginCommands().map((command) => command.name)

  test("every command is in the command palette, and its id is its name for a keybind", () => {
    const commands = pluginCommands()
    // One part owns a name: OpenCode lists a name twice when both parts have it.
    expect(new Set(commands.map((command) => command.name)).size).toBe(commands.length)
    for (const command of commands) {
      expect(command.id).toBe(`yandex-ai-studio.${command.name.slice("yc-".length)}`)
      expect(command.title).toMatch(/^Yandex AI Studio: /)
      expect(command.description.length).toBeGreaterThan(0)
      // The suggestion of the prompt is 75 columns wide, and the column of the names is as wide as the longest name and two more:
      // a longer description is cut without an ellipsis (seen with `/yc-usage` on OpenCode 2.5.1).
      expect(command.description.length).toBeLessThanOrEqual(51)
    }
    expect(COMMAND_GROUP).toBe("Yandex AI Studio")
  })

  test("the sign-in and the sign-out are commands; the names keep their prefix `yc-`", () => {
    expect(names()).toEqual(["yc-auth", "yc-signout", "yc-debug", "yc-usage", "yc-analytics", "yc-switch-folder", "yc-update"])
  })

  test("the sign-in says that it goes through the browser", () => {
    expect(pluginCommands()[0]!.description).toBe("Sign in to Yandex AI Studio again (the browser)")
  })

  test("a window belongs to the interface part, an action to the server part, and the update to the interface part alone", () => {
    expect(pluginCommands().map((command) => [command.name, command.run])).toEqual([
      ["yc-auth", { kind: "action", method: "signIn" }],
      ["yc-signout", { kind: "action", method: "signOut" }],
      ["yc-debug", { kind: "window", window: "debug" }],
      ["yc-usage", { kind: "window", window: "usage" }],
      ["yc-analytics", { kind: "window", window: "analytics" }],
      ["yc-switch-folder", { kind: "window", window: "folder" }],
      // The server part cannot update itself: the interface part asks OpenCode, the way the dialog `/plugins` does.
      ["yc-update", { kind: "update" }],
    ])
  })
})
