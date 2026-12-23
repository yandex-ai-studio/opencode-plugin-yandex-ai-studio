import { appendFileSync } from "node:fs"

const LOG = process.env.PROBE_LOG ?? "/tmp/opencode/bus-probe/probe.log"

/** One JSON line per fact: who writes, from which process, and what happened. */
export function log(role: string, msg: string, fields: Record<string, unknown> = {}) {
  try {
    appendFileSync(LOG, JSON.stringify({ ts: new Date().toISOString(), role, pid: process.pid, msg, ...fields }) + "\n")
  } catch {
    // The log is a scratch file of the experiment; nothing depends on it.
  }
}

/** The part of an event that matters for the experiment: its type, its location and its data. */
export function brief(event: unknown) {
  const e = event as Record<string, unknown>
  return { type: e.type, location: e.location ?? null, data: e.data }
}
