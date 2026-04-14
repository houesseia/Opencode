import type { Argv } from "yargs"
import { Session } from "../../session"
import { SessionID } from "../../session/schema"
import { Config } from "../../config/config"
import { AppRuntime } from "../../effect/app-runtime"
import { datetime, resolveLocale, t, type Locale } from "../../i18n"
import { cmd } from "./cmd"
import { bootstrap } from "../bootstrap"
import { UI } from "../ui"
import * as prompts from "@clack/prompts"
import { EOL } from "os"

function latest(locale: Locale) {
  return t(locale, "cli.export.latest")
}

export function exportProgress(locale: Locale, session: string) {
  return t(locale, "cli.export.progress", { session })
}

export function exportHint(locale: Locale, updated: number, id: string) {
  return `${datetime(locale, updated)} • ${id.slice(-8)}`
}

export const ExportCommand = cmd({
  command: "export [sessionID]",
  describe: "export session data as JSON",
  builder: (yargs: Argv) => {
    return yargs.positional("sessionID", {
      describe: "session id to export",
      type: "string",
    })
  },
  handler: async (args) => {
    await bootstrap(process.cwd(), async () => {
      const config = await AppRuntime.runPromise(Config.Service.use((cfg) => cfg.get()))
      const locale = resolveLocale(config.locale)
      let sessionID = args.sessionID ? SessionID.make(args.sessionID) : undefined
      process.stderr.write(exportProgress(locale, sessionID ?? latest(locale)) + "\n")

      if (!sessionID) {
        UI.empty()
        prompts.intro(t(locale, "cli.export.intro"), {
          output: process.stderr,
        })

        const sessions = []
        for await (const session of Session.list()) {
          sessions.push(session)
        }

        if (sessions.length === 0) {
          prompts.log.error(t(locale, "cli.export.none"), {
            output: process.stderr,
          })
          prompts.outro(t(locale, "cli.export.done"), {
            output: process.stderr,
          })
          return
        }

        sessions.sort((a, b) => b.time.updated - a.time.updated)

        const selectedSession = await prompts.autocomplete({
          message: t(locale, "cli.export.select"),
          maxItems: 10,
          options: sessions.map((session) => ({
            label: session.title,
            value: session.id,
            hint: exportHint(locale, session.time.updated, session.id),
          })),
          output: process.stderr,
        })

        if (prompts.isCancel(selectedSession)) {
          throw new UI.CancelledError()
        }

        sessionID = selectedSession

        prompts.outro(t(locale, "cli.export.outro"), {
          output: process.stderr,
        })
      }

      try {
        const sessionInfo = await Session.get(sessionID!)
        const messages = await Session.messages({ sessionID: sessionInfo.id })

        const exportData = {
          info: sessionInfo,
          messages: messages.map((msg) => ({
            info: msg.info,
            parts: msg.parts,
          })),
        }

        process.stdout.write(JSON.stringify(exportData, null, 2))
        process.stdout.write(EOL)
      } catch (error) {
        UI.error(t(locale, "cli.export.not_found", { session: sessionID! }))
        process.exit(1)
      }
    })
  },
})
