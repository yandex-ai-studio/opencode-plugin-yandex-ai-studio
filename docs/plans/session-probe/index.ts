import { log } from "./log.js"

/**
 * The server part of the probe: what a copy of a plugin can do with the
 * sessions of its server of OpenCode through `ctx.session`. The copy is made
 * when a window of a directory connects; it works with the sessions then and
 * writes what it saw to the log of the experiment.
 */
export default {
  id: "session-probe",
  async setup(ctx) {
    const dir = ctx.location?.directory ?? "?"
    log("server", "setup", { dir })
    try {
      // 1. A new session of this directory, and a model no provider offers.
      const made = await ctx.session.create({})
      const sessionID = made.id
      log("server", "created", { dir, model: made.model ?? null, location: made.location ?? null })
      const model = { providerID: "yandex-ai-studio", id: "gpt://folder-one/demo/latest", variant: "high" }
      await ctx.session.switchModel({ sessionID, model })
      let got = await ctx.session.get({ sessionID })
      log("server", "switched to a model no provider offers", { dir, model: got.model ?? null })
      // The same model again, and a session that does not exist.
      await ctx.session.switchModel({ sessionID, model })
      log("server", "the same model again: accepted", { dir })
      try {
        await ctx.session.switchModel({ sessionID: "ses_does-not-exist", model })
        log("server", "an unknown session: accepted", { dir })
      } catch (err) {
        log("server", "an unknown session is refused", { dir, error: String(err) })
      }

      // 2. More sessions than one page of the list holds.
      for (let i = 0; i < 55; i++) await ctx.session.create({})

      // 3. The list of every session of the server: by pages.
      let cursor
      let pages = 0
      const sizes = []
      const sessions = []
      do {
        const page = await ctx.session.list(cursor === undefined ? {} : { cursor })
        pages++
        sizes.push(page.data.length)
        sessions.push(...page.data)
        cursor = page.cursor?.next
      } while (cursor !== undefined && cursor !== null)
      const byDirectory = {}
      for (const session of sessions) {
        const where = String(session.location?.directory ?? "?")
        byDirectory[where] = (byDirectory[where] ?? 0) + 1
      }
      log("server", "listed", {
        dir,
        pages,
        sizes,
        total: sessions.length,
        withModel: sessions.filter((session) => session.model !== undefined).length,
        byDirectory,
      })

      // 4. A session of another directory, switched from this copy.
      const elsewhere = sessions.find((session) => session.location?.directory !== ctx.location?.directory)
      if (elsewhere === undefined) log("server", "there is no session of another directory", { dir })
      else {
        await ctx.session.switchModel({ sessionID: elsewhere.id, model: { providerID: "yandex-ai-studio", id: "gpt://folder-two/demo/latest" } })
        got = await ctx.session.get({ sessionID: elsewhere.id })
        log("server", "a session of another directory switched from here", { dir, elsewhere: elsewhere.location?.directory, model: got.model ?? null })
      }
      log("server", "done", { dir })
    } catch (err) {
      log("server", "failed", { dir, error: String(err) })
    }
    return async () => {}
  },
}
