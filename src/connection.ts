/**
 * The plugin on the screen of connections of OpenCode (`/connect`).
 *
 * OpenCode keeps the fact of the sign-in itself: the plugin registers an
 * integration with one method of type `external`, which means that the
 * token is obtained and renewed by the plugin. The IAM token stays in the
 * storage of the plugin; see `src/token.ts`.
 */
import type { Plugin } from "@opencode/plugin"

/**
 * The id of the integration. It must not be the id of the provider (the
 * default one is `yandex-ai-studio`): when a provider has an active connection,
 * OpenCode takes the credential from that connection and drops the `apiKey` of
 * the provider's settings. A credential of type `external` carries no key, so
 * every request would fail with "Missing auth credential: apiKey".
 */
export const INTEGRATION_ID = "yandex-ai-studio-yc"
/** The id of the only method: the sign-in through the `yc` CLI. */
export const METHOD_ID = "yc"

/** The method as the host shows it on the list of ways to connect. */
export const METHOD_LABEL = "Yandex Cloud CLI (yc)"

/** The connection of the plugin when somebody is signed in. */
export interface CredentialConnection {
  readonly type: "credential"
  readonly id: string
  readonly label: string
  /** How the connection stores its secret; for this plugin it is always `external`. */
  readonly method: "key" | "oauth" | "external"
}

/** The part of the context of the plugin that this module needs. */
export interface ConnectionContext {
  integration: {
    transform(callback: (editor: IntegrationEditor) => void): Promise<unknown>
    get(input: { integrationID: string }): Promise<{ data: { connections: readonly unknown[] } }>
    connect: {
      external(input: { integrationID: string; methodID: string }): Promise<void>
    }
  }
}

interface IntegrationEditor {
  update(id: string, update: (integration: { id: string; name: string }) => void): void
  method: {
    update(input: {
      integrationID: string
      method: { id: string; type: "external"; label: string }
    }): void
  }
}

export interface RegisterOptions {
  /** The name of the integration on the screen: the name of the provider. */
  readonly name: string
  /**
   * True when the plugin already has an IAM token. Such a sign-in is carried
   * over to the screen of connections, so an update of the plugin does not ask
   * to connect again.
   */
  readonly hasToken: boolean
}

/**
 * Registers the integration of the plugin and carries over the existing
 * sign-in. Returns false when the host has no screen of connections (an
 * OpenCode older than 2.5): the plugin then works without it.
 */
export async function registerConnection(context: Plugin.Context, options: RegisterOptions): Promise<boolean> {
  const host = (context as Partial<ConnectionContext>).integration
  if (host === undefined) return false

  await host.transform((editor) => {
    editor.update(INTEGRATION_ID, (integration) => {
      integration.name = options.name
    })
    editor.method.update({
      integrationID: INTEGRATION_ID,
      method: { id: METHOD_ID, type: "external", label: METHOD_LABEL },
    })
  })

  // The sign-in that was made before the plugin had the screen of connections.
  if (options.hasToken && (await connections(host)).length === 0) {
    await host.connect.external({ integrationID: INTEGRATION_ID, methodID: METHOD_ID })
  }
  return true
}

/** The connections stored for the plugin, in the order the host keeps them. */
async function connections(host: ConnectionContext["integration"]): Promise<readonly CredentialConnection[]> {
  const { data } = await host.get({ integrationID: INTEGRATION_ID })
  return (data.connections as readonly CredentialConnection[]).filter((connection) => connection?.type === "credential")
}
