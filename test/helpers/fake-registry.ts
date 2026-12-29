/**
 * A fake npm registry on 127.0.0.1: it serves the plugin built from this
 * repository, under the versions the test names. OpenCode itself installs the
 * plugin from here and checks it for updates, the way it does with the real
 * registry: `opencode plugin add` puts the package into the cache of OpenCode,
 * and the server of OpenCode asks this registry whether a newer version is
 * there (`PluginUpdate` and `Npm.check` of OpenCode).
 *
 * The registry is given to OpenCode with the variable `npm_config_registry`
 * in its environment: OpenCode reads the settings of npm with the environment
 * of its process (`NpmConfig.load`).
 *
 * The registry knows nothing of the plugin beyond its name: the packages are
 * built by `npm pack` from the files the package publishes (`files` in
 * `package.json`), with `version` replaced by the one named.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { REPO } from "../integration/opencode-run/helpers.js"

type Manifest = { name: string; version: string; files?: string[] }

/** The name of the package of the plugin, as `package.json` names it. */
export const PLUGIN_PACKAGE: string = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Manifest).name

/** One published version of the plugin: its number and the built package. */
interface Published {
  readonly version: string
  readonly tarball: Buffer
}

export interface FakeRegistry {
  /** The address of the registry, with the trailing slash, as npm expects it. */
  readonly baseURL: string
  /**
   * Makes `version` the `latest` from now on: a bare package name installs
   * it, and the check for updates compares the installed version with it.
   */
  publish(version: string): void
  /** The paths asked for so far, in order. */
  requests(): readonly string[]
  close(): Promise<void>
}

function copyTree(from: string, to: string): void {
  for (const entry of readdirSync(from).sort()) {
    const source = join(from, entry)
    const target = join(to, entry)
    if (statSync(source).isDirectory()) copyTree(source, target)
    else copyFile(source, target)
  }
}

function copyFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(from, to)
}

/**
 * Builds the package of the plugin with `version` in it: what `npm publish`
 * would upload, as a file.
 */
export function packPlugin(version: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "yandex-ai-studio-pack-"))
  try {
    const manifest = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as Manifest
    for (const file of manifest.files ?? []) {
      const source = join(REPO, file)
      if (statSync(source).isDirectory()) copyTree(source, join(dir, file))
      else copyFile(source, join(dir, file))
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, version }, null, 2) + "\n")
    const out = spawnSync("npm", ["pack", dir, "--json", "--ignore-scripts", "--pack-destination", dir], { cwd: dir, encoding: "utf8" })
    if (out.status !== 0) throw new Error(`npm pack failed: ${out.stderr}`)
    const packed = JSON.parse(out.stdout) as { filename: string }[]
    return readFileSync(join(dir, packed[0].filename))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Starts the registry with the plugin under `versions`. `latest` is the
 * version a bare package name installs; by default the last one given.
 */
export async function startFakeRegistry(versions: readonly string[], latest?: string): Promise<FakeRegistry> {
  const tag0 = latest ?? versions[versions.length - 1]
  if (!versions.includes(tag0)) throw new Error(`latest must be one of the versions: ${tag0}`)
  const published = new Map<string, Published>()
  for (const version of versions) published.set(version, { version, tarball: packPlugin(version) })
  let tag = tag0
  const asked: string[] = []
  let baseURL = ""
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname
    asked.push(path)
    const name = PLUGIN_PACKAGE
    if (path === `/${name}`) {
      const manifestOf = (version: string) => {
        const tarball = published.get(version)!.tarball
        return {
          name,
          version,
          dist: {
            tarball: `${baseURL}${name}/-/${name}-${version}.tgz`,
            shasum: createHash("sha1").update(tarball).digest("hex"),
            integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
          },
        }
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          name,
          "dist-tags": { latest: tag },
          versions: Object.fromEntries([...published.keys()].map((version) => [version, manifestOf(version)])),
        }),
      )
      return
    }
    // The name of the package has dashes too, so the version is what is left between the name and `.tgz`.
    const prefix = `/${name}/-/${name}-`
    const version = path.startsWith(prefix) && path.endsWith(".tgz") ? path.slice(prefix.length, -".tgz".length) : undefined
    if (version !== undefined && published.has(version)) {
      response.writeHead(200, { "content-type": "application/octet-stream" })
      response.end(published.get(version)!.tarball)
      return
    }
    response.writeHead(404)
    response.end("not found")
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the fake registry did not get a port")
  baseURL = `http://127.0.0.1:${address.port}/`
  return {
    baseURL,
    publish(version) {
      if (!published.has(version)) throw new Error(`unknown version: ${version}`)
      tag = version
    },
    requests: () => [...asked],
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
