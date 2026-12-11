/**
 * The plugin on the screen of connections of OpenCode: the integration it
 * registers there and the sign-in made earlier that is carried over.
 */
import { describe, expect, test } from "bun:test"
import { INTEGRATION_ID, METHOD_ID, METHOD_LABEL, registerConnection } from "../../src/connection.js"
import { fakeContext } from "./helpers/fake-context.js"

const CONNECTION = { type: "credential", id: "cred_1", label: "Yandex Cloud CLI (yc)", method: "external" } as const

describe("the plugin on the screen of connections", () => {
  test("the integration is described with the name of the provider and one method, the sign-in through yc", async () => {
    const context = fakeContext({})

    expect(await registerConnection(context.ctx(), { name: "Yandex AI Studio", hasToken: false })).toBe(true)
    expect(context.integration.described).toEqual([{ id: INTEGRATION_ID, name: "Yandex AI Studio" }])
    expect(context.integration.methods).toEqual([
      { integrationID: INTEGRATION_ID, method: { id: METHOD_ID, type: "external", label: METHOD_LABEL } },
    ])
  })

  test("the integration does not have the id of the provider", () => {
    // With the id of the provider OpenCode would take the key from the connection of the screen, which has none.
    expect(INTEGRATION_ID).not.toBe("yandex-ai-studio")
  })

  test("the provider is not renamed in the integration id", async () => {
    const context = fakeContext({})

    await registerConnection(context.ctx(), { name: "My Studio", hasToken: false })
    expect(context.integration.described[0]).toEqual({ id: INTEGRATION_ID, name: "My Studio" })
  })

  test("a sign-in made earlier is carried over: the plugin asks for the connection once", async () => {
    const context = fakeContext({})

    await registerConnection(context.ctx(), { name: "Yandex AI Studio", hasToken: true })
    expect(context.integration.connects).toEqual([{ integrationID: INTEGRATION_ID, methodID: METHOD_ID }])
    expect(context.integration.connections).toEqual([CONNECTION])
  })

  test("without a token nothing is carried over", async () => {
    const context = fakeContext({})

    await registerConnection(context.ctx(), { name: "Yandex AI Studio", hasToken: false })
    expect(context.integration.connects).toEqual([])
  })

  test("a connection that is already on the screen is left alone", async () => {
    const context = fakeContext({})
    context.integration.connections.push(CONNECTION)

    await registerConnection(context.ctx(), { name: "Yandex AI Studio", hasToken: true })
    expect(context.integration.connects).toEqual([])
    expect(context.integration.connections).toEqual([CONNECTION])
  })

  test("an OpenCode without the screen of connections is told by the answer, and nothing is registered", async () => {
    const context = fakeContext({})
    context.withoutIntegration()

    expect(await registerConnection(context.ctx(), { name: "Yandex AI Studio", hasToken: true })).toBe(false)
    expect(context.integration.described).toEqual([])
    expect(context.integration.connects).toEqual([])
  })
})
