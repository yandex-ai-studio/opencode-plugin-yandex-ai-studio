/**
 * Test-wide network guard: bunfig.toml loads this file before every test.
 *
 * Unit tests stub `fetch`; integration tests talk to fake servers on
 * 127.0.0.1. Anything that tries to leave the machine fails with a clear
 * error instead of silently reaching the real AI Studio, `yc` or the registry.
 *
 * The guard covers this process only. A child process (for example the real
 * `opencode` started by the opencode-run tests) is outside its reach: those
 * tests run inside a network namespace on Linux (test/helpers/netns.sh) and
 * switch off the network requests of OpenCode itself by configuration.
 */
import dns from "node:dns"
import http from "node:http"
import https from "node:https"
import net from "node:net"

type AnyFn = (...args: never[]) => unknown

/** Loopback is the only destination tests are allowed to connect to. */
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"])

function guard(target: string): void {
  // `host:port` forms (from a URL host) are reduced to the host.
  const host = target.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")
  if (LOOPBACK.has(host)) return
  throw new Error(
    `Network access is blocked in tests (attempted: ${target}). Stub fetch or use a server on 127.0.0.1.`,
  )
}

/** Wraps `real` so that every call is checked with `guard` first. */
function wrapArgs(real: AnyFn, target: (args: unknown[]) => string): AnyFn {
  return function guarded(this: unknown, ...args: unknown[]) {
    guard(target(args))
    return (real as (...a: unknown[]) => unknown).apply(this, args)
  } as AnyFn
}

function redefine(obj: object, key: string, value: unknown): void {
  ;(obj as Record<string, unknown>)[key] = value
}

function hostOfUrl(input: unknown): string {
  const url = input instanceof URL ? input : new URL(String(input))
  return url.hostname
}

function hostOfRequest(args: unknown[]): string {
  const first = args[0]
  if (typeof first === "string" || first instanceof URL) return hostOfUrl(first)
  const options = (first ?? {}) as http.RequestOptions
  return String(options.hostname ?? options.host ?? "localhost").replace(/:\d+$/, "")
}

function hostOfSocket(args: unknown[]): string {
  const first = args[0]
  const host = typeof first === "object" && first !== null ? (first as net.TcpSocketConnectOpts).host : args[1]
  return String(host ?? "localhost")
}

// ---- fetch: the plugin's own HTTP calls all go through it ----
const realFetch = globalThis.fetch
const guardedFetch = wrapArgs(realFetch as AnyFn, (args) => hostOfUrl(urlOf(args[0])))
redefine(globalThis, "fetch", Object.assign(guardedFetch, { preconnect: realFetch.preconnect }))

function urlOf(input: unknown): string {
  if (typeof input === "string" || input instanceof URL) return String(input)
  return (input as Request).url
}

// ---- node:http / node:https clients ----
for (const mod of [http, https]) {
  // `get` calls the original `request` internally, so both are wrapped.
  redefine(mod, "request", wrapArgs(mod.request as AnyFn, hostOfRequest))
  redefine(mod, "get", wrapArgs(mod.get as AnyFn, hostOfRequest))
}

// ---- raw sockets ----
redefine(net, "connect", wrapArgs(net.connect as AnyFn, hostOfSocket))
redefine(net, "createConnection", wrapArgs(net.createConnection as AnyFn, hostOfSocket))
Object.defineProperty(net.Socket.prototype, "connect", {
  value: wrapArgs(net.Socket.prototype.connect as AnyFn, hostOfSocket),
  configurable: true,
  writable: true,
})

// ---- name resolution: both overloads take the host name first ----
for (const [obj, key] of [
  [dns, "lookup"],
  [dns.promises, "lookup"],
] as const) {
  redefine(obj, key, wrapArgs((obj as unknown as Record<string, AnyFn>)[key], (args) => String(args[0])))
}
