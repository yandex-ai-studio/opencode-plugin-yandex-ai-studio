import { describe, expect, test } from "bun:test"
import { chooseAuthMethod } from "../../src/auth-method.js"

describe("the option authMethod", () => {
  test("without the option the token comes from yc", () => {
    expect(chooseAuthMethod(undefined)).toEqual({ method: "yc" })
  })

  test("yc and oauth are taken as they are", () => {
    expect(chooseAuthMethod("yc")).toEqual({ method: "yc" })
    expect(chooseAuthMethod("oauth")).toEqual({ method: "oauth" })
  })

  test("a value this version does not know is not taken: yc works, and the reason names the value", () => {
    // A misspelt name, values of other types, and an empty string.
    for (const value of ["Oauth", "google", "", true, 1, null, ["yc"], {}]) {
      const choice = chooseAuthMethod(value)
      expect(choice.method).toBe("yc")
      expect(choice.problem).toContain(JSON.stringify(value))
    }
  })
})
